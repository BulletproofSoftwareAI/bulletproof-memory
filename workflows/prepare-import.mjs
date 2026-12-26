#!/usr/bin/env node
// Convert the workflow exports in this directory into the shape `n8n import:workflow`
// accepts, using the PUBLISHED version of each workflow.
//
// The files here are n8n 2.x API exports. Each carries two node sets: `nodes` (the
// editor draft) and `activeVersion.nodes` (the version that actually runs on a
// schedule). The tests in packages/mcp-server read both, so the exports are kept
// as-is; this script picks the published version for import:
//
//   { id, name, nodes, connections, settings }
//     nodes/connections <- activeVersion.* when present, else the top-level copies
//
// In team mode (BPM_TEAM or BPM_PERSON is set for n8n, docs/TEAM-MEMORY.md) every workflow also
// gets settings that keep no run, failed or not: a run holds memory text of several people.
//
// Usage (run inside the n8n container, where /workflows is the read-only bind mount):
//   node /workflows/prepare-import.mjs /workflows [output-dir]
//
// Without an output directory the files go to a new private directory in the temp dir
// (mkdtemp: a name nobody can guess or create first, mode 0700). stdout carries the output
// directory's path on its first line and then the name of each file written, one per line
// (import-workflows.sh removes exactly those after a successful import); the summary goes
// to stderr. Each file is
// created with mode 0600 and O_EXCL ("wx"), so an entry already at that path (a file, or a
// link someone planted) fails the run instead of being followed or overwritten.
import { readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [src = "/workflows", outArg] = process.argv.slice(2);
let dst;
if (outArg) {
  dst = outArg;
  mkdirSync(dst, { recursive: true, mode: 0o700 });
} else {
  dst = mkdtempSync(join(tmpdir(), "bpm-workflows-import-"));
}

const team = !["", "off"].includes((process.env.BPM_TEAM ?? "").trim().toLowerCase()) || (process.env.BPM_PERSON ?? "").trim() !== "";
const KEEP_NOTHING = { saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false, saveExecutionProgress: false };

const written = [];
for (const file of readdirSync(src).sort()) {
  if (!file.endsWith(".json") || file.startsWith("_")) continue;
  if (/[\r\n]/.test(file)) {
    console.error(`skip ${JSON.stringify(file)}: a line break in the name`);
    continue;
  }
  const wf = JSON.parse(readFileSync(join(src, file), "utf8"));
  const published = wf.activeVersion && Array.isArray(wf.activeVersion.nodes) ? wf.activeVersion : null;
  const out = {
    id: wf.id,
    name: wf.name,
    nodes: published ? published.nodes : wf.nodes ?? [],
    connections: published ? published.connections ?? {} : wf.connections ?? {},
    settings: { ...wf.settings, ...(team ? KEEP_NOTHING : {}) },
  };
  if (!out.id || !out.name) {
    console.error(`skip ${file}: missing id or name`);
    continue;
  }
  writeFileSync(join(dst, file), JSON.stringify(out, null, 2), { mode: 0o600, flag: "wx" });
  written.push(file);
}
console.error(`prepared ${written.length} workflows in ${dst}`);
console.log([dst, ...written].join("\n"));
