// `node dist/forget-by-id-cli.js` (npm run memory:forget-by-id): removes one memory by its id, also one that no tool and no page
// can read or delete because it contains a credential the server holds (backend-error.ts refuses such an answer whole).
// It never prints what a memory says: its output is made of ids, collection names, field names, counts and its own words.
// Never run by the server.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { bodyTextEchoesCredential, echoesCredential, readingHeldCredentials, safeBackendError } from "./backend-error.js";
import { everyPoint } from "./deletion-note.js";
import { ALL_ERASURE_COLLECTIONS, COPY_LINK_FIELDS, isMissingCollection, isPointId, normalizePointId } from "./erasure.js";
import { asSystem } from "./visibility.js";

export const HELP = `Usage: node dist/forget-by-id-cli.js <id> [--confirm]
       node dist/forget-by-id-cli.js --find

<id>            Shows where the memory with this id is stored. Changes nothing.
<id> --confirm  Deletes it: every copy in the memory collections and the cold tier, its part of summaries,
                and its row among the mirrored episodes in Postgres. This cannot be undone.
--find          Lists the ids of the memories that contain one of the server's own credentials.
                It does not read the mirrored episodes in Postgres (memory.episodes).

The text of a memory is never shown. Run it where the server runs, with the server's settings.`;

const NOT_COVERED = "Not covered: session transcripts and session files, the other opt-in Postgres mirrors, Memgraph, backups and snapshots, and what was already sent elsewhere. If the memory contained a credential, replace that credential.";

type Payload = Record<string, unknown>;
type Point = { id: string | number; payload?: Payload };
export interface ForgetByIdDeps {
  getPoint: (collection: string, id: string) => Promise<unknown>;
  scrollPoints: (collection: string, filter?: any, limit?: number, offset?: any) => Promise<unknown[]>;
  forgetById: (id: string) => Promise<Payload>;
  /** Null: Postgres is not configured here. */
  postgres: {
    coldPoint: (id: string) => Promise<Point | null>;
    coldPoints: () => Promise<Point[]>;
    episodeRows: (ids: readonly string[], remove?: boolean) => Promise<number>;
  } | null;
}

type Args = { help: true } | { find: true } | { id: string; confirm: boolean } | { error: string };
export function parseArgs(argv: string[]): Args {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const ids = argv.filter((a) => !a.startsWith("-"));
  // What was typed is not repeated: it can be the text itself, pasted by mistake.
  if (argv.some((a) => a.startsWith("-") && a !== "--confirm" && a !== "--find")) return { error: "unknown option" };
  if (argv.includes("--find")) return argv.length === 1 ? { find: true } : { error: "--find is used alone" };
  if (ids.length !== 1) return { error: "give exactly one id" };
  const id = normalizePointId(ids[0]);
  return isPointId(id) ? { id, confirm: argv.includes("--confirm") } : { error: "this is not an id of a memory (a UUID or a whole number)" };
}

const label = (name: unknown): string => ALL_ERASURE_COLLECTIONS.find((c) => c.name === name || c.label === name)?.label ?? (/^[a-z][a-z0-9_]{0,63}$/.test(String(name)) ? String(name) : "another collection");
const field = (name: unknown): string => (/^[a-z][a-z0-9_.]{0,63}$/i.test(String(name)) ? String(name) : "a field");
const pointId = (id: unknown): string | null => { const k = normalizePointId(id); return isPointId(k) ? k : null; };
const list = (v: unknown): Payload[] => (Array.isArray(v) ? v.filter((x): x is Payload => x !== null && typeof x === "object") : []);
const lists = (v: unknown): Payload[] => (v !== null && typeof v === "object" ? Object.values(v).flatMap(list) : []);
const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(pointId).filter((x): x is string => x !== null) : []);

type Found = { where: string; id: string; held: boolean };
/** Each collection is asked for itself: one that does not answer is named, and the others are still looked at. */
async function look(deps: ForgetByIdDeps, read: { qdrant: (collection: string) => Promise<Point[]>; cold: () => Promise<Point[]> }): Promise<{ found: Found[]; unread: string[] }> {
  const found: Found[] = [], unread: string[] = [];
  const sources = [
    ...ALL_ERASURE_COLLECTIONS.map((c) => ({ where: c.label, points: () => read.qdrant(c.name) })),
    ...(deps.postgres ? [{ where: "cold tier (Postgres)", points: read.cold }] : []),
  ];
  for (const { where, points } of sources) {
    try {
      for (const p of await points()) found.push({ where, id: pointId(p.id) ?? "?", held: echoesCredential(p.payload ?? {}) });
    } catch (err) {
      if (!isMissingCollection(err)) unread.push(`${where}: ${safeBackendError(err)}`);
    }
  }
  return { found, unread };
}

type Said = { lines: string[]; code: number };
const unreadLines = (unread: string[]): string[] => unread.map((u) => `Could not be read: ${u}`);

async function find(deps: ForgetByIdDeps): Promise<Said> {
  const { found, unread } = await look(deps, { qdrant: (c) => everyPoint(deps, c), cold: async () => deps.postgres!.coldPoints() });
  const ids = new Map<string, Set<string>>();
  for (const f of found) if (f.held) ids.set(f.id, (ids.get(f.id) ?? new Set()).add(f.where));
  return {
    lines: [
      `Memories that contain one of the server's own credentials: ${ids.size}`,
      ...[...ids].map(([id, where]) => `  ${id}  (${[...where].join(", ")})`),
      ...(deps.postgres ? [] : ["Postgres is not configured here, so the cold tier was not looked at."]),
      ...(deps.postgres ? ["Not looked at: the mirrored episodes in Postgres (memory.episodes). A row there can hold a credential too."] : []),
      ...unreadLines(unread),
      ...(ids.size > 0 ? ["Nothing was changed. To delete one: <id> --confirm"] : []),
    ],
    code: unread.length > 0 ? 1 : 0,
  };
}

async function show(deps: ForgetByIdDeps, id: string): Promise<Said> {
  const { found, unread } = await look(deps, {
    qdrant: async (c) => {
      const own = await deps.getPoint(c, id) as Point | null;
      const copies = await everyPoint(deps, c, { should: COPY_LINK_FIELDS.map((key) => ({ key, match: { value: id } })) });
      return [...(own ? [own] : []), ...copies.filter((p) => pointId(p.id) !== id)];
    },
    cold: async () => { const p = await deps.postgres!.coldPoint(id); return p ? [p] : []; },
  });
  let rows = 0;
  if (deps.postgres) try { rows = await deps.postgres.episodeRows([id]); } catch (err) { unread.push(`mirrored episodes (Postgres): ${safeBackendError(err)}`); }
  const any = found.length > 0 || rows > 0;
  return {
    lines: [
      any ? `The memory ${id} is stored here:` : `No memory with the id ${id} was found.`,
      ...found.map((f) => `  ${f.where}${f.id === id ? "" : ` (copy ${f.id})`}${f.held ? ", contains one of the server's own credentials" : ""}`),
      ...(rows > 0 ? ["  mirrored episodes (Postgres)"] : []),
      ...(deps.postgres ? [] : ["Postgres is not configured here, so it was not looked at."]),
      ...unreadLines(unread),
      ...(any ? [`Nothing was changed. To delete it, its copies and its part of summaries: ${id} --confirm`] : []),
    ],
    code: any && unread.length === 0 ? 0 : 1,
  };
}

const LOOK_FIRST = "First look with --find, or with the id without --confirm: the id may belong to another memory by now.";
const ids = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x) => pointId(x) ?? "?");
const place = (x: Payload): string => [label(x.collection), pointId(x.memory_id ?? x.id), pointId(x.entry_id) && `entry ${pointId(x.entry_id)}`, x.field !== undefined && field(x.field)].filter(Boolean).join(" ");

/**
 * Every field the delete can answer with. A field with a text says that something was left, could not be checked, or went
 * beyond the memory itself: then the delete is not a plain success. Null: read in remove(), or nothing to look at.
 * A field that is not here is named and is not a success either; tests/forget-by-id.test.ts compares the list with the handler.
 */
export const ANSWER_FIELDS: Record<string, ((value: unknown, answer: Payload) => string[]) | null> = {
  success: null, mode: null, deleted: null, deleted_from: null, copies_deleted: null, summaries_rewritten: null, summaries_deleted: null,
  failed: null, finished: null, still_present: null, errors: null, removed: null, covers: null, message: null, searched_only: null,
  audit_entries_stripped: null, conflict_reasons_stripped: null, previews_stripped: null, tool_records_stripped: null,
  recall_traces_stripped: null, workflow_results_deleted: null,
  // These explain or count the field they are named after.
  audit_note: null, self_assessments_note: null, newer_left_note: null, may_quote_count: null,
  other_text_removed: (v) => list(v).map((x) => `Text of other memories went too: the merged memory ${pointId(x.id) ?? "?"} had it in one part with the deleted text. What it had of ${ids(x.of).join(", ")} is gone. If you still have that text elsewhere, store it again.`),
  merged_to_check: (v) => list(v).map((x) => `Not separated: the merged memory ${pointId(x.id) ?? "?"} may hold its text. ${x.not_read === true ? "Whether the other memories in it still exist could not be read." : "Store the part you want to keep as a new memory, delete that one too, then repeat this."}`),
  parts_left: (v) => list(v).map((x) => `Kept: the merged memory ${pointId(x.id) ?? "?"} has a part of ${pointId(x.part_of) ?? "?"}, which is still a memory.`),
  sources_not_deleted: (v) => [...new Set(Object.values((v ?? {}) as Payload).flatMap(ids))].map((x) => `Not deleted: ${x}, which it was made from.`),
  newer_left: (v) => ids(v).map((x) => `Kept: another memory has the id ${x} now. Texts made from the deleted one under this id were not looked for.`),
  may_quote: (v, r) => [
    ...list(v).map((x) => `May quote it: ${place(x)}`),
    ...(typeof r.may_quote_count === "number" && r.may_quote_count > list(v).length ? [`May quote it: ${r.may_quote_count - list(v).length} more`] : []),
  ],
  self_assessments_to_check: (v) => ids(v).map((x) => `Left: the self_assess record ${x} has a short text that the memory had too, perhaps by chance. Look at it.`),
  kept_for_unfinished: (v) => ids(v).map((x) => `Its text is still kept for the unfinished delete of ${x}. To finish that one: ${x} --confirm. ${LOOK_FIRST}`),
  earlier_wording_not_checked: (v) => ids(v).map((x) => `Not looked for: what ${x} said before an edit in the dashboard. Other memories may still quote that.`),
  audit_entries_missing: (v) => [`Not on record: ${typeof v === "number" ? v : "some"} audit entries of this delete could not be confirmed as written.`],
  not_started: () => ["Nothing was removed from the memory collections."],
  invalid: () => ["The delete did not accept the id."],
  search_unfinished: () => ["Other records that may quote it were not all looked at."],
  record_missing: () => ["The record of this delete could not be written, so a move at the same time may have left a copy."],
};
/** The class of a failure in the handler's own sentence. Only these words are taken over: the rest can quote a store. */
const causeIn = (error: unknown): string => {
  const text = String(error), http = /^Qdrant error: (\d{3})\b/.exec(text);
  const said = http ? `HTTP ${http[1]}` : /\b(?:HTTP \d{3}|SQLSTATE [0-9A-Z]{5}|ECONN[A-Z]{1,10}|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|timeout|malformed answer|credential in answer)\b/.exec(text)?.[0];
  return said ? `: ${said}` : "";
};
const leftLines = (r: Payload): string[] => Object.entries(r).flatMap(([name, value]) => {
  if (!Object.hasOwn(ANSWER_FIELDS, name)) return [`The delete also reported ${field(name)}, which this command does not know. Look at the release notes.`];
  const say = ANSWER_FIELDS[name];
  const lines = say ? say(value, r) : [];
  return say && lines.length === 0 ? [`The delete also reported ${name}.`] : lines;
});

const PLAIN_SUCCESS = /^Deleted \d+ memories\. (?:Finished \d+ earlier delete\(s\)\. )?\d+ not found\.(?: For the ids that were not found, their delete is on record\.)?$/;
/** The handler's own message, when it says more than a plain success. An id in it that is none can be stored text: it is left out. */
function messageLines(r: Payload): string[] {
  if (typeof r.message !== "string" || PLAIN_SUCCESS.test(r.message)) return [];
  const named = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" ? [x] : named(x)))
    : v !== null && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => (k === "part_of" && typeof x === "string" ? [x] : named(x))) : []);
  const hidden = named(r).filter((x) => x !== "" && pointId(x) === null).sort((a, b) => b.length - a.length);
  return [`The delete says: ${hidden.reduce((text, x) => text.replaceAll(x, "?"), r.message)}`];
}

/** What the audit log says of deletes of this id: whether there was one, and the other ids its copies had. */
async function onRecord(deps: ForgetByIdDeps, id: string): Promise<{ any: boolean; copies: string[] }> {
  const entries = await everyPoint(deps, "audit_log", { should: ["details.memory_id", "details.original_id"].map((key) => ({ key, match: { value: id } })) });
  // An entry with `summary` is about a text made from several memories, not about a copy.
  const about = entries.map((e) => e.payload).filter((p) => ["forget", "cascading_delete", "dashboard_delete"].includes(String(p?.action)))
    .map((p) => (p?.details ?? {}) as Payload).filter((d) => d.summary === undefined);
  return { any: about.length > 0, copies: [...new Set(about.map((d) => pointId(d.memory_id)).filter((x): x is string => x !== null && x !== id))] };
}

async function remove(deps: ForgetByIdDeps, id: string): Promise<Said> {
  let r: Payload = {}, failed = "";
  try { r = await deps.forgetById(id); } catch (err) { failed = safeBackendError(err); }
  const copies = lists(r.copies_deleted), from = r.deleted_from as Record<string, unknown> | undefined;
  // An id that a newer memory has now keeps its row. Only a finished delete has looked for all of those.
  const newer = r.newer_left === undefined ? [] : Array.isArray(r.newer_left) && r.newer_left.every((x) => pointId(x) !== null) ? idsOf(r.newer_left) : null;
  const now = [...new Set([id, ...copies.map((c) => pointId(c.id)).filter((x): x is string => x !== null)])].filter((x) => !newer?.includes(x));
  const again = (of: string[]): string[] => (of.length > 0 ? [...of.map((x) => `  ${x} --confirm`), LOOK_FIRST] : []);
  let rows = 0;
  const mirror: string[] = [];
  const inStores = idsOf(r.deleted).length > 0;
  if (deps.postgres && (r.success !== true || newer === null)) {
    const others = now.filter((x) => x !== id);
    mirror.push("No row was deleted from the mirrored episodes in Postgres: it is not known whether another memory has one of the ids now. Repeat this delete first.",
      ...(others.length > 0 ? ["After that, for the rows of its copies:", ...again(others)] : []));
  } else if (deps.postgres) {
    // Copies that an earlier run deleted are not in this answer. Their ids are in the audit log; their rows are named, not
    // deleted: an id can belong to another memory by now.
    let past: { any: boolean; copies: string[] } | null = null;
    try { past = await onRecord(deps, id); } catch (err) { mirror.push(`Not known: whether an earlier delete left rows of copies among the mirrored episodes. The audit log could not be read: ${safeBackendError(err)}`); }
    const earlier = (past?.copies ?? []).filter((x) => !now.includes(x) && !newer?.includes(x));
    try {
      rows = await deps.postgres.episodeRows(now, true);
      const left: string[] = [];
      for (const x of earlier) if (await deps.postgres.episodeRows([x]) > 0) left.push(x);
      if (left.length > 0) mirror.push("Still among the mirrored episodes in Postgres: rows of copies that an earlier run deleted. To delete them, run:", ...again(left));
      if (past && !past.any && !inStores && rows > 0) mirror.push("Not known: whether it had copies under other ids. The audit log has no delete of it. If an earlier run named other ids, run the command for each of them.");
    } catch (err) {
      mirror.push(`The mirrored episodes in Postgres were not all changed: ${safeBackendError(err)}. When Postgres answers again, run each of these:`, ...again([...now, ...earlier]));
    }
  }
  const own = Object.values(from ?? {}).flatMap((v) => (Array.isArray(v) ? v : []));
  const gone = inStores || idsOf(r.finished).length > 0 || rows > 0;
  const left = [
    ...leftLines(r),
    ...(deps.postgres ? (newer ?? []).map((x) => `Kept: the row of ${x} among the mirrored episodes in Postgres, if there is one.`) : []),
    ...messageLines(r),
  ];
  const incomplete = r.success !== true || mirror.length > 0;
  return {
    lines: [
      incomplete ? `INCOMPLETE: the delete of ${id} did not finish. ${[...(r.success !== true ? ["Run the same command again."] : []), ...(mirror.length > 0 ? ["See below for the mirrored episodes."] : [])].join(" ")}`
        : !gone ? `No memory with the id ${id} was found.`
        : left.length > 0 ? `DELETED, WITH SOMETHING TO CHECK: ${id}. See below.` : `Deleted: ${id}`,
      ...own.map((c) => `  from ${label(c)}`),
      ...copies.map((c) => `  copy ${pointId(c.id) ?? "?"} from ${label(c.collection)}`),
      ...lists(r.summaries_rewritten).map((c) => `  its part of the summary ${pointId(c.id) ?? "?"} in ${label(c.collection)}`),
      ...lists(r.summaries_deleted).map((c) => `  the summary ${pointId(c.id) ?? "?"} in ${label(c.collection)}`),
      ...(rows > 0 ? [`  from the mirrored episodes in Postgres: ${rows}`] : []),
      ...(deps.postgres ? [] : ["Postgres is not configured here, so nothing was removed there."]),
      ...(failed ? [`The delete failed: ${failed}`] : []),
      ...mirror,
      ...Object.values((r.still_present ?? {}) as Payload).flatMap((v) => (Array.isArray(v) ? v : [])).map((c) => `Still there: ${label(String(c).split(":")[0])}`),
      ...list(r.errors).map((e) => `Not finished in ${label(e.collection)}${pointId(e.id) ? ` (${pointId(e.id)})` : ""}${causeIn(e.error)}`),
      ...left,
      ...(gone ? ["To see whether other memories contain one of the server's credentials: --find", NOT_COVERED] : []),
    ],
    code: incomplete || !gone || left.length > 0 ? 1 : 0,
  };
}

type Out = (line: string) => void;
/** 0: done. 1: not found, not read whole, not finished, or something is left to check. 2: wrong use. */
export async function runCli(argv: string[], load: () => Promise<ForgetByIdDeps>, out: Out, err: Out): Promise<number> {
  const args = parseArgs(argv);
  if ("error" in args) { err(`${args.error}\n\n${HELP}`); return 2; }
  if ("help" in args) { out(HELP); return 0; }
  try {
    const deps = await load();
    // In team mode a memory can belong to a person, and the operator removes it all the same.
    const said = await asSystem(() => readingHeldCredentials(() => ("find" in args ? find(deps) : args.confirm ? remove(deps, args.id) : show(deps, args.id))));
    const text = said.lines.join("\n");
    // Every part is checked above. A name that is a credential all the same is not printed.
    out(bodyTextEchoesCredential(text) ? "The result is not shown: it would contain a credential of the server." : text);
    return said.code;
  } catch (e) {
    err(`forget-by-id: ${safeBackendError(e)}`);
    return 1;
  }
}

export async function defaultDeps(): Promise<ForgetByIdDeps> {
  const { forgetById, settleDeps } = await import("./index.js");
  const { coldMemories, coldPoint, coldPointsWith, coldTierConfigured } = await import("./postgres-cold.js");
  const { episodeRows } = await import("./postgres-mirror.js");
  return {
    getPoint: settleDeps.getPoint, scrollPoints: settleDeps.scrollPoints, forgetById,
    postgres: coldTierConfigured() ? {
      coldPoint, episodeRows,
      // The rows that coldMemories leaves out, superseded and retired ones, all have one of these two fields.
      coldPoints: async () => {
        const rows = await coldMemories();
        for (let from = ""; ;) {
          const page = await coldPointsWith(["status", "retired_by_rollback"], 500, from);
          rows.push(...page);
          const last = page.at(-1)?.id;
          if (page.length < 500 || last === undefined || last === from) return rows;
          from = last;
        }
      },
    } : null,
  };
}

const isDirectRun = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isDirectRun) {
  // What the server's modules say at their start and on the way is not part of the answer.
  console.error = console.warn = console.log = () => {};
  void runCli(process.argv.slice(2), defaultDeps, (l) => process.stdout.write(`${l}\n`), (l) => process.stderr.write(`${l}\n`))
    .then((code) => process.exit(code));
}
