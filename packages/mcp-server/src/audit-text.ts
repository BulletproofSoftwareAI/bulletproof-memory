// What the audit log keeps of a text: a fingerprint, never the words.
//
// An audit entry says who did what to which memory. Ids, times, counts, digests and the program's own labels stay as
// they are; so does a reason that a person typed for a decision (TYPED_REASONS). Every other string becomes
// `hmac-sha256:<64 hex digits>`, made with the key BPM_AUDIT_KEY (or BPM_AUDIT_KEY_FILE): with the key two entries about the
// same text can be matched, and without it nobody can try out texts against the log. Without a configured key the
// process makes its own at the start: then the fingerprints match only inside that run.
//
// The dashboard does the same in Python (packages/dashboard/app/audit_text.py).
import { createHmac, randomBytes } from "node:crypto";
import { PERSON_ID } from "./access-control.js";
import { configValue } from "./secret-env.js";
import { IS_DIGEST, isErasedTextMetaKey } from "./erasure.js";

const ownKey = randomBytes(32);
const auditKey = (): string | Buffer => (configValue("BPM_AUDIT_KEY") ?? "").trim() || ownKey;
/** Whether fingerprints can be compared with those of another run, or of the dashboard. */
export const auditKeyConfigured = (): boolean => typeof auditKey() === "string";

export const fingerprint = (text: string): string =>
  IS_DIGEST.test(text) ? text : `hmac-sha256:${createHmac("sha256", auditKey()).update(text).digest("hex")}`;

/** The fingerprint of a string, or of the JSON of any other value. */
export const valueFingerprint = (v: unknown): string => fingerprint(typeof v === "string" ? v : JSON.stringify(v ?? null));

/**
 * The key put over a plain `sha256:<hex>` whose text is not there any more (audit-clean.ts). Two of them about the same
 * text still match each other; they do not match a fingerprint made from the text.
 */
export const fingerprintOfDigest = (digest: string): string => `hmac-sha256:${createHmac("sha256", auditKey()).update(digest).digest("hex")}`;

/** The fingerprint of a memory's content for the entry of a delete or a quarantine decision; null when it has none. */
export const textFingerprint = (content: unknown): string | null => (typeof content === "string" ? fingerprint(content) : null);

// Audit vocabulary that stays readable, beside the erasure metadata keys: the program's own fixed labels, and names of
// agents, tools and workflows. A value stays only while it has the form of a label (VOCABULARY_VALUE).
const AUDIT_VOCABULARY_KEYS = new Set([
  "action", "classifier", "classifier_used", "assigned_level", "guard_outcome", "guard_rules", "guard_redacted",
  "outcome", "rules", "redacted", "mode", "via", "fallback_reason",
  "actor", "principal", "target", "strategy", "project_filter", "direction", "category", "severity", "template", "verdict",
  "result", "move", "kind", "workflow", "version", "reason_code", "failure_code", "violated_rules",
  "from_tier", "to_tier", "task_type", "source_agent", "target_agent", "approved_by", "permissions", "algorithm",
  "from_stage", "to_stage", "risk_level", "risk_flag", "health", "modality", "gate", "jurisdiction", "retention_policy",
  "requested_provenance_status", "source", "created_after", "created_before", "incomplete",
  "confidence_basis", "edge_types_found", "change_types", "release_screen", "held_entry", "model_tier", "priority", "scope", "state", "previous_state",
  "by", "owner", "assurance", "visibility", "phase", "tool", "step", "framework", "control_id", "overall_risk", "metric", "collections", "latest_run", "previous_run",
]);
/** Lists that a writer joins with commas: `memory:read,memory:write`. */
const LABEL_LIST_KEYS = new Set(["operations", "collections_searched", "degraded", "removed_from", "quarantined_from", "broker_decisions", "collection"]);
// A kept value must also look like a label, id, time or digest, never prose: a
// caller cannot smuggle text in by choosing a metadata-shaped key.
/** A name a caller chose, for a record without text: kept while it has the form of a label. */
export const labelOrFingerprint = (name: string): string => (name === "" || VOCABULARY_VALUE.test(name) ? name : fingerprint(name));
const VOCABULARY_VALUE = /^[A-Za-z0-9][A-Za-z0-9_.:+\-]{0,127}$/;
/** The bridge's own entries name the workflow that asked, and a workflow's name has spaces. */
const WORKFLOW_ACTIONS = new Set([
  "workflow_move", "workflow_derive", "workflow_groups", "workflow_read", "workflow_write", "workflow_tool",
  "WORKFLOW_RUN_FAILED", "RED_TEAM_SCAN", "COMPLIANCE_DASHBOARD", "FORMAL_VERIFY_LIST",
]);
/** "EU AI Act": the server's own names of the frameworks it reports on. */
const FRAMEWORK_NAME = /^(?=.{1,40}$)[A-Za-z0-9][A-Za-z0-9.:+\-]*(?: [A-Za-z0-9.:+\-]+){0,3}$/;
/** The name of the workflows themselves (visibility.ts WORKFLOWS_OWNER). */
const WORKFLOWS = /^_workflows$/;
const PLAIN_DIGEST = /^[0-9a-f]{64}$/;
const WORKFLOW_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.:+()\-]{0,127}$/;

/** Every free-text string at any depth becomes a fingerprint; metadata keys keep short label-shaped values. */
export function contentFree(value: unknown, key: string | null = null, depth = 0): unknown {
  if (depth > 16) return null;
  if (typeof value === "string") {
    if (value === "") return value;
    if (key?.endsWith("content_sha256") && PLAIN_DIGEST.test(value)) return fingerprintOfDigest(`sha256:${value}`);
    if (key !== null && (isErasedTextMetaKey(key) || AUDIT_VOCABULARY_KEYS.has(key)) && VOCABULARY_VALUE.test(value)) return value;
    if (key !== null && LABEL_LIST_KEYS.has(key) && value.split(",").every((v) => VOCABULARY_VALUE.test(v))) return value;
    return fingerprint(value);
  }
  if (Array.isArray(value)) return value.map((v) => contentFree(v, key, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    // In a change ({ type: { from, to } }) the name of the changed field says what from and to are.
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = contentFree(v, k === "from" || k === "to" ? key : k, depth + 1);
    return out;
  }
  return value;
}

/** The actions whose `reason` a person typed for a decision. It stays readable. A reason elsewhere may be made from a memory. */
const TYPED_REASONS = new Set([
  "rollback_retire_started", "rollback_retire", "quarantine_reject",
  "AGENT_IDENTITY_REVOKED", "NHI_ESCALATED", "NHI_DEESCALATED", "NHI_REACTIVATED", "NHI_TERMINATED",
]);
/** What the program itself writes under a free-text key, word for word. */
const FIXED_TEXTS = new Set([
  "manual deletion", "search-confirmed deletion", "GDPR right to erasure", "Sovereignty zone deletion",
  // Why a delete changed or removed a summary (erasure.ts).
  "erased memory's section removed", "a rewritten summary's section updated", "nothing left once the erased memory's section is removed",
  "derived content that cannot be split (not a sectioned summary)", "summary text cannot be split into one section per source",
  "summary text splits more than one way, so it cannot be split safely",
]);

/** Who did it: a name, a mail address or an account id of at most five words. */
const PERSON_KEYS = ["actor", "principal", "approved_by", "by"];
const PERSON_NAME = /^(?=.{1,128}$)[\p{L}\p{N}][\p{L}\p{N}_.:+\-@\/|'()]*(?: [\p{L}\p{N}(][\p{L}\p{N}_.:+\-@\/|'()]*){0,4}$/u;
/** What a request asked for: the path of the bridge, and the change or the kind of record. */
const ROUTE = /^\/[a-z/_-]{1,60}(?: [a-z_]{1,40})?$/;
/** The labels of an action that `contentFree` does not know by their key alone. */
function labelsOf(action: unknown, given: Record<string, unknown>): Record<string, unknown> {
  const only = (keys: string[], form: RegExp, from = given) => Object.fromEntries(keys.flatMap((k) => (typeof from[k] === "string" && form.test(from[k] as string) ? [[k, from[k]]] : [])));
  const group = given.group as Record<string, unknown> | null | undefined;
  if (action === "access") return { ...only(["target"], ROUTE), ...only(["principal"], WORKFLOWS) };
  if (action === "visibility_change") return only(["from", "to"], /^(?:private|project)$/);
  if (action === "ownership_handover") return only(["from", "to"], PERSON_ID);
  if (typeof action !== "string" || !WORKFLOW_ACTIONS.has(action)) return {};
  return {
    ...only(["workflow", "step"], WORKFLOW_NAME), ...only(["principal"], WORKFLOWS),
    ...(group && typeof group === "object" && !Array.isArray(group) ? { group: { ...contentFree(group) as object, ...only(["owner"], PERSON_ID, group) } } : {}),
    ...(action === "COMPLIANCE_DASHBOARD" && Array.isArray(given.gaps) ? { gaps: given.gaps.map((g) => (g && typeof g === "object" ? { ...contentFree(g) as object, ...only(["framework"], FRAMEWORK_NAME, g) } : contentFree(g))) } : {}),
  };
}
/** The actions whose `reason` the server words itself when it refuses something. Only the project in it was sent by the caller. */
const REFUSALS = new Set(["access", "policy_reject"]);
const refusal = (reason: string): string => reason.replace(/(may not act in project )("(?:[^"\\]|\\.)*")/, (all, lead: string, name: string) =>
  (VOCABULARY_VALUE.test(name.slice(1, -1)) ? all : lead + fingerprint(name)));

/** The details of an audit entry as the log keeps them. The append-only table in Postgres gets less: contentFree alone. */
export function auditDetails(action: unknown, details: unknown): Record<string, unknown> {
  const given = (details && typeof details === "object" && !Array.isArray(details) ? details : {}) as Record<string, unknown>;
  const out = contentFree(given) as Record<string, unknown>;
  const { reason, summary } = given;
  if (typeof reason === "string" && ((typeof action === "string" && TYPED_REASONS.has(action)) || FIXED_TEXTS.has(reason))) out.reason = reason;
  else if (typeof reason === "string" && typeof action === "string" && REFUSALS.has(action)) out.reason = refusal(reason);
  for (const k of PERSON_KEYS) if (typeof given[k] === "string" && PERSON_NAME.test(given[k] as string)) out[k] = given[k];
  Object.assign(out, labelsOf(action, given));
  if (action === "forget" && (summary === "deleted" || summary === "rewritten")) out.summary = summary;
  return out;
}

/** The text an audit entry gets its vector from: the action and nothing else. */
export const auditVectorText = (action: unknown): string => (typeof action === "string" ? action : "");
