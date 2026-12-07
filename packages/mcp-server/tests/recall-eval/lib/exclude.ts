// tests/recall-eval/lib/exclude.ts — keeping the test from finding itself
// (see tests/recall-eval/README.md).

import type { Item } from "./types.js";

export const EXCLUDE_TAG = "recall-eval";

export interface Exclusions {
  memoryIds: Set<string>;
  sessionIds: Set<string>;
}

function parseIdList(text: string | null, name: string): Set<string> {
  if (text === null) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${name}: not valid JSON (${(err as Error).message})`);
  }
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
    throw new Error(`${name}: must be a JSON array of strings`);
  }
  return new Set(parsed as string[]);
}

/**
 * Each file is a JSON array of strings; `null` (file absent) gives an empty
 * set. Anything else throws.
 */
export function loadExclusions(memText: string | null, sessText: string | null): Exclusions {
  return {
    memoryIds: parseIdList(memText, "exclude-memories.json"),
    sessionIds: parseIdList(sessText, "exclude-sessions.json"),
  };
}

/**
 * Drop recall items tagged `recall-eval` or whose memory_id is excluded, and
 * session items (snippet, read) whose session_id is excluded. The kept items
 * are renumbered: `n` contiguously over the list, `rank` contiguously within
 * each kind. Input items are not mutated.
 */
export function filterItems(
  items: Item[],
  ex: Exclusions,
): { kept: Item[]; dropped: { memory: number; session: number } } {
  const dropped = { memory: 0, session: 0 };
  const survivors: Item[] = [];
  for (const item of items) {
    if (item.kind === "recall") {
      const tagged = item.tags?.includes(EXCLUDE_TAG) ?? false;
      const listed = item.memory_id !== undefined && ex.memoryIds.has(item.memory_id);
      if (tagged || listed) {
        dropped.memory++;
        continue;
      }
    } else if (item.session_id !== undefined && ex.sessionIds.has(item.session_id)) {
      dropped.session++;
      continue;
    }
    survivors.push(item);
  }

  const rankByKind = new Map<Item["kind"], number>();
  const kept = survivors.map((item, i) => {
    const rank = (rankByKind.get(item.kind) ?? 0) + 1;
    rankByKind.set(item.kind, rank);
    return { ...item, n: i + 1, rank };
  });
  return { kept, dropped };
}

/**
 * Memory ids of recall items created at or after `draftingStartedAt`. Items
 * whose `created_at` is missing or unparseable are flagged too: an unknown
 * date cannot prove the memory predates drafting.
 */
export function postDraftingMemoryIds(items: Item[], draftingStartedAt: string): string[] {
  const cutoff = Date.parse(draftingStartedAt);
  if (Number.isNaN(cutoff)) throw new Error(`drafting_started_at is not a datetime: ${draftingStartedAt}`);
  const ids: string[] = [];
  for (const item of items) {
    if (item.kind !== "recall" || item.memory_id === undefined) continue;
    const created = item.created_at === undefined ? Number.NaN : Date.parse(item.created_at);
    if (Number.isNaN(created) || created >= cutoff) ids.push(item.memory_id);
  }
  return ids;
}

const DATE_PART = /^\d{4}-\d{2}-\d{2}/;

/**
 * Session ids (each once, in item order) of session items whose hit `date` is on or after
 * the date part of `draftingStartedAt`. sessions_search dates are calendar dates or ISO
 * datetimes, so only the YYYY-MM-DD parts are compared. Items whose date is missing or does
 * not start with a date are flagged too, as undated memories are.
 */
export function postDraftingSessionIds(items: Item[], draftingStartedAt: string): string[] {
  const cutoff = DATE_PART.exec(draftingStartedAt)?.[0];
  if (cutoff === undefined) throw new Error(`drafting_started_at is not a datetime: ${draftingStartedAt}`);
  const ids: string[] = [];
  for (const item of items) {
    if (item.kind === "recall" || item.session_id === undefined || ids.includes(item.session_id)) continue;
    const day = item.date === undefined ? undefined : DATE_PART.exec(item.date)?.[0];
    if (day === undefined || day >= cutoff) ids.push(item.session_id);
  }
  return ids;
}
