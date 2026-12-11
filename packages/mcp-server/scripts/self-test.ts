#!/usr/bin/env node
// scripts/self-test.ts — production self-test / smoke harness.
// Run: npx tsx scripts/self-test.ts   (or: npm run self-test)
//      npx tsx scripts/self-test.ts --category qdrant
//      npx tsx scripts/self-test.ts --json
//
// ~22 independent checks across 7 categories (qdrant, postgres, memgraph, ollama,
// mcp, governance, n8n). Each check is PASS / SKIP / FAIL:
//   - SKIP  = optional/not-configured service (never a failure)
//   - FAIL  = a configured thing is broken
// Exit 0 iff no FAIL (SKIPs are fine); exit 1 if any FAIL.
//
// Reads ALL config from env (docs/self-test.md has the full env table). NEVER prints secret VALUES — only
// presence (CISO Condition E: the real PG password must never touch any log line).

import { Pool } from "pg";
import neo4j from "neo4j-driver";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  checkPolarityModelChain,
  parseKeepAlive,
  POLARITY_MODE,
  POLARITY_MODEL,
  POLARITY_MODEL_MANIFEST_PREFIX,
  type PolarityChainDeps,
  type PolarityMode,
} from "../src/polarity.js";

type Status = "PASS" | "SKIP" | "FAIL";
interface Result { category: string; name: string; status: Status; detail: string; }
const results: Result[] = [];
let CURRENT = "general";
function pass(name: string, detail = "") { results.push({ category: CURRENT, name, status: "PASS", detail }); log("✅", name, detail); }
function fail(name: string, detail = "") { results.push({ category: CURRENT, name, status: "FAIL", detail }); log("❌", name, detail); }
function skip(name: string, detail = "") { results.push({ category: CURRENT, name, status: "SKIP", detail }); log("⏭️ ", name, detail); }
function log(icon: string, name: string, detail: string) { console.log(`${icon} ${name}${detail ? " — " + detail : ""}`); }

async function guarded(name: string, fn: () => Promise<void>) {
  try { await fn(); } catch (e) { fail(name, (e as Error).message); }
}

// ── env helpers ─────────────────────────────────────────────────────────────
const QDRANT_URL = process.env.QDRANT_URL || "http://localhost:6333";
const QDRANT_API_KEY = process.env.QDRANT_API_KEY || "";
const OLLAMA = process.env.OLLAMA_URL || process.env.OLLAMA_HOST || "http://localhost:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "nomic-embed-text";
const GOV_PORT = process.env.GOVERNANCE_HTTP_PORT || "5681";
/** The governance bridge accepts GOVERNANCE_API_KEY only (no QDRANT_API_KEY fallback),
 *  so the self-test must not borrow the Qdrant key either. */
export function resolveGovKey(env: NodeJS.ProcessEnv = process.env): string {
  return env.GOVERNANCE_API_KEY || "";
}
const GOV_KEY = resolveGovKey();
const N8N_URL = process.env.N8N_BASE_URL || process.env.WEBHOOK_URL || "http://localhost:5679";

const qHeaders = (key: string): Record<string, string> =>
  key ? { "Content-Type": "application/json", "api-key": key } : { "Content-Type": "application/json" };

async function httpGet(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

// ── Category: qdrant (3) ─────────────────────────────────────────────────────
async function categoryQdrant() {
  let q1ok = false;
  let q1json: any = null;
  await guarded("Q1 reachable", async () => {
    const r = await httpGet(`${QDRANT_URL}/collections`, qHeaders(QDRANT_API_KEY));
    if (r.status === 200) { q1ok = true; q1json = r.json; pass("Q1 reachable", `HTTP 200 @ ${QDRANT_URL}`); }
    else fail("Q1 reachable", `HTTP ${r.status}`);
  });
  await guarded("Q2 correct-key auth accepted", async () => {
    if (!q1ok) { fail("Q2 correct-key auth accepted", "Q1 did not succeed"); return; }
    if (Array.isArray(q1json?.result?.collections)) pass("Q2 correct-key auth accepted", `${q1json.result.collections.length} collections`);
    else fail("Q2 correct-key auth accepted", "unexpected response shape (no result.collections[])");
  });
  await guarded("Q3 wrong-key rejected", async () => {
    if (!QDRANT_API_KEY) { skip("Q3 wrong-key rejected", "auth not enforced (QDRANT_API_KEY empty)"); return; }
    const r = await httpGet(`${QDRANT_URL}/collections`, qHeaders("deliberately-wrong-key"));
    if (r.status === 401 || r.status === 403) pass("Q3 wrong-key rejected", `HTTP ${r.status}`);
    else if (r.status === 200) fail("Q3 wrong-key rejected", "wrong key returned 200 — auth NOT enforced (security)");
    else fail("Q3 wrong-key rejected", `HTTP ${r.status} (expected 401/403)`);
  });
}

// ── Category: postgres (3) ───────────────────────────────────────────────────
async function categoryPostgres() {
  const user = process.env.CLAUDE_MEMORY_PG_USER;
  const db = process.env.CLAUDE_MEMORY_PG_DB;
  const pw = process.env.CLAUDE_MEMORY_PG_PASSWORD;
  if (!user || !db || !pw) { skip("P1 connects", "CLAUDE_MEMORY_PG_USER/DB/PASSWORD not all set"); return; }
  const pool = new Pool({
    host: process.env.CLAUDE_MEMORY_PG_HOST || "127.0.0.1",
    port: Number.parseInt(process.env.CLAUDE_MEMORY_PG_PORT || "5432", 10),
    user, database: db, password: pw,
    max: 1, connectionTimeoutMillis: 4000,
    application_name: "claude-memory-mcp.self-test",
  });
  try {
    let connected = false;
    await guarded("P1 connects", async () => {
      const r = await pool.query("SELECT 1 AS ok");
      if (r.rows[0]?.ok === 1) { connected = true; pass("P1 connects", "SELECT 1 OK"); }
      else fail("P1 connects", "SELECT 1 returned unexpected");
    });
    if (!connected) return;
    await guarded("P2 expected schemas exist", async () => {
      const r = await pool.query("SELECT schema_name FROM information_schema.schemata");
      const have = new Set(r.rows.map((row) => row.schema_name));
      const want = ["audit", "memory", "operational"];
      const missing = want.filter((s) => !have.has(s));
      if (missing.length === 0) pass("P2 expected schemas exist", want.join(", "));
      else fail("P2 expected schemas exist", `missing: ${missing.join(", ")}`);
    });
    await guarded("P3 expected tables exist", async () => {
      const want = [["audit", "memory_health"], ["memory", "memories_cold"], ["operational", "audit_log"]];
      const missing: string[] = [];
      for (const [schema, table] of want) {
        const r = await pool.query(
          "SELECT 1 FROM information_schema.tables WHERE table_schema=$1 AND table_name=$2",
          [schema, table]
        );
        if (r.rowCount === 0) missing.push(`${schema}.${table}`);
      }
      if (missing.length === 0) pass("P3 expected tables exist", want.map(([s, t]) => `${s}.${t}`).join(", "));
      else fail("P3 expected tables exist", `missing: ${missing.join(", ")}`);
    });
  } finally {
    await pool.end().catch(() => {});
  }
}

// ── Category: memgraph (2) ───────────────────────────────────────────────────
async function categoryMemgraph() {
  if (process.env.MEMGRAPH_DISABLE === "1") { skip("M1 bolt reachable", "MEMGRAPH_DISABLE=1"); return; }
  // Memgraph is opt-in (compose profile "graph"), and the graph tools no longer use it: check
  // it only when asked to (MEMGRAPH_DISABLE=0) or when a Bolt URL names it.
  const configured = process.env.MEMGRAPH_URL || process.env.MEMGRAPH_BOLT;
  if (!configured && process.env.MEMGRAPH_DISABLE !== "0") {
    skip("M1 bolt reachable", "Memgraph is opt-in (compose profile graph); set MEMGRAPH_DISABLE=0 or MEMGRAPH_URL to check it");
    return;
  }
  const url = configured || "bolt://localhost:7687";
  const driver = neo4j.driver(url, neo4j.auth.basic(process.env.MEMGRAPH_USER || "", process.env.MEMGRAPH_PASSWORD || ""));
  const session = driver.session();
  try {
    let x: any = undefined;
    await guarded("M1 bolt reachable", async () => {
      const r = await session.run("RETURN 1 AS x");
      x = r.records[0]?.get("x");
      pass("M1 bolt reachable", `RETURN 1 resolved @ ${url}`);
    });
    await guarded("M2 cypher returns result", async () => {
      const n = typeof x?.toNumber === "function" ? x.toNumber() : Number(x);
      if (n === 1) pass("M2 cypher returns result", "records[0].x === 1");
      else fail("M2 cypher returns result", `got ${String(x)}`);
    });
  } finally {
    await session.close().catch(() => {});
    await driver.close().catch(() => {});
  }
}

// ── Category: ollama (O1, O2, polarity O3-O5) ────────────────────────────────
let ollamaOk = false;
let embedDim = 0;
async function categoryOllama() {
  if (process.env.OLLAMA_DISABLE === "1") {
    skip("O1 reachable", "OLLAMA_DISABLE=1");
    await polarityOllamaChecks(true);
    return;
  }
  let tags: any = null;
  await guarded("O1 reachable", async () => {
    const r = await httpGet(`${OLLAMA}/api/tags`);
    if (r.status === 200) { ollamaOk = true; tags = r.json; pass("O1 reachable", `HTTP 200 @ ${OLLAMA}`); }
    else fail("O1 reachable", `HTTP ${r.status}`);
  });
  await guarded("O2 configured model present", async () => {
    if (!ollamaOk) { fail("O2 configured model present", "O1 did not succeed"); return; }
    const names: string[] = (tags?.models || []).map((m: any) => m.name);
    if (names.some((n) => n.startsWith(OLLAMA_MODEL))) pass("O2 configured model present", `${OLLAMA_MODEL} present`);
    else fail("O2 configured model present", `${OLLAMA_MODEL} not in [${names.join(", ")}]`);
  });
  await polarityOllamaChecks(false);
}

// ── Polarity checks O3/O4/O5 (spec 2026-10-10-memory-polarity §10.6, rev 3.5/3.6) ──
// Exported as pure functions over injected deps so tests run without live services.
// Output is content-free: model name, digest prefixes, counts and failure codes only.
export interface CheckOutcome { status: Status; detail: string }
const REGEX_BY_CONFIG = "regex mode by configuration";
// OD-34 ("Replicas store unlabelled"): the replicas run mode "off".
export const OFF_BY_CONFIG = "polarity off by configuration (OD-34)";
const hex12 = (d: string | undefined) => (d ? d.replace(/^sha256[:-]/, "").slice(0, 12) : "none");

/**
 * O3 (C-POL-19 as replaced by C-POL-28b for the primary host; OD-27). Off mode (OD-34; the
 * expected result on replica1 and replica2) and regex mode: PASS with no model call. Ollama mode: chain steps 1-2
 * of spec 2.2 via checkPolarityModelChain — the /api/tags digest equals the pinned
 * manifest digest (prefix 15a360f7ed5c), and the selected variant's model and projector
 * layers equal the pins. Any failure, including model absent, is FAIL.
 */
export async function checkPolarityO3(deps: { mode?: PolarityMode; chainDeps?: PolarityChainDeps } = {}): Promise<CheckOutcome> {
  const mode = deps.mode ?? POLARITY_MODE;
  if (mode === "off") return { status: "PASS", detail: OFF_BY_CONFIG };
  if (mode === "regex") return { status: "PASS", detail: REGEX_BY_CONFIG };
  const r = await checkPolarityModelChain(deps.chainDeps ?? {});
  const where = `manifest ${hex12(r.manifest_digest)}, layer ${hex12(r.layer_digest)}, projector ${hex12(r.projector_digest)}`;
  if (r.ok) {
    return { status: "PASS", detail: `${POLARITY_MODEL} pinned (manifest ${POLARITY_MODEL_MANIFEST_PREFIX}…, layer ${hex12(r.layer_digest)}…, variant ${r.variant ?? "?"})` };
  }
  return { status: "FAIL", detail: `${POLARITY_MODEL} ${r.failure ?? "unknown"} (${where}); set CLAUDE_MEMORY_POLARITY_MODE=regex or restore the pinned model` };
}

/** Static O4 query; every value is a $N parameter. `details` is jsonb (P6 columns). */
export const O4_FALLBACK_SQL =
  "SELECT count(*) AS events, count(*) FILTER (WHERE details->>'polarity_source' = $3) AS fallbacks " +
  "FROM operational.audit_log " +
  "WHERE action = $1 AND \"timestamp\" >= $2::timestamptz " +
  "AND details->>'polarity_source' = ANY($4::text[]) " +
  "AND NOT (COALESCE(details->>'fallback_reason', '') = ANY($5::text[]))";
export const O4_WINDOW_HOURS = 24;
export const O4_MIN_EVENTS = 10;
export const O4_FAIL_SHARE = 0.5;

/**
 * O4 (rev 3.6, S-4): the hot-path fallback share over 24 h of `classify` audit events in
 * operational.audit_log. Counted: events whose classifier ran (polarity_source ollama or
 * regex), minus the `mode_regex` and `empty_content` fallbacks (as budget B2). A fallback
 * is a regex result. FAIL at >= 50% over >= 10 events; SKIP with no source, in regex
 * or off (OD-34) mode, or with fewer than 10 events.
 */
export async function checkPolarityO4(deps: {
  mode?: PolarityMode;
  dualWrite?: boolean;
  query?: ((sql: string, params: unknown[]) => Promise<{ rows: any[] }>) | null;
  now?: () => Date;
} = {}): Promise<CheckOutcome> {
  const mode = deps.mode ?? POLARITY_MODE;
  if (mode === "off") return { status: "SKIP", detail: OFF_BY_CONFIG };
  if (mode === "regex") return { status: "SKIP", detail: REGEX_BY_CONFIG };
  const dualWrite = deps.dualWrite ?? process.env.STAGE_8_DUAL_WRITE === "true";
  if (!dualWrite) return { status: "SKIP", detail: "no source (STAGE_8_DUAL_WRITE is not true)" };
  if (!deps.query) return { status: "SKIP", detail: "no source (CLAUDE_MEMORY_PG_USER/DB/PASSWORD not all set)" };
  const cutoff = new Date((deps.now ?? (() => new Date()))().getTime() - O4_WINDOW_HOURS * 3600_000).toISOString();
  const r = await deps.query(O4_FALLBACK_SQL, ["classify", cutoff, "regex", ["ollama", "regex"], ["mode_regex", "empty_content"]]);
  const row = r.rows[0] ?? {};
  const events = Number.parseInt(String(row.events ?? "0"), 10) || 0;
  const fallbacks = Number.parseInt(String(row.fallbacks ?? "0"), 10) || 0;
  const pct = events > 0 ? Math.round((fallbacks / events) * 1000) / 10 : 0;
  const detail = `${fallbacks}/${events} classify events fell back to regex in ${O4_WINDOW_HOURS} h (${pct}%; mode_regex/empty_content excluded)`;
  if (events < O4_MIN_EVENTS) return { status: "SKIP", detail: `${detail}; fewer than ${O4_MIN_EVENTS} events, not evaluated` };
  if (fallbacks / events >= O4_FAIL_SHARE) return { status: "FAIL", detail };
  return { status: "PASS", detail };
}

/**
 * O5 (D-2): when CLAUDE_MEMORY_POLARITY_KEEP_ALIVE is set, /api/ps lists the polarity
 * model; when unset, PASS "unpinned by configuration". A set value the server would
 * ignore (parseKeepAlive rejects it) is FAIL, because the pin the operator asked for is
 * not in effect. The value itself is never printed.
 */
export async function checkPolarityO5(deps: {
  keepAliveRaw?: string | undefined;
  ollamaUrl?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<CheckOutcome> {
  const raw = "keepAliveRaw" in deps ? deps.keepAliveRaw : process.env.CLAUDE_MEMORY_POLARITY_KEEP_ALIVE;
  if (raw === undefined || raw === "") return { status: "PASS", detail: "unpinned by configuration" };
  if (parseKeepAlive(raw) === undefined) {
    return { status: "FAIL", detail: "CLAUDE_MEMORY_POLARITY_KEEP_ALIVE is set but invalid, so the server ignores it" };
  }
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const res = await fetchImpl(`${deps.ollamaUrl ?? OLLAMA}/api/ps`, { signal: AbortSignal.timeout(5000) });
  if (res.status !== 200) return { status: "FAIL", detail: `/api/ps HTTP ${res.status}` };
  const j: any = await res.json().catch(() => null);
  const loaded: string[] = Array.isArray(j?.models) ? j.models.map((m: any) => String(m?.name ?? m?.model ?? "")) : [];
  if (loaded.includes(POLARITY_MODEL)) return { status: "PASS", detail: `${POLARITY_MODEL} loaded (keep-alive set)` };
  return { status: "FAIL", detail: `keep-alive set but ${POLARITY_MODEL} is not in /api/ps (${loaded.length} model(s) loaded)` };
}

function record(name: string, o: CheckOutcome) {
  if (o.status === "PASS") pass(name, o.detail);
  else if (o.status === "SKIP") skip(name, o.detail);
  else fail(name, o.detail);
}

async function polarityOllamaChecks(ollamaDisabled: boolean) {
  await guarded("O3 polarity model pinned", async () => {
    if (ollamaDisabled && POLARITY_MODE === "ollama") { skip("O3 polarity model pinned", "OLLAMA_DISABLE=1"); return; }
    record("O3 polarity model pinned", await checkPolarityO3({ chainDeps: { ollamaUrl: OLLAMA } }));
  });
  await guarded("O4 polarity fallback share (24 h)", async () => {
    const user = process.env.CLAUDE_MEMORY_PG_USER;
    const db = process.env.CLAUDE_MEMORY_PG_DB;
    const pw = process.env.CLAUDE_MEMORY_PG_PASSWORD;
    if (POLARITY_MODE !== "ollama" || process.env.STAGE_8_DUAL_WRITE !== "true" || !user || !db || !pw) {
      record("O4 polarity fallback share (24 h)", await checkPolarityO4({ query: null }));
      return;
    }
    const pool = new Pool({
      host: process.env.CLAUDE_MEMORY_PG_HOST || "127.0.0.1",
      port: Number.parseInt(process.env.CLAUDE_MEMORY_PG_PORT || "5432", 10),
      user, database: db, password: pw,
      max: 1, connectionTimeoutMillis: 4000,
      application_name: "claude-memory-mcp.self-test",
    });
    try {
      record("O4 polarity fallback share (24 h)", await checkPolarityO4({ query: (sql, params) => pool.query(sql, params) }));
    } finally {
      await pool.end().catch(() => {});
    }
  });
  await guarded("O5 polarity model keep-alive", async () => {
    const raw = process.env.CLAUDE_MEMORY_POLARITY_KEEP_ALIVE;
    if (ollamaDisabled && raw) { skip("O5 polarity model keep-alive", "OLLAMA_DISABLE=1"); return; }
    record("O5 polarity model keep-alive", await checkPolarityO5({ ollamaUrl: OLLAMA }));
  });
}

// ── Category: mcp (store/recall/forget data path) — MC0..MC4 ────────────────
const SELFTEST_FILTER = { must: [{ key: "_selftest", match: { value: true } }] };
async function qdrantPost(path: string, body: any) {
  const res = await fetch(`${QDRANT_URL}${path}`, {
    method: "POST", headers: qHeaders(QDRANT_API_KEY), body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text };
}
async function embed(prompt: string): Promise<number[] | null> {
  const res = await fetch(`${OLLAMA}/api/embeddings`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: OLLAMA_MODEL, prompt }),
  });
  if (res.status !== 200) return null;
  const j = await res.json().catch(() => null);
  const v = j?.embedding;
  return Array.isArray(v) && v.length > 0 ? v : null;
}
// Exported so the AC-7 pre-sweep test can seed + verify orphan clearing.
export async function presweepSelftestPoints(): Promise<number> {
  // Scroll for orphaned _selftest points, delete them. Returns count cleared.
  const scroll = await qdrantPost("/collections/claude_memories/points/scroll", {
    filter: SELFTEST_FILTER, limit: 100, with_payload: false, with_vector: false,
  });
  const points = scroll.json?.result?.points || [];
  if (points.length > 0) {
    const ids = points.map((p: any) => p.id);
    await qdrantPost("/collections/claude_memories/points/delete?wait=true", { points: ids });
  }
  return points.length;
}

async function categoryMcpRoundTrip() {
  const storedId = randomUUID();
  const content = `SELFTEST-${storedId}`;
  let cleanup: string[] = [];
  try {
    // MC0 pre-sweep (CISO Condition F): clear orphaned _selftest points from a
    // prior hard-killed run BEFORE MC1..MC4.
    await guarded("MC0 pre-sweep orphaned test data", async () => {
      if (!QDRANT_API_KEY && !QDRANT_URL) { skip("MC0 pre-sweep orphaned test data", "no qdrant"); return; }
      const cleared = await presweepSelftestPoints();
      pass("MC0 pre-sweep orphaned test data", `cleared ${cleared} orphaned point(s)`);
    });

    if (!ollamaOk) {
      skip("MC1 embed test content", "Ollama SKIPped (O1)");
      skip("MC2 store unique memory", "Ollama SKIPped");
      skip("MC3 recall finds it as top hit", "Ollama SKIPped");
      skip("MC4 forget removes it", "Ollama SKIPped");
      return;
    }

    let vec: number[] | null = null;
    await guarded("MC1 embed test content", async () => {
      // probe collection vector size
      const info = await httpGet(`${QDRANT_URL}/collections/claude_memories`, qHeaders(QDRANT_API_KEY));
      embedDim = info.json?.result?.config?.params?.vectors?.size || 0;
      vec = await embed(content);
      if (vec && (embedDim === 0 || vec.length === embedDim)) pass("MC1 embed test content", `dim ${vec.length}${embedDim ? `/${embedDim}` : ""}`);
      else fail("MC1 embed test content", vec ? `dim ${vec.length} != expected ${embedDim}` : "no embedding");
    });
    if (!vec) return;

    await guarded("MC2 store unique memory", async () => {
      const res = await fetch(`${QDRANT_URL}/collections/claude_memories/points?wait=true`, {
        method: "PUT", headers: qHeaders(QDRANT_API_KEY),
        body: JSON.stringify({ points: [{ id: storedId, vector: vec, payload: { content, type: "fact", project: "self-test", _selftest: true } }] }),
      });
      if (res.status === 200) { cleanup.push(storedId); pass("MC2 store unique memory", `stored ${storedId.slice(0, 8)}`); }
      else fail("MC2 store unique memory", `HTTP ${res.status}`);
    });

    await guarded("MC3 recall finds it as top hit", async () => {
      const r = await qdrantPost("/collections/claude_memories/points/search", {
        vector: vec, limit: 3, filter: SELFTEST_FILTER, with_payload: false,
      });
      const top = r.json?.result?.[0];
      if (top?.id === storedId) pass("MC3 recall finds it as top hit", `top id matches`);
      else fail("MC3 recall finds it as top hit", `top id ${top?.id ?? "none"} != ${storedId}`);
    });

    await guarded("MC4 forget removes it", async () => {
      const del = await qdrantPost("/collections/claude_memories/points/delete?wait=true", { points: [storedId] });
      if (del.status !== 200) { fail("MC4 forget removes it", `delete HTTP ${del.status}`); return; }
      const check = await qdrantPost("/collections/claude_memories/points", { ids: [storedId], with_payload: false, with_vector: false });
      const still = (check.json?.result || []).length > 0;
      if (!still) { cleanup = cleanup.filter((c) => c !== storedId); pass("MC4 forget removes it", "gone after delete"); }
      else fail("MC4 forget removes it", "still present after delete");
    });
  } finally {
    // finally-cleanup: remove the point even if MC3/MC4 asserts failed.
    if (cleanup.length > 0 && QDRANT_URL) {
      try { await qdrantPost("/collections/claude_memories/points/delete?wait=true", { points: cleanup }); } catch { /* */ }
    }
  }
}

// ── Category: governance (5) ─────────────────────────────────────────────────
async function govHealth(key: string) {
  return httpGet(`http://localhost:${GOV_PORT}/governance/health`, key ? { "x-api-key": key } : {});
}
async function govToolsCall(key: string, body: any) {
  const res = await fetch(`http://localhost:${GOV_PORT}/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { "x-api-key": key } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text };
}
async function categoryGovernance() {
  let reachable = true;
  await guarded("G1 health OK w/ key", async () => {
    let r;
    try { r = await govHealth(GOV_KEY); }
    catch (e) {
      reachable = false;
      if (process.env.SELFTEST_GOV_OPTIONAL === "1") { skip("G1 health OK w/ key", `not listening (${(e as Error).message}); SELFTEST_GOV_OPTIONAL=1`); return; }
      fail("G1 health OK w/ key", `unreachable: ${(e as Error).message}`); return;
    }
    if (r.status === 200 && r.json?.ok === true) pass("G1 health OK w/ key", "ok:true");
    else fail("G1 health OK w/ key", `HTTP ${r.status} ok=${r.json?.ok}`);
  });
  if (!reachable) {
    skip("G2 health rejects wrong key", "governance not reachable");
    skip("G3 tools/call recall w/ key", "governance not reachable");
    skip("G4 tools/call rejects wrong key", "governance not reachable");
    skip("G5 tools/call rejects unknown tool", "governance not reachable");
    return;
  }
  await guarded("G2 health rejects wrong key", async () => {
    const r = await govHealth("wrong");
    if (r.status === 401) pass("G2 health rejects wrong key", "HTTP 401");
    else fail("G2 health rejects wrong key", `HTTP ${r.status} (expected 401)`);
  });
  await guarded("G3 tools/call recall w/ key", async () => {
    const r = await govToolsCall(GOV_KEY, { tool: "memory_recall", args: { query: "self-test probe", limit: 1, include_all_projects: true } });
    if (!(r.status === 200 && r.json && typeof r.json === "object" && "content" in r.json)) {
      fail("G3 tools/call recall w/ key", `HTTP ${r.status}, parseable=${!!r.json}`);
      return;
    }
    // Feature 2 regression guard: the recall path must return trace_id through the
    // governance HTTP bridge too, not just the direct MCP tool call (spec AC-2.8-5).
    let traceId: string | undefined;
    try {
      const inner = JSON.parse(r.json.content?.[0]?.text ?? "{}");
      traceId = inner.trace_id;
    } catch { /* leave traceId undefined -> fail below */ }
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (traceId && UUID_RE.test(traceId)) pass("G3 tools/call recall w/ key", `content[] present, trace_id=${traceId}`);
    else fail("G3 tools/call recall w/ key", `content[] present but trace_id missing/invalid (got: ${JSON.stringify(traceId)})`);
  });
  await guarded("G4 tools/call rejects wrong key", async () => {
    const r = await govToolsCall("wrong", { tool: "memory_recall", args: { query: "x" } });
    if (r.status === 401) pass("G4 tools/call rejects wrong key", "HTTP 401");
    else fail("G4 tools/call rejects wrong key", `HTTP ${r.status} (expected 401)`);
  });
  await guarded("G5 tools/call rejects unknown tool", async () => {
    const r = await govToolsCall(GOV_KEY, { tool: "nope" });
    if (r.status === 400 && /unsupported/i.test(r.json?.error || r.text)) pass("G5 tools/call rejects unknown tool", "HTTP 400 Unsupported");
    else fail("G5 tools/call rejects unknown tool", `HTTP ${r.status} (expected 400 Unsupported)`);
  });
}

// ── Category: n8n (3) ────────────────────────────────────────────────────────
const DRM_WF = "memory-drm-canary-weekly-mon-3am";
async function categoryN8n() {
  if (process.env.N8N_DISABLE === "1") { skip("N1 reachable", "N8N_DISABLE=1"); return; }
  let reachable = false;
  await guarded("N1 n8n reachable", async () => {
    const r = await httpGet(`${N8N_URL}/healthz`);
    if (r.status === 200) { reachable = true; pass("N1 n8n reachable", `HTTP 200 @ ${N8N_URL}`); }
    else fail("N1 n8n reachable", `HTTP ${r.status}`);
  });

  await guarded("N2 DRM canary workflow exists & active", async () => {
    const apiKey = process.env.N8N_API_KEY;
    const hasDb = !!(process.env.N8N_DB_HOST && process.env.N8N_DB_USER && process.env.N8N_DB_DB && process.env.N8N_DB_PASSWORD);
    if (!apiKey && !hasDb) { skip("N2 DRM canary workflow exists & active", "no n8n credentials in env (N8N_API_KEY / N8N_DB_*)"); return; }
    if (apiKey) {
      const r = await httpGet(`${N8N_URL}/api/v1/workflows?name=${encodeURIComponent(DRM_WF)}`, { "X-N8N-API-KEY": apiKey });
      if (r.status !== 200) { fail("N2 DRM canary workflow exists & active", `REST HTTP ${r.status}`); return; }
      const wf = (r.json?.data || []).find((w: any) => w.name === DRM_WF);
      if (!wf) fail("N2 DRM canary workflow exists & active", `workflow '${DRM_WF}' not found`);
      else if (wf.active === true) pass("N2 DRM canary workflow exists & active", "exists + active");
      else fail("N2 DRM canary workflow exists & active", "exists but active=false");
      return;
    }
    // DB fallback
    const pool = new Pool({
      host: process.env.N8N_DB_HOST, port: Number.parseInt(process.env.N8N_DB_PORT || "5432", 10),
      user: process.env.N8N_DB_USER, database: process.env.N8N_DB_DB, password: process.env.N8N_DB_PASSWORD,
      max: 1, connectionTimeoutMillis: 4000,
    });
    try {
      const r = await pool.query("SELECT active FROM workflow_entity WHERE name = $1", [DRM_WF]);
      if (r.rowCount === 0) fail("N2 DRM canary workflow exists & active", "workflow row not found");
      else if (r.rows[0].active === true) pass("N2 DRM canary workflow exists & active", "exists + active (db)");
      else fail("N2 DRM canary workflow exists & active", "exists but active=false (db)");
    } finally { await pool.end().catch(() => {}); }
  });

  await guarded("N3 n8n container timezone correct", async () => {
    if (process.env.SELFTEST_SKIP_DOCKER === "1") { skip("N3 n8n container timezone correct", "SELFTEST_SKIP_DOCKER=1"); return; }
    // docker-compose.yml passes the stack TZ (default UTC) to n8n as GENERIC_TIMEZONE.
    const expectedTz = process.env.SELFTEST_EXPECTED_TZ || process.env.TZ || "UTC";
    let container = process.env.SELFTEST_N8N_CONTAINER || "";
    if (!container) {
      try { container = execFileSync("docker", ["compose", "ps", "-q", "n8n"], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim().split("\n")[0] || ""; }
      catch { container = ""; }
    }
    if (!container) { skip("N3 n8n container timezone correct", "n8n container not found (set SELFTEST_N8N_CONTAINER)"); return; }
    let tz = "";
    try { tz = execFileSync("docker", ["exec", container, "printenv", "GENERIC_TIMEZONE"], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim(); }
    catch { tz = ""; }
    if (tz === expectedTz) pass("N3 n8n container timezone correct", `GENERIC_TIMEZONE=${tz}`);
    else fail("N3 n8n container timezone correct", `GENERIC_TIMEZONE='${tz || "unset"}' (expected ${expectedTz})`);
  });
}

// ── CLI + runner + summary ───────────────────────────────────────────────────
const CATEGORIES: Record<string, () => Promise<void>> = {
  qdrant: categoryQdrant, postgres: categoryPostgres, memgraph: categoryMemgraph,
  ollama: categoryOllama, mcp: categoryMcpRoundTrip, governance: categoryGovernance,
  n8n: categoryN8n,
};

export async function runSelfTest(only: string | null): Promise<{ pass: number; skip: number; fail: number; results: Result[] }> {
  for (const [key, fn] of Object.entries(CATEGORIES)) {
    if (only && only !== key) continue;
    CURRENT = key;
    console.log(`\n=== ${key.toUpperCase()} ===`);
    await fn();
  }
  const p = results.filter((r) => r.status === "PASS").length;
  const s = results.filter((r) => r.status === "SKIP").length;
  const f = results.filter((r) => r.status === "FAIL").length;
  return { pass: p, skip: s, fail: f, results: [...results] };
}

// Only run when invoked directly (not when imported by a test).
const isDirectRun = (() => {
  try { return import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("self-test.ts"); }
  catch { return false; }
})();

if (isDirectRun) {
  const only = process.argv.includes("--category") ? process.argv[process.argv.indexOf("--category") + 1] : null;
  const asJson = process.argv.includes("--json");
  runSelfTest(only).then(({ pass: p, skip: s, fail: f, results: rs }) => {
    if (asJson) console.log(JSON.stringify({ pass: p, skip: s, fail: f, results: rs }, null, 2));
    console.log(`\n=== SELF-TEST: ${p} passed, ${s} skipped, ${f} failed (of ${rs.length}) ===`);
    if (f > 0) {
      console.log("FAILURES:");
      rs.filter((r) => r.status === "FAIL").forEach((r) => console.log(` ❌ [${r.category}] ${r.name}: ${r.detail}`));
    }
    process.exit(f > 0 ? 1 : 0);
  }).catch((err) => {
    console.error("self-test fatal:", err);
    process.exit(2);
  });
}
