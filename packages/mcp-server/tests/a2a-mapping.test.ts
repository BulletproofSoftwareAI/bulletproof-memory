/**
 * REQ-A2AJ-013 (amendment B-2) — card-to-registry mapping, and the slug
 * pattern that guards a value which is interpolated into a request path.
 */

import { describe, it, expect } from "vitest";

import { A2A_SLUG_PATTERN, A2AProtocolBridge } from "../src/advanced-memory.js";
import { a2aHarness, cardWith, httpResult, JOB_ID, TARGET_CARD } from "./helpers/a2a-harness.js";

describe("A2A_SLUG_PATTERN", () => {
  it("admits exactly one colon, because registry ids are plugin-qualified (B-1)", () => {
    expect(A2A_SLUG_PATTERN.test("conductor-dev:conductor-architect")).toBe(true);
    expect(A2A_SLUG_PATTERN.test("conductor-kernel:ciso")).toBe(true);
    expect(A2A_SLUG_PATTERN.test("conductor-dev:conductor:architect")).toBe(false);
    expect(A2A_SLUG_PATTERN.test("architect")).toBe(false);
  });

  it("refuses path traversal, separators, capitals, empties and leading dashes", () => {
    for (const bad of ["../../etc/passwd", "a/b", "HasCaps", "", "-leading", "conductor-dev:", ":ciso"]) {
      expect(A2A_SLUG_PATTERN.test(bad)).toBe(false);
    }
  });
});

describe("delegateTask target mapping", () => {
  it("fails closed with A2A_UNMAPPED_TARGET and dials nothing when the card has no binding", async () => {
    const unmapped = cardWith({ gateway_agent_id: undefined });
    const h = a2aHarness({ cards: [unmapped] });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(unmapped.id, "code_review", {});

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_UNMAPPED_TARGET");
    expect(result.error).toContain("no name-matching fallback");
    expect(h.gatewayCalls.length).toBe(0);
    // null IS the evidence that the card was never bound.
    expect(h.storedPoints[0].payload.target_gateway_agent_id).toBeNull();
  });

  it("treats an explicitly null binding the same way", async () => {
    const unmapped = cardWith({ gateway_agent_id: null });
    const h = a2aHarness({ cards: [unmapped] });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(unmapped.id, "code_review", {});
    expect(result.error).toContain("A2A_UNMAPPED_TARGET");
    expect(h.gatewayCalls.length).toBe(0);
  });

  it.each([
    ["../../etc/passwd"],
    ["a/b"],
    ["HasCaps"],
    [""],
    ["-leading"],
  ])("refuses gateway_agent_id %j with A2A_INVALID_AGENT_ID before dialing", async (slug) => {
    const card = cardWith({ gateway_agent_id: slug });
    const h = a2aHarness({ cards: [card] });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(card.id, "code_review", {});

    expect(result.status).toBe("failed");
    // An empty slug is unmapped rather than malformed; both fail closed and
    // neither reaches the network.
    expect(result.error).toMatch(/A2A_(INVALID_AGENT_ID|UNMAPPED_TARGET)/);
    expect(h.gatewayCalls.length).toBe(0);
  });

  it("builds the invoke path from a valid plugin-qualified slug, colon unescaped", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(h.gatewayCalls[0].method).toBe("POST");
    expect(h.gatewayCalls[0].path).toBe("/api/v1/agents/conductor-dev:conductor-architect/invoke");
  });

  it("addresses conductor-kernel agents identically", async () => {
    const kernel = cardWith({ gateway_agent_id: "conductor-kernel:ciso" });
    const h = a2aHarness({
      cards: [kernel],
      respond: (call) =>
        call.method === "POST"
          ? httpResult(202, { job_id: JOB_ID })
          : httpResult(200, { status: "completed", result: "KERNELOK" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(kernel.id, "code_review", {});

    expect(h.gatewayCalls[0].path).toBe("/api/v1/agents/conductor-kernel:ciso/invoke");
    expect(result.status).toBe("completed");
  });
});
