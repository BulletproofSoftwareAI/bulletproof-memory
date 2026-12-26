// What "private" means is said where people decide, not only among the limits: private memories
// are hidden from teammates, and readable for whoever runs the server or holds its keys or a backup.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnvironment, createStore, restoreEnvironment, serve, type Server, type Store, type Tool } from "./helpers/two-people.js";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const MEANS = "Private means hidden from teammates, not encrypted: whoever runs the memory server, and anyone with the store's keys or a backup, can read it.";
const text = (path: string): string => readFileSync(join(ROOT, path), "utf8").replace(/\s+/g, " ");
/** Words that promise more than the server keeps. */
const PROMISES = /only you\b|only its owner sees|only the owner sees|only (?:the )?owner can (?:see|read)|nobody else|no one else/i;

let store: Store, alice: Server, tools: Tool[];
beforeAll(async () => {
  cleanEnvironment();
  store = createStore();
  store.install();
  alice = await serve({ BPM_PERSON: "alice" });
  tools = await alice.tools();
});
afterAll(async () => { await alice?.close(); store?.restore(); restoreEnvironment(); });

describe("what private means", () => {
  it.each(["memory_store", "memory_share"])("is in the description of `visibility` of %s", (name) => {
    const described = tools.find((t) => t.name === name)?.inputSchema.properties?.visibility?.description ?? "";
    expect(described).toContain(MEANS);
    expect(described).not.toMatch(PROMISES);
  });

  it("opens the guide: the title promises no more, and the first paragraph says it", () => {
    const [title, first] = readFileSync(join(ROOT, "docs/TEAM-MEMORY.md"), "utf8").split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " "));
    expect(title).toBe("# Team memory: shared per project, hidden from teammates by default");
    expect(first).toContain(MEANS);
    expect(text("docs/TEAM-MEMORY.md")).not.toMatch(PROMISES);
  });

  it("is in the team paragraph of the README and in the changelog entry", () => {
    const part = (path: string, from: string, to: string): string => { const t = text(path), at = t.indexOf(from); expect(at, from).toBeGreaterThan(-1); return t.slice(at, t.indexOf(to, at)); };
    for (const p of [part("README.md", "**Several people on one store", "`./install.sh` also"), part("CHANGELOG.md", "- **Team memory:", "### Removed")]) {
      expect(p).toContain(MEANS);
      expect(p).not.toMatch(PROMISES);
    }
  });

  it("is in the answer that says a memory was stored as private, and not in the one for a shared memory", async () => {
    const mine = await alice.call("memory_store", { content: "a note about the rota", type: "context" });
    const ours = await alice.call("memory_store", { content: "the service listens on 8443", type: "context", visibility: "project" });
    expect(mine.json).toMatchObject({ visibility: "private", visibility_note: MEANS });
    expect(ours.json).toMatchObject({ visibility: "project" });
    expect(ours.json).not.toHaveProperty("visibility_note");
  });
});
