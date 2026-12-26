// The dashboard asks every collection at each request whether a record has an owner. A collection that the server
// makes on first use gets the index for it at once, and one that is there without it at the start of the server.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanEnvironment, restoreEnvironment } from "./helpers/two-people.js";

const INDEX = { field_name: "owner", field_schema: "keyword" };
type Sent = { method: string; path: string; body: any };

describe("the owner index of a collection the server makes", () => {
  const realFetch = globalThis.fetch;
  let sent: Sent[], schemas: Record<string, object>, refuse: (s: Sent) => boolean, idx: any;
  const indexesOf = (name: string) => sent.filter((s) => s.method === "PUT" && s.path.startsWith(`/collections/${name}/index`)).map((s) => s.body);

  beforeEach(async () => {
    cleanEnvironment();
    sent = []; schemas = {}; refuse = () => false;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = new URL(String(input?.url ?? input)), s = { method: init?.method ?? "GET", path: url.pathname + url.search, body: init?.body ? JSON.parse(init.body) : undefined };
      sent.push(s);
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (refuse(s)) return json(500, { status: { error: "refused" } });
      const [, , name, rest] = url.pathname.split("/");
      if (s.method === "PUT" && rest === "index") { schemas[name] = { ...schemas[name], [s.body.field_name]: { data_type: s.body.field_schema, points: 0 } }; return json(200, { result: { operation_id: 1, status: "acknowledged" }, status: "ok", time: 0 }); }
      if (s.method === "PUT") { schemas[name] = {}; return json(200, { result: true, status: "ok", time: 0 }); }
      return schemas[name] ? json(200, { result: { status: "green", points_count: 0, config: { params: { vectors: { size: 768, distance: "Cosine" } } }, payload_schema: schemas[name] }, status: "ok", time: 0 })
        : json(404, { status: { error: `Not found: Collection \`${name}\` doesn't exist!` } });
    }) as typeof fetch;
    vi.resetModules();
    idx = await import("../src/index.js");
    sent.length = 0;
  });
  afterEach(() => { globalThis.fetch = realFetch; vi.restoreAllMocks(); restoreEnvironment(); });

  it("one that is missing is made with it", async () => {
    await idx._ensureCollectionForTests("swarm_runs");
    expect(indexesOf("swarm_runs")).toEqual([INDEX]);
  });
  it("so is one that a tool makes by itself, as the delete notes and the development stores", async () => {
    await idx._storeDepsForTests.createCollection("open_deletes", 4, "Dot");
    await idx._qdrantRequestForTests("PUT", "/collections/dev_1_memories", { vectors: { size: 768, distance: "Cosine" } });
    expect([indexesOf("open_deletes"), indexesOf("dev_1_memories")]).toEqual([[INDEX], [INDEX]]);
  });
  it("one that is there without it gets it, once", async () => {
    schemas.audit_log = { project: { data_type: "keyword", points: 3 } };
    await idx._ensureCollectionForTests("audit_log");
    await idx._ensureCollectionForTests("audit_log");
    expect(indexesOf("audit_log")).toEqual([INDEX]);
    expect(sent.some((s) => s.method === "PUT" && s.path === "/collections/audit_log")).toBe(false);
  });
  it("an index that cannot be made stops nothing", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    refuse = (s) => s.path.includes("/index");
    await idx._ensureCollectionForTests("swarm_runs");
    expect(schemas.swarm_runs).toEqual({});
    expect(said.mock.calls.flat().join(" ")).toContain("swarm_runs");
  });
  it("a write of a record or an index makes none", async () => {
    schemas.swarm_runs = {};
    await idx._qdrantRequestForTests("PUT", "/collections/swarm_runs/index?wait=true", { field_name: "project", field_schema: "keyword" });
    expect(indexesOf("swarm_runs")).toEqual([{ field_name: "project", field_schema: "keyword" }]);
  });
});
