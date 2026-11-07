// Stage #11 hot-column extractor for memories_cold.

export function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
export function asTimestamp(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? v : null;
}
export function asInteger(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}
export function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

type Payload = Record<string, unknown> | null;
export type ExtractFn = (p: Payload) => { cols: string[]; values: unknown[] };

const safe = (p: Payload): Record<string, unknown> => p ?? {};

export const EXTRACTORS: Record<string, ExtractFn> = {
  memories_cold: (p) => {
    const x = safe(p);
    return {
      cols: [
        "content", "type", "tags", "project", "sensitivity",
        "created_at", "last_accessed_at", "access_count",
        "expires_at", "source",
      ],
      values: [
        asString(x.content),
        asString(x.type),
        asStringArray(x.tags),
        asString(x.project),
        asString(x.sensitivity),
        asTimestamp(x.created_at),
        asTimestamp(x.last_accessed_at),
        asInteger(x.access_count) ?? 0,
        asTimestamp(x.expires_at),
        asString(x.source),
      ],
    };
  },
};

export const STAGE_11_SCHEMA = "memory";
export const STAGE_11_COLLECTIONS = ["memories_cold"] as const;
export type Stage11Collection = (typeof STAGE_11_COLLECTIONS)[number];
