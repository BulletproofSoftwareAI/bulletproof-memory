// tests/recall-eval/lib/questions.ts — question file loader and validator
// (see tests/recall-eval/README.md).
//
// loadQuestions collects every problem before throwing, so one run shows the
// whole list. Each line is prefixed with the question id (or `#<index>` when
// the id itself is unusable; `file` for top-level problems).

import { maskText } from "../../../src/past-sessions/mask.js";
import { GROUPS, type Group, type Question, type QuestionFile } from "./types.js";

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

// Full ISO 8601 datetime with `Z` or a numeric offset; a bare date or a
// zoneless time would be read in the machine's local zone.
const ISO_DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(:(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

// The date and time parts are checked numerically: Date.parse accepts some
// impossible values (24:00, day 30 of February) and rolls them over.
function isoDatetime(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = ISO_DATETIME.exec(v);
  if (!m) return false;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const second = m[7] === undefined ? 0 : Number(m[7]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  return !Number.isNaN(Date.parse(v));
}

// A real calendar date in YYYY-MM-DD form (rejects 2026-13-40, 2026-02-30).
function isoDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function validateQuestion(raw: unknown, index: number, problems: string[]): Question | null {
  if (!isObject(raw)) {
    problems.push(`#${index}: question must be an object`);
    return null;
  }
  const label = nonEmptyString(raw.id) ? raw.id : `#${index}`;
  const bad = (msg: string): void => {
    problems.push(`${label}: ${msg}`);
  };
  const before = problems.length;

  if (!nonEmptyString(raw.id)) bad("id must be a non-empty string");

  const group = raw.group;
  if (typeof group !== "string" || !(GROUPS as readonly string[]).includes(group)) {
    bad(`group must be one of ${GROUPS.join(", ")} (got ${JSON.stringify(group)})`);
  }

  if (!nonEmptyString(raw.query)) bad("query must be a non-empty string");

  const scope = raw.scope;
  const hasProject = isObject(scope) && "project" in scope;
  const hasAll = isObject(scope) && "include_all_projects" in scope;
  if (!isObject(scope) || hasProject === hasAll) {
    bad("scope must have exactly one of project or include_all_projects: true");
  } else if (hasProject && !nonEmptyString(scope.project)) {
    bad("scope.project must be a non-empty string");
  } else if (hasAll && scope.include_all_projects !== true) {
    bad("scope.include_all_projects must be true");
  }

  const answer = raw.answer;
  if (!isObject(answer)) {
    bad("answer must be an object");
  } else {
    if (!nonEmptyString(answer.summary)) bad("answer.summary must be a non-empty string");

    const phrases = answer.phrases;
    if (!Array.isArray(phrases) || phrases.length === 0) {
      bad("answer.phrases must be a non-empty array of phrase groups");
    } else {
      phrases.forEach((grp, gi) => {
        if (!Array.isArray(grp) || grp.length === 0) {
          bad(`answer.phrases[${gi}] must be a non-empty array of phrases`);
          return;
        }
        grp.forEach((p, pi) => {
          if (!nonEmptyString(p)) {
            bad(`answer.phrases[${gi}][${pi}] must be a non-empty string`);
            return;
          }
          // The sessions tools mask their output; a phrase that masking
          // rewrites can never match session text.
          const masked = maskText(p);
          if (masked.text !== p) {
            bad(
              `answer.phrases[${gi}][${pi}] would be masked (${masked.categories.join(", ")}) and could never match session text`,
            );
          }
        });
      });
    }

    const stale = answer.stale_phrases;
    if (group === "stale") {
      if (!Array.isArray(stale) || stale.length === 0) {
        bad("answer.stale_phrases must be a non-empty array in the stale group");
      } else {
        stale.forEach((p, pi) => {
          if (!nonEmptyString(p)) bad(`answer.stale_phrases[${pi}] must be a non-empty string`);
        });
      }
    } else if (stale !== undefined) {
      bad("answer.stale_phrases is only allowed in the stale group");
    }
  }

  if (typeof raw.origin !== "string") bad("origin must be a string");
  if (typeof raw.verified_on !== "string") bad("verified_on must be a string");
  if (typeof raw.approved !== "boolean") bad("approved must be a boolean");
  if (raw.approved === true && typeof raw.verified_on === "string" && !isoDate(raw.verified_on)) {
    bad("verified_on must be a YYYY-MM-DD date when approved is true");
  }

  if (problems.length !== before) return null;

  const a = answer as Record<string, unknown>;
  const out: Question = {
    id: raw.id as string,
    group: group as Group,
    query: raw.query as string,
    scope: hasProject ? { project: (scope as { project: string }).project } : { include_all_projects: true },
    answer: {
      summary: a.summary as string,
      phrases: (a.phrases as string[][]).map((g) => [...g]),
    },
    origin: raw.origin as string,
    verified_on: raw.verified_on as string,
    approved: raw.approved as boolean,
  };
  if (group === "stale") out.answer.stale_phrases = [...(a.stale_phrases as string[])];
  return out;
}

/**
 * Parse and validate a questions file. Throws an Error whose message lists
 * every problem, one per line, prefixed with the question id.
 */
export function loadQuestions(text: string): QuestionFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never the parser's message: it quotes file content (answers).
    throw new Error("questions file is not valid JSON");
  }
  if (!isObject(parsed)) {
    throw new Error("file: must be an object { drafting_started_at, questions }");
  }

  const problems: string[] = [];
  const drafting = parsed.drafting_started_at;
  if (!isoDatetime(drafting)) {
    problems.push("file: drafting_started_at must be an ISO 8601 datetime with Z or a numeric offset");
  }

  const questions: Question[] = [];
  if (!Array.isArray(parsed.questions)) {
    problems.push("file: questions must be an array");
  } else {
    const seen = new Set<string>();
    parsed.questions.forEach((raw, i) => {
      if (isObject(raw) && nonEmptyString(raw.id)) {
        if (seen.has(raw.id)) problems.push(`${raw.id}: duplicate id`);
        seen.add(raw.id);
      }
      const q = validateQuestion(raw, i, problems);
      if (q) questions.push(q);
    });
  }

  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { drafting_started_at: drafting as string, questions };
}

/** The questions that are scored: `approved: true` only. */
export function approved(file: QuestionFile): Question[] {
  return file.questions.filter((q) => q.approved === true);
}
