// tests/recall-eval-questions.test.ts — recall test set (question file).
//
// Drives tests/recall-eval/lib/questions.ts. Every fixture is SYNTHETIC
// (example.com, EXAMPLE placeholders). Never paste real memory or transcript
// text into this file.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadQuestions, approved } from "./recall-eval/lib/questions.js";
import { GROUPS } from "./recall-eval/lib/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = join(__dirname, "recall-eval", "questions.example.json");

function question(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "RE-X",
    group: "decision",
    query: "which relay host did we settle on for EXAMPLE",
    scope: { project: "example-project" },
    answer: { summary: "The EXAMPLE relay runs on relay.example.com.", phrases: [["relay.example.com"]] },
    origin: "memory EXAMPLE-0001",
    verified_on: "2026-12-07",
    approved: true,
    ...overrides,
  };
}

function file(questions: unknown[], drafting: unknown = "2026-12-07T10:00:00Z"): string {
  return JSON.stringify({ drafting_started_at: drafting, questions });
}

function errorOf(text: string): string {
  try {
    loadQuestions(text);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("loadQuestions did not throw");
}

describe("loadQuestions", () => {
  it("loads the example file", () => {
    const qf = loadQuestions(readFileSync(EXAMPLE, "utf8"));
    expect(qf.questions.length).toBe(4);
    for (const g of GROUPS) {
      expect(qf.questions.filter((q) => q.group === g).length).toBe(1);
    }
  });

  it("rejects unknown group", () => {
    expect(errorOf(file([question({ group: "trivia" })]))).toContain("RE-X: group");
  });

  it("rejects duplicate ids", () => {
    const msg = errorOf(file([question(), question()]));
    expect(msg).toMatch(/RE-X: .*duplicate/);
  });

  it("rejects a phrase group that is empty or contains an empty phrase", () => {
    const emptyGroup = question({ answer: { summary: "s", phrases: [[]] } });
    expect(errorOf(file([emptyGroup]))).toMatch(/RE-X: answer\.phrases/);
    const emptyPhrase = question({ answer: { summary: "s", phrases: [["relay.example.com", ""]] } });
    expect(errorOf(file([emptyPhrase]))).toMatch(/RE-X: answer\.phrases/);
    const noGroups = question({ answer: { summary: "s", phrases: [] } });
    expect(errorOf(file([noGroups]))).toMatch(/RE-X: answer\.phrases/);
  });

  it("rejects stale_phrases outside the stale group, and a stale question without stale_phrases", () => {
    const misplaced = question({
      answer: { summary: "s", phrases: [["relay.example.com"]], stale_phrases: ["old.example.com"] },
    });
    expect(errorOf(file([misplaced]))).toMatch(/RE-X: answer\.stale_phrases/);
    const missing = question({ group: "stale" });
    expect(errorOf(file([missing]))).toMatch(/RE-X: answer\.stale_phrases/);
    const empty = question({
      group: "stale",
      answer: { summary: "s", phrases: [["relay.example.com"]], stale_phrases: [] },
    });
    expect(errorOf(file([empty]))).toMatch(/RE-X: answer\.stale_phrases/);
  });

  it("rejects a question whose scope has neither project nor include_all_projects: true", () => {
    expect(errorOf(file([question({ scope: {} })]))).toContain("RE-X: scope");
    expect(errorOf(file([question({ scope: { include_all_projects: false } })]))).toContain("RE-X: scope");
    expect(errorOf(file([question({ scope: { project: "" } })]))).toContain("RE-X: scope");
    expect(() => loadQuestions(file([question({ scope: { include_all_projects: true } })]))).not.toThrow();
  });

  it("rejects a scope that has both project and include_all_projects", () => {
    const both = question({ scope: { project: "example-project", include_all_projects: true } });
    expect(errorOf(file([both]))).toContain("RE-X: scope");
  });

  it("keeps stale_phrases on a stale question", () => {
    const q = question({
      group: "stale",
      answer: { summary: "s", phrases: [["new.example.com"]], stale_phrases: ["old.example.com", "older.example.com"] },
    });
    const qf = loadQuestions(file([q]));
    expect(qf.questions[0].answer.stale_phrases).toEqual(["old.example.com", "older.example.com"]);
  });

  it("requires verified_on to be a YYYY-MM-DD date when approved is true", () => {
    for (const verified_on of ["", "  ", "7 Dec 2026", "2026-12-7", "2026-13-40", "2026-12-07T10:00:00Z"]) {
      expect(errorOf(file([question({ verified_on })]))).toContain("RE-X: verified_on");
    }
    expect(() => loadQuestions(file([question({ verified_on: "2026-12-07" })]))).not.toThrow();
    expect(() => loadQuestions(file([question({ approved: false, verified_on: "" })]))).not.toThrow();
  });

  it("rejects phrases that masking would alter", () => {
    const q = question({ answer: { summary: "s", phrases: [["ops@example.com"]] } });
    const msg = errorOf(file([q]));
    expect(msg).toContain("RE-X: answer.phrases");
    expect(msg).toContain("masked");
  });

  it("rejects a missing or unparseable drafting_started_at", () => {
    expect(errorOf(JSON.stringify({ questions: [question()] }))).toContain("drafting_started_at");
    expect(errorOf(file([question()], "not a date"))).toContain("drafting_started_at");
  });

  it("requires drafting_started_at to be a full ISO 8601 datetime with a zone", () => {
    for (const bad of ["1", "Dec 7", "2026-12-07", "2026-12-07T10:00", "2026-12-07 10:00:00Z", "2026-12-07T25:00:00Z"]) {
      expect(errorOf(file([question()], bad))).toContain("drafting_started_at");
    }
    for (const good of ["2026-12-07T10:00Z", "2026-12-07T10:00:00Z", "2026-12-07T10:00:00.123+01:00", "2026-12-07T10:00:00-05:30"]) {
      expect(loadQuestions(file([question()], good)).drafting_started_at).toBe(good);
    }
  });

  it("rejects drafting_started_at whose calendar date does not exist", () => {
    for (const bad of ["2026-02-30T00:00:00Z", "2026-02-29T00:00:00Z", "2026-04-31T00:00:00Z", "2026-13-01T00:00:00Z", "2026-00-10T00:00:00Z", "2026-12-00T00:00:00Z"]) {
      expect(errorOf(file([question()], bad))).toContain("drafting_started_at");
    }
    expect(loadQuestions(file([question()], "2028-02-29T00:00:00Z")).drafting_started_at).toBe("2028-02-29T00:00:00Z");
  });

  it("rejects drafting_started_at whose time is out of range", () => {
    for (const bad of ["2026-12-07T24:00:00Z", "2026-12-07T24:00Z", "2026-12-07T10:60:00Z", "2026-12-07T10:00:60Z"]) {
      expect(errorOf(file([question()], bad))).toContain("drafting_started_at");
    }
    expect(loadQuestions(file([question()], "2026-12-07T23:59:59Z")).drafting_started_at).toBe("2026-12-07T23:59:59Z");
  });

  it("lists every problem, one per line, each prefixed with its question id", () => {
    const msg = errorOf(file([question({ id: "RE-A", group: "trivia" }), question({ id: "RE-B", query: "" })]));
    const lines = msg.split("\n");
    expect(lines.some((l) => l.startsWith("RE-A: group"))).toBe(true);
    expect(lines.some((l) => l.startsWith("RE-B: query"))).toBe(true);
  });

  it("rejects text that is not JSON", () => {
    expect(() => loadQuestions("{ not json")).toThrow(/JSON/);
  });

  it("a JSON syntax error never quotes the file: the parser's message carries file content", () => {
    const msg = errorOf("Zebra-secret");
    expect(msg).toBe("questions file is not valid JSON");
    expect(msg).not.toContain("Zebra");
    expect(errorOf('{ "drafting_started_at": Zebra-secret }')).not.toContain("Zebra");
  });
});

describe("approved", () => {
  it("approved() keeps only approved: true", () => {
    const qf = loadQuestions(
      file([question({ id: "RE-1" }), question({ id: "RE-2", approved: false, verified_on: "" }), question({ id: "RE-3" })]),
    );
    expect(approved(qf).map((q) => q.id)).toEqual(["RE-1", "RE-3"]);
  });
});
