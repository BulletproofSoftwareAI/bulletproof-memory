/**
 * Ruling MF2 — `delegate` accepts a live gateway registry slug as the target.
 *
 * The card path is unchanged: a UUID target is still resolved from Qdrant and
 * still makes ZERO gateway calls before invoke. A slug target is resolved from
 * the gateway's own registry instead, which is the one deliberate exception —
 * exactly ONE gateway read (`/.well-known/agent.json`) before invoke.
 *
 * What must NOT happen on the slug path: an invoke against a target whose
 * existence was never established. A registry that cannot be consulted is
 * reported as unknown, not as absent, and nothing is dispatched.
 */

import { describe, it, expect } from "vitest";

import { A2AProtocolBridge, ADVANCED_COLLECTIONS } from "../src/advanced-memory.js";
import { a2aHarness, httpResult, transportFailure, JOB_ID, TARGET_CARD } from "./helpers/a2a-harness.js";

const SLUG = "conductor-kernel:ciso";

const WELL_KNOWN = {
  name: "A2A Agent Interoperability Gateway",
  protocol_version: "0.2.0",
  agents: [
    {
      id: SLUG,
      name: "conductor-kernel:ciso",
      description: "security review",
      capabilities: ["code_review", "Grep"],
      endpoint: `/api/v1/agents/${SLUG}/invoke`,
      trust_level: "elevated",
    },
    {
      id: "conductor-dev:conductor-architect",
      name: "conductor-dev:conductor-architect",
      description: "architecture",
      capabilities: ["Read", "Write"],
      endpoint: "/api/v1/agents/conductor-dev:conductor-architect/invoke",
      trust_level: "standard",
    },
  ],
};

/** Registry read, then the normal invoke + poll exchange. */
const registryThenGateway = (call: { method: string; path: string }) => {
  if (call.path === "/.well-known/agent.json") return httpResult(200, WELL_KNOWN);
  if (call.method === "POST") return httpResult(202, { job_id: JOB_ID });
  return httpResult(200, { status: "completed", result: "CISO SAYS OK" });
};

describe("delegateTask with a registry slug", () => {
  it("resolves the slug against the gateway registry and dispatches to it", async () => {
    const h = a2aHarness({ respond: registryThenGateway });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(SLUG, "code_review", { file: "a.ts" });

    expect(result.status).toBe("completed");
    expect(result.result?.output).toBe("CISO SAYS OK");
    expect(result.result?.gateway_agent_id).toBe(SLUG);

    // Exactly one registry read, and it precedes the invoke.
    const paths = h.gatewayCalls.map((call) => call.path);
    expect(paths[0]).toBe("/.well-known/agent.json");
    expect(paths.filter((path) => path === "/.well-known/agent.json").length).toBe(1);
    expect(h.gatewayCalls[1]).toMatchObject({ method: "POST", path: `/api/v1/agents/${SLUG}/invoke` });
  });

  it("consults no Qdrant agent card at all", async () => {
    const h = a2aHarness({ respond: registryThenGateway });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(SLUG, "code_review", {});

    // Neither mechanism: no by-id card read, and no getPoint anywhere.
    const cardReads = h.pointReads.filter(
      (read) => read.collection === ADVANCED_COLLECTIONS.A2A_AGENTS
    );
    expect(cardReads).toEqual([]);
    expect(h.getPointCalls).toEqual([]);
  });

  it("records the registry provenance: an advisory, a null card trust, the gateway's trust vocabulary", async () => {
    const h = a2aHarness({ respond: registryThenGateway });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(SLUG, "code_review", {});

    expect(result.governance_check.advisories?.join(" ")).toContain("ruling MF2");
    expect(result.governance_check.advisories?.join(" ")).toContain("gateway registry");

    const record = h.storedPoints[0].payload;
    expect(record).toMatchObject({
      target_agent: SLUG,
      target_agent_name: "conductor-kernel:ciso",
      target_gateway_agent_id: SLUG,
      card_trust_level: null,
      gateway_trust_required: "elevated",
      gateway_endpoint: `/api/v1/agents/${SLUG}/invoke`,
    });
  });

  it("carries the registry entry's standard trust through when it is not elevated", async () => {
    const h = a2aHarness({ respond: registryThenGateway });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask("conductor-dev:conductor-architect", "Write", {});

    expect(h.storedPoints[0].payload.gateway_trust_required).toBe("standard");
  });

  it("reports A2A_TARGET_NOT_FOUND naming the gateway registry when the slug is absent", async () => {
    const h = a2aHarness({ respond: registryThenGateway });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask("conductor-dev:nobody", "code_review", {});

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_TARGET_NOT_FOUND");
    expect(result.error).toContain("gateway registry");
    expect(result.error).not.toContain(ADVANCED_COLLECTIONS.A2A_AGENTS);
    // The registry was read; nothing was invoked.
    expect(h.gatewayCalls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("reports A2A_GATEWAY_UNREACHABLE — and POSTs nothing — when the registry cannot be consulted", async () => {
    const h = a2aHarness({ respond: () => transportFailure("TypeError: fetch failed") });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(SLUG, "code_review", {});

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_GATEWAY_UNREACHABLE");
    expect(result.error).toContain(SLUG);
    expect(result.error).toContain("unknown");
    expect(h.gatewayCalls.filter((call) => call.method === "POST").length).toBe(0);
    expect(h.storedPoints[h.storedPoints.length - 1].payload).toMatchObject({
      status: "failed",
      terminal: true,
      failure_code: "A2A_GATEWAY_UNREACHABLE",
    });
  });

  it("treats a registry answer with no agents array as unconsultable, not as empty", async () => {
    const h = a2aHarness({ respond: () => httpResult(200, { name: "gateway" }) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(SLUG, "code_review", {});

    expect(result.error).toContain("A2A_GATEWAY_UNREACHABLE");
    expect(result.error).not.toContain("A2A_TARGET_NOT_FOUND");
    expect(h.gatewayCalls.filter((call) => call.method === "POST").length).toBe(0);
  });

  it("does NOT gate on the registry's advisory tool list, and says so", async () => {
    // LIVE-VERIFIED SHAPE: the gateway registry's `capabilities` is the entry's
    // advisory TOOL list (conductor-kernel:ciso publishes Read/Bash/Grep/Glob/
    // Write), not a list of task types. Gating on it made every real slug
    // undispatchable: `security_review` is not a tool, so row 2 refused it.
    // The check is therefore not applicable here rather than passed — it is
    // recorded as an advisory and NOT claimed as a check performed.
    const h = a2aHarness({ respond: registryThenGateway });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(SLUG, "security_review", {});

    expect(result.status).toBe("completed");
    expect(result.error).toBeNull();
    expect(h.gatewayCalls.filter((call) => call.method === "POST").length).toBe(1);

    expect(result.governance_check.checks_performed).not.toContain("capability_check");
    const advisories = result.governance_check.advisories?.join(" ") ?? "";
    expect(advisories).toContain("capability check not applicable");
    expect(advisories).toContain(SLUG);
    expect(advisories).toContain("security_review");
    expect(advisories).toContain("ruling MF2");

    // The advisory is durable, not just returned.
    const record = h.storedPoints[0].payload as { governance_check: { advisories?: string[] } };
    expect(record.governance_check.advisories?.join(" ")).toContain("capability check not applicable");
  });

  it("carries an unmatched task_type through to the gateway prompt unchecked", async () => {
    const h = a2aHarness({ respond: registryThenGateway });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(SLUG, "security_review", { scope: "auth" });

    const invoke = h.gatewayCalls.find((call) => call.method === "POST");
    expect(String((invoke?.body as { prompt: string }).prompt)).toContain("Task type: security_review");
  });

  it("the CARD path still enforces row 2 exactly as before", async () => {
    // A Qdrant card's `capabilities` really does declare task types, so the
    // gate stays where it means something.
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "deploy_to_prod", {});

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_CAPABILITY_MISMATCH");
    expect(result.governance_check.checks_performed).toContain("capability_check");
    expect(h.gatewayCalls.filter((call) => call.method === "POST").length).toBe(0);
  });

  it("still refuses to dispatch unauthenticated on the slug path", async () => {
    const h = a2aHarness({ respond: registryThenGateway, gateway: { apiKeyConfigured: false } });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(SLUG, "code_review", {});

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_GATEWAY_NOT_CONFIGURED");
    expect(h.gatewayCalls.filter((call) => call.method === "POST").length).toBe(0);
  });
});

describe("the card path is untouched", () => {
  it("a UUID target is still resolved from Qdrant with ZERO gateway calls before invoke", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).toBe("completed");
    expect(h.pointReads).toContainEqual({
      collection: ADVANCED_COLLECTIONS.A2A_AGENTS,
      id: TARGET_CARD.id,
    });
    expect(h.getPointCalls).toEqual([]);
    // No registry read on the card path: the first call is the invoke.
    expect(h.gatewayCalls[0]).toMatchObject({ method: "POST" });
    expect(h.gatewayCalls.some((call) => call.path === "/.well-known/agent.json")).toBe(false);
    expect(h.storedPoints[0].payload.card_trust_level).toBe(TARGET_CARD.trust_level);
  });

  it("a non-slug, non-UUID target is still a Qdrant miss, not a registry lookup", async () => {
    const h = a2aHarness({ cards: [], respond: registryThenGateway });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask("not a slug", "code_review", {});

    expect(result.error).toContain("A2A_TARGET_NOT_FOUND");
    expect(result.error).toContain(ADVANCED_COLLECTIONS.A2A_AGENTS);
    expect(result.error).not.toContain("A2A_REGISTRY_UNAVAILABLE");
    expect(h.gatewayCalls.length).toBe(0);
    // Not a valid point id either, so nothing was asked of Qdrant.
    expect(h.pointReads).toEqual([]);
    expect(h.getPointCalls).toEqual([]);
  });
});

describe("discoverAgents output is unchanged by the shared registry helpers", () => {
  it("still tags sources, applies the capability filter and keeps trust on the entry", async () => {
    const h = a2aHarness({
      agentSearchResult: [{ id: TARGET_CARD.id, payload: TARGET_CARD }],
      respond: () => httpResult(200, WELL_KNOWN),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("security review");

    expect(h.gatewayCalls[0]).toMatchObject({ method: "GET", path: "/.well-known/agent.json" });
    expect(result.sources).toEqual(["qdrant", "gateway"]);
    expect(result.sources_unavailable).toEqual([]);
    expect(result.entries?.map((entry) => entry.source)).toEqual(["qdrant", "gateway"]);
    // conductor-dev:conductor-architect is deduped against the Qdrant card.
    expect(result.agents.map((card) => card.id)).toEqual([TARGET_CARD.id, SLUG]);

    const ciso = result.entries?.find((entry) => entry.card.id === SLUG);
    expect(ciso?.gateway_trust_level).toBe("elevated");
    expect(ciso?.card.trust_level).toBe("basic");
    expect(ciso?.card.gateway_agent_id).toBe(SLUG);
    expect(ciso?.card).not.toHaveProperty("gateway_trust_level");
  });

  it("still filters gateway entries by capability", async () => {
    const h = a2aHarness({ respond: () => httpResult(200, WELL_KNOWN) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("anything", "Write");

    expect(result.agents.map((card) => card.id)).toEqual(["conductor-dev:conductor-architect"]);
  });
});
