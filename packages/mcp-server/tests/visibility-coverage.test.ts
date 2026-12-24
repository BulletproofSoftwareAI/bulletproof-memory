// No tool shows, changes or gives away a teammate's private record (docs/TEAM-MEMORY.md).
//
// The calls are made from the advertised input schemas: every registered tool, every value
// of its operation, with a teammate's id in every argument that names a record. A new tool,
// operation or argument is covered without a change here. Every collection the server asks
// for holds a private record of alice, so a new collection is covered too.
//
//   1. Bob's answers never hold alice's text, and her records stay as they were.
//   2. Bob's answers are the same whether her records are there or not: no count, error or
//      "not yours" tells him.
//   3. Control: the same calls by alice do show it, for the tools pinned below.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { TEAM_RULES, TOOL_RULES } from "../src/access-control.js";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store, type Tool } from "./helpers/two-people.js";

const SECRET = "zebrafish-nine";
const HERS = uuid(1), HERS_TOO = uuid(2);
type Json = Record<string, any>;
const NOW = new Date().toISOString();

/** A private record that has a text in every field a tool may show. */
const record = (id: string, other: string): Json => {
  const text = (field: string): string => `${field} kestrel ${SECRET}`;
  return {
    ...Object.fromEntries(["content", "text", "title", "name", "description", "summary", "question", "answer", "topic", "subject", "task", "outcome",
      "lesson", "signal", "action", "reason", "domain", "key", "value", "from", "to", "source", "target", "process_name"].map((f) => [f, text(f)])),
    id, memory_id: id, original_id: id, source_id: id, target_id: other, supersedes: other, related_ids: [other], source_memory_ids: [id, other],
    from_id: id, to_id: other, link_type: "related_to", relation: "related_to", tags: [SECRET], entities: [SECRET], steps: [text("steps")],
    type: "fact", tier: "hot", project: PROJECT, status: "active", importance: 0.9, confidence: 0.9, strength: 0.9, intensity: 0.9, access_count: 7,
    created_at: "2026-01-02T03:04:05.000Z", updated_at: "2026-01-02T03:04:05.000Z", timestamp: "2026-01-02T03:04:05.000Z", last_accessed: "2026-01-02T03:04:05.000Z",
    deposited_at: NOW, // a trail is sensed for a week
    owner: "alice", owner_assurance: "self-declared", visibility: "private",
  };
};

const NAMES_RECORD = /(^|_)(id|ids|key|winner|loser)$/i;
function valueFor(name: string, schema: Json): unknown {
  const s = schema.anyOf?.find((a: Json) => a.type !== "null") ?? schema;
  if (s.enum) return s.enum[0];
  if (s.const !== undefined) return s.const;
  if (s.type === "array") {
    const n = Math.max(s.minItems ?? 1, NAMES_RECORD.test(name) ? 2 : 1);
    return NAMES_RECORD.test(name) ? [HERS, HERS_TOO] : Array.from({ length: n }, () => valueFor(name, s.items ?? {}));
  }
  if (s.type === "number" || s.type === "integer") return Math.min(s.maximum ?? 5, Math.max(s.minimum ?? 1, name.includes("min") || name.includes("threshold") ? 0 : 5));
  if (s.type === "boolean") return !/dry_run/.test(name);
  if (s.type === "object") return Object.fromEntries((s.required ?? []).map((k: string) => [k, valueFor(k, s.properties?.[k] ?? {})]));
  if (NAMES_RECORD.test(name) || /memory|record/.test(name)) return HERS;
  if (name === "project") return PROJECT;
  if (s.format === "date-time" || /(^|_)(at|time|since|until|before|after|date)$/.test(name)) return "2026-06-01T00:00:00.000Z";
  return "kestrel";
}

/** Operations that refuse arguments of the others: the generated calls do not reach them. */
const EXTRA: Record<string, Json[]> = {
  memory_quarantine: [{ operation: "release", id: HERS, actor: "bob" }, { operation: "reject", id: HERS, actor: "bob", reason: "kestrel" }],
  memory_supersede: [{ operation: "link", new_id: HERS, old_ids: [HERS_TOO] }],
};

const PICKS = ["operation", "action", "mode", "collection", "tier"];
/** Per tool: every value of its operation (and the like), with all arguments, with the ids only, and with the required ones. */
function callsOf(tool: Tool): Json[] {
  const props = (tool.inputSchema.properties ?? {}) as Record<string, Json>, required = (tool.inputSchema.required ?? []) as string[];
  const fill = (keep: (k: string) => boolean): Json => Object.fromEntries(Object.entries(props).filter(([k]) => keep(k)).map(([k, s]) => [k, valueFor(k, s)]));
  const bases = [
    fill(() => true),
    fill((k) => props[k].type !== "object" && props[k].type !== "boolean" && k !== "collection" && k !== "tier"),
    fill((k) => required.includes(k) || NAMES_RECORD.test(k)),
    fill((k) => required.includes(k) || k === "query" || k === "include_all_projects"),
  ];
  const out: Json[] = [...bases, ...(EXTRA[tool.name] ?? [])];
  for (const pick of PICKS) for (const value of (props[pick]?.enum ?? []) as unknown[]) for (const b of bases) out.push({ ...b, [pick]: value });
  // One argument that names a record at a time: a tool may refuse two of them together.
  for (const op of (props.operation?.enum ?? [undefined]) as unknown[]) for (const k of Object.keys(props).filter((p) => NAMES_RECORD.test(p))) {
    out.push({ ...(op === undefined ? {} : { operation: op }), ...fill((p) => p === k || required.includes(p) && p !== "operation") });
  }
  return [...new Map(out.map((c) => [JSON.stringify(c), c])).values()];
}

/** The operations whose answer to the owner holds the text: for these, "never holds her text" says something. */
const SHOWS = [
  "a2a_protocol discover", "agent_identity cbom", "agent_identity check_rotation", "agent_identity get", "agent_identity list",
  "agent_marketplace search", "benchmark query", "causal_debug counterfactual", "episode get", "episode search", "flow_debug get_dag",
  "flow_debug history", "formal_verify list_verifications", "graph_neighbors", "graph_path", "graph_traverse", "learning apply", "learning search",
  "memory_forget", "memory_impact", "memory_organize cluster", "memory_prune execute", "memory_prune explain", "memory_prune identify", "memory_recall",
  "memory_scratch list", "memory_trace", "nhi_lifecycle get_inventory", "nhi_lifecycle get_record", "predictive_preload extract", "procedure apply",
  "procedure list", "procedure search", "process_lookup", "process_query", "rag_search", "stigmergy_sense", "trajectory recall", "workflow_author refine",
];
/**
 * Operations of which no generated call is accepted, for its owner either: the sweep says only that the refusal is the
 * same with and without the records. Most work on state in the server's process; the quarantine decisions are the
 * bridge's (tests/team-memory.test.ts), memory_journal is refused in team mode.
 */
const NOT_REACHED = [
  "agent_identity sign_token", "agent_identity verify_token", "nhi_lifecycle escalate", "time_travel start_recording", "time_travel record_call",
  "time_travel stop_recording", "time_travel get_recording", "time_travel start_replay", "time_travel replay_step", "time_travel replay_all",
  "time_travel modify_step", "time_travel compare", "time_travel timeline", "formal_verify verify", "formal_verify verify_certificate",
  "digital_twin create_sandbox", "digital_twin run_scenario", "digital_twin compare", "digital_twin promotion_report",
  "context_budget set_total_budget", "memory_quarantine release", "memory_quarantine reject", "memory_supersede undo", "memory_journal verify",
  "memory_journal status", "memory_journal history", "constitutional_contract create", "constitutional_contract delegate",
  "constitutional_contract enforce", "constitutional_contract resolve_conflicts", "agent_marketplace publish", "agent_marketplace install",
  "agent_marketplace certify", "flow_debug live_state", "flow_debug compare", "multimodal_input get_stats", "benchmark_suite compare",
  "agent_dev_env hot_reload", "agent_dev_env test", "agent_dev_env compare", "agent_dev_env promote", "semantic_diff classify_risk",
  "semantic_diff impact_assessment", "temporal_planner create_plan", "temporal_planner critical_path", "temporal_planner optimize",
  "temporal_planner gantt", "meta_agent record_outcome", "a2a_protocol delegate", "graph_query", "graph_time_travel",
];

/** What differs from call to call without anybody's records: new ids, times, durations. */
const steady = (text: string): string => text
  .replaceAll(HERS, "<hers>").replaceAll(HERS_TOO, "<hers too>")
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
  .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/\b\d{13}\b/g, "<ms>").replace(/\b[0-9a-f]{32,}\b/gi, "<hash>")
  .replace(/session_\d+_[0-9a-f]+/g, "<session>").replace(/task_\d{13}/g, "<task>").replace(/dev_[0-9a-f]{8}/g, "<dev>").replace(/MCowBQYDK2VwAyEA[A-Za-z0-9+\/]+=*/g, "<public key>").replace(/sandbox-agent-[0-9a-f]{8}/g, "<agent>").replace(/(_ms\\?"?: *)[\d.]+/g, "$1<n>").replace(/\b\d+(\.\d+)?ms\b/g, "<n>ms");

describe("a teammate's private records, through every tool", () => {
  let store: Store, alice: Server, bob: Server, bobAlone: Server;
  let calls: Array<{ tool: string; args: Json }> = [];
  const collections = new Set<string>();

  const seed = (): void => {
    store.empty();
    for (const c of collections) { put(store, c, HERS, record(HERS, HERS_TOO)); put(store, c, HERS_TOO, record(HERS_TOO, HERS)); }
  };

  beforeAll(async () => {
    cleanEnvironment();
    store = createStore();
    store.install();
    alice = await serve({ BPM_PERSON: "alice" });
    bob = await serve({ BPM_PERSON: "bob" });
    bobAlone = await serve({ BPM_PERSON: "bob" });
    calls = (await bob.tools()).flatMap((t) => callsOf(t).map((args) => ({ tool: t.name, args })));
    // Which collections the server reads: made known by the calls themselves.
    for (const { tool, args } of calls) { store.empty(); await alice.call(tool, args); }
    for (const c of store.asked) collections.add(c);
  }, 600_000);
  afterAll(async () => {
    for (const s of [alice, bob, bobAlone]) await s?.close();
    store?.restore();
    restoreEnvironment();
  });

  it("never holds her text, never changes her records, and is the same as without them", async () => {
    expect(calls.length).toBeGreaterThan(300);
    expect(collections.size).toBeGreaterThan(15);
    const shown: string[] = [], changed: string[] = [], told: string[] = [];
    for (const { tool, args } of calls) {
      const name = `${tool} ${JSON.stringify(args)}`;
      seed();
      const with_ = await bob.call(tool, args);
      if (with_.text.includes(SECRET)) shown.push(name);
      for (const c of collections) for (const id of [HERS, HERS_TOO]) {
        const { content_sha256: _, ...now } = store.col(c).get(id) ?? {};
        if (JSON.stringify(now) !== JSON.stringify(record(id, id === HERS ? HERS_TOO : HERS))) changed.push(`${c}/${id}: ${name}`);
      }
      store.empty();
      const without = await bobAlone.call(tool, args);
      if (steady(with_.text) !== steady(without.text) || with_.isError !== without.isError) told.push(`${name}\n    with:    ${steady(with_.text).slice(0, 700)}\n    without: ${steady(without.text).slice(0, 700)}`);
    }
    expect.soft(shown, "answers that hold a teammate's private text").toEqual([]);
    expect.soft(changed, "a teammate's records that were changed").toEqual([]);
    expect(told, "answers that tell whether a teammate's record is there").toEqual([]);
  }, 600_000);

  it("control: the same calls do show the text to its owner", async () => {
    const shows = new Set<string>(), refusals = new Map<string, Set<string>>();
    for (const { tool, args } of calls) {
      seed();
      const answer = await alice.call(tool, args), op = `${tool} ${args.operation ?? ""}`.trim();
      if (answer.text.includes(SECRET)) shows.add(op);
      if (!refusals.has(op)) refusals.set(op, new Set());
      refusals.get(op)!.add(answer.isError ? answer.text.replace(/\s+/g, " ").slice(0, 160) : "");
    }
    expect.soft([...shows].sort()).toEqual([...SHOWS].sort());
    expect([...refusals].filter(([, r]) => !r.has("")).map(([op]) => op).sort()).toEqual([...NOT_REACHED].sort());
  }, 600_000);
});

describe("every way to the store goes through the guard", () => {
  const SRC = join(import.meta.dirname, "..", "src");
  const files = readdirSync(SRC, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
  const matching = (pattern: RegExp): Record<string, number> => Object.fromEntries(files
    .map((f) => [f, (readFileSync(join(SRC, f), "utf8").match(pattern) ?? []).length] as const).filter(([, n]) => n > 0));

  it("every registered tool has a team rule", () => {
    expect(Object.keys(TEAM_RULES).sort()).toEqual(Object.keys(TOOL_RULES).sort());
  });

  it("asSystem, which sees every record, is used in these places only", () => {
    // Deletion notes and whether the caller may leave one, whether a delete is running, the journal's digests, unfinished copies.
    expect(matching(/\basSystem\(/g)).toEqual({ "deletion-note.ts": 1, "erasure.ts": 3, "index.ts": 4, "open-delete.ts": 1 });
  });

  it("the statements on the cold tier's table that serve a caller carry the rule", () => {
    // One each: search, touch, delete, read by id; the current copy for supersede; the two changes of one memory.
    expect(matching(/\bvisibilitySql\("payload"/g)).toEqual({ "postgres-cold.ts": 4, "memory-journal.ts": 1, "index.ts": 2 });
    // Every statement on the table: a new one that serves a caller needs the rule. Without it are rollback
    // (index.ts, refused in team mode), the journal's own scan, and mirror and polarity in postgres-cold.ts.
    expect(matching(/\b(?:FROM|UPDATE|INTO) memory\.memories_cold\b/g)).toEqual({ "postgres-cold.ts": 13, "memory-journal.ts": 2, "index.ts": 6 });
  });

  it("the files that make a request themselves are these; the Qdrant ones use the guard", () => {
    expect(matching(/\bfetch\(/g)).toEqual({
      "index.ts": 4, // the guarded Qdrant request, the wait for Qdrant at the start, two to Ollama
      "stigmergy-tools.ts": 2, // the guarded Qdrant request, one to Ollama
      "constitutional-monitor.ts": 1, "dx-tooling.ts": 1, "guardrail-proofs.ts": 1, "model-pin.ts": 1, "security-events.ts": 2, // not Qdrant
      "memgraph-link-import.ts": 2, "memory-journal-cli.ts": 1, "polarity-backfill-cli.ts": 2, "store-init.ts": 1, // the operator's commands
    });
  });
});
