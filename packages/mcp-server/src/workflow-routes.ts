/**
 * What the scheduled workflows ask the server to do, so that there is one rule for copying a memory (stored-text.ts):
 * copy it from one tier to another (POST /memory/move), and store a text built from memories (POST /memory/derive).
 *
 * The caller names a move or a kind and ids. Source, target and every added field follow from the name; everything
 * else comes from the stored memories. An unknown field is an error. An answer never tells a memory that is hidden,
 * held or being deleted from one that does not exist.
 */
import { MOVE_REASONS } from "./program-text.js";
import { isRetired } from "./rollback.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HeldBack, COPIED_BY, isUnfinished, asRead, removeAsRead, settleCopy, storeDerived, storeOver, type StoreDeps } from "./stored-text.js";
import { contentDigest, normalizePointId, sourceLineage } from "./erasure.js";
import { isBeingDeleted } from "./deletion-note.js";
import { commonProject, derivedFields } from "./memory-enhancements.js";
import { asSystem, oneAudience } from "./visibility.js";
import { applyWriteGuard } from "./memory-guard.js";

type Payload = Record<string, unknown>;
const DAY = 86_400_000;

interface Move { from: string; to: string; /** A pinned memory is refused: the copy would only wait to expire. */ notPinned?: true; fields: (now: Date, reason: string) => Payload; /** Set on the source afterwards. */ mark?: string }
export const MOVES: Readonly<Record<string, Move>> = Object.freeze({
  warm_to_long_term: { from: "memories_warm", to: "claude_memories", fields: (now) => ({ tier: "long_term", promoted_at: now.toISOString() }) },
  prune: { from: "claude_memories", to: "memories_cold", notPinned: true, fields: (now, reason) => ({ pruned_at: now.toISOString(), prune_reason: reason, original_collection: "claude_memories", retention_expires: new Date(now.getTime() + 90 * DAY).toISOString() }) },
  to_warm: { from: "claude_memories", to: "memories_warm", mark: "warm", fields: (now) => ({ tier: "warm", promoted_at: now.toISOString() }) },
  to_cold: { from: "claude_memories", to: "memories_cold", notPinned: true, mark: "cold", fields: (now, reason) => ({ tier: "cold", pruned_at: now.toISOString(), prune_reason: reason }) },
  warm_to_hot: { from: "memories_warm", to: "memories_hot", fields: (now) => ({ tier: "hot", rehydrated_from: "warm", rehydrated_at: now.toISOString() }) },
  cold_to_hot: { from: "memories_cold", to: "memories_hot", fields: (now) => ({ tier: "hot", rehydrated_from: "cold", rehydrated_at: now.toISOString() }) },
});
export const REASONS = MOVE_REASONS;

interface Kind { from: string; to: string; /** The sources go when the text is stored. */ replaces?: true; fields: Payload }
export const KINDS: Readonly<Record<string, Kind>> = Object.freeze({
  compaction: { from: "claude_memories", to: "claude_memories", replaces: true, fields: { is_compacted: true, tier: "long_term" } },
  principle: { from: "learnings", to: "procedures", fields: { type: "principle", abstraction_tier: "principle", auto_generated: true } },
});

const pointId = z.string().max(64).regex(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{1,19})$/i);
const run = { workflow: z.string().min(1).max(120), version: z.string().min(1).max(20).regex(/^[0-9A-Za-z.+-]+$/) };
const once = (list: ReadonlyArray<{ id: string }>) => new Set(list.map((x) => normalizePointId(x.id))).size === list.length;
export const MoveSchema = z.object({ ...run, move: z.string().refine((m) => Object.hasOwn(MOVES, m)), items: z.array(z.object({ id: pointId, reason: z.enum(REASONS) }).strict()).min(1).max(50).refine(once) }).strict();
export const deriveSchema = (maxText: number) => z.object({ ...run, kind: z.string().refine((k) => Object.hasOwn(KINDS, k)), text: z.string().min(1).max(maxText), sources: z.array(z.object({ id: pointId, content_sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict()).min(3).max(500).refine(once) }).strict();

export interface RouteDeps extends StoreDeps {
  generateEmbedding: (text: string) => Promise<number[] | null>;
  audit: (action: string, details: Payload) => Promise<unknown>;
  log: (err: unknown) => void;
}
type Reason = "not_available" | "pinned" | "target_differs" | "changed_meanwhile" | "held" | "store_error" | "no_embedding";
export interface MoveResult { id: string; result: "moved" | "unchanged" | "refused"; reason?: Reason; /** Only when the audit log did not take the entry about it. */ audit_entry_missing?: true }
const FAILED: readonly unknown[] = ["store_error", "no_embedding"];

const read = async (deps: StoreDeps, collection: string, id: string): Promise<Payload | null> => (await deps.getPoint(collection, id) as { payload?: Payload } | null)?.payload ?? null;
/** Whether a workflow may work with this memory. */
const isAvailable = async (deps: StoreDeps, id: string, p: Payload | null): Promise<boolean> =>
  p !== null && typeof p.content === "string" && p.content !== "" && !isRetired(p) && p.quarantine_status !== "quarantined" && !isUnfinished(p) && !(await isBeingDeleted(deps, id, p));

async function moveOne(deps: RouteDeps, move: Move, id: string, reason: string): Promise<Omit<MoveResult, "id">> {
  const refused = (why: Reason) => ({ result: "refused" as const, reason: why });
  const payload = await read(deps, move.from, id);
  if (!payload || !(await isAvailable(deps, id, payload))) return refused("not_available");
  if (move.notPinned && payload.pinned === true) return refused("pinned");
  const there = await read(deps, move.to, id);
  // The workflow selects by the tier on the source, so that is set also when the copy was there already.
  const mark = async () => { if (move.mark) await deps.changePayload!(move.from, id, { tier: move.mark, tiered_at: new Date().toISOString() }, asRead(payload)); };
  if (there && !isUnfinished(there) && there.content === payload.content) { await mark(); return { result: "unchanged" }; }
  const vector = await deps.generateEmbedding(String(payload.content));
  if (!vector) return refused("no_embedding");
  const wrote = randomUUID(), { [COPIED_BY]: _source, ...own } = payload;
  const stored = await storeOver(deps, move.to, id, vector, { ...own, ...move.fields(new Date(), reason) }, wrote).catch((err: unknown) => { if (err instanceof HeldBack) return "held" as const; throw err; });
  if (stored === "held") return refused("held");
  if (!stored) return refused("target_differs");
  const settled = await settleCopy(deps, { collection: move.from, id, read: payload }, { collection: move.to, id, wrote, ...(stored === "made" ? { mine: wrote } : {}) }, stored === "made" ? "copy" : "over");
  if (!settled) return refused("changed_meanwhile");
  if (!(await read(deps, move.to, id))) return refused("held"); // the write screen put it into quarantine
  await mark();
  return { result: "moved" };
}

export async function moveMemories(deps: RouteDeps, req: z.infer<typeof MoveSchema>): Promise<{ results: MoveResult[]; moved: number; unchanged: number; refused: number; failed: number }> {
  const results: MoveResult[] = [];
  for (const item of req.items) {
    const id = normalizePointId(item.id);
    const r = await moveOne(deps, MOVES[req.move], id, item.reason).catch((err: unknown) => { deps.log(err); return { result: "refused" as const, reason: "store_error" as const }; });
    const entry = await deps.audit("workflow_move", { memory_id: id, move: req.move, reason_code: item.reason, ...r, workflow: req.workflow, version: req.version });
    results.push({ id, ...r, ...(entry ? {} : { audit_entry_missing: true as const }) });
  }
  const count = (what: string) => results.filter((r) => r.result === what).length;
  return { results, moved: count("moved"), unchanged: count("unchanged"), refused: count("refused"), failed: results.filter((r) => FAILED.includes(r.reason)).length };
}

/** The embedding model refuses a text that is too long. The text is stored whole; a search by meaning sees this much of it. */
const EMBEDDED_CHARS = 6000;
/** Never ends between the two halves of a character. */
const startOf = (text: string): string => text.slice(0, /[\uD800-\uDBFF]/.test(text.charAt(EMBEDDED_CHARS - 1)) ? EMBEDDED_CHARS - 1 : EMBEDDED_CHARS);

export type DeriveResult = ({ result: "stored" | "held"; id: string; removed: string[]; kept: string[] } | { result: "refused"; /** Only for a text that replaces its sources and does not have the whole text of each. */ reason?: "text_left_out" }) & { audit_entry_missing?: true };

/**
 * Stores the text only when every source is still what the caller read. A refusal does not say which one it was, or what happened to it.
 * `fixedId`: the id this text has for exactly these texts of these sources. A run that repeats an earlier one then finds its text, and stores no second one.
 * Sources go only while the stored text is the one of this request: another text (the model worded it anew, or its owner edited
 * it) may not have what they say, so the request is refused and they stay. The same for a text without the whole text of every
 * source: copies of the workflow before 3.4.2 cut each to 200 characters, and may still run in somebody's n8n. Nor is a source
 * with an expiry date replaced: the text has none, and would keep what it says past that date.
 */
export async function deriveText(deps: RouteDeps, req: z.infer<ReturnType<typeof deriveSchema>>, fixedId?: string): Promise<DeriveResult> {
  const kind = KINDS[req.kind], ids = req.sources.map((s) => normalizePointId(s.id));
  const done = async (r: DeriveResult): Promise<DeriveResult> => { const entry = await deps.audit("workflow_derive", { kind: req.kind, source_ids: ids, ...("id" in r ? { memory_id: r.id, removed_ids: r.removed } : {}), result: r.result, ...("reason" in r ? { text_left_out: true } : {}), workflow: req.workflow, version: req.version }); return entry ? r : { ...r, audit_entry_missing: true }; };
  const sources: Array<{ id: string; read: Payload }> = [];
  for (const [i, id] of ids.entries()) {
    const p = await read(deps, kind.from, id);
    if (p && contentDigest(p) === req.sources[i].content_sha256 && !(kind.replaces && (p.pinned === true || p.expires_at)) && await isAvailable(deps, id, p)) sources.push({ id, read: p });
  }
  const projects = new Set(sources.map((s) => (typeof s.read.project === "string" ? s.read.project : "")));
  if (sources.length < ids.length || projects.size > 1 || (kind.replaces && !oneAudience(sources.map((s) => s.read)))) return done({ result: "refused" });
  const id = fixedId ?? randomUUID();
  if (fixedId && await read(deps, "memory_quarantine", id)) return done({ result: "held", id, removed: [], kept: kind.replaces ? ids : [] });
  const there = fixedId ? await read(deps, kind.to, id) : null;
  // As the write screen stores it: it may mask a credential.
  const stored = (content: unknown): string => applyWriteGuard(kind.to, { content }).payload.content as string, text = stored(req.text);
  if (kind.replaces && !sources.every((s) => text.includes(stored(s.read.content)))) return done({ result: "refused", reason: "text_left_out" });
  if (there && await isAvailable(deps, id, there)) return done(kind.replaces && there.content !== text ? { result: "refused" } : { result: "stored", id, ...await removeSources() });
  // It is there, but out of use, or its owner took it back from this group: it is left alone. One that was not finished is made again.
  if (fixedId && (there ? !isUnfinished(there) : await asSystem(() => read(deps, kind.to, id)) !== null)) return done({ result: "refused" });
  const vector = await deps.generateEmbedding(startOf(req.text));
  if (!vector) throw new Error("no embedding");
  const payloads = sources.map((s) => s.read), project = commonProject(payloads), types = new Set(payloads.map((p) => p.type));
  const left = await storeDerived(deps, { collection: kind.to, id }, vector, {
    ...(types.size === 1 && typeof payloads[0].type === "string" ? { type: payloads[0].type } : {}), ...kind.fields, content: req.text, created_at: new Date().toISOString(),
    ...(project ? { project } : {}), ...derivedFields(payloads), provenance_status: "generated", can_use_as_instruction: false,
    source_ids: ids, source_count: ids.length, ...sourceLineage(sources.map((s) => ({ id: s.id, payload: s.read }))),
  }, sources.map((s) => ({ ...s, collection: kind.from })));
  if (left.length > 0) return done({ result: "refused" });
  if (!(await read(deps, kind.to, id))) return done({ result: "held", id, removed: [], kept: kind.replaces ? ids : [] });
  return done({ result: "stored", id, ...await removeSources() });

  async function removeSources(): Promise<{ removed: string[]; kept: string[] }> {
    const removed: string[] = [], kept: string[] = [];
    const inPlace = async () => { const now = await read(deps, kind.to, id); return now?.content === text && await isAvailable(deps, id, now); };
    if (kind.replaces) for (const s of sources) {
      // Looked at before every one. A source that is being deleted is left to the delete, which needs its text.
      const gone = await (async () => await inPlace() && !(await isBeingDeleted(deps, s.id, s.read)) && removeAsRead(deps, kind.from, s.id, s.read))().catch((err: unknown) => { deps.log(err); return false; });
      (gone ? removed : kept).push(s.id);
    }
    return { removed, kept };
  }
}
