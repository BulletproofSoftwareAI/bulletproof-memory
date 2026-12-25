// The audit entries that the workflows write themselves hold no text of a tool's answer: it can quote memories.
// The nodes are run as published (activeVersion), and the editable copy must be the same.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type Json = Record<string, any>;
const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "workflows");
const MARK = "zanzibar-lantern";
const ID = "00000000-0000-4000-8000-000000000001";
const load = (file: string): Json => JSON.parse(readFileSync(join(DIR, file), "utf8"));

function run(code: string, input: Json, refs: Record<string, Json>): any {
  const $ = (name: string) => {
    if (!(name in refs)) throw new Error(`no ${name}`);
    const list = [{ json: refs[name] }];
    return { first: () => list[0], all: () => list, item: list[0] };
  };
  return new Function("$json", "$", "$input", code)(input, $, { first: () => ({ json: input }), all: () => [{ json: input }] });
}
const one = (r: any): Json => (Array.isArray(r) ? r[0] : r).json;

// Workflow, the node that reads the tool's answer, the node that builds the entry, the action, the tool nodes read by name.
const CASES: [string, string, string, string, string[]][] = [
  ["memory-memory-organize-clusters-weekly-sun-230am.json", "Combine Results", "Build Audit Point", "MEMORY_ORGANIZE", ["Call Organize Cluster"]],
  ["memory-formal-verify-weekly-sat-4am.json", "Parse Result", "Build Audit Point", "FORMAL_VERIFY_LIST", []],
  ["memory-semantic-diff-weekly-thu-3am.json", "Parse Result", "Build Audit Point", "SEMANTIC_DIFF", []],
  ["memory-red-team-scan-weekly-wed-2am.json", "Parse Result", "Build Audit Point", "RED_TEAM_SCAN", []],
  ["memory-self-assessment-report-weekly-tue-6am.json", "Parse Result", "Build Audit Point", "SELF_ASSESSMENT_WEEKLY", []],
  ["memory-compliance-dashboard-weekly-fri-7am.json", "Combine Results", "Build Audit Point", "COMPLIANCE_DASHBOARD", ["Call Compliance Overall"]],
];
const answer = { content: [{ type: "text", text: `the code word is ${MARK}` }] };
const node = (w: Json, name: string): Json => w.activeVersion.nodes.find((n: Json) => n.name === name);

describe("audit entries of the workflows", () => {
  it.each(CASES)("%s: neither the entry nor what is embedded holds the answer", (file, read, build, action, tools) => {
    const w = load(file);
    const parsed = one(run(node(w, read).parameters.jsCode, answer, Object.fromEntries(tools.map((t) => [t, answer]))));
    const prompt = new Function("$json", "$env", `return ${node(w, "Embed Audit").parameters.jsonBody.replace(/^=\{\{|\}\}$/g, "")}`)(parsed, {});
    expect(JSON.parse(prompt).prompt).toBe(action);
    const { point } = one(run(node(w, build).parameters.jsCode, { embedding: [0.1] }, { [read]: parsed }));
    expect(point.payload).toMatchObject({ action, content_free: true, timestamp: expect.any(String), source: "n8n_scheduled" });
    expect(JSON.stringify(point)).not.toContain(MARK);
  });

  it("the contradiction check keeps the counts and the ids", () => {
    const w = load("memory-contradiction-check-daily-100am.json");
    const found = { has_contradiction: true, count: 1, contradictions: [{ entity: `${MARK} gate`, existing_memory_id: ID, existing_content_preview: `about ${MARK}` }] };
    const summary = one(run(node(w, "Summarize").parameters.jsCode, {}, { "Collect Results": found }));
    const prompt = new Function("$json", "$env", `return ${node(w, "Embed Audit").parameters.jsonBody.replace(/^=\{\{|\}\}$/g, "")}`)(summary, {});
    expect(JSON.parse(prompt).prompt).toBe("CONTRADICTION_CHECK_CYCLE");
    const { point } = one(run(node(w, "Build Audit").parameters.jsCode, { embedding: [0.1] }, { Summarize: summary }));
    expect(JSON.stringify(point)).not.toContain(MARK);
    expect(point.payload).toMatchObject({ action: "CONTRADICTION_CHECK_CYCLE", content_free: true, details: { status: "completed", total_contradictions: 1, details: [{ existing_memory_id: ID }] } });
  });

  it("the editable copy of every workflow has the same audit nodes", () => {
    for (const file of readdirSync(DIR).filter((f) => f.endsWith(".json"))) {
      const w = load(file);
      if (!w.nodes || !w.activeVersion?.nodes) continue;
      for (const n of (w.nodes as Json[]).filter((x) => /Audit|Parse Result|Combine Results|Summarize/.test(x.name))) expect(node(w, n.name)?.parameters, `${file}: ${n.name}`).toEqual(n.parameters);
    }
  });
});
