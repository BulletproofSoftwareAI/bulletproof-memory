// The one-time cleaning of audit entries that versions before the content-free log wrote (audit-text.ts).
// It counts, and changes something only with `apply` and a backup file. Run by the operator: src/audit-clean-cli.ts.
//
// First everything is read. With `apply`, each entry that would change is written to the backup, the file is read again
// and compared, and only then do the changes begin. What is changed is what the backup holds, and only while the entry is
// still as it was read.
import { closeSync, createReadStream, fsyncSync, openSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { auditDetails, auditKeyConfigured, auditVectorText, contentFree, fingerprint, fingerprintOfDigest } from "./audit-text.js";
import { NOTE_ACTION } from "./deletion-note.js";
import { keepWording, wordingOf } from "./earlier-wordings.js";
import { CONTENT_FREE, UNSETTLED } from "./erasure.js";
import { sameEntry } from "./stored-text.js";
import type { OpenDeleteDeps } from "./open-delete.js";
import type { ReadableTrace } from "./recall-trace.js";

type Payload = Record<string, unknown>;
type PointId = string | number;
export const AUDIT_LOG = "audit_log";
export const RECALL_TRACE = "audit.recall_trace";
const PAGE = 256;

export interface AuditCleanDeps extends Pick<OpenDeleteDeps, "storePoint" | "createCollection"> {
  scrollPoints: (collection: string, filter?: any, limit?: number, offset?: any) => Promise<unknown[]>;
  getPoint: (collection: string, id: any) => Promise<unknown>;
  generateEmbedding: (text: string) => Promise<number[] | null>;
  /** Replaces an entry only while it is as it was `read` (index.ts replaceAuditEntry). */
  replaceAuditEntry: (id: string, embedding: number[] | null, read: Payload, entry: Payload) => Promise<boolean>;
  /** The recall records that hold a readable query or a plain digest, page by page; null when Postgres is not configured. */
  readableTraces: () => AsyncIterable<ReadableTrace> | null;
  replaceTraceQuery: (trace: ReadableTrace, query: string) => Promise<boolean>;
}
export interface AuditCleanResult {
  entries_read: number;
  /** Entries of earlier versions, by action. */
  to_clean: Record<string, number>;
  /** Those of them that hold text; the others get a new vector and the mark only. */
  with_text: number;
  /** Entries with a plain digest of a text, which a delete of an earlier version left there. */
  with_digest: number;
  /** Null: Postgres is not configured, so nothing was looked at. */
  recall_queries: number | null;
  recall_digests: number;
  /** Entries whose writer is still comparing them with a running delete. */
  in_use: number;
  applied: null | { backup: string; entries: number; recall_queries: number; changed_since: number; errors: string[] };
}
/** The request cannot be carried out as given; nothing was changed. */
export class AuditCleanRefused extends Error {}

/** What the log uses to find and count entries. The writers never put memory text there. */
const KEPT = new Set(["action", "timestamp", "session_id", "project", "sensitivity", "tool", "source"]);

const PLAIN_DIGEST = /^sha256:[0-9a-f]{64}$/, HEX = /^[0-9a-f]{64}$/;
/** Digests of the program's own files and versions: compared with those files, and no memory text. */
const PROGRAM_DIGEST = /^(?:manifest|snapshot|config|fixture|input_schema)_sha256$|(?:^|_)(?:version|digest)$/;
/** `v` with the key put over each plain digest of a text: `sha256:<hex>`, and the bare digits under `<field>_sha256`. */
function keyDigests(v: unknown, key = ""): unknown {
  if (typeof v === "string") {
    if (PROGRAM_DIGEST.test(key)) return v;
    return PLAIN_DIGEST.test(v) ? fingerprintOfDigest(v) : key.endsWith("_sha256") && HEX.test(v) ? fingerprintOfDigest(`sha256:${v}`) : v;
  }
  if (Array.isArray(v)) return v.map((e) => keyDigests(e, key));
  return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keyDigests(x, k)])) : v;
}
const hasDigest = (payload: Payload): boolean => JSON.stringify(keyDigests(payload)) !== JSON.stringify(payload);

/** The entry as this version would have written it, or null when there is nothing to do. */
export function cleanEntry(payload: Payload): Payload | null {
  if (payload.action === NOTE_ACTION) return null; // a delete note has ids and times only
  const clean = withoutText(payload);
  return clean || hasDigest(payload) ? keyDigests(clean ?? payload) as Payload : null;
}
function withoutText(payload: Payload): Payload | null {
  if (payload[CONTENT_FREE] === true) return null;
  const out: Payload = {};
  for (const [k, v] of Object.entries(payload)) out[k] = k === "details" ? (v && typeof v === "object" && !Array.isArray(v) ? auditDetails(payload.action, v) : contentFree(v)) : KEPT.has(k) ? v : contentFree(v, k);
  return { ...out, [CONTENT_FREE]: true };
}

async function* auditEntries(deps: Pick<AuditCleanDeps, "scrollPoints">): AsyncGenerator<{ id: PointId; payload: Payload }> {
  let offset: PointId | undefined;
  for (;;) {
    const points = await deps.scrollPoints(AUDIT_LOG, undefined, PAGE, offset) as Array<{ id: PointId; payload?: Payload }>;
    for (const p of points) if (offset === undefined || String(p.id) !== String(offset)) yield { id: p.id, payload: p.payload ?? {} };
    const last = points.at(-1)?.id;
    if (points.length < PAGE || last === undefined || String(last) === String(offset)) return;
    offset = last;
  }
}

const say = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function cleanAudit(deps: AuditCleanDeps, options: { apply: boolean; backup?: string }): Promise<AuditCleanResult> {
  const out: AuditCleanResult = { entries_read: 0, to_clean: {}, with_text: 0, with_digest: 0, recall_queries: null, recall_digests: 0, in_use: 0, applied: null };
  let file: number | null = null;
  if (options.apply) {
    if (!options.backup) throw new AuditCleanRefused("--apply needs --backup <file>: the entries are written there before the first change");
    if (!auditKeyConfigured()) throw new AuditCleanRefused("BPM_AUDIT_KEY is not set: fingerprints made now could never be compared with later ones. Set it first (bash init/ensure-secrets.sh)");
    try {
      file = openSync(options.backup, "wx", 0o600); // never over a file that is there
    } catch (err) {
      throw new AuditCleanRefused(`the backup file cannot be created: ${say(err)}`);
    }
  }
  let kept = 0;
  const keep = (record: Payload): void => {
    kept++;
    if (file === null) return;
    const line = Buffer.from(`${JSON.stringify(record)}\n`);
    for (let at = 0; at < line.length;) at += writeSync(file, line, at);
  };
  try {
    for await (const { id, payload } of auditEntries(deps)) {
      out.entries_read++;
      if (!cleanEntry(payload)) continue;
      if (payload[UNSETTLED] !== undefined) { out.in_use++; continue; }
      const clean = withoutText(payload), action = typeof payload.action === "string" ? payload.action : "(no action)";
      if (clean) out.to_clean[action] = (out.to_clean[action] ?? 0) + 1;
      if (clean && JSON.stringify({ ...payload, [CONTENT_FREE]: true }) !== JSON.stringify(clean)) out.with_text++;
      if (hasDigest(payload)) out.with_digest++;
      keep({ collection: AUDIT_LOG, id, payload });
    }
    const traces = deps.readableTraces();
    if (traces) {
      out.recall_queries = 0;
      for await (const trace of traces) {
        if (PLAIN_DIGEST.test(trace.query)) out.recall_digests++; else out.recall_queries++;
        keep({ collection: RECALL_TRACE, id: trace.trace_id, payload: { query: trace.query } });
      }
    }
    if (file !== null) fsyncSync(file);
  } finally {
    if (file !== null) closeSync(file);
  }
  if (!options.apply || !options.backup) return out;

  let there = 0;
  for await (const _ of backupLines(options.backup)) there++;
  if (there !== kept) throw new Error(`the backup holds ${there} of ${kept} records; nothing was changed`);

  const applied = out.applied = { backup: options.backup, entries: 0, recall_queries: 0, changed_since: 0, errors: [] as string[] };
  const vectors = new Map<string, number[] | null>();
  for await (const { collection, id, payload } of backupLines(options.backup)) {
    try {
      if (collection === RECALL_TRACE) {
        const query = String(payload.query);
        if (await deps.replaceTraceQuery({ trace_id: String(id), query }, PLAIN_DIGEST.test(query) ? fingerprintOfDigest(query) : fingerprint(query))) applied.recall_queries++; else applied.changed_since++;
        continue;
      }
      const text = auditVectorText(payload.action);
      // Without an embedding the entry gets the neutral vector: the old one was made from the text.
      if (!vectors.has(text)) vectors.set(text, text ? await deps.generateEmbedding(text).catch(() => null) : null);
      // The store compares only an entry's own text fields; what is deeper in it is compared here, right before the write.
      const now = (await deps.getPoint(AUDIT_LOG, id) as { payload?: Payload } | null)?.payload;
      const wording = now && payload.details && typeof payload.details === "object" ? wordingOf(String(payload.action), payload.details as Payload, String(payload.timestamp), payload) : null;
      if (wording && sameEntry(now!, payload)) await keepWording(deps, id, wording); // a later delete still has to find who quotes it
      if (now && sameEntry(now, payload) && await deps.replaceAuditEntry(String(id), vectors.get(text)!, payload, cleanEntry(payload)!)) applied.entries++; else applied.changed_since++;
    } catch (err) {
      applied.errors.push(`${collection}/${id}: ${say(err)}`);
      if (applied.errors.length >= 20) { applied.errors.push("stopped after 20 errors"); break; }
    }
  }
  return out;
}

async function* backupLines(path: string): AsyncGenerator<{ collection: string; id: PointId; payload: Payload }> {
  for await (const line of createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity })) if (line) yield JSON.parse(line);
}
