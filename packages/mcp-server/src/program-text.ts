/**
 * What this program writes into a memory itself, so that it is the same in many memories and is not that memory's
 * text when it is deleted (erasure.ts payloadText). Everything else in a memory counts as its text, in fields and
 * kinds nobody has listed too. A value is left out only
 * - in a field that nobody but the program fills (PROGRAM_FIELDS),
 * - as an id or a time in a field that is a link or a time, and only if it has that form (ID_FIELDS, TIME_FIELDS),
 * - or as a whole value that the program itself writes into that field (PROGRAM_TEXTS; numbers of up to six digits in it may differ).
 * Never for its form alone: a key in the form of an id, a time or a digest that somebody wrote down is text. A list that
 * is too short costs what 3.0.2 cost (the same words in an unrelated log entry are hashed); it never leaves text behind.
 * Fields are named by their path from the top of the memory: the same name deeper in may be a user's.
 * The writers use these definitions; the dashboard has the same lists (main.py), and tests/program-text.test.ts compares them.
 */
export const PROGRAM_FIELDS: ReadonlySet<string> = new Set(["guard", "release_screen", "confirmed_by", "requested_provenance_status", "quarantined_from", "released_via", "cold_status"]);
export const ID_FIELDS: ReadonlySet<string> = new Set(["superseded_by", "supersedes", "summarized_from", "merged_from", "copied_by", "rev", "retired_by_rollback"]);
export const TIME_FIELDS: ReadonlySet<string> = new Set(["last_consolidated", "noguchi_last_boost", "retention_expires", "last_used", "last_recalled", "unfinished_until", "verification_history.date"]);

/** `memory_prune` when the caller gives no explanation. */
export const PRUNED_BY_RULE = "Matched pruning criteria";
/** The consolidation cycle: hot to warm for its recalls, warm to long term for its age. */
export const movedForRecalls = (recalls: number, hours: number): string => `${recalls} recalls in ${hours}h`;
export const movedForAge = (days: number): string => `Consolidated, age ${days} days`;
/** The source of a fact that the consolidation cycle extracted, and the author when the caller names none. */
export const CONSOLIDATION_SOURCE = "consolidation_extraction";
export const DEFAULT_AUTHOR = "claude-agent";
/** The reasons a workflow may give for a move (workflow-routes.ts). */
export const MOVE_REASONS = ["superseded", "low_confidence", "unused", "never_accessed", "often_used", "aged"] as const;
/** The tags of what the consolidation cycle derives. */
export const FACT_TAGS = ["consolidated", "auto-extracted"], PRINCIPLE_TAGS = ["consolidated", "principle", "auto-derived"], HEURISTIC_TAGS = ["consolidated", "heuristic", "auto-derived"];

/** A number as the program writes one: up to six digits, no leading zero. A longer row of digits can be a card or a telephone number, and is text. */
export const NUMBER = /(?<!\d)(?:0|[1-9]\d{0,5})(?!\d)/g;
/** A text with every such number in it replaced: two values that differ only in their numbers are the same program text. */
const withoutNumbers = (s: string): string => s.replace(NUMBER, "0");
export const PROGRAM_TEXTS: Readonly<Record<string, ReadonlySet<string>>> = Object.fromEntries(Object.entries({
  prune_explanation: [PRUNED_BY_RULE],
  prune_reason: MOVE_REASONS,
  transfer_reason: [...MOVE_REASONS, movedForRecalls(0, 0), movedForAge(0)],
  source: [CONSOLIDATION_SOURCE],
  "provenance.created_by": [DEFAULT_AUTHOR],
  tags: [...FACT_TAGS, ...PRINCIPLE_TAGS, ...HEURISTIC_TAGS],
}).map(([path, texts]) => [path, new Set(texts.map(withoutNumbers))]));

const IS_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A date with a time, as `toISOString` or Python's `isoformat` writes it. */
const IS_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/;
/** Whether the string `value` at `path` of a memory is the program's and not the memory's text. */
export const isProgramValue = (path: string, value: string): boolean =>
  (ID_FIELDS.has(path) && IS_ID.test(value)) || (TIME_FIELDS.has(path) && IS_TIME.test(value)) || (Object.hasOwn(PROGRAM_TEXTS, path) && PROGRAM_TEXTS[path].has(withoutNumbers(value)));

/** The first line of a compaction, as the compaction workflow writes it. */
export const compactionHeader = (n: string | number, type: unknown, project: unknown): string => `[COMPACTED: ${n} ${type ?? undefined} memories from ${project || "no project"}]\n\n`;
