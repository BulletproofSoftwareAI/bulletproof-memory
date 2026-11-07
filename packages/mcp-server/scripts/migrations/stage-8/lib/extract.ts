// Per-collection hot-column extractors. Each returns a { cols, values }
// tuple that the migration runner stamps into a parameterized INSERT.
//
// All values pass through type guards; missing or wrong-type fields → null.

export function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
export function asTimestamp(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? v : null;
}
export function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
export function asInteger(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

type Payload = Record<string, unknown> | null;
export type ExtractFn = (p: Payload) => { cols: string[]; values: unknown[] };

const safe = (p: Payload): Record<string, unknown> => p ?? {};

export const EXTRACTORS: Record<string, ExtractFn> = {
  audit_log: (p) => {
    const x = safe(p);
    return {
      cols: ["action", "timestamp", "session_id", "project", "sensitivity", "details"],
      values: [
        asString(x.action),
        asTimestamp(x.timestamp),
        asString(x.session_id),
        asString(x.project),
        asString(x.sensitivity),
        x.details !== undefined ? JSON.stringify(x.details) : null,
      ],
    };
  },
  forensic_events: (p) => {
    const x = safe(p);
    return {
      cols: ["event_type", "severity", "timestamp", "project", "sensitivity"],
      values: [
        asString(x.event_type),
        asString(x.severity),
        asTimestamp(x.timestamp),
        asString(x.project),
        asString(x.sensitivity),
      ],
    };
  },
  guardian_audit_log: (p) => {
    const x = safe(p);
    return {
      cols: ["action", "decision", "timestamp", "project", "sensitivity"],
      values: [
        asString(x.action),
        asString(x.decision),
        asTimestamp(x.timestamp),
        asString(x.project),
        asString(x.sensitivity),
      ],
    };
  },
  benchmark_runs: (p) => {
    const x = safe(p);
    return {
      cols: ["benchmark_name", "status", "started_at", "completed_at", "project"],
      values: [
        asString(x.benchmark_name),
        asString(x.status),
        asTimestamp(x.started_at),
        asTimestamp(x.completed_at),
        asString(x.project),
      ],
    };
  },
  benchmarks: (p) => {
    const x = safe(p);
    return {
      cols: ["name", "metric", "value", "timestamp", "project"],
      values: [
        asString(x.name),
        asString(x.metric),
        asNumber(x.value),
        asTimestamp(x.timestamp),
        asString(x.project),
      ],
    };
  },
  consolidation_cycles: (p) => {
    const x = safe(p);
    return {
      cols: ["cycle_id", "cycle_type", "started_at", "completed_at", "memories_processed", "project"],
      values: [
        asString(x.cycle_id),
        asString(x.cycle_type),
        asTimestamp(x.started_at),
        asTimestamp(x.completed_at),
        asInteger(x.memories_processed),
        asString(x.project),
      ],
    };
  },
  agent_identity_sessions: (p) => {
    const x = safe(p);
    return {
      cols: ["agent_id", "session_id", "started_at", "ended_at", "project"],
      values: [
        asString(x.agent_id),
        asString(x.session_id),
        asTimestamp(x.started_at),
        asTimestamp(x.ended_at),
        asString(x.project),
      ],
    };
  },
  delegation_tokens: (p) => {
    const x = safe(p);
    return {
      cols: ["token_id", "agent_id", "issued_at", "expires_at", "status", "project"],
      values: [
        asString(x.token_id),
        asString(x.agent_id),
        asTimestamp(x.issued_at),
        asTimestamp(x.expires_at),
        asString(x.status),
        asString(x.project),
      ],
    };
  },
  nhi_lifecycle: (p) => {
    const x = safe(p);
    return {
      cols: ["nhi_id", "nhi_type", "status", "created_ts", "project"],
      values: [
        asString(x.nhi_id),
        asString(x.nhi_type),
        asString(x.status),
        asTimestamp(x.created_ts),
        asString(x.project),
      ],
    };
  },
  nhi_transitions: (p) => {
    const x = safe(p);
    return {
      cols: ["nhi_id", "from_state", "to_state", "transitioned_at", "project"],
      values: [
        asString(x.nhi_id),
        asString(x.from_state),
        asString(x.to_state),
        asTimestamp(x.transitioned_at),
        asString(x.project),
      ],
    };
  },
  compliance_dashboard: (p) => {
    const x = safe(p);
    return {
      cols: ["framework", "score", "captured_at", "project"],
      values: [
        asString(x.framework),
        asNumber(x.score),
        asTimestamp(x.captured_at),
        asString(x.project),
      ],
    };
  },
  compliance_trends: (p) => {
    const x = safe(p);
    return {
      cols: ["framework", "trend_window", "value", "captured_at", "project"],
      values: [
        asString(x.framework),
        asString(x.trend_window),
        asNumber(x.value),
        asTimestamp(x.captured_at),
        asString(x.project),
      ],
    };
  },
};
