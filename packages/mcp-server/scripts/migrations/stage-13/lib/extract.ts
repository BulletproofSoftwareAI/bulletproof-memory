// Stage #13 hot-column extractors. Each returns a { cols, values } tuple
// that the run-collection runner stamps into a parameterized INSERT.
//
// All values pass through type guards; missing or wrong-type fields → null.

export function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
export function asTimestamp(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? v : null;
}
export function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
export function asInteger(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}
export function asBigInt(v: unknown): number | null {
  // Accept ints that fit JS safe integer range — pg can take JS number for BIGINT
  // as long as it's <= 2^53. Beyond that we'd need bigint-pg-types; not needed today.
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}
export function asBoolean(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}
export function asStringArray(v: unknown): string[] {
  // Episode payloads carry empty arrays as `[]`; preserve them as such.
  // Anything not an array → empty array (column has NOT NULL DEFAULT '{}').
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

type Payload = Record<string, unknown> | null;
export type ExtractFn = (p: Payload) => { cols: string[]; values: unknown[] };

const safe = (p: Payload): Record<string, unknown> => p ?? {};

export const EXTRACTORS: Record<string, ExtractFn> = {
  episodes: (p) => {
    const x = safe(p);
    // Risk #1 mitigation: stash payload.created_at into metadata.legacy_created_at
    // for the rare episodes (1 of 6 today) that carry it. payload itself is
    // captured losslessly downstream — this is purely so the hot column has
    // the right semantic.
    const metadata: Record<string, unknown> = {};
    if (typeof x.created_at === "string") {
      metadata.legacy_created_at = x.created_at;
    }
    // The current Qdrant schema uses `status` as the lifecycle field. The
    // architect spec's `outcome` column is reserved for explicit outcomes
    // ('completed' is a status, but a more granular 'success/fail/abandoned'
    // outcome can be set independently). For today's 6 rows, leave outcome
    // null — only status is populated.
    // Aligned to the POST-stage-14 memory.episodes schema. `full_transcript`
    // was DROPPED by stage-14 phase-1 and is deliberately not mirrored: this
    // extractor only ever emitted a literal null for it ("reserved for future"),
    // and stage-14 refused to drop the column unless every row was null. Naming
    // it here makes every episodes row error out on the migration pass.
    return {
      cols: [
        "task", "project", "status", "outcome",
        "agents_invoked", "tools_used", "files_modified", "learnings",
        "started_at", "completed_at", "duration_ms",
        "sensitivity",
        "metadata",
      ],
      values: [
        asString(x.task),
        asString(x.project),
        asString(x.status),
        null,
        asStringArray(x.agents_invoked),
        asStringArray(x.tools_used),
        asStringArray(x.files_modified),
        asStringArray(x.learnings),
        asTimestamp(x.started_at),
        asTimestamp(x.completed_at),
        asBigInt(x.duration_ms),
        asString(x.sensitivity),
        JSON.stringify(metadata),
      ],
    };
  },
  session_transcripts: (p) => {
    const x = safe(p);
    return {
      cols: [
        "session_id", "project", "content",
        "message_count", "user_message_count",
        "has_corrections", "has_decisions", "extraction_tier",
        "recorded_at", "expires_at",
      ],
      values: [
        asString(x.session_id),
        asString(x.project),
        asString(x.transcript), // payload.transcript IS the content string
        asInteger(x.message_count),
        asInteger(x.user_message_count),
        asBoolean(x.has_corrections),
        asBoolean(x.has_decisions),
        asString(x.extraction_tier),
        asTimestamp(x.created_at),
        asTimestamp(x.expires_at),
      ],
    };
  },
};

// Schema mapping — Stage #13 tables live under memory.* (not operational.*).
export const STAGE_13_SCHEMA = "memory";
export const STAGE_13_COLLECTIONS = ["episodes", "session_transcripts"] as const;
export type Stage13Collection = (typeof STAGE_13_COLLECTIONS)[number];
