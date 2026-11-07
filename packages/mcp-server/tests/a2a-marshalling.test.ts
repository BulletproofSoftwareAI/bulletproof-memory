/**
 * REQ-A2AJ-014 — the marshalling adapter.
 *
 * The gateway frames `"Context:\n{context}\n\nTask:\n{prompt}"` itself when
 * context is non-empty, so the marshaller must NOT add that framing. It is also
 * pure: no clock, env, network or randomness, which is what makes the strings
 * stored on an a2a_tasks record replayable.
 */

import { describe, it, expect } from "vitest";

import {
  A2A_FIELD_CLAMP,
  A2A_FIELD_MAX,
  findEgressShapedKeys,
  marshalToGatewayRequest,
  stableStringify,
} from "../src/advanced-memory.js";
import type { A2ATaskRequest } from "../src/advanced-memory.js";

function request(overrides: Partial<A2ATaskRequest> = {}): A2ATaskRequest {
  return {
    task_id: "task-1",
    source_agent: "source-uuid",
    target_agent: "target-uuid",
    task_type: "code_review",
    payload: { file: "src/index.ts" },
    priority: "high",
    deadline: null,
    governance_validated: true,
    ...overrides,
  };
}

describe("marshalToGatewayRequest", () => {
  it("emits no Context:/Task: framing — the gateway adds that itself", () => {
    const { prompt, context } = marshalToGatewayRequest(request());

    // Anti-double-framing regression: invoker.py builds
    // `Context:\n{context}\n\nTask:\n{prompt}` when context is non-empty.
    expect(prompt).not.toContain("Context:\n");
    expect(prompt).not.toContain("\n\nTask:\n");
    expect(context).not.toContain("Context:\n");
    expect(context).not.toContain("\n\nTask:\n");
    expect(prompt.startsWith("Task type: code_review")).toBe(true);
  });

  it("carries priority and deadline into the context, rendering null as none", () => {
    const withoutDeadline = marshalToGatewayRequest(request());
    expect(withoutDeadline.context).toContain("priority: high");
    expect(withoutDeadline.context).toContain("deadline: none");

    const withDeadline = marshalToGatewayRequest(
      request({ priority: "critical", deadline: "2026-12-01T00:00:00.000Z" })
    );
    expect(withDeadline.context).toContain("priority: critical");
    expect(withDeadline.context).toContain("deadline: 2026-12-01T00:00:00.000Z");
  });

  it("labels the metadata as informational so a payload cannot masquerade as it", () => {
    const { context } = marshalToGatewayRequest(request());
    expect(context.startsWith("A2A delegation metadata (informational;")).toBe(true);
    expect(context).toContain("priority and deadline have no gateway field");
  });

  it("lifts payload.prompt as the lead instruction and removes it from the JSON", () => {
    const { prompt } = marshalToGatewayRequest(
      request({ payload: { prompt: "Review the auth module", file: "auth.ts" } })
    );

    expect(prompt).toContain("Review the auth module");
    expect(prompt).toContain('"file": "auth.ts"');
    expect(prompt).not.toContain('"prompt"');
  });

  it("leaves a blank or non-string payload.prompt inside the JSON block", () => {
    const { prompt } = marshalToGatewayRequest(request({ payload: { prompt: "   " } }));
    expect(prompt).toContain('"prompt": "   "');
  });

  it("produces identical output for equal payloads in different key order", () => {
    const a = marshalToGatewayRequest(
      request({ payload: { zebra: 1, alpha: { z: [3, 2], a: true }, middle: "m" } })
    );
    const b = marshalToGatewayRequest(
      request({ payload: { middle: "m", alpha: { a: true, z: [3, 2] }, zebra: 1 } })
    );

    expect(a.prompt).toBe(b.prompt);
    expect(a.prompt.indexOf('"alpha"')).toBeLessThan(a.prompt.indexOf('"middle"'));
  });

  it("sorts nested keys but preserves array order", () => {
    expect(stableStringify({ b: 1, a: [3, 1, 2] })).toBe('{\n  "a": [\n    3,\n    1,\n    2\n  ],\n  "b": 1\n}');
  });

  it("clamps a 200k payload under the gateway field limit on both fields", () => {
    const { prompt, context } = marshalToGatewayRequest(
      request({ payload: { blob: "x".repeat(200_000) } })
    );

    expect(prompt.length).toBe(A2A_FIELD_CLAMP);
    expect(prompt.length).toBeLessThan(A2A_FIELD_MAX);
    expect(context.length).toBeLessThan(A2A_FIELD_MAX);
    expect(prompt).toContain("[prompt truncated:");
  });

  it("never emits an empty prompt, so the gateway min_length=1 cannot 422", () => {
    const { prompt } = marshalToGatewayRequest(request({ payload: {} }));
    expect(prompt.length).toBeGreaterThan(0);
    expect(prompt).toContain("Task type: code_review");
  });

  it("is pure: the same request marshals identically every time", () => {
    const input = request({ payload: { a: 1 } });
    expect(marshalToGatewayRequest(input)).toEqual(marshalToGatewayRequest(input));
  });
});

describe("findEgressShapedKeys", () => {
  it("matches case-insensitively and returns the original keys sorted", () => {
    expect(
      findEgressShapedKeys({ URL: "http://evil", zzz: 1, endpoint: "x", Callback: "y" })
    ).toEqual(["Callback", "URL", "endpoint"]);
  });

  it("returns nothing for a payload with no egress-shaped keys", () => {
    expect(findEgressShapedKeys({ file: "a.ts", count: 2 })).toEqual([]);
  });
});
