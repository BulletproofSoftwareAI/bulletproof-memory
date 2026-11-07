/**
 * REQ-A2AJ-019 — discovery federation.
 *
 * Qdrant cards and the gateway registry are merged, each entry tagged with its
 * source. An unavailable source degrades to the other source's results PLUS an
 * explicit indicator — never a silent empty list.
 */

import { describe, it, expect } from "vitest";

import { A2AProtocolBridge } from "../src/advanced-memory.js";
import { a2aHarness, httpResult, transportFailure, TARGET_CARD } from "./helpers/a2a-harness.js";

const WELL_KNOWN = {
  name: "A2A Agent Interoperability Gateway",
  protocol_version: "0.2.0",
  agents: [
    {
      id: "conductor-kernel:ciso",
      name: "conductor-kernel:ciso",
      description: "security review",
      capabilities: ["Read", "Grep"],
      endpoint: "/api/v1/agents/conductor-kernel:ciso/invoke",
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

const wellKnownResponder = () => httpResult(200, WELL_KNOWN);

describe("discoverAgents federation", () => {
  it("reads the gateway's public agent card and tags every entry with its source", async () => {
    const h = a2aHarness({
      agentSearchResult: [{ id: TARGET_CARD.id, payload: TARGET_CARD }],
      respond: wellKnownResponder,
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("architecture review");

    expect(h.gatewayCalls[0]).toMatchObject({ method: "GET", path: "/.well-known/agent.json" });
    expect(result.sources).toEqual(["qdrant", "gateway"]);
    expect(result.sources_unavailable).toEqual([]);

    const sources = result.entries?.map((entry) => entry.source);
    expect(sources).toEqual(["qdrant", "gateway"]);
    expect(result.total_found).toBe(2);
  });

  it("keeps the gateway trust vocabulary on the entry, never on the card (A-5 / B-2)", async () => {
    const h = a2aHarness({ respond: wellKnownResponder });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("ciso");
    const ciso = result.entries?.find((entry) => entry.card.id === "conductor-kernel:ciso");

    expect(ciso?.gateway_trust_level).toBe("elevated");
    expect(ciso?.card.trust_level).toBe("basic");
    expect(ciso?.card).not.toHaveProperty("gateway_trust_level");
    expect(ciso?.card).not.toHaveProperty("source");
    expect(ciso?.card.gateway_agent_id).toBe("conductor-kernel:ciso");
  });

  it("de-duplicates a registry agent that already has a Qdrant card", async () => {
    const h = a2aHarness({
      agentSearchResult: [{ id: TARGET_CARD.id, payload: TARGET_CARD }],
      respond: wellKnownResponder,
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("architect");

    const architects = result.agents.filter(
      (card) => card.gateway_agent_id === "conductor-dev:conductor-architect"
    );
    expect(architects.length).toBe(1);
    expect(result.entries?.[0].source).toBe("qdrant");
  });

  it("de-duplicates a bound Qdrant card that the QUERY did not match", async () => {
    // The dedupe key must not depend on the query text. The search is scoped
    // (limit 20, threshold 0.3), so a card bound to conductor-dev:conductor-
    // architect that simply did not match "ciso" was previously re-emitted as a
    // second gateway entry under its slug — one agent, listed twice.
    const h = a2aHarness({
      agentSearchResult: [],
      agentScrollResult: [{ id: TARGET_CARD.id, payload: TARGET_CARD }],
      respond: wellKnownResponder,
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("ciso");

    const architects = result.agents.filter(
      (card) => card.gateway_agent_id === "conductor-dev:conductor-architect"
    );
    expect(architects.length).toBe(0);
    expect(result.agents.map((card) => card.id)).toEqual(["conductor-kernel:ciso"]);
    // The scroll is query-independent: it filters on the binding existing.
    expect(h.scrollFilters).toContainEqual({
      must_not: [{ is_empty: { key: "gateway_agent_id" } }],
    });
  });

  it("a dedupe-scroll failure degrades to the pre-fix behaviour, never a missing source", async () => {
    const h = a2aHarness({
      agentSearchResult: [],
      respond: wellKnownResponder,
    });
    const deps = {
      ...h.deps,
      scrollPoints: async () => {
        throw new Error("qdrant scroll unavailable");
      },
    };
    const bridge = new A2AProtocolBridge(deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("anything");

    expect(result.sources).toEqual(["qdrant", "gateway"]);
    expect(result.sources_unavailable).toEqual([]);
    expect(result.agents.length).toBe(2);
  });

  it("degrades to Qdrant-only with an explicit indicator when the gateway is down", async () => {
    const h = a2aHarness({
      agentSearchResult: [{ id: TARGET_CARD.id, payload: TARGET_CARD }],
      respond: () => transportFailure("TypeError: connect ECONNREFUSED 127.0.0.1:8420"),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("architecture");

    expect(result.agents.length).toBe(1);
    expect(result.sources).toEqual(["qdrant"]);
    expect(result.sources_unavailable).toEqual(["gateway"]);
  });

  it("still returns registry agents when embeddings are unavailable — never a silent empty list", async () => {
    const h = a2aHarness({ embedding: null, respond: wellKnownResponder });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("anything");

    expect(result.total_found).toBe(2);
    expect(result.sources).toEqual(["gateway"]);
    expect(result.sources_unavailable).toEqual(["qdrant"]);
  });

  it("marks the gateway unavailable when it answers without an agents array", async () => {
    const h = a2aHarness({ respond: () => httpResult(200, { name: "gateway" }) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("anything");
    expect(result.sources_unavailable).toEqual(["gateway"]);
  });

  it("marks Qdrant unavailable when the search itself fails", async () => {
    const h = a2aHarness({ searchThrows: true, respond: wellKnownResponder });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("anything");

    expect(result.sources_unavailable).toEqual(["qdrant"]);
    expect(result.agents.length).toBe(2);
  });

  it("applies the capability filter to gateway entries too", async () => {
    const h = a2aHarness({ respond: wellKnownResponder });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("anything", "Write");

    expect(result.agents.map((card) => card.id)).toEqual(["conductor-dev:conductor-architect"]);
  });

  it("keeps entries index-aligned with agents", async () => {
    const h = a2aHarness({
      agentSearchResult: [{ id: TARGET_CARD.id, payload: TARGET_CARD }],
      respond: wellKnownResponder,
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.discoverAgents("anything");

    expect(result.entries?.length).toBe(result.agents.length);
    result.entries?.forEach((entry, index) => {
      expect(entry.card).toBe(result.agents[index]);
    });
  });
});
