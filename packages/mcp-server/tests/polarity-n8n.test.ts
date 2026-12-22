// memory-polarity T7: n8n workflow polarity tests (spec rev 3.6).
//
// 1. Compaction (spec 5.2 row 7; REQ-POL-009, C-POL-3, REQ-POL-018): the
//    "Create Summary", "Prepare Summary Storage" and "Store Summary" nodes of
//    workflows/memory-compaction-workflow.json run in node:vm and are checked
//    against tests/fixtures/polarity-boost.json (most_restrictive_cases,
//    least_trusted_cases, gov_cases, boost_cases) and the inline deriveProvenance
//    copy against tests/fixtures/provenance-derivation.json (A-5, spec 13.1
//    copy 4). Both node copies (activeVersion.nodes and nodes) must be identical.
//    When src/polarity.ts exists, the vm output is also compared with its
//    exported helpers over the same fixture inputs.
// 2. Spread-copy paths (spec 5.1 n8n rows; REQ-POL-008; QA-15): the tier
//    transfer, hot rehydration and hippocampal nodes run in vm over a payload
//    carrying polarity, polarity_source and gov_approval_status, and the written
//    payload keeps all three. Static spread assertions are kept alongside.
//
// Pure unit test: no n8n, Qdrant or Ollama. n8n globals ($input, $json, $(),
// $env, helpers) are supplied as fakes.

import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";
import { deriveProvenance as tsDeriveProvenance } from "../src/provenance.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
// Monorepo layout: the workflows live at the repository root, two levels above this package.
const WORKFLOWS = join(ROOT, "..", "..", "workflows");

type Json = Record<string, unknown>;
interface N8nNode {
  id: string;
  name: string;
  type: string;
  position: [number, number];
  parameters: Record<string, unknown>;
}
interface Workflow {
  nodes?: N8nNode[];
  activeVersion?: { nodes?: N8nNode[] };
}

function loadWorkflow(file: string): Workflow {
  return JSON.parse(readFileSync(join(WORKFLOWS, file), "utf-8")) as Workflow;
}
function loadFixture<T>(file: string): T {
  return JSON.parse(readFileSync(join(__dirname, "fixtures", file), "utf-8")) as T;
}
function nodeIn(nodes: N8nNode[] | undefined, name: string): N8nNode {
  const n = (nodes ?? []).find((x) => x.name === name);
  if (!n) throw new Error(`node "${name}" not found`);
  return n;
}
function codeOf(n: N8nNode): string {
  const c = n.parameters.jsCode;
  if (typeof c !== "string") throw new Error(`node "${n.name}" has no jsCode`);
  return c;
}
/** Deep copy out of the vm realm, so toEqual compares plain host objects. */
function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}
const has = (o: unknown, k: string) =>
  o !== null && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);

interface N8nCtx {
  input?: unknown;
  json?: unknown;
  nodes?: Record<string, unknown>;
  helpers?: { httpRequest: (opts: Json) => Promise<unknown> };
  env?: Record<string, string>;
}

/** Run an n8n Code node body in vm, the way n8n wraps it (async function body). */
async function runCode(code: string, ctx: N8nCtx): Promise<unknown> {
  const sandbox = {
    $input: { first: () => ({ json: ctx.input }), all: () => [{ json: ctx.input }] },
    $json: ctx.json ?? ctx.input,
    $: (name: string) => {
      if (!ctx.nodes || !(name in ctx.nodes)) throw new Error(`no output for node ${name}`);
      return { first: () => ({ json: ctx.nodes![name] }) };
    },
    $env: ctx.env ?? { QDRANT_API_KEY: "test-key" },
    helpers: ctx.helpers ?? {
      httpRequest: async () => {
        throw new Error("helpers.httpRequest not expected");
      },
    },
  };
  const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: "n8n-code-node.js" });
  return await script.runInNewContext(sandbox, { timeout: 2000 });
}

/** Evaluate an n8n `={{ expr }}` parameter as a JS expression with $json bound. */
function evalExpression(param: string, json: unknown): unknown {
  expect(param.startsWith("={{")).toBe(true);
  expect(param.endsWith("}}")).toBe(true);
  const expr = param.slice(3, -2);
  // A stray "}}" or "{{" inside would split the n8n template.
  expect(expr.includes("}}")).toBe(false);
  expect(expr.includes("{{")).toBe(false);
  return vm.runInNewContext(`(${expr})`, { $json: json }, { timeout: 2000 });
}

// ──────────────────────────────────────────────────────────────────────────
// 1. Compaction workflow (spec 5.2 row 7)
// ──────────────────────────────────────────────────────────────────────────

const COMPACTION = "memory-compaction-workflow.json";
const compaction = loadWorkflow(COMPACTION);
const COPIES: Array<[string, N8nNode[] | undefined]> = [
  ["activeVersion.nodes", compaction.activeVersion?.nodes],
  ["nodes", compaction.nodes],
];
const CHANGED_NODES = ["Create Summary", "Prepare Summary Storage", "Store Summary"] as const;

interface BoostFixture {
  boost_cases: Array<{ name: string; payload: unknown; expected_boost: number; expected_reason: string }>;
  most_restrictive_cases: Array<{ inputs: unknown[]; expected: string | null }>;
  least_trusted_cases: Array<{ inputs: unknown[]; expected: string }>;
  gov_cases: Array<{ inputs: unknown[]; expected: Json }>;
  confirmation_cases: Array<{ inputs: unknown[]; expected: Json }>;
}
interface DerivationFixture {
  cases: Array<{ source: string | null; expected_provenance: string }>;
}
const boost = loadFixture<BoostFixture>("polarity-boost.json");
const derivation = loadFixture<DerivationFixture>("provenance-derivation.json");

const POLARITY_VALUES = ["constraint", "directive", "preference"];
const PROVENANCE_VALUES = ["observed", "inferred", "user_confirmed", "imported", "generated"];

/** Cluster as emitted by "Identify Clusters": memories are Qdrant points. */
function clusterOf(payloads: unknown[]): Json {
  return {
    project: "proj-t7",
    type: "decision",
    count: payloads.length,
    memories: payloads.map((payload, i) => ({ id: `id-${i}`, payload })),
  };
}

const createCode = codeOf(nodeIn(compaction.activeVersion?.nodes, "Create Summary"));
async function createSummary(payloads: unknown[], code = createCode): Promise<Json> {
  return (await runCode(code, { input: clusterOf(payloads) })) as Json;
}

describe("compaction: both node copies identical (finding 9)", () => {
  for (const name of CHANGED_NODES) {
    it(`${name}: parameters, id, type and position match across copies`, () => {
      const a = nodeIn(compaction.activeVersion?.nodes, name);
      const b = nodeIn(compaction.nodes, name);
      expect(b.parameters).toEqual(a.parameters);
      expect(b.id).toBe(a.id);
      expect(b.type).toBe(a.type);
      expect(b.position).toEqual(a.position);
    });
  }

  it("node ids and positions are the stable originals", () => {
    const expected: Record<string, [string, [number, number]]> = {
      "Create Summary": ["create-summary", [1250, 200]],
      "Prepare Summary Storage": ["prepare-summary-store", [1650, 200]],
      "Store Summary": ["store-summary", [1850, 200]],
    };
    for (const [, nodes] of COPIES) {
      for (const [name, [id, pos]] of Object.entries(expected)) {
        const n = nodeIn(nodes, name);
        expect(n.id).toBe(id);
        expect(n.position).toEqual(pos);
      }
    }
  });
});

describe("compaction Create Summary: inline helpers vs fixtures (vm)", () => {
  for (const [copy, nodes] of COPIES) {
    const code = codeOf(nodeIn(nodes, "Create Summary"));

    it(`[${copy}] most_restrictive_cases`, async () => {
      for (const c of boost.most_restrictive_cases) {
        const out = await createSummary(c.inputs.map((p) => ({ polarity: p })), code);
        if (c.expected === null) {
          expect(has(out, "polarity"), JSON.stringify(c.inputs)).toBe(false);
        } else {
          expect(out.polarity, JSON.stringify(c.inputs)).toBe(c.expected);
        }
      }
    });

    it(`[${copy}] least_trusted_cases (provenance_status always present, finding 7)`, async () => {
      for (const c of boost.least_trusted_cases) {
        const out = await createSummary(c.inputs, code);
        expect(out.provenance_status, JSON.stringify(c.inputs)).toBe(c.expected);
      }
    });

    it(`[${copy}] gov_cases (REQ-POL-018 inheritance)`, async () => {
      for (const c of boost.gov_cases) {
        const out = await createSummary(c.inputs, code);
        const gov = has(out, "gov_approval_status") ? { gov_approval_status: out.gov_approval_status } : {};
        expect(gov, JSON.stringify(c.inputs)).toEqual(c.expected);
      }
    });

    it(`[${copy}] confirmation_cases (review H2 inheritance)`, async () => {
      for (const c of boost.confirmation_cases) {
        const out = await createSummary(c.inputs, code);
        const conf = has(out, "requires_user_confirmation") ? { requires_user_confirmation: out.requires_user_confirmation } : {};
        expect(conf, JSON.stringify(c.inputs)).toEqual(c.expected);
      }
    });

    it(`[${copy}] inline deriveProvenance over provenance-derivation.json (A-5)`, async () => {
      for (const c of derivation.cases) {
        const out = await createSummary([{ source: c.source }], code);
        expect(out.provenance_status, String(c.source)).toBe(c.expected_provenance);
        expect(out.provenance_status, String(c.source)).toBe(tsDeriveProvenance(c.source));
      }
    });

    it(`[${copy}] boost_cases: single-source derivation matches each case's eligibility`, async () => {
      for (const c of boost.boost_cases) {
        const out = await createSummary([c.payload], code);
        const p = c.payload !== null && typeof c.payload === "object" ? (c.payload as Json) : {};
        // polarity: only an exact enum value is inherited.
        if (typeof p.polarity === "string" && POLARITY_VALUES.includes(p.polarity)) {
          expect(out.polarity, c.name).toBe(p.polarity);
        } else {
          expect(has(out, "polarity"), c.name).toBe(false);
        }
        // provenance: the effective provenance of 2.2.9 step 3, invalid -> generated.
        expect(PROVENANCE_VALUES, c.name).toContain(out.provenance_status);
        if (c.expected_reason === "ineligible:generated" || c.expected_reason === "ineligible:invalid_provenance") {
          expect(out.provenance_status, c.name).toBe("generated");
        } else if (c.expected_reason === "ineligible:inferred") {
          expect(out.provenance_status, c.name).toBe("inferred");
        } else if (c.expected_reason === "constraint") {
          expect(["observed", "imported", "user_confirmed"], c.name).toContain(out.provenance_status);
        }
        // Explicit polarity_source on a source is never copied into the summary.
        expect(has(out, "polarity_source"), c.name).toBe(false);
      }
    });
  }

  it("prototype-chain keys are not treated as enum members", async () => {
    const out = await createSummary([
      { polarity: "constructor", provenance_status: "toString" },
      { polarity: "__proto__", provenance_status: "user_confirmed" },
      { polarity: "hasOwnProperty" },
    ]);
    expect(has(out, "polarity")).toBe(false);
    expect(out.provenance_status).toBe("generated");
  });

  it("unpolarised sources still get the least-trusted provenance (laundering gap, finding 7)", async () => {
    const out = await createSummary([{ content: "a", source: "user" }, { content: "b", provenance_status: "imported" }]);
    expect(has(out, "polarity")).toBe(false);
    expect(out.provenance_status).toBe("imported");
    expect(has(out, "gov_approval_status")).toBe(false);
  });

  it("missing or non-object payloads count as {} (observed)", async () => {
    const out = await createSummary([undefined, null, "str", { provenance_status: "user_confirmed" }]);
    expect(out.provenance_status).toBe("observed");
  });

  it("existing summary fields are unchanged", async () => {
    const out = clone(await createSummary([
      { content: "first memory", polarity: "preference", created_at: "2026-01-01" },
      { content: "second memory", polarity: "constraint", gov_approval_status: "pending_review" },
      { content: "third memory", source: "session-analyzer-auto" },
    ]));
    expect(out).toEqual({
      project: "proj-t7",
      type: "decision",
      summary:
        "[COMPACTED: 3 decision memories from proj-t7]\n\n" +
        "1. first memory...\n\n2. second memory...\n\n3. third memory...",
      originalIds: ["id-0", "id-1", "id-2"],
      originalCount: 3,
      polarity: "constraint",
      provenance_status: "generated",
      gov_approval_status: "pending_review",
    });
  });
});

// Optional cross-check against the canonical TS helpers (T2, src/polarity.ts).
const POLARITY_TS = join(ROOT, "src", "polarity.ts");
const tsPolarity: Record<string, unknown> | null = existsSync(POLARITY_TS)
  ? ((await import("../src/polarity.js")) as Record<string, unknown>)
  : null;

describe.runIf(tsPolarity !== null)("compaction Create Summary equals src/polarity.ts helpers", () => {
  type Fn = (...a: unknown[]) => unknown;
  const fn = (name: string): Fn => {
    const f = tsPolarity?.[name];
    if (typeof f !== "function") throw new Error(`src/polarity.ts does not export ${name}`);
    return f as Fn;
  };

  it("mostRestrictive / leastTrusted / derivedGovFields / derivedPolarityFields over every fixture input", async () => {
    const sets: unknown[][] = [
      ...boost.most_restrictive_cases.map((c) => c.inputs.map((p) => ({ polarity: p }))),
      ...boost.least_trusted_cases.map((c) => c.inputs),
      ...boost.gov_cases.map((c) => c.inputs),
      ...boost.confirmation_cases.map((c) => c.inputs),
      ...boost.boost_cases.map((c) => [c.payload]),
      ...derivation.cases.map((c) => [{ source: c.source }]),
    ];
    for (const payloads of sets) {
      const out = await createSummary(payloads);
      const safe = payloads.map((p) => (p !== null && typeof p === "object" ? (p as Json) : {}));
      const label = JSON.stringify(payloads);
      expect(out.polarity, label).toBe(fn("mostRestrictive")(safe.map((p) => p.polarity)));
      expect(out.provenance_status, label).toBe(fn("leastTrusted")(payloads));
      const gov = has(out, "gov_approval_status") ? { gov_approval_status: out.gov_approval_status } : {};
      expect(gov, label).toEqual(fn("derivedGovFields")(payloads));
      const tsFields = fn("derivedPolarityFields")(payloads, "concat") as Json;
      expect(out.provenance_status, label).toBe(tsFields.provenance_status);
      expect(out.polarity, label).toBe(tsFields.polarity);
      expect(out.requires_user_confirmation, label).toBe(tsFields.requires_user_confirmation);
    }
  });
});

describe("compaction Prepare Summary Storage and Store Summary (vm)", () => {
  const EMBEDDING = [0.25, -0.5, 1];

  async function chain(nodes: N8nNode[] | undefined, payloads: unknown[]) {
    const created = await createSummary(payloads, codeOf(nodeIn(nodes, "Create Summary")));
    // ASI06 P1: Prepare stores the text "Screen Summary" (the MCP server's write
    // screen) returned; here it returns the summary unchanged with no verdict.
    const screened = { payload: { content: (created as Json).summary }, guard: null, max_chars: 20000 };
    const prepared = (await runCode(codeOf(nodeIn(nodes, "Prepare Summary Storage")), {
      input: { embedding: EMBEDDING },
      nodes: { "Create Summary": created, "Screen Summary": screened },
    })) as Json;
    const bodyParam = nodeIn(nodes, "Store Summary").parameters.jsonBody;
    if (typeof bodyParam !== "string") throw new Error("Store Summary has no jsonBody");
    const body = JSON.parse(evalExpression(bodyParam, prepared) as string) as {
      points: Array<{ id: string; vector: number[]; payload: Json }>;
    };
    return { created, prepared, body };
  }

  for (const [copy, nodes] of COPIES) {
    it(`[${copy}] constraint + pending_review sources: all fields reach the stored payload`, async () => {
      const { prepared, body } = await chain(nodes, [
        { content: "a", polarity: "constraint", provenance_status: "user_confirmed" },
        { content: "b", polarity: "directive", gov_approval_status: "pending_review", source: "user" },
        { content: "c", provenance_status: "imported" },
      ]);
      expect(prepared.polarity).toBe("constraint");
      expect(prepared.provenance_status).toBe("imported");
      expect(prepared.gov_approval_status).toBe("pending_review");
      expect(body.points).toHaveLength(1);
      const pt = body.points[0];
      expect(pt.id).toBe(prepared.pointId);
      expect(pt.vector).toEqual(EMBEDDING);
      const pl = pt.payload;
      expect(pl.polarity).toBe("constraint");
      expect(pl.polarity_source).toBe("derived");
      expect(pl.provenance_status).toBe("imported");
      expect(pl.gov_approval_status).toBe("pending_review");
      // Pre-existing fields are kept.
      expect(pl).toMatchObject({
        type: "decision",
        project: "proj-t7",
        tier: "long_term",
        is_compacted: true,
        source_count: 3,
        source_ids: ["id-0", "id-1", "id-2"],
      });
      expect(typeof pl.content).toBe("string");
      expect(typeof pl.created_at).toBe("string");
    });

    it(`[${copy}] H2: requires_user_confirmation reaches the stored payload and denies the boost`, async () => {
      const { prepared, body } = await chain(nodes, [
        { content: "a", polarity: "constraint", provenance_status: "user_confirmed", requires_user_confirmation: true },
        { content: "b", polarity: "directive", provenance_status: "user_confirmed" },
      ]);
      expect(prepared.requires_user_confirmation).toBe(true);
      const pl = body.points[0].payload;
      expect(pl).toMatchObject({ polarity: "constraint", polarity_source: "derived", provenance_status: "user_confirmed",
        requires_user_confirmation: true });
      if (tsPolarity) {
        const boostFn = tsPolarity.polarityBoost as (p: unknown) => { boost: number; reason: string };
        expect(boostFn(pl)).toEqual({ boost: 1, reason: "ineligible:requires_confirmation" });
      }
      const plain = await chain(nodes, [{ content: "a", polarity: "constraint", requires_user_confirmation: "true" }]);
      expect(has(plain.body.points[0].payload, "requires_user_confirmation")).toBe(false);
    });

    it(`[${copy}] no polarity, no tag: no polarity_source, no gov field, provenance still stamped`, async () => {
      const { prepared, body } = await chain(nodes, [{ content: "a" }, { content: "b", source: "cli" }, { content: "c" }]);
      expect(has(prepared, "polarity")).toBe(false);
      expect(has(prepared, "gov_approval_status")).toBe(false);
      const pl = body.points[0].payload;
      expect(has(pl, "polarity")).toBe(false);
      expect(has(pl, "polarity_source")).toBe(false);
      expect(has(pl, "gov_approval_status")).toBe(false);
      expect(pl.provenance_status).toBe("observed");
    });

    it(`[${copy}] a non-literal gov value is never forwarded`, async () => {
      const { body } = await chain(nodes, [
        { content: "a", gov_approval_status: "approved" },
        { content: "b", gov_approval_status: "Pending_Review" },
        { content: "c", gov_approval_status: true },
      ]);
      expect(has(body.points[0].payload, "gov_approval_status")).toBe(false);
    });

    it(`[${copy}] Store Summary jsonBody references the derived fields (static)`, () => {
      const body = nodeIn(nodes, "Store Summary").parameters.jsonBody as string;
      expect(body).toContain("...($json.polarity ? {polarity: $json.polarity, polarity_source: 'derived'} : {})");
      expect(body).toContain("provenance_status: $json.provenance_status");
      expect(body).toContain(
        "...($json.gov_approval_status === 'pending_review' ? {gov_approval_status: 'pending_review'} : {})",
      );
    });
  }

  it("Store Summary never forwards a gov value Prepare did not emit as the literal", () => {
    const body = nodeIn(compaction.activeVersion?.nodes, "Store Summary").parameters.jsonBody as string;
    const out = JSON.parse(
      evalExpression(body, {
        pointId: "p",
        embedding: [],
        summary: "s",
        project: "x",
        type: "t",
        originalIds: [],
        originalCount: 0,
        provenance_status: "generated",
        gov_approval_status: "approved",
      }) as string,
    ) as { points: Array<{ payload: Json }> };
    expect(has(out.points[0].payload, "gov_approval_status")).toBe(false);
  });
});

// ──────────────────────────────────────────────────────────────────────────
// 2. Spread-copy workflows (spec 5.1 n8n rows, REQ-POL-008, QA-15)
// ──────────────────────────────────────────────────────────────────────────

const POL_FIELDS = {
  polarity: "constraint",
  polarity_source: "ollama",
  gov_approval_status: "pending_review",
} as const;
const OLD = "2026-01-01T00:00:00.000Z";

function expectPolFields(payload: unknown, label: string) {
  const p = payload as Json;
  expect(p.polarity, label).toBe(POL_FIELDS.polarity);
  expect(p.polarity_source, label).toBe(POL_FIELDS.polarity_source);
  expect(p.gov_approval_status, label).toBe(POL_FIELDS.gov_approval_status);
}

/** Fake helpers.httpRequest for the monolith Code nodes; records every PUT body. */
function fakeHelpers(collections: Record<string, unknown[]>) {
  const puts: Array<{ url: string; points: Array<{ id: unknown; payload: Json }> }> = [];
  return {
    puts,
    helpers: {
      httpRequest: async (opts: Json) => {
        const url = String(opts.url);
        const body = typeof opts.body === "string" ? (JSON.parse(opts.body) as Json) : {};
        if (url.endsWith("/api/embed")) return { embeddings: [[0.1, 0.2]] };
        const m = /\/collections\/([^/]+)\/points(\/scroll)?$/.exec(url.split("?")[0]);
        if (m && m[2]) return { result: { points: collections[m[1]] ?? [] } };
        if (m && opts.method === "PUT") {
          puts.push({ url, points: body.points as Array<{ id: unknown; payload: Json }> });
          return { status: "ok" };
        }
        return { status: "ok" };
      },
    },
  };
}

/**
 * Nodes whose code cannot run in vm are listed here by name with a reason
 * (spec 5.1, QA-15). Every spread node currently runs in vm, so this is empty.
 */
const TEXT_ONLY_NODES: Array<{ workflow: string; node: string; reason: string }> = [];

describe("spread-copy workflows keep polarity, polarity_source and gov_approval_status (vm)", () => {
  it("no spread node is text-only", () => {
    expect(TEXT_ONLY_NODES).toEqual([]);
  });

  describe("memory-tier-transfer-daily-330am.json", () => {
    const wf = loadWorkflow("memory-tier-transfer-daily-330am.json");
    const av = wf.activeVersion?.nodes;

    it("Filter Promotable -> Build Long-Term Point (activeVersion)", async () => {
      const filtered = (await runCode(codeOf(nodeIn(av, "Filter Promotable")), {
        input: { result: { points: [{ id: "w1", payload: { content: "x", created_at: OLD, ...POL_FIELDS } }] } },
      })) as Array<{ json: Json }>;
      expect(filtered).toHaveLength(1);
      expectPolFields(filtered[0].json.payload, "Filter Promotable");
      // Build Long-Term Point reads the long-term copy's pin (round 4); none exists here.
      const { helpers } = fakeHelpers({ claude_memories: [] });
      const built = (await runCode(codeOf(nodeIn(av, "Build Long-Term Point")), {
        json: { embedding: [0.1] },
        nodes: { "Loop Promotable": filtered[0].json },
        helpers,
      })) as { json: { point: { payload: Json } } };
      expectPolFields(built.json.point.payload, "Build Long-Term Point");
      expect(built.json.point.payload.tier).toBe("long_term");
    });

    it("Tier Transfer monolith (nodes copy)", async () => {
      const { puts, helpers } = fakeHelpers({
        memories_warm: [{ id: "w1", payload: { content: "x", created_at: OLD, ...POL_FIELDS } }],
        memories_cold: [],
      });
      await runCode(codeOf(nodeIn(wf.nodes, "Tier Transfer")), { helpers });
      const stored = puts.filter((p) => p.url.includes("/claude_memories/"));
      expect(stored).toHaveLength(1);
      expectPolFields(stored[0].points[0].payload, "Tier Transfer");
    });

    it("static: the payload spread is present", () => {
      // The snapshot is spread through withRetirement (rollback: the retirement as it is at write time).
      expect(codeOf(nodeIn(av, "Build Long-Term Point"))).toContain("...withRetirement(mem.payload, retired)");
      expect(codeOf(nodeIn(wf.nodes, "Tier Transfer"))).toContain("...withRetirement(m.payload, retired)");
    });
  });

  describe("memory-hot-rehydration-weekly-sun-2am.json", () => {
    const wf = loadWorkflow("memory-hot-rehydration-weekly-sun-2am.json");
    const av = wf.activeVersion?.nodes;

    for (const [take, mark] of [
      ["Take Top N Warm", "Mark as Hot (Warm Source)"],
      ["Take Top N Cold", "Mark as Hot (Cold Source)"],
    ] as const) {
      it(`${take} -> ${mark}`, async () => {
        const taken = (await runCode(codeOf(nodeIn(av, take)), {
          input: { result: { points: [{ id: "p1", payload: { content: "x", access_count: 3, ...POL_FIELDS } }] } },
        })) as Array<{ json: Json }>;
        expectPolFields(taken[0].json.payload, take);
        const marked = (await runCode(codeOf(nodeIn(av, mark)), {
          input: { result: [{ id: "p1", vector: [0.1], payload: { content: "x", ...POL_FIELDS } }] },
        })) as Array<{ json: { upsertBody: { points: Array<{ payload: Json }> } } }>;
        const pl = marked[0].json.upsertBody.points[0].payload;
        expectPolFields(pl, mark);
        expect(pl.tier).toBe("hot");
        expect(codeOf(nodeIn(av, mark))).toContain("...p.payload");
      });
    }
  });

  describe("memory-hippocampal-consolidation-daily-3am.json", () => {
    const wf = loadWorkflow("memory-hippocampal-consolidation-daily-3am.json");
    const av = wf.activeVersion?.nodes;

    for (const [label, payload, tier] of [
      ["warm", { content: "x", created_at: OLD, access_count: 5, tier: "long_term", ...POL_FIELDS }, "warm"],
      ["cold", { content: "x", created_at: OLD, access_count: 0, tier: "long_term", ...POL_FIELDS }, "cold"],
    ] as const) {
      it(`Classify Memories -> Build Point (${label}, activeVersion)`, async () => {
        const classified = (await runCode(codeOf(nodeIn(av, "Classify Memories")), {
          input: { result: { points: [{ id: "h1", payload }] } },
          nodes: { "Extract Episodes": { episode_count: 0 } },
        })) as Array<{ json: Json }>;
        expect(classified[0].json.action).toBe(tier);
        expectPolFields(classified[0].json.payload, "Classify Memories");
        // Build Point reads the retirement fields of the source and target copies (rollback); none exist here.
        const built = (await runCode(codeOf(nodeIn(av, "Build Point")), {
          json: { embedding: [0.1] },
          nodes: { "Loop Candidates": classified[0].json },
          helpers: fakeHelpers({}).helpers,
        })) as { json: { point: { payload: Json } } };
        expectPolFields(built.json.point.payload, `Build Point ${label}`);
        expect(built.json.point.payload.tier).toBe(tier);
      });
    }

    it("Consolidation Cycle monolith (nodes copy): hot->warm and hot->cold", async () => {
      const { puts, helpers } = fakeHelpers({
        episodes: [],
        memories_hot: [
          { id: "h1", payload: { content: "x", created_at: OLD, recall_count: 2, ...POL_FIELDS } },
          { id: "h2", payload: { content: "y", created_at: OLD, recall_count: 0, ...POL_FIELDS } },
        ],
      });
      await runCode(codeOf(nodeIn(wf.nodes, "Consolidation Cycle")), { helpers });
      const warm = puts.filter((p) => p.url.includes("/memories_warm/"));
      const cold = puts.filter((p) => p.url.includes("/memories_cold/"));
      expect(warm).toHaveLength(1);
      expect(cold).toHaveLength(1);
      expectPolFields(warm[0].points[0].payload, "Consolidation Cycle warm");
      expectPolFields(cold[0].points[0].payload, "Consolidation Cycle cold");
    });

    it("static: the payload spread is present", () => {
      expect(codeOf(nodeIn(av, "Build Point"))).toContain("...withRetirement(mem.payload, retired)");
      expect(codeOf(nodeIn(wf.nodes, "Consolidation Cycle"))).toContain("...withRetirement(m.payload, retired)");
    });
  });
});
