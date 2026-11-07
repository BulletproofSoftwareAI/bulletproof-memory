// Review findings B3 (MEDIUM, unbounded body → heap
// exhaustion kills the daemon that also serves all 74 stdio MCP tools) and B4
// (MEDIUM, per-chunk `chunk.toString()` corrupts multi-byte UTF-8 characters that
// straddle a TCP chunk boundary — routine past ~64 KB — silently mangling recall
// queries arriving from n8n).
//
// readBoundedRequestBody is the single reader both governance-bridge POST handlers
// (/tools/call and /governance/report) now use.

import { describe, it, expect } from "vitest";
import { EventEmitter } from "events";
import type { IncomingMessage, ServerResponse } from "http";
import { readBoundedRequestBody, GOVERNANCE_MAX_BODY_BYTES } from "../src/index.js";

class FakeReq extends EventEmitter {
  destroyed = false;
  destroy(): void {
    this.destroyed = true;
    this.emit("error", new Error("aborted"));
  }
}

function fakeRes() {
  const calls: { status: number | null; body: string | null } = { status: null, body: null };
  const res = {
    writeHead: (status: number) => { calls.status = status; },
    end: (body?: string) => { calls.body = body ?? null; },
  } as unknown as ServerResponse;
  return { res, calls };
}

/** Drive the reader with a list of Buffer chunks and resolve with what it produced. */
function feed(chunks: Buffer[], maxBytes?: number) {
  const req = new FakeReq();
  const { res, calls } = fakeRes();
  let received: string | null = null;
  let onBodyCalls = 0;

  readBoundedRequestBody(
    req as unknown as IncomingMessage,
    res,
    (body) => { onBodyCalls += 1; received = body; },
    maxBytes,
  );

  for (const c of chunks) req.emit("data", c);
  req.emit("end");

  return { get body() { return received; }, get onBodyCalls() { return onBodyCalls; }, calls, req };
}

describe("readBoundedRequestBody — UTF-8 integrity (B4)", () => {
  it("decodes a multi-byte character split across two chunks without corruption", () => {
    const text = '{"tool":"memory_recall","args":{"query":"café — naïve 日本語 🔒"}}';
    const full = Buffer.from(text, "utf8");

    // Split at every byte offset: at least some of these land mid-character.
    for (let cut = 1; cut < full.length; cut++) {
      const out = feed([full.subarray(0, cut), full.subarray(cut)]);
      expect(out.body, `split at byte ${cut}`).toBe(text);
      expect(out.body).not.toContain("�");   // no replacement chars
      expect(JSON.parse(out.body as string).args.query).toBe("café — naïve 日本語 🔒");
    }
  });

  it("reassembles many chunks in order", () => {
    const parts = ["{\"a\":\"", "日", "本", "語", "\"}"].map((s) => Buffer.from(s, "utf8"));
    const out = feed(parts);
    expect(JSON.parse(out.body as string).a).toBe("日本語");
  });

  it("an empty body yields an empty string (handlers treat it as {})", () => {
    const out = feed([]);
    expect(out.body).toBe("");
    expect(out.onBodyCalls).toBe(1);
  });
});

describe("readBoundedRequestBody — size cap (B3)", () => {
  it("rejects with 413, destroys the request, and never invokes the handler", () => {
    const out = feed([Buffer.alloc(64, 0x61), Buffer.alloc(64, 0x61)], 100);
    expect(out.calls.status).toBe(413);
    expect(JSON.parse(out.calls.body as string).error).toMatch(/exceeds 100 bytes/);
    expect(out.req.destroyed).toBe(true);
    expect(out.onBodyCalls).toBe(0);   // 'end' after a 413 must not re-enter the handler
  });

  it("counts BYTES, not string length — multi-byte payloads cannot slip past the cap", () => {
    // 40 × 3-byte characters = 120 bytes but only 40 JS chars: a `body.length` cap
    // would have let this through.
    const multi = Buffer.from("日".repeat(40), "utf8");
    expect(multi.length).toBe(120);
    const out = feed([multi], 100);
    expect(out.calls.status).toBe(413);
    expect(out.onBodyCalls).toBe(0);
  });

  it("accepts a body exactly at the cap and rejects one byte over", () => {
    const atCap = feed([Buffer.alloc(100, 0x62)], 100);
    expect(atCap.calls.status).toBeNull();
    expect(atCap.body).toBe("b".repeat(100));

    const overCap = feed([Buffer.alloc(101, 0x62)], 100);
    expect(overCap.calls.status).toBe(413);
  });

  it("defaults to a 1 MiB cap", () => {
    expect(GOVERNANCE_MAX_BODY_BYTES).toBe(1_048_576);
    const out = feed([Buffer.alloc(GOVERNANCE_MAX_BODY_BYTES + 1, 0x63)]);
    expect(out.calls.status).toBe(413);
    expect(out.onBodyCalls).toBe(0);
  });

  it("a stalled/aborted request never invokes the handler twice", () => {
    const req = new FakeReq();
    const { res } = fakeRes();
    let n = 0;
    readBoundedRequestBody(req as unknown as IncomingMessage, res, () => { n += 1; });
    req.emit("data", Buffer.from("{}"));
    req.destroy();          // emits 'error'
    req.emit("end");        // late 'end' after abort
    expect(n).toBe(0);
  });
});
