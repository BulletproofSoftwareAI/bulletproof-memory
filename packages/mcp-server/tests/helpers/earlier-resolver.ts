// What the conflict resolver workflow stored before 3.1.0: the model's own words, in the memory and in its audit entry.
// The workflow keeps only ids now. These records stay in a store, so a delete still has to clean them.
type Json = Record<string, any>;

export const earlierTag = (a: Json): { points: string[]; payload: Json } => ({ points: [a.memory_id], payload: {
  conflict_status: a.action, conflict_reason: a.reason, conflict_related_id: a.related_id || null, conflict_detected_at: new Date().toISOString(), conflict_confidence: a.confidence || "high" } });

export function earlierSummary(actions: Json[], prep: Json = { total_memories: 3, groups: 1 }): Json {
  const count = (action: string) => actions.filter((a) => a.action === action).length;
  return { status: "resolved", total_memories_scanned: prep.total_memories, groups_analyzed: prep.groups, conflicts_found: count("tag_conflict"), duplicates_found: count("tag_duplicate"),
    outdated_found: count("tag_outdated"), total_tagged: actions.length, details: actions.slice(0, 20).map((a) => `${a.action}: ${a.reason} [${a.memory_id}]`) };
}
