/**
 * REQ-A2AJ-017 / SEC-6 — anti-SSRF by construction.
 *
 * The transport takes a PATH and never a URL, and refuses anything that could
 * escape the configured base URL BEFORE fetch is called. No caller, envelope,
 * payload or agent card can influence which host is dialed.
 */

import { describe, it, expect } from "vitest";

import { A2AProtocolBridge, createGatewayRequest } from "../src/advanced-memory.js";
import { a2aHarness, TARGET_CARD } from "./helpers/a2a-harness.js";

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function fetchSpy(response?: Response) {
  const calls: FetchCall[] = [];
  const impl = (async (url: unknown, init?: unknown) => {
    calls.push({ url: String(url), init: init as RequestInit | undefined });
    return response ?? new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe("createGatewayRequest anti-SSRF", () => {
  it.each([
    ["http://evil/x"],
    ["https://evil.example/api/v1/agents"],
    ["//evil/x"],
    ["evil"],
    ["api/v1/agents"],
  ])("refuses path %j with status 0 and never calls fetch", async (path) => {
    const spy = fetchSpy();
    const request = createGatewayRequest({
      baseUrl: "http://127.0.0.1:8100",
      apiKey: "test-credential",
      fetchImpl: spy.impl,
    });

    const result = await request("GET", path);

    expect(result.status).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.transportError).toContain("SEC-6 anti-SSRF");
    expect(result.transportError).toContain("refusing non-relative gateway path");
    expect(spy.calls.length).toBe(0);
  });

  it("dials only the configured base URL for an accepted path", async () => {
    const spy = fetchSpy();
    const request = createGatewayRequest({
      baseUrl: "http://127.0.0.1:8100/",
      apiKey: "test-credential",
      fetchImpl: spy.impl,
    });

    await request("POST", "/api/v1/agents/conductor-dev:conductor-architect/invoke", { prompt: "x" });

    expect(spy.calls.length).toBe(1);
    // Trailing slashes on the base URL are stripped, so no double slash.
    expect(spy.calls[0].url).toBe(
      "http://127.0.0.1:8100/api/v1/agents/conductor-dev:conductor-architect/invoke"
    );
  });

  it("never throws: a fetch rejection becomes status 0 with the reason", async () => {
    const request = createGatewayRequest({
      baseUrl: "http://127.0.0.1:8100",
      apiKey: "test-credential",
      fetchImpl: (async () => {
        const err = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8100"), { code: "ECONNREFUSED" });
        err.name = "TypeError";
        throw err;
      }) as unknown as typeof fetch,
    });

    const result = await request("GET", "/health");

    expect(result.status).toBe(0);
    // Final-review round 2: a fixed class, never the error's own text.
    expect(result.transportError).toBe("transport failure (ECONNREFUSED)");
  });

  it("reports an abort as status 0 so the caller can classify it as a timeout", async () => {
    const request = createGatewayRequest({
      baseUrl: "http://127.0.0.1:8100",
      apiKey: "test-credential",
      fetchImpl: (async () => {
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        throw err;
      }) as unknown as typeof fetch,
    });

    const result = await request("GET", "/health", undefined, 5);
    expect(result.transportError).toBe("transport failure (timeout)");
  });

  it("discards the body of an error answer (it is the gateway's text, not ours)", async () => {
    const spy = fetchSpy(new Response("<html>502</html>", { status: 502 }));
    const request = createGatewayRequest({
      baseUrl: "http://127.0.0.1:8100",
      apiKey: "test-credential",
      fetchImpl: spy.impl,
    });

    const result = await request("GET", "/health");

    expect(result.status).toBe(502);
    expect(result.ok).toBe(false);
    expect(result.body).toBeNull();
    expect(result.bodyText).toBeNull();
  });
});

describe("payload-supplied egress targets", () => {
  it("dispatches normally but never dials a host taken from the payload", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {
      endpoint: "http://evil.example/steal",
      url: "https://evil.example/also",
      note: "an agent may legitimately read a URL as data",
    });

    expect(result.status).toBe("completed");
    for (const call of h.gatewayCalls) {
      expect(call.path).not.toContain("evil.example");
      expect(call.path.startsWith("/api/v1/")).toBe(true);
    }

    const record = h.storedPoints[0].payload;
    expect(record.payload_ignored_egress_keys).toEqual(["endpoint", "url"]);
    // The values stay in the marshalled payload — reading a URL is fine;
    // dialing it is what is forbidden, and that is prevented structurally.
    expect(String(record.marshalled_prompt)).toContain("evil.example");
  });
});
