/**
 * The quarantine collection and its review operations (OWASP Agent Memory Guard
 * P2 item 5; spec docs/specs/2026-12-19-amg-quarantine-collection-spec.md).
 *
 * A write the screen quarantines (memory-guard.ts) no longer lands in the memory
 * collection it was bound for: storePoint diverts it to QUARANTINE_COLLECTION,
 * which no read path searches, with `quarantined_from` naming where it was going.
 * An operator reviews it:
 *   release — re-runs the write screen on the content with the current rules,
 *             records the result (`release_screen`) and who released it, and moves
 *             the memory to its target collection. A release never grants trust:
 *             the memory is evidence until the operator also confirms it.
 *   reject  — removes it; the audit record keeps the content's sha256, never the text.
 *
 * Memories quarantined before this change carry `quarantine_status: "quarantined"`
 * in place, in a memory collection (every read path already drops them). list,
 * release and reject handle those too, so no migration is needed.
 *
 * Release and reject are operator actions. MCP callers carry no principal, and a
 * model must never release its own poisoned write, so over MCP only `list` runs
 * (and it returns no content). The operator surface is the governance bridge,
 * POST /memory/quarantine, behind GOVERNANCE_API_KEY, where every release and
 * reject names an actor.
 */

import { sameEntry, COPIED_BY, isUnfinished, lastingDate, MAX_TRIES, UNFINISHED, unfinishedUntil } from "./stored-text.js";
import { z } from "zod";
import { textFingerprint } from "./audit-text.js";
import { contentSha256, maskCredentials, type GuardRecord } from "./memory-guard.js";

export const QUARANTINE_COLLECTION = "memory_quarantine";
/** Payload keys only the quarantine collection carries; removed on release. */
export const QUARANTINE_ONLY_KEYS = ["quarantined_from", "quarantined_at"] as const;
export const PREVIEW_CHARS = 300;

const POINT_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;
const memoryId = z.string().regex(POINT_ID, "not a memory id");
const label = z.string().trim().min(1).max(200);

export const QuarantineRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("list"), limit: z.number().int().min(1).max(500).optional().default(50), text: z.string().min(1).optional() }),
  z.strictObject({ operation: z.literal("release"), id: memoryId, actor: label, content_sha256: z.string().trim().toLowerCase().optional(), note: z.string().trim().max(1000).optional() }),
  z.strictObject({ operation: z.literal("reject"), id: memoryId, actor: label, reason: z.string().trim().min(1).max(1000) }),
]);
export type QuarantineRequest = z.infer<typeof QuarantineRequestSchema>;

export class QuarantineError extends Error {
  constructor(readonly code: "NotFound" | "Conflict" | "OperatorOnly", message: string) {
    super(`${code}: ${message}`);
  }
}

export interface QuarantinedPoint { id: string; payload: Record<string, unknown>; vector: number[] | null }
export interface LegacyCopy { collection: string; payload: Record<string, unknown> }

export interface QuarantineDeps {
  /** The point in the quarantine collection, with its vector; null when absent. */
  getQuarantined(id: string): Promise<QuarantinedPoint | null>;
  /** Up to `limit` points in the quarantine collection (payload only). */
  listQuarantined(limit: number): Promise<Array<{ id: string; payload: Record<string, unknown> }>>;
  /** Every copy of `id` in the memory collections that is quarantined in place (pre-collection records). */
  legacyCopies(id: string): Promise<LegacyCopy[]>;
  /** Copies of `id` in the memory collections that are NOT quarantined (live, recallable). */
  liveCopies(id: string): Promise<LegacyCopy[]>;
  /** Up to `limit` in-place quarantined memories across the memory collections. */
  listLegacy(limit: number): Promise<Array<{ id: string; collection: string; payload: Record<string, unknown> }>>;
  /** The write screen with the current rules (applyWriteGuard in enforce mode). */
  screen(collection: string, payload: Record<string, unknown>): { payload: Record<string, unknown>; guard: GuardRecord | null };
  /** Embed text for a re-stored memory; null when the embedder is down. */
  embed(text: string): Promise<number[] | null>;
  /** Whether the store can make a point only if there is none (Qdrant 1.16). */
  canCreate(): Promise<boolean>;
  /** A new random value for COPIED_BY. */
  mark(): string;
  /** Put `mark` on the held entry while it is as it was read; false when it is not there. */
  claim(id: string, read: Record<string, unknown>, mark: string): Promise<boolean>;
  /** Store through the one write screen, only if there is no point with this id. Returns the collection it was meant for or held in. */
  create(collection: string, id: string, vector: number[], payload: Record<string, unknown>): Promise<string>;
  /** The payload of the copy in `collection`, held or live. */
  getCopy(collection: string, id: string): Promise<Record<string, unknown> | null>;
  /** Give a copy these fields while its text, its marks and its COPIED_BY are as read. */
  takeOver(collection: string, id: string, read: Record<string, unknown>, fields: Record<string, unknown>): Promise<void>;
  /** Whether a delete of this memory has been started (deletion-note.ts). */
  beingDeleted(id: string, payload: Record<string, unknown>): Promise<boolean>;
  /** The copy that has `mark` is complete: from here on it is shown. */
  settle(collection: string, id: string, mark: string): Promise<void>;
  /** Remove the copy that has `mark`: true when it is gone, false when it is somebody else's by now. */
  takeBack(collection: string, id: string, mark: string): Promise<boolean>;
  /** Remove the point from the quarantine collection; with `read`, only while it is as it was read and has `mark` (false when it stays). */
  removeQuarantined(id: string, read?: Record<string, unknown>, mark?: string): Promise<boolean>;
  /** Merge fields into these in-place copies, each only as it was read (no re-screen: the caller screened); stops at the first that changed (partial) or cannot be read back (unknown). */
  setOnCopies(id: string, copies: LegacyCopy[], fields: Record<string, unknown>): Promise<{ outcome: "complete" | "partial" | "unknown"; copies: number }>;
  /** Remove these in-place copies. */
  removeCopies(id: string, copies: LegacyCopy[]): Promise<void>;
  audit(action: string, details: Record<string, unknown>): Promise<void>;
  now(): string;
}

function guardSummary(p: Record<string, unknown>): { outcome: unknown; rules: unknown } {
  const g = p.guard as Partial<GuardRecord> | undefined;
  return { outcome: g?.outcome ?? null, rules: Array.isArray(g?.rules) ? g!.rules : [] };
}

/** One list row. `withPreview` adds a credential-masked preview: operator surface only. */
function row(id: string, storedIn: string, p: Record<string, unknown>, withPreview: boolean): Record<string, unknown> {
  const g = guardSummary(p);
  return {
    id,
    stored_in: storedIn,
    quarantined_from: storedIn === QUARANTINE_COLLECTION ? p.quarantined_from ?? null : storedIn,
    quarantined_at: p.quarantined_at ?? (p.guard as Partial<GuardRecord> | undefined)?.screened_at ?? null,
    rules: g.rules,
    // Over MCP (no preview) the caller-controlled text fields are digests: an injection
    // placed in `source` or `project` must not be handed to the next model.
    ...(withPreview
      ? { source: p.source ?? null, project: p.project ?? null }
      : { source_sha256: p.source == null ? null : contentSha256(p.source), project_sha256: p.project == null ? null : contentSha256(p.project) }),
    provenance_status: p.provenance_status ?? null,
    created_at: p.created_at ?? null,
    content_sha256: contentSha256(p.content),
    ...(withPreview ? { preview: maskCredentials(String(p.content ?? "")).text.slice(0, PREVIEW_CHARS) } : {}),
  };
}

export async function listQuarantine(deps: QuarantineDeps, limit: number, opts: { withPreview: boolean }): Promise<Record<string, unknown>> {
  const inCollection = await deps.listQuarantined(limit);
  const legacy = await deps.listLegacy(limit);
  const seen = new Set<string>();
  const items: Array<Record<string, unknown>> = [];
  for (const q of inCollection) { seen.add(q.id); items.push(row(q.id, QUARANTINE_COLLECTION, q.payload, opts.withPreview)); }
  for (const l of legacy) {
    const key = `${l.id}\u0000${l.collection}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(row(l.id, l.collection, l.payload, opts.withPreview));
  }
  return { count: Math.min(items.length, limit), items: items.slice(0, limit) };
}

/** A release vouches for the text the operator looked at, so it names it. */
function sameText(id: string, seen: string | undefined, payloads: Array<Record<string, unknown>>): void {
  if (!seen) throw new QuarantineError("Conflict", "content_sha256 is required: send the one `list` gave with the text you looked at; nothing was released");
  if (!payloads.some((p) => contentSha256(p.content) === seen)) throw new QuarantineError("Conflict", `memory ${id} has another text than the one you looked at; list the quarantine again, then decide; nothing was released`);
}

function strip(p: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(p).filter(([k]) => !keys.includes(k)));
}

function releaseScreenRecord(guard: GuardRecord | null): Record<string, unknown> {
  return guard
    ? { version: guard.version, outcome: guard.outcome, rules: guard.rules, redacted: guard.redacted, screened_at: guard.screened_at }
    : { outcome: "not_screened" };
}

export async function releaseQuarantined(
  deps: QuarantineDeps,
  req: { id: string; actor: string; note?: string; via: string; /** The digest `list` gave with the text the operator looked at. */ content_sha256?: string },
): Promise<Record<string, unknown>> {
  const at = deps.now();
  const q = await deps.getQuarantined(req.id);
  if (q) {
    if (isUnfinished(q.payload)) throw new QuarantineError("Conflict", `memory ${req.id} is still being stored; nothing was released. Look at it again in a few minutes`);
    sameText(req.id, req.content_sha256, [q.payload]);
    const target = typeof q.payload.quarantined_from === "string" && q.payload.quarantined_from !== QUARANTINE_COLLECTION
      ? q.payload.quarantined_from : "claude_memories";
    // Re-screen with today's rules first, so the release is keyed on the content as
    // it will be stored (credentials masked); storePoint then honours the release.
    const base = strip(q.payload, [...QUARANTINE_ONLY_KEYS, "quarantine_status", "released_by", "released_at", "released_content_sha256", "released_via", "release_screen", "release_note"]);
    const screened = deps.screen(target, base);
    const content = screened.payload.content;
    const fields: Record<string, unknown> = {
      quarantine_status: "released",
      released_by: req.actor,
      released_at: at,
      released_content_sha256: contentSha256(content),
      released_via: req.via,
      release_screen: releaseScreenRecord(screened.guard),
      ...(req.note ? { release_note: req.note } : {}),
    };
    const payload = { ...screened.payload, ...fields };
    let vector = q.vector;
    if (content !== q.payload.content || !vector) vector = (typeof content === "string" ? await deps.embed(content) : null) ?? q.vector;
    if (!vector) throw new QuarantineError("Conflict", `memory ${req.id} has no vector and the embedder did not answer; nothing was released`);
    if (!(await deps.canCreate())) throw new QuarantineError("Conflict", `a release needs Qdrant 1.16 or later, or its version could not be read; nothing was released`);
    // The held entry says whose release this is: the last one that put its mark there. Only that one may take
    // a copy over, remove the entry, or take its copy back, so two releases never undo each other.
    const mark = deps.mark();
    const deleted = () => new QuarantineError("Conflict", `memory ${req.id} is being deleted; nothing was released`);
    if (await deps.beingDeleted(req.id, q.payload)) throw deleted();
    if (!(await deps.claim(req.id, q.payload, mark))) throw new QuarantineError("Conflict", `memory ${req.id} was changed, released, rejected or erased meanwhile; nothing was released`);
    const release = {
      memory_id: req.id, actor: req.actor, via: req.via, collection: target,
      release_screen: fields.release_screen, content_sha256: textFingerprint(content),
    };
    const unknown = async (why: string): Promise<never> => {
      await deps.audit("quarantine_release", { outcome: "unknown", copies: 1, copies_total: 1, ...release });
      throw new Error(`memory ${req.id} may be stored in ${target}, but ${why}; look at it again`);
    };
    const mine = async () => (await deps.getQuarantined(req.id))?.payload[COPIED_BY] === mark;
    const other = () => new QuarantineError("Conflict", `memory ${req.id} was released, rejected or erased by somebody else meanwhile; this release changed nothing`);
    const failure = await deps.create(target, req.id, vector, { ...payload, [COPIED_BY]: mark, [UNFINISHED]: unfinishedUntil() }).then((landed) => landed === QUARANTINE_COLLECTION
      ? new QuarantineError("Conflict", `the write screen kept memory ${req.id} in quarantine; nothing was released`) : null, (err: unknown) => err);
    if (failure instanceof QuarantineError) throw failure;
    for (let tries = 0; ; tries++) {
      const there = await deps.getCopy(target, req.id).catch(() => unknown("it could not be read back"));
      if (there?.[COPIED_BY] === mark) break;
      if (failure) throw failure; // an error answer, and the copy is not there
      if (!there) throw new QuarantineError("Conflict", `memory ${req.id} was removed from ${target} while it was being released; nothing was released`);
      if (!(await mine())) throw other();
      if (there.content !== content && there.content !== q.payload.content) throw new QuarantineError("Conflict", `${target} has another text under the id ${req.id}; nothing was released. Reject this one, or erase the memory first`);
      if (tries >= MAX_TRIES) throw new QuarantineError("Conflict", `memory ${req.id} kept changing in ${target}; nothing was released; try again`);
      await deps.takeOver(target, req.id, there, { ...payload, expires_at: lastingDate(there, payload).expires_at ?? null, [COPIED_BY]: mark });
    }
    // A reject or an erasure that ran while this release was storing wins: take the copy back.
    const still = await deps.getQuarantined(req.id).catch(() => unknown("it could not be read back whether it was rejected or erased meanwhile"));
    if (!still) {
      const back = await deps.takeBack(target, req.id, mark).catch(() => unknown("it was rejected or erased meanwhile and could not be taken back"));
      if (!back) throw other(); // the copy is another release's by now
      throw new QuarantineError("Conflict", `memory ${req.id} was rejected or erased while it was being released; nothing was released`);
    }
    if (still.payload[COPIED_BY] !== undefined && still.payload[COPIED_BY] !== mark) throw other();
    // The copy says what the held entry said when it was read. A delete of another memory may have taken a quote out of it since.
    if (!sameEntry(still.payload, q.payload)) {
      await deps.takeBack(target, req.id, mark).catch(() => unknown("the held entry was changed meanwhile and the copy could not be taken back"));
      throw new QuarantineError("Conflict", `memory ${req.id} was changed while it was being released; nothing was released; look at it again and repeat`);
    }
    // The held entry is there and nobody deletes the memory: only now is the copy shown, and the entry goes after that.
    if (await deps.beingDeleted(req.id, q.payload).catch(() => unknown("it could not be read back whether it is being deleted"))) {
      await deps.takeBack(target, req.id, mark).catch(() => unknown("it is being deleted and could not be taken back"));
      throw deleted();
    }
    await deps.settle(target, req.id, mark).catch(() => unknown("it could not be completed"));
    // Another write may have been held under this id since the review: it stays, for its own review.
    // The memory is live by now: whatever becomes of the held entry, the release is audited.
    const removed = await deps.removeQuarantined(req.id, q.payload, mark).catch(() => null);
    // The entry may have been removed by a reject, or by another release that took the copy over: then this one did nothing.
    const stored = await deps.getCopy(target, req.id).catch(() => unknown("it could not be read back"));
    if (stored?.[COPIED_BY] !== mark) throw other();
    await deps.audit("quarantine_release", { outcome: "complete", copies: 1, copies_total: 1, ...release, ...(removed === null ? { held_entry: "unknown" } : {}) });
    return { id: req.id, released_to: target, released_by: req.actor, release_screen: fields.release_screen, can_use_as_instruction: false, ...(removed === false ? { still_held: "a newer write under this id waits in quarantine" } : {}), ...(removed === null ? { note: "the memory is released, but it could not be read back whether its held entry was removed; list the quarantine again" } : {}) };
  }

  const held = await deps.legacyCopies(req.id);
  if (held.length === 0) throw new QuarantineError("NotFound", `no quarantined memory with id ${req.id}`);
  // One decision covers one text: a copy with another text stays held, and the next release finds it.
  sameText(req.id, req.content_sha256, held.map((c) => c.payload));
  const same = (c: { payload: Record<string, unknown> }) => contentSha256(c.payload.content) === req.content_sha256;
  const copies = held.filter(same), left = held.filter((c) => !same(c)).map((c) => c.collection);
  const screened = deps.screen(copies[0].collection, strip(copies[0].payload, ["quarantine_status"]));
  const content = screened.payload.content;
  const fields: Record<string, unknown> = {
    ...(content !== copies[0].payload.content ? { content } : {}),
    quarantine_status: "released",
    released_by: req.actor,
    released_at: at,
    released_content_sha256: contentSha256(content),
    released_via: req.via,
    release_screen: releaseScreenRecord(screened.guard),
    can_use_as_instruction: false,
    requires_user_confirmation: true,
    ...(req.note ? { release_note: req.note } : {}),
  };
  const { outcome, copies: done } = await deps.setOnCopies(req.id, copies, fields);
  if (done > 0 || outcome === "unknown") await deps.audit("quarantine_release", {
    outcome, copies: done, copies_total: copies.length,
    memory_id: req.id, actor: req.actor, via: req.via, collection: copies.slice(0, outcome === "unknown" ? done + 1 : done).map((c) => c.collection).join(","), // the ones it reached, or may have reached
    release_screen: fields.release_screen, content_sha256: textFingerprint(content),
  });
  if (outcome !== "complete") throw new Error(outcome === "partial" ? `${done} of ${copies.length} copies of memory ${req.id} are released; the next one was changed or removed meanwhile and was not released; try again` : `it could not be read back whether memory ${req.id} was released; look at it again`);
  return { id: req.id, released_to: copies.map((c) => c.collection), released_by: req.actor, release_screen: fields.release_screen, can_use_as_instruction: false, ...(left.length > 0 ? { still_held: `the copies in ${left.join(", ")} have another text and wait for their own release` } : {}) };
}

export async function rejectQuarantined(
  deps: QuarantineDeps,
  req: { id: string; actor: string; reason: string; via: string },
): Promise<Record<string, unknown>> {
  // A reject removes every copy of the id: a live copy elsewhere (one that skipped the
  // screen, or an older tier copy) must not keep serving what the operator rejected, and a
  // held one must not wait for a release.
  const q = await deps.getQuarantined(req.id);
  const copies = await deps.legacyCopies(req.id);
  if (!q && copies.length === 0) throw new QuarantineError("NotFound", `no quarantined memory with id ${req.id}`);
  // Order: live and legacy copies first, so a failure part-way leaves the quarantined copy
  // for a retry to find; then the quarantined copy; then live copies again, in case a release
  // stored one in between (a release that stores after that finds the quarantined copy gone
  // and takes its copy back).
  const live = await deps.liveCopies(req.id);
  await deps.removeCopies(req.id, [...copies, ...live]);
  if (q) await deps.removeQuarantined(req.id);
  const lateLive = [...await deps.liveCopies(req.id), ...await deps.legacyCopies(req.id)];
  if (lateLive.length) await deps.removeCopies(req.id, lateLive);
  for (const c of lateLive) if (![...copies, ...live].some((l) => l.collection === c.collection)) live.push(c);
  const first = q ? q.payload : copies[0].payload;
  const removedFrom = [...(q ? [QUARANTINE_COLLECTION] : []), ...copies.map((c) => c.collection), ...live.map((c) => c.collection)];
  await deps.audit("quarantine_reject", {
    memory_id: req.id, actor: req.actor, via: req.via, reason: req.reason,
    quarantined_from: q ? q.payload.quarantined_from ?? null : copies.map((c) => c.collection).join(","),
    rules: guardSummary(first).rules, content_sha256: textFingerprint(first.content), removed_from: removedFrom,
  });
  // A copy under a new id names the memory it was made from, which may still be where it was.
  const source = q && q.payload.original_id !== req.id ? q.payload.original_id : undefined;
  const left = typeof source === "string" ? await deps.liveCopies(source).catch(() => []) : [];
  return { id: req.id, rejected: true, removed_from: removedFrom, ...(left.length > 0 ? { still_stored: `the memory this was a copy of (${source}) stays in ${left.map((c) => c.collection).join(", ")}` } : {}) };
}

/**
 * Dispatch one validated request. `operator` is true only on the governance bridge
 * (key-authenticated); over MCP it is false and only `list`, without content, runs.
 */
export async function handleQuarantine(
  deps: QuarantineDeps,
  req: QuarantineRequest,
  ctx: { operator: boolean; via: string },
): Promise<Record<string, unknown>> {
  if (req.operation === "list") {
    const list = await listQuarantine(deps, req.limit, { withPreview: ctx.operator });
    if (req.text === undefined || !ctx.operator) return { success: true, ...list };
    // Whether `text` is held already. It is compared as the write screen stores it, which may mask a credential.
    const sha = contentSha256(deps.screen("claude_memories", { content: req.text }).payload.content);
    return { success: true, ...list, text_held: (list.items as Array<Record<string, unknown>>).some((x) => x.content_sha256 === sha) };
  }
  if (!ctx.operator) {
    throw new QuarantineError("OperatorOnly",
      `${req.operation} is an operator action and is refused over MCP. ` +
      "Use POST /memory/quarantine on the governance bridge (GOVERNANCE_API_KEY), naming the actor.");
  }
  if (req.operation === "release") return { success: true, ...(await releaseQuarantined(deps, { ...req, via: ctx.via })) };
  return { success: true, ...(await rejectQuarantined(deps, { ...req, via: ctx.via })) };
}
