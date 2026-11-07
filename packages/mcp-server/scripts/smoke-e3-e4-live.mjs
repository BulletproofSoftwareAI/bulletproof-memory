// Live smoke test for E3 (coactivation) + E4 (graph-first) against the REAL Qdrant.
// Exercises the actual dist exports + the real memory_links scroll path, then measures
// coactivation p50 latency. Seeds + cleans up its own test data.
//
// Run: node --env-file=.env scripts/smoke-e3-e4-live.mjs
import { randomUUID } from "node:crypto";

const QDRANT_URL = process.env.QDRANT_URL || "http://localhost:6333";
const QDRANT_API_KEY = process.env.QDRANT_API_KEY || "";
const H = { "Content-Type": "application/json", ...(QDRANT_API_KEY ? { "api-key": QDRANT_API_KEY } : {}) };

const mod = await import("../dist/index.js");
const { fetchCandidateLinks, computeCoactivationBoosts, coactivationRecencyWeight,
        detectRelationshipIntent, COACTIVATION_RECENCY_FLOOR } = mod;

const DIM = 768; // collection vector size (probed below)
function fakeVec(seed) { return Array.from({ length: DIM }, (_, i) => Math.sin(seed * 0.13 + i) * 0.01); }

async function qdrant(path, method = "GET", body) {
  const r = await fetch(`${QDRANT_URL}${path}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

const results = [];
function check(name, pass, detail) { results.push({ name, pass, detail }); console.log(`${pass ? "✅" : "❌"} ${name}${detail ? " — " + detail : ""}`); }

// --- probe vector dim of memory_links ---
const linksInfo = await qdrant("/collections/memory_links");
if (linksInfo.status !== 200) { console.error("memory_links collection missing:", linksInfo.json); process.exit(2); }
const dim = linksInfo.json.result?.config?.params?.vectors?.size || DIM;
function vec(seed) { return Array.from({ length: dim }, (_, i) => Math.sin(seed * 0.13 + i) * 0.01); }

// --- seed: two memory IDs + a link between them in memory_links ---
const A = randomUUID(), B = randomUUID(), C = randomUUID();
const linkId = randomUUID();
console.log(`\nSeeding test links: A=${A.slice(0,8)} B=${B.slice(0,8)} C=${C.slice(0,8)}\n`);

const seed = await qdrant("/collections/memory_links/points?wait=true", "PUT", {
  points: [{ id: linkId, vector: vec(1), payload: { source_id: A, target_id: B, relationship: "related", strength: 0.8, _smoke: true } }],
});
check("seed link A->B in memory_links", seed.status === 200, `http ${seed.status}`);

try {
  // === TEST 1: fetchCandidateLinks reads the REAL link from live Qdrant ===
  const links = await fetchCandidateLinks([A, C]);
  const found = links.find((l) => l.candidate_id === A && l.neighbor_id === B);
  check("fetchCandidateLinks returns A->B from live Qdrant", !!found, found ? `weight(strength)=${found.weight}` : "not found");
  check("link weight = strength field (0.8)", found?.weight === 0.8, `got ${found?.weight}`);

  // === TEST 2: computeCoactivationBoosts produces boost>1.0 for the linked candidate ===
  // Simulate B was recently recalled; A is linked to B -> A should get boosted.
  const recent = new Map([[B, { lastRecalledAt: Date.now() }]]);
  const boosts = await computeCoactivationBoosts(
    [{ id: A, score: 0.7 }, { id: C, score: 0.7 }], 5, { recentHistory: recent });
  const boostA = boosts.get(A) ?? 1.0;
  const boostC = boosts.get(C) ?? 1.0;
  check("coactivation_boost > 1.0 for linked candidate A", boostA > 1.0, `boostA=${boostA.toFixed(6)}`);
  check("coactivation_boost = 1.0 for unlinked candidate C", boostC === 1.0, `boostC=${boostC}`);
  // expected: 1 + 0.1*(0.8 * recency~1.0) = 1.08
  check("boost magnitude matches formula 1+0.1*(0.8*recency)", Math.abs(boostA - 1.08) < 0.001, `boostA=${boostA.toFixed(6)} expected~1.08`);

  // === TEST 3: cold session -> boost 1.0, ZERO link queries ===
  const coldBoosts = await computeCoactivationBoosts([{ id: A, score: 0.7 }], 5, { recentHistory: new Map() });
  check("cold session -> all boosts 1.0 (no recent history)", (coldBoosts.get(A) ?? 1.0) === 1.0, `size=${coldBoosts.size}`);

  // === TEST 4: E4 classifier — relationship intent detection ===
  check("classifier: 'what is connected to the auth decision' -> graph-first intent", detectRelationshipIntent("what is connected to the auth decision") === true);
  check("classifier: 'I depend on caffeine' -> NO intent (vector-first)", detectRelationshipIntent("I depend on caffeine") === false);
  check("classifier: 'notes on testing' -> NO intent (vector-first)", detectRelationshipIntent("notes on testing") === false);

  // === TEST 5: classifier <5ms (p50 over 10k) ===
  const N = 10000; const t0 = performance.now();
  for (let i = 0; i < N; i++) detectRelationshipIntent("what is related to the database schema change");
  const perCall = (performance.now() - t0) / N;
  check("classifier <5ms per call", perCall < 5, `${perCall.toFixed(5)}ms/call`);

  // === TEST 6: coactivation p50 latency < 50ms against LIVE Qdrant ===
  const lat = [];
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    await computeCoactivationBoosts([{ id: A, score: 0.7 }, { id: C, score: 0.7 }], 5, { recentHistory: new Map([[B, { lastRecalledAt: Date.now() }]]) });
    lat.push(performance.now() - t);
  }
  lat.sort((a, b) => a - b);
  const p50 = lat[Math.floor(lat.length / 2)];
  const p95 = lat[Math.floor(lat.length * 0.95)];
  check("coactivation p50 < 50ms (live Qdrant 2-scroll)", p50 < 50, `p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms`);

  // === TEST 7: recency weight floor sanity ===
  const wNow = coactivationRecencyWeight(Date.now(), Date.now());
  const wOld = coactivationRecencyWeight(Date.now() - 24 * 3600 * 1000, Date.now()); // 24h ago
  check("recency weight: now~1.0, 24h-ago below floor", wNow > 0.99 && wOld < COACTIVATION_RECENCY_FLOOR, `now=${wNow.toFixed(4)} 24h=${wOld.toFixed(6)} floor=${COACTIVATION_RECENCY_FLOOR}`);

} finally {
  // --- cleanup: delete the seeded link ---
  const del = await qdrant("/collections/memory_links/points/delete?wait=true", "POST", { points: [linkId] });
  console.log(`\nCleanup: deleted seed link (http ${del.status})`);
}

const passed = results.filter((r) => r.pass).length;
console.log(`\n=== SMOKE TEST: ${passed}/${results.length} passed ===`);
process.exit(passed === results.length ? 0 : 1);
