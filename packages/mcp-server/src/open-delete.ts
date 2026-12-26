/**
 * What an unfinished delete needs to go on: the ids it covers and the texts it still has to look for in other records.
 *
 * The memory is removed first, so nothing can show it. Its text is needed after that, to take the quotes out of audit
 * entries and other records. Until that is done it is kept here, in a collection that only the delete code reads. A
 * delete that stopped is repeated by id and goes on with it, after a restart too, from the server or the dashboard
 * (main.py _OpenDelete). Nothing removes a record by age: it is the only way to finish.
 *
 * Every run writes its own record, under a new id, and takes in the records earlier or parallel runs left for the same
 * memory. A record is removed only while it has the mark it was read with: what another run added since is not lost.
 */
import { randomUUID } from "node:crypto";
import { everyPoint } from "./deletion-note.js";
import { type ErasedText, isMissingCollection, normalizePointId } from "./erasure.js";
import { asSystem } from "./visibility.js";

export const OPEN_DELETES = "open_deletes";
/** What memories said before an edit (earlier-wordings.ts). */
export const EARLIER_WORDINGS = "earlier_wordings";
/** Collections no tool may name and no list shows. The dashboard has the same list (discovery.py INTERNAL_COLLECTIONS). */
export const INTERNAL_COLLECTIONS: readonly string[] = ["memory_quarantine", OPEN_DELETES, EARLIER_WORDINGS];
/** Another size than any embedding has: a search cannot reach the collection by accident. */
export const OPEN_DELETES_SIZE = 4;

type Payload = Record<string, unknown>;
type Point = { id: string | number; payload?: Payload };
export interface OpenDeleteDeps {
  getPoint: (collection: string, id: any) => Promise<unknown>;
  scrollPoints: (collection: string, filter?: any, limit?: number, offset?: any) => Promise<unknown[]>;
  storePoint?: (collection: string, id: any, vector: number[], payload: Payload) => Promise<void>;
  deletePoints: (collection: string, ids: any[], only?: Payload) => Promise<void>;
  createCollection?: (name: string, size: number, distance: string) => Promise<void>;
  /** Sets payload fields while the point matches `only`. Without it a long delete cannot say that it is still at work. */
  changePayload?: (collection: string, id: any, fields: Payload, only: Payload) => Promise<void>;
}

/** A delete whose record is older than this was broken off: it holds up nobody. One that is at work renews it (renew). */
export const RUNNING_MS = 10 * 60_000;
const RENEW_MS = 60_000;
/** A move does not start while a delete is at work. Nothing was written; a job leaves the memory for its next run. */
export class DeleteRunning extends Error {
  constructor() { super("a delete is running, so nothing was moved or copied: try again when it is done"); }
}
/** For a job: a move that did not start is left for the next run; every other error stays one. */
export const notStartedYet = (err: unknown): false => { if (err instanceof DeleteRunning) return false; throw err; };
/** Whether a delete is at work. Throws when that cannot be read: then a mover must not go on. */
export async function deleteIsRunning(deps: Pick<OpenDeleteDeps, "scrollPoints">): Promise<boolean> {
  const since = Date.now() - RUNNING_MS;
  return (await asSystem(() => everyPoint(deps, OPEN_DELETES))).some(({ payload: p }) => Date.parse(String(p?.renewed_at ?? p?.started_at)) > since);
}

/** A part that an unfinished delete takes out whole though it held words of other memories: `of`. Ids only. */
export interface WholePart { collection: string; id: string; part: string; of: string[] }
const isWholePart = (v: any): v is WholePart => [v?.collection, v?.id, v?.part].every((x) => typeof x === "string") && Array.isArray(v.of);
const PAGE = 100;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export class OpenDelete {
  /** The ids of the memory, those it had before included. */
  readonly ids = new Set<string>();
  /** Other records about it: a summary that was rewritten. */
  readonly related = new Set<string>();
  /** When the first run for this memory began. */
  startedAt: string;
  /** An earlier run left something for this one. */
  resumed = false;
  private readonly texts_ = new Map<string, ErasedText>();
  private readonly wholeParts_ = new Map<string, WholePart>();
  private readonly own = randomUUID();
  private mark: string | null = null;
  private renewed = 0;
  private atWork = true;
  private taken: Array<{ id: string | number; mark: unknown }> = [];

  /** `only`: the collections a limited delete was asked for. */
  constructor(private readonly deps: OpenDeleteDeps, private readonly memoryId: string, startedAt: string, private readonly only?: string) {
    this.startedAt = startedAt;
    this.ids.add(memoryId);
  }
  get texts(): ErasedText[] { return [...this.texts_.values()]; }
  get wholeParts(): WholePart[] { return [...this.wholeParts_.values()]; }

  private size(): number { return this.ids.size + this.related.size + this.texts_.size + this.wholeParts_.size; }
  /** The first record of a part stays: it was made when the memory was still there to say what is its own. */
  private addWhole(parts: readonly unknown[]): void {
    for (const p of parts) if (isWholePart(p)) { const k = JSON.stringify([p.collection, p.id, p.part]); if (!this.wholeParts_.has(k)) this.wholeParts_.set(k, { collection: p.collection, id: p.id, part: p.part, of: strings(p.of) }); }
  }

  /** Read what other runs left for this memory. A limited delete reads those of the same limited delete only. */
  async load(): Promise<number> {
    let found = 0, offset: string | number | undefined;
    for (;;) {
      let points: Point[];
      try {
        points = await this.deps.scrollPoints(OPEN_DELETES, { should: ["memory_id", "ids"].map((key) => ({ key, match: { value: this.memoryId } })) }, PAGE, offset) as Point[];
      } catch (err) {
        if (isMissingCollection(err)) return found;
        throw err;
      }
      for (const { id, payload: p } of points) {
        if (!p || normalizePointId(id) === this.own || (this.only !== undefined && p.collection !== this.only) || this.taken.some((t) => t.id === id && t.mark === p.mark)) continue;
        for (const x of strings(p.ids)) this.ids.add(normalizePointId(x));
        for (const x of strings(p.related)) this.related.add(normalizePointId(x));
        for (const t of (Array.isArray(p.texts) ? p.texts : []) as ErasedText[]) this.texts_.set(JSON.stringify(t), t);
        this.addWhole(Array.isArray(p.whole_parts) ? p.whole_parts : []);
        if (typeof p.started_at === "string" && Date.parse(p.started_at) < Date.parse(this.startedAt)) this.startedAt = p.started_at;
        this.taken.push({ id, mark: p.mark });
        found++;
      }
      const last = points[points.length - 1]?.id;
      if (points.length < PAGE || last === undefined || last === offset) break;
      offset = last;
    }
    if (found > 0) this.resumed = true;
    return found;
  }

  /** Have these on record before anything that holds them is removed. Throws when that is not certain. */
  async keep(ids: Iterable<string>, texts: readonly ErasedText[], related: Iterable<string> = [], whole: readonly WholePart[] = []): Promise<void> {
    const before = this.size();
    for (const x of ids) this.ids.add(x);
    for (const x of related) this.related.add(x);
    for (const t of texts) if (t.content || t.texts?.length || t.tags?.length) this.texts_.set(JSON.stringify(t), t);
    this.addWhole(whole);
    if (this.texts_.size + this.wholeParts_.size === 0 || (this.mark && this.taken.length === 0 && this.size() === before)) return;
    if (!this.deps.storePoint) throw new Error("the store cannot be written");
    const mark = randomUUID(), payload = {
      memory_id: this.memoryId, ...(this.only !== undefined ? { collection: this.only } : {}), started_at: this.startedAt, renewed_at: this.atWork ? new Date().toISOString() : this.startedAt, mark, ids: [...this.ids], related: [...this.related], texts: this.texts, ...(this.wholeParts_.size > 0 ? { whole_parts: this.wholeParts } : {}),
    };
    const store = () => this.deps.storePoint!(OPEN_DELETES, this.own, Array.from({ length: OPEN_DELETES_SIZE }, (_, i) => (i === 0 ? 1 : 0)), payload);
    // A parallel run may take this record in and remove it before it is read back: then it is written once more.
    for (let tries = 0; ; tries++) {
      await store().catch(async (err: unknown) => {
        if (!isMissingCollection(err) || !this.deps.createCollection) throw err;
        await this.deps.createCollection(OPEN_DELETES, OPEN_DELETES_SIZE, "Dot").catch(() => {}); // another run may just have made it
        await store();
      });
      if ((await this.deps.getPoint(OPEN_DELETES, this.own) as Point | null)?.payload?.mark === mark) break;
      if (tries >= 4) throw new Error("what the delete needs could not be read back");
    }
    this.mark = mark;
    this.renewed = Date.now();
    await this.dropTaken(); // they are in this record now
  }

  /**
   * Another delete is about to take out the last text of this memory: it leaves the text here for the delete of this
   * memory, which reads it when it goes on or is repeated. It is not at work itself, so no move waits for it.
   */
  async leave(ids: Iterable<string>, texts: readonly ErasedText[], related: Iterable<string>): Promise<void> {
    this.atWork = false;
    await this.keep(ids, texts, related);
  }

  /** Take back what `leave` wrote. */
  async takeBack(): Promise<void> {
    if (this.mark) await this.deps.deletePoints(OPEN_DELETES, [this.own], { must: [{ key: "mark", match: { value: this.mark } }] });
    this.mark = null;
  }

  /** Say that this delete is still at work. Called as it reads page after page; writes once a minute. */
  async renew(): Promise<void> {
    if (!this.mark || Date.now() - this.renewed < RENEW_MS) return;
    this.renewed = Date.now();
    // A failure is no reason to stop: a move that starts then finds the note of this delete, or its own copy changed.
    await this.deps.changePayload?.(OPEN_DELETES, this.own, { renewed_at: new Date().toISOString() }, { must: [{ key: "mark", match: { value: this.mark } }] }).catch(() => {});
  }

  /** Remove the records that were read, each only as it was read. */
  private async dropTaken(): Promise<void> {
    for (const t of [...this.taken]) {
      await this.deps.deletePoints(OPEN_DELETES, [t.id], { must: [{ key: "mark", match: { value: t.mark } }] });
      this.taken = this.taken.filter((x) => x !== t);
    }
  }

  /** The search is done: remove the record. False when another run has more to look for: then search again for that. */
  async close(): Promise<boolean> {
    const before = this.size();
    await this.load();
    if (this.size() !== before) { await this.keep([], []); return false; }
    await this.dropTaken(); // nothing in them that was not looked for
    if (this.mark) {
      await this.deps.deletePoints(OPEN_DELETES, [this.own], { must: [{ key: "mark", match: { value: this.mark } }] });
      if (await this.deps.getPoint(OPEN_DELETES, this.own)) throw new Error("the internal record of this delete could not be removed");
      this.mark = null;
    }
    return true;
  }
}

/** Deletes whose search is not finished, for the user. No text. */
export async function openDeletes(deps: Pick<OpenDeleteDeps, "scrollPoints">): Promise<Array<{ id: string; started_at: string; collection?: string; ids: string[] }>> {
  const points = await everyPoint(deps, OPEN_DELETES);
  return points.map(({ payload: p }) => ({ id: String(p?.memory_id), started_at: String(p?.started_at), ids: strings(p?.ids), ...(typeof p?.collection === "string" ? { collection: p.collection } : {}) }));
}
