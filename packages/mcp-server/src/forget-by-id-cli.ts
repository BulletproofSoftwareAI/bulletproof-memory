// `node dist/forget-by-id-cli.js` (npm run memory:forget-by-id): removes one memory by its id, also one that no tool and no page
// can read or delete because it contains a credential the server holds (backend-error.ts refuses such an answer whole).
// It never prints what a memory says: its output is made of ids, collection names, field names, counts and its own words.
// Never run by the server.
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

async function remove(deps: ForgetByIdDeps, id: string): Promise<Said> {
  let r: Payload = {}, failed = "";
  try { r = await deps.forgetById(id); } catch (err) { failed = safeBackendError(err); }
  const copies = lists(r.copies_deleted), from = r.deleted_from as Record<string, unknown> | undefined;
  const ids = [...new Set([id, ...copies.map((c) => pointId(c.id)).filter((x): x is string => x !== null)])];
  let rows = 0, mirror = "";
  if (deps.postgres) try { rows = await deps.postgres.episodeRows(ids, true); } catch (err) { mirror = safeBackendError(err); }
  const own = Object.values(from ?? {}).flatMap((v) => (Array.isArray(v) ? v : []));
  const quotes = list(r.may_quote), parts = list(r.parts_left), merged = list(r.merged_to_check), errors = list(r.errors);
  const sources = Object.values((r.sources_not_deleted ?? {}) as Payload).flatMap(idsOf);
  const gone = idsOf(r.deleted).length > 0 || idsOf(r.finished).length > 0 || rows > 0;
  const incomplete = r.success !== true || mirror !== "";
  const place = (x: Payload): string => [label(x.collection), pointId(x.memory_id ?? x.id), pointId(x.entry_id) && `entry ${pointId(x.entry_id)}`, x.field !== undefined && field(x.field)].filter(Boolean).join(" ");
  return {
    lines: [
      incomplete ? `INCOMPLETE: the delete of ${id} did not finish. Run the same command again.` : gone ? `Deleted: ${id}` : `No memory with the id ${id} was found.`,
      ...own.map((c) => `  from ${label(c)}`),
      ...copies.map((c) => `  copy ${pointId(c.id) ?? "?"} from ${label(c.collection)}`),
      ...lists(r.summaries_rewritten).map((c) => `  its part of the summary ${pointId(c.id) ?? "?"} in ${label(c.collection)}`),
      ...lists(r.summaries_deleted).map((c) => `  the summary ${pointId(c.id) ?? "?"} in ${label(c.collection)}`),
      ...(rows > 0 ? [`  from the mirrored episodes in Postgres: ${rows}`] : []),
      ...(deps.postgres ? [] : ["Postgres is not configured here, so nothing was removed there."]),
      ...(failed ? [`The delete failed: ${failed}`] : []),
      ...(mirror ? [`The mirrored episodes in Postgres were not changed: ${mirror}`] : []),
      ...Object.values((r.still_present ?? {}) as Payload).flatMap((v) => (Array.isArray(v) ? v : [])).map((c) => `Still there: ${label(String(c).split(":")[0])}`),
      ...errors.map((e) => `Not finished in ${label(e.collection)}${pointId(e.id) ? ` (${pointId(e.id)})` : ""}`),
      ...merged.map((m) => `Not separated: the merged memory ${pointId(m.id) ?? "?"} may hold its text. Delete that one too, then repeat this.`),
      ...parts.map((p) => `Kept: the merged memory ${pointId(p.id) ?? "?"} has a part of ${pointId(p.part_of) ?? "?"}, which is still a memory.`),
      ...[...new Set(sources)].map((s) => `Not deleted: ${s}, which it was made from.`),
      ...quotes.map((q) => `May quote it: ${place(q)}`),
      ...(typeof r.may_quote_count === "number" && r.may_quote_count > quotes.length ? [`May quote it: ${r.may_quote_count - quotes.length} more`] : []),
      ...(gone ? ["To see whether other memories contain one of the server's credentials: --find", NOT_COVERED] : []),
    ],
    code: incomplete || !gone ? 1 : 0,
  };
}

type Out = (line: string) => void;
/** 0: done. 1: not found, not read whole or not finished. 2: wrong use. */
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
    return import.meta.url === (process.argv[1] ? new URL(`file://${process.argv[1]}`).href : "");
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
