/**
 * a2a_protocol on the HTTP bridge: only when the operator sets BPM_A2A_OVER_HTTP to exactly "true".
 *
 * Two operations pass: delegate, to an agent of the configured gateway's own registry, and poll, for the result. The
 * address is A2A_GATEWAY_URL; a request has no field for one, and an unknown field is an error. agent_id and task_type
 * go into the audit log, so they have to be names. A refusal never repeats what was sent.
 *
 * Not in team mode: the gateway sees this server and not the person, and a stored result has no owner.
 */
import { z } from "zod";
import { A2A_JOB_ID_PATTERN, A2A_SLUG_PATTERN } from "./advanced-memory.js";

export const A2A_OVER_HTTP_ENV = "BPM_A2A_OVER_HTTP";

/** Whether the tool is on the bridge, and what the log says about it (never the value). */
export function a2aOverHttp(env: NodeJS.ProcessEnv, team: boolean): { on: boolean; note?: string } {
  const value = env[A2A_OVER_HTTP_ENV];
  if (!value) return { on: false };
  if (value !== "true") return { on: false, note: `${A2A_OVER_HTTP_ENV} is not exactly "true": a2a_protocol stays off the HTTP bridge` };
  if (team) return { on: false, note: `${A2A_OVER_HTTP_ENV} has no effect in team mode: a2a_protocol stays off the HTTP bridge` };
  return { on: true, note: `${A2A_OVER_HTTP_ENV}: a2a_protocol (delegate, poll) is on the HTTP bridge` };
}

const REQUEST = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("delegate"),
    agent_id: z.string().regex(A2A_SLUG_PATTERN),
    task_type: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/i),
    payload: z.record(z.string(), z.unknown()).optional(),
    priority: z.enum(["low", "medium", "high", "critical"]).optional(),
    deadline: z.iso.datetime({ offset: true }).optional(),
  }),
  z.strictObject({ operation: z.literal("poll"), task_id: z.string().regex(A2A_JOB_ID_PATTERN) }),
]);
const TAKES = 'a2a_protocol on the bridge takes {operation: "delegate", agent_id: "<plugin>:<agent>", task_type: a name without spaces, ' +
  'payload?, priority?, deadline? (ISO 8601)} or {operation: "poll", task_id}, and no other field';

/** The arguments of a request over the bridge, or a ZodError with a fixed text. */
export function parseA2aOverHttp(args: unknown): z.infer<typeof REQUEST> {
  const parsed = REQUEST.safeParse(args);
  if (!parsed.success) throw new z.ZodError([{ code: "custom", path: [], message: TAKES, input: undefined }]);
  return parsed.data;
}
