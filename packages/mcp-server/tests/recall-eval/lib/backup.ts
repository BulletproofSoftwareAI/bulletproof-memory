// tests/recall-eval/lib/backup.ts — keep a copy of every distinct questions.json
// (see tests/recall-eval/README.md).
//
// questions.json is gitignored, so this copy is its only history. Each copy is
// `questions-<YYYY-MM-DD>-<sha256 first 8>.json`, dated by the LOCAL calendar date. A copy is written when the content hash
// differs from the NEWEST backup (newest by the date in the file name, then by mtime), so
// going back to an older content writes again. When today's file for this hash already
// exists with the same bytes, that content is already kept and nothing is written. Files
// not named like a backup are ignored. Never throws; a failure is a warning.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BACKUP_NAME = /^questions-(\d{4}-\d{2}-\d{2})-([0-9a-f]{8})\.json$/;

/** YYYY-MM-DD of `d` in the machine's local time zone (file names: backups and results). */
export function localDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The sha8 of the newest backup in `dir`, or null when there is none. */
function newestSha8(dir: string): string | null {
  let best: { date: string; mtimeMs: number; name: string; sha8: string } | null = null;
  for (const name of readdirSync(dir)) {
    const m = BACKUP_NAME.exec(name);
    if (!m) continue;
    const cand = { date: m[1], mtimeMs: statSync(join(dir, name)).mtimeMs, name, sha8: m[2] };
    if (
      best === null
      || cand.date > best.date
      || (cand.date === best.date && (cand.mtimeMs > best.mtimeMs || (cand.mtimeMs === best.mtimeMs && cand.name > best.name)))
    ) {
      best = cand;
    }
  }
  return best === null ? null : best.sha8;
}

export function backupQuestions(
  questionsPath: string,
  backupDir: string | undefined,
  now: Date,
): { written: string | null; warning: string | null } {
  if (backupDir === undefined) return { written: null, warning: "no backup dir configured" };
  try {
    const bytes = readFileSync(questionsPath);
    const sha8 = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    if (newestSha8(backupDir) === sha8) return { written: null, warning: null };
    const target = join(backupDir, `questions-${localDate(now)}-${sha8}.json`);
    let existing: Buffer | null = null;
    try {
      existing = readFileSync(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw e;
    }
    if (existing !== null) {
      // Same day, same hash: kept already, unless the 8-char prefix collided.
      if (existing.equals(bytes)) return { written: null, warning: null };
      return { written: null, warning: "questions backup failed (sha8 collision with a different file)" };
    }
    writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
    return { written: target, warning: null };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    return { written: null, warning: `questions backup failed${code ? ` (${code})` : ""}` };
  }
}
