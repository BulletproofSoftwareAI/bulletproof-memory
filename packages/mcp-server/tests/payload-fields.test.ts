// Every field with text that src/ stores is listed here with what a delete does about it. A new one is red until it is.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ERASURE_COLLECTIONS, NOTE_FIELDS } from "../src/erasure.js";
import { payloadFields } from "./helpers/payload-fields.js";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const FOUND = payloadFields();
const [AUDIT, REST] = [FOUND.fields.filter((f) => f.startsWith("audit:")), FOUND.fields.filter((f) => !f.startsWith("audit:"))];
const words = (s: string) => s.split(/\s+/).filter(Boolean);

/** Taken out by a delete when it quotes the deleted memory, or kept without its text. */
const STRIPPED = [...NOTE_FIELDS, "verification_history", "previously", "error_patterns", "memories_in_context", "memories_available_not_recalled", "divergence_assessment", "counterfactual_outcome"];
/** The memory's own words and those built from its sources. They go with the memory, or with the source they came from (tests/derived-texts.test.ts). What another memory says in its own words stays, also a quote: docs/MCP-TOOLS.md. */
const OWN = words("content key task task_description name notes steps triggers domain error_type tags source verification_test execution_trace key_decisions outcome task_type agent type");
/** Fixed words, numbers, ids, dates, a name of a project, a collection or a caller: never the text of a memory. */
const NEVER = words(`[SOURCE_LINEAGE] [SECTION_DIGESTS] [COPIED_BY] [UNFINISHED] [WORKFLOW_SOURCES] project provenance provenance_status sensitivity can_use_as_evidence can_use_as_instruction decay_halflife_days polarity
  polarity_source polarity_backfill_run requires_user_confirmation sector temporal_class unverified last_used times_used last_recalled times_recalled original_collection pinned restored_by retired_by
  retired_by_rollback federation_scope jurisdiction jurisdiction_retention_policy superseded_by sync_target tier requested_provenance_status release_screen released_by released_via promoted_from transferred_from report conflict_status conflict_confidence`);
/** Records of the tools themselves, outside the collections a delete covers (docs/MCP-TOOLS.md, "What a delete does not erase"). */
const OUTSIDE = /^((ADVANCED|DX|FRONTIER|MULTI_AGENT|INHERITANCE|RED_TEAM)_COLLECTIONS\.\w+|[A-Z_]*COLLECTION|COLLECTIONS\.BENCHMARKS|OPEN_DELETES|EARLIER_WORDINGS)$/;
const OUTSIDE_FIELDS: Record<string, string> = {
  "ADVANCED_COLLECTIONS.A2A_AGENTS": "authentication",
  "ADVANCED_COLLECTIONS.COMPLIANCE_DASHBOARD": "framework_scores gaps trends",
  "ADVANCED_COLLECTIONS.FEDERATION_REGISTRY": "endpoint instance_name jurisdiction public_key",
  "ADVANCED_COLLECTIONS.PHEROMONE_TRAILS": "context_tags task_type tool_chain",
  "ADVANCED_COLLECTIONS.PREDICTIVE_PATTERNS": "likely_needed_memories memory_queries strength trigger_context trigger_keywords",
  "ADVANCED_COLLECTIONS.SELF_ASSESSMENTS": "confidence_level error_patterns task_description task_type",
  "ADVANCED_COLLECTIONS.SOVEREIGNTY_ZONES": "collection jurisdiction retention_policy",
  "ADVANCED_COLLECTIONS.WORLD_MODEL": "dependencies endpoint error_patterns rate_limits response_schema service_name state_effects",
  "COLLECTION": "c_bom_entry content deprecated_keys description name parameters permissions public_key response revoke_reason sequence_number strength tags tool_name trace_type",
  "COLLECTIONS.BENCHMARKS": "agent metadata success task_type tokens_used",
  "DX_COLLECTIONS.BENCHMARK_RUNS": "dimensions suite_name test_cases",
  "DX_COLLECTIONS.CAUSAL_ANALYSIS": "decision_point memories_available_not_recalled memories_in_context",
  "DX_COLLECTIONS.COMPILED_WORKFLOWS": "source_nl steps success_criteria triggers",
  "DX_COLLECTIONS.DISCOVERED_SKILLS": "expected_outcome name steps trigger",
  "DX_COLLECTIONS.MARKETPLACE": "author capability_declaration dependencies description name signature version",
  "DX_COLLECTIONS.MULTIMODAL_ARTIFACTS": "annotations extracted_text metadata source_path",
  "DX_COLLECTIONS.SWARM_RUNS": "aggregated_output consensus_result profile",
  "DX_COLLECTIONS.WORKFLOW_FLOWS": "name status",
  "FRONTIER_COLLECTIONS.DEV_ENVIRONMENTS": "config dev_collection_prefix name working_memory_collection",
  "FRONTIER_COLLECTIONS.SEMANTIC_DIFFS": "after_version before_version overall_risk",
  "FRONTIER_COLLECTIONS.TEMPORAL_PLANS": "end_time",
  "FRONTIER_COLLECTIONS.WORKFLOW_OPTIMIZATIONS": "optimized_outcome original_outcome",
  "INHERITANCE_COLLECTIONS.CONSTITUTIONAL_CONTRACTS": "constraints expiry inheritance_mode",
  "MULTI_AGENT_COLLECTIONS.BFT_CONSENSUS": "is_critical reasoning verdict weight",
  "MULTI_AGENT_COLLECTIONS.COST_ROUTING": "complexity input_tokens model_tier outcome output_tokens task_type total_tokens",
  "MULTI_AGENT_COLLECTIONS.TASK_SPECIALIZATION": "task_type",
  "NHI_COLLECTION": "base_permissions escalated_permissions escalation_reason name permission_usage permissions state termination_reason",
  "NHI_TRANSITIONS_COLLECTION": "approved_by from_state metadata reason to_state",
  "EARLIER_WORDINGS": "details",
  "NOTE_COLLECTION": "details",
  "OPEN_DELETES": "collection related texts whole_parts",
  "RED_TEAM_COLLECTIONS.RED_TEAM_CAMPAIGNS": "categories_tested depth findings summary",
  "SANDBOX_COLLECTION": "agent_name passed scenario_name",
  "TOKEN_COLLECTION": "algorithm permissions scope signed_payload",
  "VERIFICATION_COLLECTION": "bounded spec_name states_explored verified",
};
/** Links hold ids, a kind and a caller's evidence for it; docs/MCP-TOOLS.md names `memory_links`. */
const LINKS = words("confidence edge_type evidence relationship strength");
/** Payloads whose fields the source does not show: a stored one that is moved or changed as it is, or one put together in another function. */
const FOLLOWED = `
advanced-memory.ts "working_memory": memPoint.payload
advanced-memory.ts "working_memory": r.payload
advanced-memory.ts ADVANCED_COLLECTIONS.A2A_TASKS: record
advanced-memory.ts ADVANCED_COLLECTIONS.WORLD_MODEL: observation
advanced-memory.ts audit:cascading_delete: more.fields
advanced-memory.ts c: p
advanced-memory.ts collection: mem.payload
constitutional-monitor.ts ASSESSMENT_COLLECTION: assessment
dx-tooling.ts DX_COLLECTIONS.COMPILED_WORKFLOWS: (results[0] as { payload: CompiledWorkflow }).payload
earlier-wordings.ts EARLIER_WORDINGS: wording
erasure.ts Q: Identifier
erasure.ts c.name: Identifier
erasure.ts c.name: plan.payload
erasure.ts c: next
erasure.ts collection: CallExpression
erasure.ts collection: Identifier
erasure.ts collection: TemplateLiteral
frontier-capabilities.ts "claude_memories": warm.payload
frontier-capabilities.ts "memories_warm": hot.payload
frontier-capabilities.ts toCollection: point.payload
index.ts COLLECTIONS.AUDIT_LOG: entry
index.ts COLLECTIONS.EPISODES: structuredClone(point.payload || {})
index.ts COLLECTIONS.HOT: point.payload
index.ts COLLECTIONS.LINKS: SIMILARITY_LINK_MARKER
index.ts COLLECTIONS.LINKS: payload
index.ts COLLECTIONS.LONG_TERM: Identifier
index.ts COLLECTIONS.PROCEDURES: structuredClone(point.payload)
index.ts COLLECTIONS.QUARANTINE: payload
index.ts COLLECTIONS.WARM: Identifier
index.ts Q: CallExpression
index.ts audit:action: details
index.ts audit:action: note
index.ts audit:dashboard_edit: details
index.ts c.collection: fields
index.ts c: fields
index.ts c: p
index.ts c: payload
index.ts collection: Identifier
index.ts collection: Object.fromEntries(Object.entries(payload).filter(([k, v]) => JSON.str
index.ts collection: applyWriteGuard(collection, payload).payload
index.ts collection: fields
index.ts collection: next
index.ts collection: payload
index.ts destCollection: Identifier
memory-enhancements.ts ENHANCEMENT_COLLECTIONS.COLD: original.payload
memory-enhancements.ts collection: payload
memory-share.ts rec.collection: fields
multi-agent-coordination.ts MULTI_AGENT_COLLECTIONS.TASK_SPECIALIZATION: this.matrix.get(key)
person-change.ts LONG_TERM: Object.fromEntries(Object.entries(change.fields).filter(([k, v]) => JS
person-change.ts where: fields
polarity-backfill-cli.ts audit:action: details
polarity-propagate.ts c: value
quarantine.ts target: screened.payload
stigmergy-tools.ts COLLECTION: u.payload
stored-text.ts collection: payload
stored-text.ts copy.collection: at(from)
stored-text.ts to.collection: Identifier
stored-text.ts to.collection: Object.fromEntries(HIDING_MARKS.filter((k) => isHidden(copy, k)).map((
stored-text.ts to.collection: Object.fromEntries(["expires_at", "retention_expires"].filter((k) => (
stored-text.ts to.collection: Object.fromEntries(marks.map((k) => [k, now[k]]))
stored-text.ts to.collection: at(to)
stored-text.ts to.collection: payload
stored-text.ts to.collection: previewsOf(copy, now)
time-travel-debug.ts COLLECTION: this.activeRecordings.get(recordingId)
workflow-groups.ts w.to: Identifier
workflow-groups.ts w.to: earlier.payload
workflow-routes.ts kind.to: kind.fields
workflow-routes.ts move.to: move.fields(new Date(), reason)
workflow-routes.ts move.to: own
`.trim().split("\n");

describe("the fields that hold text", () => {
  it("each has an entry that says what a delete does about it, and no entry is left over", () => {
    const seen = new Set<string>(), unnamed: string[] = [], outside: Record<string, string[]> = {};
    for (const f of REST) {
      const at = f.lastIndexOf(" "), where = f.slice(0, at), key = f.slice(at + 1);
      if (OUTSIDE.test(where)) { (outside[where] ??= []).push(key); continue; }
      if (/^(COLLECTIONS\.LINKS|"memory_links")$/.test(where) ? !LINKS.includes(key) : ![...STRIPPED, ...OWN, ...NEVER].includes(key)) unnamed.push(f);
      seen.add(key);
    }
    expect(unnamed).toEqual([]);
    expect([...OWN, ...NEVER].filter((k) => !seen.has(k))).toEqual([]);
    expect(Object.fromEntries(Object.entries(outside).map(([w, k]) => [w, k.join(" ")]))).toEqual(OUTSIDE_FIELDS);
    expect([STRIPPED, OWN, NEVER].flat().filter((k, i, all) => all.indexOf(k) !== i), "in one list only").toEqual([]);
  });
  it("what the source does not show is named", () => {
    expect(FOUND.unresolved).toEqual(FOLLOWED);
  });
});

describe("what a delete does about them", () => {
  const A = "00000000-0000-4000-8000-000000000901", TEXT = "the vault code of the north door is blue", T = "2026-01-01T00:00:00.000Z";
  let q: QdrantStub;
  beforeEach(() => {
    vi.stubEnv("QDRANT_URL", QDRANT_URL); vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
    vi.spyOn(console, "error").mockImplementation(() => {});
    q = createQdrantStub(); q.install();
    q.col("claude_memories").set(A, { content: TEXT, type: "fact", created_at: T });
  });
  afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const forget = async () => { const r = await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true }); expect(r.json?.success, r.text).toBe(true); };
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  it("a note field loses the quote in every memory collection", async () => {
    for (const [i, c] of Object.values(ERASURE_COLLECTIONS).entries()) q.col(c).set(id(700 + i), { content: "another", created_at: T, ...Object.fromEntries(NOTE_FIELDS.map((k) => [k, `because ${TEXT}`])) });
    await forget();
    for (const [i, c] of Object.values(ERASURE_COLLECTIONS).entries()) expect(JSON.stringify(q.col(c).get(id(700 + i))), c).not.toContain(TEXT);
  });
  it("an audit entry loses it in every field but those with a fixed word", async () => {
    const keys = [...new Set(AUDIT.map((f) => f.slice(f.lastIndexOf(" ") + 1)))];
    for (const [i, k] of keys.entries()) q.col("audit_log").set(id(100_000 + i), { action: "x", timestamp: T, details: { [k]: `about ${TEXT}` } });
    await forget();
    const kept = keys.filter((k, i) => JSON.stringify(q.col("audit_log").get(id(100_000 + i))).includes(TEXT));
    expect(kept.sort()).toEqual(words("action cold_collection collection jurisdiction original_collection outcome polarity project provenance_status retention_policy sensitivity tier_collection"));
  });
});
