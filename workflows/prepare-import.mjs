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
// Usage (run inside the n8n container, where /workflows is the read-only bind mount):
//   node /workflows/prepare-import.mjs /workflows /tmp/bpm-workflows-import
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const [src = "/workflows", dst = "/tmp/bpm-workflows-import"] = process.argv.slice(2);
mkdirSync(dst, { recursive: true });

let count = 0;
for (const file of readdirSync(src).sort()) {
  if (!file.endsWith(".json") || file.startsWith("_")) continue;
  const wf = JSON.parse(readFileSync(join(src, file), "utf8"));
  const published = wf.activeVersion && Array.isArray(wf.activeVersion.nodes) ? wf.activeVersion : null;
  const out = {
    id: wf.id,
    name: wf.name,
    nodes: published ? published.nodes : wf.nodes ?? [],
    connections: published ? published.connections ?? {} : wf.connections ?? {},
    settings: wf.settings ?? {},
  };
  if (!out.id || !out.name) {
    console.error(`skip ${file}: missing id or name`);
    continue;
  }
  writeFileSync(join(dst, file), JSON.stringify(out, null, 2));
  count++;
}
console.log(`prepared ${count} workflows in ${dst}`);
