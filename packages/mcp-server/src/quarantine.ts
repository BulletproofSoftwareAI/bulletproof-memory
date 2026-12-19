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

import { z } from "zod";
import { contentSha256, maskCredentials, type GuardRecord } from "./memory-guard.js";

export const QUARANTINE_COLLECTION = "memory_quarantine";
/** Payload keys only the quarantine collection carries; removed on release. */
export const QUARANTINE_ONLY_KEYS = ["quarantined_from", "quarantined_at"] as const;
export const PREVIEW_CHARS = 300;

const POINT_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;
const memoryId = z.string().regex(POINT_ID, "not a memory id");
const label = z.string().trim().min(1).max(200);

export const QuarantineRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("list"), limit: z.number().int().min(1).max(500).optional().default(50) }),
  z.strictObject({ operation: z.literal("release"), id: memoryId, actor: label, note: z.string().trim().max(1000).optional() }),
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
  /** Store through storePoint (the one write screen). Returns the collection the point landed in. */
  store(collection: string, id: string, vector: number[], payload: Record<string, unknown>): Promise<string>;
  /** Remove the point from the quarantine collection. */
  removeQuarantined(id: string): Promise<void>;
  /** Merge fields into these in-place copies (no re-screen: the caller screened). */
  setOnCopies(id: string, copies: LegacyCopy[], fields: Record<string, unknown>): Promise<void>;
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
  req: { id: string; actor: string; note?: string; via: string },
): Promise<Record<string, unknown>> {
  const at = deps.now();
  const q = await deps.getQuarantined(req.id);
  if (q) {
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
    const landed = await deps.store(target, req.id, vector, payload);
    if (landed === QUARANTINE_COLLECTION) {
      throw new QuarantineError("Conflict", `the write screen kept memory ${req.id} in quarantine; nothing was released`);
    }
    // A reject or an erasure that ran while this release was storing wins: take the copy back.
    if (!(await deps.getQuarantined(req.id))) {
      await deps.removeCopies(req.id, [{ collection: landed, payload: {} }]);
      throw new QuarantineError("Conflict", `memory ${req.id} was rejected or erased while it was being released; nothing was released`);
    }
    await deps.removeQuarantined(req.id);
    await deps.audit("quarantine_release", {
      memory_id: req.id, actor: req.actor, via: req.via, collection: landed,
      release_screen: fields.release_screen, content_sha256: fields.released_content_sha256,
    });
    return { id: req.id, released_to: landed, released_by: req.actor, release_screen: fields.release_screen, can_use_as_instruction: false };
  }

  const copies = await deps.legacyCopies(req.id);
  if (copies.length === 0) throw new QuarantineError("NotFound", `no quarantined memory with id ${req.id}`);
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
  await deps.setOnCopies(req.id, copies, fields);
  await deps.audit("quarantine_release", {
    memory_id: req.id, actor: req.actor, via: req.via, collection: copies.map((c) => c.collection).join(","),
    release_screen: fields.release_screen, content_sha256: fields.released_content_sha256,
  });
  return { id: req.id, released_to: copies.map((c) => c.collection), released_by: req.actor, release_screen: fields.release_screen, can_use_as_instruction: false };
}

export async function rejectQuarantined(
  deps: QuarantineDeps,
  req: { id: string; actor: string; reason: string; via: string },
): Promise<Record<string, unknown>> {
  // A reject removes every copy of the id: a live copy elsewhere (one that skipped the
  // screen, or an older tier copy) must not keep serving what the operator rejected.
  const q = await deps.getQuarantined(req.id);
  const copies = q ? [] : await deps.legacyCopies(req.id);
  if (!q && copies.length === 0) throw new QuarantineError("NotFound", `no quarantined memory with id ${req.id}`);
  // Order: live and legacy copies first, so a failure part-way leaves the quarantined copy
  // for a retry to find; then the quarantined copy; then live copies again, in case a release
  // stored one in between (a release that stores after that finds the quarantined copy gone
  // and takes its copy back).
  const live = await deps.liveCopies(req.id);
  await deps.removeCopies(req.id, [...copies, ...live]);
  if (q) await deps.removeQuarantined(req.id);
  const lateLive = await deps.liveCopies(req.id);
  if (lateLive.length) await deps.removeCopies(req.id, lateLive);
  for (const c of lateLive) if (!live.some((l) => l.collection === c.collection)) live.push(c);
  const first = q ? q.payload : copies[0].payload;
  const removedFrom = [...(q ? [QUARANTINE_COLLECTION] : []), ...copies.map((c) => c.collection), ...live.map((c) => c.collection)];
  await deps.audit("quarantine_reject", {
    memory_id: req.id, actor: req.actor, via: req.via, reason: req.reason,
    quarantined_from: q ? q.payload.quarantined_from ?? null : copies.map((c) => c.collection).join(","),
    rules: guardSummary(first).rules, content_sha256: contentSha256(first.content), removed_from: removedFrom,
  });
  return { id: req.id, rejected: true, removed_from: removedFrom };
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
  if (req.operation === "list") return { success: true, ...(await listQuarantine(deps, req.limit, { withPreview: ctx.operator })) };
  if (!ctx.operator) {
    throw new QuarantineError("OperatorOnly",
      `${req.operation} is an operator action and is refused over MCP. ` +
      "Use POST /memory/quarantine on the governance bridge (GOVERNANCE_API_KEY), naming the actor.");
  }
  if (req.operation === "release") return { success: true, ...(await releaseQuarantined(deps, { ...req, via: ctx.via })) };
  return { success: true, ...(await rejectQuarantined(deps, { ...req, via: ctx.via })) };
}
