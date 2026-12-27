/**
 * Wave 2 (remaining) + Wave 3: Advanced Memory & Governance
 *
 * REQ-EVO-006: Predictive Pre-Loading
 * REQ-EVO-008: Cross-Instance Memory Federation
 * REQ-EVO-010: Memory-Grounded Self-Assessment
 * REQ-EVO-019: Data Sovereignty Zones
 * REQ-EVO-020: Governance Dashboard with Compliance Scoring
 * REQ-EVO-021: Stigmergic Coordination Layer
 * REQ-EVO-026: A2A Protocol Support
 * REQ-EVO-027: World Model for Software Environments
 */

import { createHash, generateKeyPairSync, sign, verify, randomBytes } from "crypto";
import { AAB_PRINCIPAL_HEADER, isAabSigner, type AabSignerState } from "./aab-principal.js";
import { deleteNotes, isMissingCollection, AUDIT_ENTRY_MISSING, finishErasure, NOTHING_REMOVED, unfinishedText, eraseMemory, erasureCollection, ALL_ERASURE_COLLECTIONS, copyOfLiving, normalizePointId, anyFieldSet, stripAuditText, erasedTexts, preEditTexts, erasedTextMatcher, textDigest, isNonDerivationLink, isImportedLink, linkFlow, DERIVATION_EDGE_TYPES, type ErasureCollection, type ErasureDeps, type ErasureResult } from "./erasure.js";
import { COPIED_BY, isOrLacks, isUnfinished, storeNew, settleCopy, type StoreDeps } from "./stored-text.js";
import { audienceOf, currentViewer, staysWithin } from "./visibility.js";
import { isRetired, notRetiredFilter } from "./rollback.js";
import { notStartedYet } from "./open-delete.js";
import { bodyTextEchoesCredential, echoesCredential, failureClass, holdCredential } from "./backend-error.js";

// ---------------------------------------------------------------------------
// Dependency injection interface
// ---------------------------------------------------------------------------

/**
 * REQ-A2AJ-015/017/018 — the result of one A2A gateway HTTP call.
 *
 * `status: 0` means no HTTP response was obtained at all. In that case, and
 * only that case, `transportError` is non-null. A transport failure is a
 * value, never a thrown exception, so every caller is forced to handle it.
 */
export interface GatewayHttpResult {
  /** HTTP status, or 0 when no response was obtained. */
  status: number;
  /** True for 200..299. The gateway answers invoke with 202, never 200. */
  ok: boolean;
  /** Parsed JSON body, or null when there was no body or it was not JSON. */
  body: unknown | null;
  /**
   * Always null from createGatewayRequest: the gateway's own text (an error body, or a
   * 2xx body that is not JSON) is never kept (src/backend-error.ts). Kept in the type
   * for the transports tests inject.
   */
  bodyText: string | null;
  /** Non-null if and only if `status === 0`. */
  transportError: string | null;
}

export interface AdvancedMemoryDeps {
  generateEmbedding: (text: string) => Promise<number[] | null>;
  storePoint: (collection: string, id: string, vector: number[], payload: Record<string, unknown>) => Promise<void>;
  /** `offset` is inclusive (Qdrant scroll pages by point id). */
  scrollPoints: (collection: string, filter?: Record<string, unknown>, limit?: number, offset?: string | number) => Promise<unknown[]>;
  searchPoints: (collection: string, vector: number[], limit: number, threshold?: number, filter?: Record<string, unknown>) => Promise<unknown[]>;
  deletePoints: (collection: string, ids: string[], only?: Record<string, unknown>) => Promise<void>;
  /** The conditional writes (stored-text.ts). */
  createPoint?: StoreDeps["createPoint"];
  changePayload?: StoreDeps["changePayload"];
  changeVector?: StoreDeps["changeVector"];
  guard: NonNullable<StoreDeps["guard"]>;
  updatePayload: (collection: string, ids: string[], payload: Record<string, unknown>) => Promise<void>;
  logAudit: (action: string, details: Record<string, unknown>, sensitivity?: string, project?: string) => Promise<string | null>;
  qdrantRequest: (method: string, path: string, body?: unknown) => Promise<unknown>;
  generateUUID: () => string;
  getPoint: (collection: string, id: string, withVector?: boolean) => Promise<unknown>;
  ollamaGenerate: (prompt: string) => Promise<string | null>;
  /** Store an audit entry, also without an embedding (index.ts storeAuditEntry). */
  storeAuditEntry: (id: string, embedding: number[] | null, entry: Record<string, unknown>) => Promise<void>;
  /** Replace an audit entry only while it is as it was read (index.ts replaceAuditEntry). */
  replaceAuditEntry?: (id: string, embedding: number[] | null, read: Record<string, unknown>, entry: Record<string, unknown>) => Promise<boolean>;
  /** Change a stored memory's text, only while it is as it was read (index.ts rewriteStored). */
  rewriteStored?: (collection: string, id: string, read: Record<string, unknown>, next: Record<string, unknown>, vector?: number[], also?: Record<string, unknown>[]) => Promise<boolean | "held">;
  /**
   * Erasure of the recall-trace sink (recall-trace.ts stripRecallTraceQueries):
   * hash every audit.recall_trace query `matches` accepts. Absent: no sink.
   */
  stripRecallTrace?: (matches: (text: string) => boolean, digest: (text: string) => string) => Promise<{ configured: boolean; stripped: number; error?: string }>;
  /**
   * REQ-A2AJ-015/017/018 — the A2A gateway transport seam.
   *
   * ANTI-SSRF BY CONSTRUCTION: takes a PATH, never a URL. The base URL and the
   * credential live in the implementation and come from the environment. No
   * caller, envelope, payload or agent card can influence which host is dialed.
   *
   * MUST NOT THROW — a network failure is { status: 0, transportError }.
   */
  gatewayRequest: (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutMs?: number
  ) => Promise<GatewayHttpResult>;
}

// ---------------------------------------------------------------------------
// Collection constants
// ---------------------------------------------------------------------------

export const ADVANCED_COLLECTIONS = {
  PREDICTIVE_PATTERNS: "predictive_patterns",
  FEDERATION_REGISTRY: "federation_registry",
  SELF_ASSESSMENTS: "self_assessments",
  SOVEREIGNTY_ZONES: "sovereignty_zones",
  COMPLIANCE_DASHBOARD: "compliance_dashboard",
  PHEROMONE_TRAILS: "pheromone_trails",
  A2A_AGENTS: "a2a_agents",
  A2A_TASKS: "a2a_tasks",
  WORLD_MODEL: "world_model",
};

// ---------------------------------------------------------------------------
// Common types
// ---------------------------------------------------------------------------

export type JurisdictionTag = "us" | "eu" | "mena" | "apac" | "latam" | "africa" | "canada" | "global";

const VALID_JURISDICTIONS: JurisdictionTag[] = ["us", "eu", "mena", "apac", "latam", "africa", "canada", "global"];

// ---------------------------------------------------------------------------
// REQ-EVO-006: Predictive Pre-Loading
// ---------------------------------------------------------------------------

export interface PredictivePattern {
  id: string;
  trigger_context: string;
  trigger_keywords: string[];
  likely_needed_memories: string[];
  memory_queries: string[];
  strength: number;
  usage_count: number;
  hit_count: number;
  miss_count: number;
  created_at: string;
  updated_at: string;
}

export interface PreloadResult {
  patterns_matched: number;
  memories_preloaded: number;
  working_memory_ids: string[];
  pattern_ids: string[];
}

export interface FeedbackResult {
  pattern_id: string;
  previous_strength: number;
  new_strength: number;
  action: "strengthened" | "weakened" | "pruned";
}

export class PredictivePreloader {
  private deps: AdvancedMemoryDeps;

  constructor(deps: AdvancedMemoryDeps) {
    this.deps = deps;
  }

  async extractPatterns(trajectoryId: string): Promise<PredictivePattern> {
    const point = await this.deps.getPoint("trajectories", trajectoryId) as any;
    if (!point?.payload) {
      throw new Error(`Trajectory ${trajectoryId} not found`);
    }

    const payload = point.payload;
    const steps = Array.isArray(payload.steps) ? payload.steps : [];
    const taskDescription = String(payload.task || payload.description || "");
    const toolsUsed = Array.isArray(payload.tools_used) ? payload.tools_used : [];

    // Extract keywords from task description
    const stopWords = new Set(["the", "a", "an", "is", "are", "was", "were", "in", "on", "at", "to", "for", "of", "and", "or", "but", "not", "with", "this", "that", "it"]);
    const keywords = taskDescription
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, "")
      .split(/\s+/)
      .filter((w: string) => w.length > 2 && !stopWords.has(w));

    // Build memory queries from the trajectory context
    const memoryQueries: string[] = [];
    if (taskDescription) {
      memoryQueries.push(taskDescription);
    }
    for (const tool of toolsUsed.slice(0, 3)) {
      memoryQueries.push(`how to use ${tool}`);
    }
    if (payload.project) {
      memoryQueries.push(`${payload.project} project context`);
    }

    // Extract memory IDs referenced in the trajectory
    const referencedMemories: string[] = [];
    for (const step of steps) {
      if (step && typeof step === "object") {
        if (step.memory_ids && Array.isArray(step.memory_ids)) {
          referencedMemories.push(...step.memory_ids);
        }
        if (step.recalled_memories && Array.isArray(step.recalled_memories)) {
          for (const m of step.recalled_memories) {
            if (typeof m === "string") referencedMemories.push(m);
            else if (m?.id) referencedMemories.push(m.id);
          }
        }
      }
    }

    const uniqueMemories = [...new Set(referencedMemories)].slice(0, 10);

    const patternId = this.deps.generateUUID();
    const now = new Date().toISOString();

    const pattern: PredictivePattern = {
      id: patternId,
      trigger_context: taskDescription,
      trigger_keywords: [...new Set(keywords)].slice(0, 15),
      likely_needed_memories: uniqueMemories,
      memory_queries: memoryQueries.slice(0, 5),
      strength: 0.5,
      usage_count: 0,
      hit_count: 0,
      miss_count: 0,
      created_at: now,
      updated_at: now,
    };

    const embedding = await this.deps.generateEmbedding(taskDescription || "general task pattern");
    if (!embedding) throw new Error("Failed to generate embedding for pattern");

    await this.deps.storePoint(
      ADVANCED_COLLECTIONS.PREDICTIVE_PATTERNS,
      patternId,
      embedding,
      pattern as unknown as Record<string, unknown>
    );

    await this.deps.logAudit("predictive_pattern_extracted", {
      pattern_id: patternId,
      trajectory_id: trajectoryId,
      keyword_count: pattern.trigger_keywords.length,
      memory_count: uniqueMemories.length,
    });

    return pattern;
  }

  async preloadForSession(sessionContext: string): Promise<PreloadResult> {
    const embedding = await this.deps.generateEmbedding(sessionContext);
    if (!embedding) {
      return { patterns_matched: 0, memories_preloaded: 0, working_memory_ids: [], pattern_ids: [] };
    }

    // Search for matching patterns
    const matches = await this.deps.searchPoints(
      ADVANCED_COLLECTIONS.PREDICTIVE_PATTERNS,
      embedding,
      5,
      0.4
    ) as any[];

    // Filter by strength threshold and sort by strength * similarity
    const viable = matches
      .filter((m) => (m.payload?.strength ?? 0) >= 0.2)
      .sort((a, b) => {
        const scoreA = (a.score || 0) * (a.payload?.strength ?? 0);
        const scoreB = (b.score || 0) * (b.payload?.strength ?? 0);
        return scoreB - scoreA;
      })
      .slice(0, 3);

    const preloadedIds: string[] = [];
    const patternIds: string[] = [];

    for (const match of viable) {
      const payload = match.payload;
      patternIds.push(String(payload.id));

      // Pre-load referenced memories into working_memory
      const memoryIds = Array.isArray(payload.likely_needed_memories) ? payload.likely_needed_memories : [];
      for (const memId of memoryIds.slice(0, 5)) {
        try {
          const memPoint = await this.deps.getPoint("claude_memories", String(memId)) as any;
          if (memPoint?.payload && !isRetired(memPoint.payload)) {
            const wmId = this.deps.generateUUID();
            const wmEmbedding = await this.deps.generateEmbedding(
              String(memPoint.payload.content || memPoint.payload.text || "")
            );
            if (wmEmbedding) {
              const mine = this.deps.generateUUID();
              if (isUnfinished(memPoint.payload) || !(await storeNew(this.deps, { id: String(memId), read: memPoint.payload }, { collection: "working_memory", id: wmId, mine }, wmEmbedding, {
                ...memPoint.payload,
                // Names the memory copied, so an erasure of it finds this copy.
                ...copyOfLiving(memPoint.payload, memId),
                source_memory_id: memId,
                preloaded_by_pattern: payload.id,
                preloaded_at: new Date().toISOString(),
                expires_at: new Date(Date.now() + 3600000).toISOString(),
              }))) continue;
              if (await settleCopy(this.deps, { collection: "claude_memories", id: String(memId), read: memPoint.payload }, { collection: "working_memory", id: wmId, mine }, "copy")) preloadedIds.push(wmId);
            }
          }
        } catch {
          // Memory may have been deleted; skip
        }
      }

      // Also run memory_queries to find relevant memories
      const queries = Array.isArray(payload.memory_queries) ? payload.memory_queries : [];
      for (const query of queries.slice(0, 2)) {
        const qEmb = await this.deps.generateEmbedding(String(query));
        if (!qEmb) continue;
        const results = await this.deps.searchPoints("claude_memories", qEmb, 2, 0.6);
        for (const r of results as any[]) {
          if (preloadedIds.length >= 10) break;
          const wmId = this.deps.generateUUID();
          const rPayload = r.payload || {};
          if (isRetired(rPayload)) continue;
          const wmEmbedding = await this.deps.generateEmbedding(
            String(rPayload.content || rPayload.text || "query result")
          );
          if (wmEmbedding) {
            const mine = this.deps.generateUUID();
            if (r.id === undefined || !(await storeNew(this.deps, { id: r.id, read: rPayload }, { collection: "working_memory", id: wmId, mine }, wmEmbedding, {
              ...rPayload,
              ...(r.id !== undefined ? copyOfLiving(rPayload, r.id) : {}),
              source_query: query,
              preloaded_by_pattern: payload.id,
              preloaded_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 3600000).toISOString(),
            }).catch(notStartedYet))) continue;
            if (r.id === undefined || await settleCopy(this.deps, { collection: "claude_memories", id: r.id, read: rPayload }, { collection: "working_memory", id: wmId, mine }, "copy")) preloadedIds.push(wmId);
          }
        }
      }

      // Increment usage_count
      await this.deps.updatePayload(
        ADVANCED_COLLECTIONS.PREDICTIVE_PATTERNS,
        [String(payload.id)],
        { usage_count: (payload.usage_count || 0) + 1, updated_at: new Date().toISOString() }
      );
    }

    await this.deps.logAudit("predictive_preload", {
      session_context_preview: sessionContext.slice(0, 200),
      patterns_matched: viable.length,
      memories_preloaded: preloadedIds.length,
    });

    return {
      patterns_matched: viable.length,
      memories_preloaded: preloadedIds.length,
      working_memory_ids: preloadedIds,
      pattern_ids: patternIds,
    };
  }

  async recordFeedback(patternId: string, memoryWasUsed: boolean): Promise<FeedbackResult> {
    const point = await this.deps.getPoint(
      ADVANCED_COLLECTIONS.PREDICTIVE_PATTERNS,
      patternId
    ) as any;

    if (!point?.payload) {
      throw new Error(`Pattern ${patternId} not found`);
    }

    const payload = point.payload;
    const previousStrength = payload.strength ?? 0.5;
    let newStrength: number;
    let hitCount = payload.hit_count || 0;
    let missCount = payload.miss_count || 0;

    if (memoryWasUsed) {
      hitCount++;
      // Strengthen by 10%, cap at 1.0
      newStrength = Math.min(1.0, previousStrength + 0.1);
    } else {
      missCount++;
      // Weaken by 15%
      newStrength = Math.max(0.0, previousStrength - 0.15);
    }

    let action: "strengthened" | "weakened" | "pruned";
    if (newStrength < 0.05) {
      // Evaporate pattern
      await this.deps.deletePoints(ADVANCED_COLLECTIONS.PREDICTIVE_PATTERNS, [patternId]);
      action = "pruned";
      newStrength = 0;
    } else {
      await this.deps.updatePayload(
        ADVANCED_COLLECTIONS.PREDICTIVE_PATTERNS,
        [patternId],
        {
          strength: newStrength,
          hit_count: hitCount,
          miss_count: missCount,
          updated_at: new Date().toISOString(),
        }
      );
      action = memoryWasUsed ? "strengthened" : "weakened";
    }

    await this.deps.logAudit("predictive_feedback", {
      pattern_id: patternId,
      memory_was_used: memoryWasUsed,
      previous_strength: previousStrength,
      new_strength: newStrength,
      action,
    });

    return {
      pattern_id: patternId,
      previous_strength: previousStrength,
      new_strength: newStrength,
      action,
    };
  }
}

// ---------------------------------------------------------------------------
// REQ-EVO-008: Cross-Instance Memory Federation
// ---------------------------------------------------------------------------

export type FederationScope = "private" | "instance" | "team" | "public";

export interface FederationInstance {
  federation_id: string;
  public_key: string;
  private_key_hash: string;
  instance_name: string;
  endpoint: string;
  scopes: FederationScope[];
  jurisdiction: JurisdictionTag;
  registered_at: string;
  last_sync_at: string | null;
  trusted_peers: string[];
}

export interface SyncResult {
  source_id: string;
  target_id: string;
  memories_sent: number;
  memories_received: number;
  conflicts_resolved: number;
  jurisdiction_blocked: number;
  sync_completed_at: string;
}

export interface JurisdictionValidation {
  allowed: boolean;
  source_jurisdiction: JurisdictionTag;
  target_jurisdiction: JurisdictionTag;
  reason: string;
}

export class FederationManager {
  private deps: AdvancedMemoryDeps;
  private localInstance: FederationInstance | null = null;
  private federationPrivateKey: import("crypto").KeyObject | null = null;

  constructor(deps: AdvancedMemoryDeps) {
    this.deps = deps;
  }

  async registerInstance(
    instanceName: string,
    endpoint: string,
    jurisdiction: JurisdictionTag
  ): Promise<FederationInstance> {
    // Generate Ed25519 keypair for this instance
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");

    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }) as string;
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const privateKeyHash = createHash("sha256").update(privateKeyPem).digest("hex");

    const federationId = this.deps.generateUUID();
    const now = new Date().toISOString();

    const instance: FederationInstance = {
      federation_id: federationId,
      public_key: publicKeyPem,
      private_key_hash: privateKeyHash,
      instance_name: instanceName,
      endpoint,
      scopes: ["private", "instance", "team", "public"],
      jurisdiction,
      registered_at: now,
      last_sync_at: null,
      trusted_peers: [],
    };

    const embedding = await this.deps.generateEmbedding(
      `federation instance ${instanceName} ${endpoint} ${jurisdiction}`
    );
    if (!embedding) throw new Error("Failed to generate embedding for federation instance");

    // Store the instance record (public data only — private key in memory only)
    await this.deps.storePoint(
      ADVANCED_COLLECTIONS.FEDERATION_REGISTRY,
      federationId,
      embedding,
      {
        ...instance,
        type: "federation_instance",
      }
    );

    // Cache private key in memory only — never persisted
    this.federationPrivateKey = privateKey;
    this.localInstance = instance;

    await this.deps.logAudit("federation_register", {
      federation_id: federationId,
      instance_name: instanceName,
      jurisdiction,
      endpoint,
    }, "sensitive");

    return instance;
  }

  async syncCollections(
    targetFederationId: string,
    scope: FederationScope,
    collection: string = "claude_memories"
  ): Promise<SyncResult> {
    if (!this.localInstance) {
      // Try to load local instance from registry
      const instances = await this.deps.scrollPoints(
        ADVANCED_COLLECTIONS.FEDERATION_REGISTRY,
        { must: [{ key: "type", match: { value: "federation_instance" } }] },
        1
      ) as any[];
      if (instances.length > 0) {
        this.localInstance = instances[0].payload as FederationInstance;
      } else {
        throw new Error("No local federation instance registered. Call registerInstance first.");
      }
    }

    // Fetch target instance
    const targetPoint = await this.deps.getPoint(
      ADVANCED_COLLECTIONS.FEDERATION_REGISTRY,
      targetFederationId
    ) as any;

    if (!targetPoint?.payload) {
      throw new Error(`Target federation instance ${targetFederationId} not found`);
    }

    const target = targetPoint.payload as FederationInstance & { type: string };

    // Validate jurisdiction compatibility
    const jurisdictionCheck = this.checkJurisdictionCompatibility(
      this.localInstance.jurisdiction,
      target.jurisdiction as JurisdictionTag
    );

    let jurisdictionBlocked = 0;
    let memoriesSent = 0;
    let memoriesReceived = 0;
    let conflictsResolved = 0;

    // Scope filter: determine which scope levels to sync
    const scopeHierarchy: FederationScope[] = ["public", "team", "instance", "private"];
    const scopeIndex = scopeHierarchy.indexOf(scope);
    const allowedScopes = scopeHierarchy.slice(0, scopeIndex + 1);

    // Memories with no federation_scope field are treated as the most restrictive
    // level ("private"), so they are only in play when the caller explicitly asked
    // to sync at that level. Selecting them here — rather than retrying the scroll
    // without a filter — is what keeps an empty result set from widening into a
    // full-collection export.
    const scopeConditions: Record<string, unknown>[] = allowedScopes.map((s) => ({
      key: "federation_scope",
      match: { value: s },
    }));
    if (allowedScopes.includes("private")) {
      scopeConditions.push({ is_empty: { key: "federation_scope" } });
    }

    // Get local memories with matching scope
    const localMemories = await this.deps.scrollPoints(
      collection,
      { should: scopeConditions },
      100
    ) as any[];

    if (localMemories.length === 0) {
      console.error(
        `[FEDERATION] No memories matched scope <= "${scope}" in ${collection}; nothing to sync`
      );
    }

    for (const mem of localMemories) {
      const memPayload = mem.payload || {};
      if (isRetired(memPayload) || isUnfinished(memPayload)) continue;
      const memJurisdiction = memPayload.jurisdiction || this.localInstance.jurisdiction;

      // Check if this memory can cross jurisdiction boundaries
      if (!jurisdictionCheck.allowed && memJurisdiction !== "global") {
        // Only global memories can cross incompatible jurisdictions
        if (memPayload.jurisdiction === target.jurisdiction) {
          // Same jurisdiction, allow
        } else {
          jurisdictionBlocked++;
          continue;
        }
      }

      // Sign the memory payload for authenticity
      const contentHash = createHash("sha256")
        .update(JSON.stringify(memPayload))
        .digest("hex");

      // Prepare sync record
      const syncPayload = {
        ...memPayload,
        sync_source: this.localInstance.federation_id,
        sync_target: targetFederationId,
        sync_timestamp: new Date().toISOString(),
        content_hash: contentHash,
        federation_scope: memPayload.federation_scope || scope,
      };

      // Additive merge: check if target already has this memory
      const existingContent = String(memPayload.content || memPayload.text || "");
      if (!existingContent) continue;

      const existingEmb = await this.deps.generateEmbedding(existingContent);
      if (!existingEmb) continue;

      // A retired memory is no target: its text is what an undo brings back.
      const near = (await this.deps.searchPoints(
        collection,
        existingEmb,
        10,
        0.95,
        notRetiredFilter()
      ) as any[]).filter((e) => e.score > 0.95 && !isRetired(e.payload));

      if (near.length > 0) {
        // One is written over the other only when the same people see both: a private text never lands in a shared
        // record. In team mode both also belong to the same person: nobody loses their wording to a teammate's. The write
        // looks again at the owner and the audience. Without such a record there is nothing to merge, and this memory is
        // in the collection already.
        const team = currentViewer().team;
        const twin = near.find((r) => audienceOf(r.payload) === audienceOf(memPayload) && (!team || staysWithin(r.payload, memPayload)));
        if (!twin) continue;
        // Conflict: use latest timestamp wins
        const existingTs = twin.payload?.updated_at || twin.payload?.created_at || "";
        const localTs = memPayload.updated_at || memPayload.created_at || "";
        if (localTs > existingTs) {
          // The target point now holds this memory's text: it records the source.
          const intoOther = normalizePointId(twin.id) !== normalizePointId(mem.id);
          const read = twin.payload ?? {};
          const wrote = this.deps.generateUUID();
          const next = { ...read, ...syncPayload, expires_at: memPayload.expires_at ?? null, [COPIED_BY]: wrote, ...(intoOther ? copyOfLiving(memPayload, mem.id) : {}) };
          if (await this.deps.rewriteStored!(collection, String(twin.id), read, next, existingEmb, ["visibility", "owner", "owner_assurance", "project"].map((k) => isOrLacks(read, k))) === true) { // else edited or shared meanwhile (that stays), or held in quarantine
            if (intoOther) await settleCopy(this.deps, { collection, id: mem.id, read: memPayload }, { collection, id: twin.id, wrote }, "over");
            conflictsResolved++;
          }
        }
      } else {
        // New memory - store it
        const newId = this.deps.generateUUID();
        const mine = this.deps.generateUUID();
        if (!(await storeNew(this.deps, { id: mem.id, read: memPayload }, { collection, id: newId, mine }, existingEmb, { ...syncPayload, ...copyOfLiving(memPayload, mem.id) }).catch(notStartedYet))) continue;
        if (await settleCopy(this.deps, { collection, id: mem.id, read: memPayload }, { collection, id: newId, mine }, "copy")) memoriesSent++;
      }
    }

    const now = new Date().toISOString();

    // Update last_sync_at
    await this.deps.updatePayload(
      ADVANCED_COLLECTIONS.FEDERATION_REGISTRY,
      [this.localInstance.federation_id],
      { last_sync_at: now }
    );

    const result: SyncResult = {
      source_id: this.localInstance.federation_id,
      target_id: targetFederationId,
      memories_sent: memoriesSent,
      memories_received: memoriesReceived,
      conflicts_resolved: conflictsResolved,
      jurisdiction_blocked: jurisdictionBlocked,
      sync_completed_at: now,
    };

    await this.deps.logAudit("federation_sync", {
      ...result,
      scope,
      collection,
    });

    return result;
  }

  validateJurisdiction(
    sourceJurisdiction: JurisdictionTag,
    targetJurisdiction: JurisdictionTag
  ): JurisdictionValidation {
    return this.checkJurisdictionCompatibility(sourceJurisdiction, targetJurisdiction);
  }

  private checkJurisdictionCompatibility(
    source: JurisdictionTag,
    target: JurisdictionTag
  ): JurisdictionValidation {
    // Global is always compatible
    if (source === "global" || target === "global") {
      return {
        allowed: true,
        source_jurisdiction: source,
        target_jurisdiction: target,
        reason: "Global scope is universally compatible",
      };
    }

    // Same jurisdiction always compatible
    if (source === target) {
      return {
        allowed: true,
        source_jurisdiction: source,
        target_jurisdiction: target,
        reason: "Same jurisdiction",
      };
    }

    // EU data cannot leave EU without adequacy (GDPR)
    if (source === "eu" && !["eu", "canada"].includes(target)) {
      return {
        allowed: false,
        source_jurisdiction: source,
        target_jurisdiction: target,
        reason: "GDPR restricts EU data transfer to non-adequate jurisdictions without safeguards",
      };
    }

    // MENA may have data localization requirements
    if (source === "mena" && target !== "mena") {
      return {
        allowed: false,
        source_jurisdiction: source,
        target_jurisdiction: target,
        reason: "MENA data localization requirements may restrict cross-border transfer",
      };
    }

    // Default: allow with warning
    return {
      allowed: true,
      source_jurisdiction: source,
      target_jurisdiction: target,
      reason: `Cross-jurisdiction transfer allowed between ${source} and ${target} (verify local regulations)`,
    };
  }
}

// ---------------------------------------------------------------------------
// REQ-EVO-010: Memory-Grounded Self-Assessment
// ---------------------------------------------------------------------------

export interface TaskReadiness {
  task_type: string;
  task_description: string;
  historical_success_rate: number;
  total_attempts: number;
  successful_attempts: number;
  similar_trajectories: number;
  confidence_level: "high" | "medium" | "low" | "unknown";
  risk_flag: boolean;
  risk_reason: string | null;
  error_patterns: ErrorPattern[];
  recommended_approach: string | null;
}

export interface ErrorPattern {
  pattern: string;
  frequency: number;
  last_occurred: string;
  mitigation: string;
  /** The learnings and trajectories it was read from. */
  source_ids: string[];
}

export interface SuccessRateResult {
  task_type: string;
  success_rate: number;
  total: number;
  successes: number;
  failures: number;
  average_duration_ms: number;
  trend: "improving" | "declining" | "stable" | "unknown";
}

export class SelfAssessment {
  private deps: AdvancedMemoryDeps;

  constructor(deps: AdvancedMemoryDeps) {
    this.deps = deps;
  }

  async assessTaskReadiness(taskType: string, taskDescription: string): Promise<TaskReadiness> {
    // Step 1: Classify task and search trajectories for similar
    const embedding = await this.deps.generateEmbedding(`${taskType}: ${taskDescription}`);
    const similarTrajectories = embedding
      ? await this.deps.searchPoints("trajectories", embedding, 10, 0.4) as any[]
      : [];

    // Step 2: Calculate historical success rate
    let totalAttempts = 0;
    let successfulAttempts = 0;
    let totalDuration = 0;

    for (const traj of similarTrajectories) {
      const p = traj.payload || {};
      totalAttempts++;
      if (p.success === true || p.outcome === "success" || p.status === "completed") {
        successfulAttempts++;
      }
      if (p.duration_ms) {
        totalDuration += Number(p.duration_ms);
      }
    }

    const successRate = totalAttempts > 0 ? successfulAttempts / totalAttempts : -1;

    // Step 3: Determine confidence level
    let confidenceLevel: "high" | "medium" | "low" | "unknown";
    if (totalAttempts === 0) {
      confidenceLevel = "unknown";
    } else if (successRate >= 0.8 && totalAttempts >= 3) {
      confidenceLevel = "high";
    } else if (successRate >= 0.5) {
      confidenceLevel = "medium";
    } else {
      confidenceLevel = "low";
    }

    // Step 4: Risk flag if <70% success rate
    const riskFlag = totalAttempts > 0 && successRate < 0.7;
    let riskReason: string | null = null;
    if (riskFlag) {
      riskReason = `Historical success rate for similar tasks is ${Math.round(successRate * 100)}% (${successfulAttempts}/${totalAttempts}). Recommend operator review before proceeding.`;
    }

    // Step 5: Extract error patterns from failed trajectories
    const errorPatterns = await this.preloadErrorPatterns(taskType, taskDescription);

    // Step 6: Generate recommended approach from successful trajectories
    let recommendedApproach: string | null = null;
    const successfulTrajs = similarTrajectories.filter(
      (t) => t.payload?.success === true || t.payload?.outcome === "success"
    );
    if (successfulTrajs.length > 0) {
      const bestTraj = successfulTrajs[0].payload;
      const steps = Array.isArray(bestTraj?.steps) ? bestTraj.steps : [];
      const toolsUsed = Array.isArray(bestTraj?.tools_used) ? bestTraj.tools_used : [];
      if (toolsUsed.length > 0 || steps.length > 0) {
        recommendedApproach = `Based on ${successfulTrajs.length} successful similar task(s): ` +
          (toolsUsed.length > 0 ? `tools used: ${toolsUsed.join(", ")}` : "") +
          (steps.length > 0 ? ` (${steps.length} steps)` : "");
      }
    }

    const readiness: TaskReadiness = {
      task_type: taskType,
      task_description: taskDescription,
      historical_success_rate: totalAttempts > 0 ? Math.round(successRate * 100) / 100 : -1,
      total_attempts: totalAttempts,
      successful_attempts: successfulAttempts,
      similar_trajectories: similarTrajectories.length,
      confidence_level: confidenceLevel,
      risk_flag: riskFlag,
      risk_reason: riskReason,
      error_patterns: errorPatterns,
      recommended_approach: recommendedApproach,
    };

    // Store assessment
    const assessId = this.deps.generateUUID();
    const assessEmbedding = await this.deps.generateEmbedding(
      `self assessment ${taskType} ${taskDescription}`
    );
    if (assessEmbedding) {
      await this.deps.storePoint(
        ADVANCED_COLLECTIONS.SELF_ASSESSMENTS,
        assessId,
        assessEmbedding,
        {
          ...readiness,
          // Ids only: the text stays in the learning or trajectory it comes from.
          error_patterns: errorPatterns.map(({ pattern: _pattern, mitigation: _mitigation, ...rest }) => rest),
          assessed_at: new Date().toISOString(),
        }
      );
    }

    await this.deps.logAudit("self_assessment", {
      task_type: taskType,
      success_rate: readiness.historical_success_rate,
      confidence: confidenceLevel,
      risk_flag: riskFlag,
    });

    return readiness;
  }

  async getSuccessRate(taskType: string): Promise<SuccessRateResult> {
    const embedding = await this.deps.generateEmbedding(`${taskType} task trajectory`);
    if (!embedding) {
      return {
        task_type: taskType,
        success_rate: -1,
        total: 0,
        successes: 0,
        failures: 0,
        average_duration_ms: 0,
        trend: "unknown",
      };
    }

    const trajectories = await this.deps.searchPoints("trajectories", embedding, 50, 0.4) as any[];

    let successes = 0;
    let failures = 0;
    let totalDuration = 0;

    // Split into recent and older for trend
    const sorted = trajectories
      .filter((t) => t.payload?.created_at)
      .sort((a, b) => {
        const aTime = new Date(a.payload.created_at).getTime();
        const bTime = new Date(b.payload.created_at).getTime();
        return bTime - aTime;
      });

    for (const traj of sorted) {
      const p = traj.payload || {};
      if (p.success === true || p.outcome === "success" || p.status === "completed") {
        successes++;
      } else {
        failures++;
      }
      if (p.duration_ms) totalDuration += Number(p.duration_ms);
    }

    const total = successes + failures;
    const successRate = total > 0 ? successes / total : -1;
    const avgDuration = total > 0 ? totalDuration / total : 0;

    // Trend: compare first half vs second half success rates
    let trend: "improving" | "declining" | "stable" | "unknown" = "unknown";
    if (sorted.length >= 4) {
      const mid = Math.floor(sorted.length / 2);
      const recentHalf = sorted.slice(0, mid);
      const olderHalf = sorted.slice(mid);

      const recentSuccess = recentHalf.filter(
        (t) => t.payload?.success === true || t.payload?.outcome === "success"
      ).length / recentHalf.length;
      const olderSuccess = olderHalf.filter(
        (t) => t.payload?.success === true || t.payload?.outcome === "success"
      ).length / olderHalf.length;

      if (recentSuccess > olderSuccess + 0.1) trend = "improving";
      else if (recentSuccess < olderSuccess - 0.1) trend = "declining";
      else trend = "stable";
    }

    return {
      task_type: taskType,
      success_rate: total > 0 ? Math.round(successRate * 100) / 100 : -1,
      total,
      successes,
      failures,
      average_duration_ms: Math.round(avgDuration),
      trend,
    };
  }

  async preloadErrorPatterns(taskType: string, taskDescription: string): Promise<ErrorPattern[]> {
    const embedding = await this.deps.generateEmbedding(
      `error failure ${taskType} ${taskDescription}`
    );
    if (!embedding) return [];

    // Search trajectories for failures
    const failedTrajectories = await this.deps.searchPoints(
      "trajectories",
      embedding,
      20,
      0.3,
      {
        should: [
          { key: "success", match: { value: false } },
          { key: "outcome", match: { value: "failure" } },
          { key: "status", match: { value: "failed" } },
        ],
      }
    ) as any[];

    // Also search learnings for error-related entries
    const errorLearnings = await this.deps.searchPoints(
      "learnings",
      embedding,
      10,
      0.4
    ) as any[];

    // Aggregate error patterns
    const patternMap = new Map<string, { count: number; lastOccurred: string; mitigation: string; ids: string[] }>();

    for (const traj of failedTrajectories) {
      const p = traj.payload || {};
      const errorMsg = String(p.error || p.error_message || p.failure_reason || "unknown error");
      const normalized = errorMsg.slice(0, 100).toLowerCase().trim();

      const existing = patternMap.get(normalized);
      const ts = String(p.created_at || p.timestamp || "");
      if (existing) {
        existing.count++;
        existing.ids.push(String(traj.id));
        if (ts > existing.lastOccurred) existing.lastOccurred = ts;
      } else {
        patternMap.set(normalized, {
          ids: [String(traj.id)],
          count: 1,
          lastOccurred: ts,
          mitigation: String(p.mitigation || p.lesson || "Review trajectory for details"),
        });
      }
    }

    // Add learnings-based patterns
    for (const learn of errorLearnings) {
      const p = learn.payload || {};
      if (p.type === "error" || p.category === "error" || String(p.content || "").toLowerCase().includes("error")) {
        const content = String(p.content || p.text || "").slice(0, 100);
        if (content && !patternMap.has(content.toLowerCase())) {
          patternMap.set(content.toLowerCase(), {
            ids: [String(learn.id)],
            count: 1,
            lastOccurred: String(p.created_at || p.timestamp || ""),
            mitigation: String(p.resolution || p.lesson || "See learning entry for details"),
          });
        }
      }
    }

    return Array.from(patternMap.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 10)
      .map(([pattern, data]) => ({
        pattern,
        frequency: data.count,
        last_occurred: data.lastOccurred,
        mitigation: data.mitigation,
        source_ids: data.ids,
      }));
  }
}

// ---------------------------------------------------------------------------
// REQ-EVO-019: Data Sovereignty Zones
// ---------------------------------------------------------------------------

export interface SovereigntyTag {
  memory_id: string;
  jurisdiction: JurisdictionTag;
  tagged_at: string;
  tagged_by: string;
  retention_policy: string | null;
}

export interface CascadingDeleteResult {
  root_id: string;
  jurisdiction: JurisdictionTag;
  /** The memories (root and descendants) of which at least one copy was erased. */
  deleted_ids: string[];
  /** Every point erased: the id in each collection, and copies under another id (original_id). */
  deleted_copies: Array<{ collection: string; id: string; memory_id: string }>;
  /** Summaries rewritten without an erased memory's section (erasure.ts). */
  summaries_rewritten: Array<{ collection: string; id: string; memory_id: string }>;
  /** Summaries and other derived points deleted: nothing left, or they could not be split. */
  summaries_deleted: Array<{ collection: string; id: string; memory_id: string; reason: string }>;
  flagged_descendants: string[];
  total_affected: number;
  /** Points still readable after the erasure (empty when it is complete). */
  still_present: Array<{ collection: string; id: string; memory_id: string }>;
  /** Qdrant errors other than a missing collection (empty when it is complete). */
  errors: Array<{ collection: string; id: string; error: string; memory_id: string }>;
  /** Earlier audit entries about an erased point whose text was stripped (erasure.ts stripAuditText). */
  audit_entries_stripped: number;
  /** Results of the scheduled workflows made from an erased memory that were deleted with it (workflow-results.ts). */
  workflow_results_deleted?: number;
  /** Set, with audit_note, when the audit entry of this delete could not be confirmed as written. */
  audit_entries_missing?: number;
  audit_note?: string;
  /** Other memories' conflict_reason values hashed (erasure.ts stripNotes), when any. */
  conflict_reasons_stripped?: number;
  /** Other memories that kept a preview of this one from an earlier version (erasure.ts stripPreviews), when any. */
  previews_stripped?: number;
  /** The ids of which nothing was removed yet, when any. */
  not_started?: string[];
  /** What an incomplete delete still has to do; repeat it. */
  unfinished?: string;
  /** Records of causal_debug and self_assess that lost a text of this memory (erasure.ts stripToolRecords), when any. */
  tool_records_stripped?: number;
  /** Records of self_assess that hold a short text this memory had too: too short to be certain, so it was left. */
  self_assessments_to_check?: string[];
  /** audit.recall_trace queries hashed, when the sink is configured. */
  recall_traces_stripped?: number;
  /**
   * Derivation-type links (derived_from, caused_by, informed) out of the root or one of
   * its descendants that were NOT followed because bulletproof-memory-memgraph-import
   * copied them from Memgraph (imported_from: "memgraph" or inferred_from:
   * "memgraph-import"; isImportedLink): nothing was erased through them. At most IMPORTED_NOT_FOLLOWED_SHOWN entries; the count is the full number.
   */
  imported_links_not_followed: ImportedLinkNotFollowed[];
  imported_links_not_followed_count: number;
  /** True for an EU erasure that is complete (nothing left readable, no errors). */
  gdpr_compliant: boolean;
}

export interface ImportedLinkNotFollowed {
  link_id: string;
  source_id: string;
  target_id: string;
  relationship: string;
}

/** The most imported links cascading_delete lists in imported_links_not_followed. */
export const IMPORTED_NOT_FOLLOWED_SHOWN = 100;

export interface JurisdictionFilterResult {
  memories: any[];
  total_found: number;
  jurisdiction_applied: JurisdictionTag;
  filtered_out: number;
}

export class DataSovereignty {
  private deps: AdvancedMemoryDeps;

  constructor(deps: AdvancedMemoryDeps) {
    this.deps = deps;
  }

  /**
   * Every point `filter` selects in `collection`, page by page. The scroll
   * offset is inclusive, so the repeated first point of each later page is
   * skipped; a page that adds nothing new ends the walk.
   */
  /** Every point that matches. A collection that does not exist has none; any other error is thrown. */
  private async scrollAllPages(collection: string, filter: Record<string, unknown>, pageSize = 100): Promise<any[]> {
    const out: any[] = [];
    const ids = new Set<string>();
    let offset: string | number | undefined;
    for (let guard = 0; guard < 10_000; guard++) {
      const page = await this.deps.scrollPoints(collection, filter, pageSize, offset)
        .catch((err: unknown) => { if (isMissingCollection(err)) return []; throw err; }) as any[];
      let added = 0;
      for (const p of page) {
        const k = String(p?.id);
        if (ids.has(k)) continue;
        ids.add(k);
        out.push(p);
        added++;
      }
      if (page.length < pageSize || added === 0) break;
      offset = page[page.length - 1]?.id;
    }
    return out;
  }

  async tagJurisdiction(
    memoryId: string,
    jurisdiction: JurisdictionTag,
    collection: string = "claude_memories",
    retentionPolicy: string | null = null
  ): Promise<SovereigntyTag> {
    if (!VALID_JURISDICTIONS.includes(jurisdiction)) {
      throw new Error(`Invalid jurisdiction: ${jurisdiction}. Valid: ${VALID_JURISDICTIONS.join(", ")}`);
    }

    // Verify memory exists
    const point = await this.deps.getPoint(collection, memoryId) as any;
    if (!point?.payload) {
      throw new Error(`Memory ${memoryId} not found in ${collection}`);
    }

    const now = new Date().toISOString();

    // Update the memory with jurisdiction tag
    await this.deps.updatePayload(collection, [memoryId], {
      jurisdiction,
      jurisdiction_tagged_at: now,
      jurisdiction_retention_policy: retentionPolicy,
    });

    // Also store a sovereignty zone record for tracking
    const zoneId = this.deps.generateUUID();
    const embedding = await this.deps.generateEmbedding(
      `jurisdiction ${jurisdiction} memory ${memoryId}`
    );
    if (embedding) {
      await this.deps.storePoint(ADVANCED_COLLECTIONS.SOVEREIGNTY_ZONES, zoneId, embedding, {
        memory_id: memoryId,
        collection,
        jurisdiction,
        tagged_at: now,
        tagged_by: "operator",
        retention_policy: retentionPolicy,
        type: "sovereignty_tag",
      });
    }

    await this.deps.logAudit("sovereignty_tag", {
      memory_id: memoryId,
      jurisdiction,
      collection,
      retention_policy: retentionPolicy,
    });

    return {
      memory_id: memoryId,
      jurisdiction,
      tagged_at: now,
      tagged_by: "operator",
      retention_policy: retentionPolicy,
    };
  }

  async cascadingDelete(
    memoryId: string,
    jurisdiction: JurisdictionTag,
    collection: string = "claude_memories"
  ): Promise<CascadingDeleteResult> {
    // GDPR cascading erasure. Erasure overrides pins: every copy of the root and
    // of each derived descendant is deleted, pinned or not, from every memory
    // collection (plus `collection` when it is not one of them), including copies
    // made under another id that record it as original_id (see erasure.ts).
    // Only the memory collections: any other one (the audit log among them) is refused.
    if (!erasureCollection(collection)) {
      throw new Error(`"${collection}" is not a memory collection; cascading_delete erases only from ${ALL_ERASURE_COLLECTIONS.map((c) => c.name).join(", ")}`);
    }
    const collections: ErasureCollection[] = [...ALL_ERASURE_COLLECTIONS];

    // 1. Find the derived descendants (read-only), before anything is deleted.
    // Every memory_links entry is read once and its two ends compared in
    // canonical form: a Qdrant payload match is exact, and links written before
    // 1.1.10 hold the ids as their writer spelled them.
    //
    // Erasing a memory erases what was derived FROM it, never what it was
    // derived from: an edge is followed only from the origin to the derived end.
    //   derived_from, caused_by: source = derived, target = origin (target -> source)
    //   informed:                source informed target          (source -> target)
    // Any other edge type is not followed. The type is read from edge_type, or
    // from relationship on links memory_organize wrote before 1.1.11 (linkFlow,
    // erasure.ts). A link memory_store inferred from a similarity score is never
    // followed, whatever its type (isSimilarityLink): a similar memory is not a
    // derived one. Nor is a link bulletproof-memory-memgraph-import copied from
    // Memgraph (isImportedLink): Memgraph never held the markers that tell the
    // two apart. Such an imported link of a derivation type out of the root or a
    // descendant is listed in imported_links_not_followed, so the narrower
    // erasure is visible. The derived_from links consolidation writes are followed.
    const rootKey = normalizePointId(memoryId);
    if (!/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/.test(rootKey)) {
      throw new Error(`${JSON.stringify(memoryId)} is not a valid point id (a UUID in any spelling Qdrant accepts, or an unsigned integer)`);
    }
    const links = await this.scrollAllPages("memory_links", anyFieldSet(["source_id", "target_id"]));
    const derivedFrom = new Map<string, string[]>(); // origin -> the memories derived from it
    const importedDerivations: Array<{ from: string; link: ImportedLinkNotFollowed }> = [];
    for (const link of links) {
      const lp = link.payload || {};
      if (isNonDerivationLink(lp)) {
        const flow = isImportedLink(lp) ? linkFlow(lp) : null;
        if (flow && DERIVATION_EDGE_TYPES.has(flow.type)) {
          importedDerivations.push({
            from: flow.from,
            link: { link_id: String(link.id), source_id: String(lp.source_id), target_id: String(lp.target_id), relationship: flow.type },
          });
        }
        continue;
      }
      const flow = linkFlow(lp);
      if (!flow || !DERIVATION_EDGE_TYPES.has(flow.type)) continue;
      (derivedFrom.get(flow.from) ?? derivedFrom.set(flow.from, []).get(flow.from)!).push(flow.to);
    }
    const flaggedDescendants: string[] = [];
    const visited = new Set<string>();
    const toProcess = [rootKey];

    while (toProcess.length > 0) {
      const currentId = toProcess.pop()!;
      if (visited.has(currentId)) continue;
      visited.add(currentId);

      for (const linkedId of derivedFrom.get(currentId) ?? []) {
        if (visited.has(linkedId)) continue;
        // A memory derived from the root (or from one of its descendants) is erased with it.
        if (!flaggedDescendants.includes(linkedId)) {
          flaggedDescendants.push(linkedId);
          toProcess.push(linkedId);
        }
      }
    }

    // The imported derivation links the cascade would have followed from the root
    // or a descendant, had they not been imported.
    const importedNotFollowed = importedDerivations.filter((d) => visited.has(d.from)).map((d) => d.link);

    // 2. Erase the root, then each descendant, everywhere (and rewrite or
    // delete the summaries built from them).
    const ed: ErasureDeps = {
      storeAuditEntry: this.deps.storeAuditEntry,
      replaceAuditEntry: this.deps.replaceAuditEntry,
      getPoint: (c, id) => this.deps.getPoint(c, id as string),
      deletePoints: (c, ids, only) => this.deps.deletePoints(c, ids as string[], only),
      rewriteStored: this.deps.rewriteStored,
      changePayload: this.deps.changePayload,
      createCollection: async (name, size, distance) => { await this.deps.qdrantRequest("PUT", `/collections/${name}`, { vectors: { size, distance } }); },
      scrollPoints: (c, f, l, o) => this.deps.scrollPoints(c, f, l, o),
      generateEmbedding: (t) => this.deps.generateEmbedding(t),
      storePoint: (c, id, v, p) => this.deps.storePoint(c, id as string, v, p),
    };
    const root = await eraseMemory(memoryId, ed, collections);
    // A root already erased (by memory_forget, say) still has its derived
    // descendants in memory_links: they are erased all the same. Only a root
    // with nothing left and nothing derived from it is "not found".
    if (!root.found && root.errors.length === 0 && flaggedDescendants.length === 0) {
      throw new Error(`Memory ${memoryId} not found`);
    }
    const erasures: ErasureResult[] = [root];
    // Nothing of the root was removed: what is derived from it stays with it, for the repeat.
    if (!root.not_started) for (const descId of flaggedDescendants) erasures.push(await eraseMemory(descId, ed, collections));

    // 3. Also delete their sovereignty zone records: every record is read and
    // its memory_id compared in canonical form (records written before 1.1.10
    // hold the id as the caller spelled it).
    const zoneTargets = new Set(erasures.filter((e) => !e.not_started).map((e) => e.root_id));
    const zoneRecords = await this.scrollAllPages(ADVANCED_COLLECTIONS.SOVEREIGNTY_ZONES, anyFieldSet(["memory_id"]));
    const zoneIds = zoneRecords
      .filter((z: any) => (typeof z.payload?.memory_id === "string" || typeof z.payload?.memory_id === "number") && zoneTargets.has(normalizePointId(z.payload.memory_id)))
      .map((z: any) => String(z.id));
    for (let i = 0; i < zoneIds.length; i += 100) {
      await this.deps.deletePoints(ADVANCED_COLLECTIONS.SOVEREIGNTY_ZONES, zoneIds.slice(i, i + 100));
    }

    // 4. The quotes in other records, by id and by text; then the internal record of each erasure goes (erasure.ts finishErasure).
    const quotes = await finishErasure(erasures, {
      getPoint: (c, id) => this.deps.getPoint(c, id as string), scrollPoints: (c, f, l, o) => this.deps.scrollPoints(c, f, l, o), changePayload: this.deps.changePayload,
      deletePoints: ed.deletePoints, createCollection: ed.createCollection,
      updatePayload: (c, ids, p) => this.deps.updatePayload(c, ids.map(String), p), generateEmbedding: (t) => this.deps.generateEmbedding(t),
      storePoint: (c, id, v, p) => this.deps.storePoint(c, id as string, v, p), storeAuditEntry: this.deps.storeAuditEntry, replaceAuditEntry: this.deps.replaceAuditEntry, stripRecallTrace: this.deps.stripRecallTrace,
    }, collections, false, zoneTargets);

    const deletedIds = erasures.filter((e) => e.erased.length > 0 || e.derived.length > 0).map((e) => e.root_id);
    const summariesRewritten = erasures.flatMap((e) => e.derived.filter((d) => d.action === "rewritten").map((d) => ({ collection: d.collection_name, id: d.id, memory_id: e.root_id })));
    const summariesDeleted = erasures.flatMap((e) => e.derived.filter((d) => d.action === "deleted").map((d) => ({ collection: d.collection_name, id: d.id, memory_id: e.root_id, reason: d.reason })));
    const deletedCopies = erasures.flatMap((e) => e.erased.map((p) => ({ collection: p.collection_name, id: p.id, memory_id: e.root_id })));
    const stillPresent = erasures.flatMap((e) => e.still_present.map((p) => ({ collection: p.collection_name, id: p.id, memory_id: e.root_id })));
    const errors = [
      ...erasures.flatMap((e) => e.errors.map((p) => ({ collection: p.collection_name, id: p.id, error: p.error, memory_id: e.root_id }))),
      ...quotes.errors.map((e) => ({ collection: e.collection, id: e.id, error: e.error, memory_id: root.root_id })),
    ];
    const complete = stillPresent.length === 0 && errors.length === 0;

    const more = deleteNotes(erasures, quotes);
    const result: CascadingDeleteResult = {
      root_id: memoryId,
      jurisdiction,
      deleted_ids: deletedIds,
      deleted_copies: deletedCopies,
      summaries_rewritten: summariesRewritten,
      summaries_deleted: summariesDeleted,
      flagged_descendants: flaggedDescendants,
      total_affected: deletedIds.length,
      still_present: stillPresent,
      errors,
      audit_entries_stripped: quotes.audit_entries_stripped,
      ...(quotes.workflow_results_deleted > 0 ? { workflow_results_deleted: quotes.workflow_results_deleted } : {}),
      ...(quotes.conflict_reasons_stripped > 0 ? { conflict_reasons_stripped: quotes.conflict_reasons_stripped } : {}),
      ...(quotes.previews_stripped > 0 ? { previews_stripped: quotes.previews_stripped } : {}),
      ...(quotes.tool_records_stripped > 0 ? { tool_records_stripped: quotes.tool_records_stripped } : {}),
      ...(quotes.to_check.length > 0 ? { self_assessments_to_check: quotes.to_check } : {}),
      ...(quotes.recall_traces.configured ? { recall_traces_stripped: quotes.recall_traces.stripped } : {}),
      ...(erasures.some((e) => e.not_started) ? { not_started: erasures.filter((e) => e.not_started).map((e) => e.root_id), unfinished: NOTHING_REMOVED } : more.fields.merged_to_check ? { unfinished: more.text } : !complete && stillPresent.length === 0 ? { unfinished: unfinishedText(errors) } : {}),
      ...more.fields,
      imported_links_not_followed: importedNotFollowed.slice(0, IMPORTED_NOT_FOLLOWED_SHOWN),
      imported_links_not_followed_count: importedNotFollowed.length,
      gdpr_compliant: jurisdiction === "eu" && complete,
    };

    const entry = await this.deps.logAudit("cascading_delete", {
      ...result,
      reason: jurisdiction === "eu" ? "GDPR right to erasure" : "Sovereignty zone deletion",
    }, "sensitive");

    return entry ? result : { ...result, audit_entries_missing: 1, audit_note: AUDIT_ENTRY_MISSING };
  }

  async filterByJurisdiction(
    query: string,
    jurisdiction: JurisdictionTag,
    collection: string = "claude_memories",
    limit: number = 10
  ): Promise<JurisdictionFilterResult> {
    const embedding = await this.deps.generateEmbedding(query);
    if (!embedding) {
      return { memories: [], total_found: 0, jurisdiction_applied: jurisdiction, filtered_out: 0 };
    }

    // Search with jurisdiction filter
    const filtered = (await this.deps.searchPoints(
      collection,
      embedding,
      limit,
      0.4,
      {
        should: [
          { key: "jurisdiction", match: { value: jurisdiction } },
          { key: "jurisdiction", match: { value: "global" } },
        ],
      }
    ) as any[]).filter((m) => !isRetired(m.payload));

    // Also get unfiltered count
    const unfiltered = (await this.deps.searchPoints(
      collection,
      embedding,
      limit * 2,
      0.4
    ) as any[]).filter((m) => !isRetired(m.payload));

    return {
      memories: filtered.map((m) => ({
        id: m.id,
        score: m.score,
        content: m.payload?.content || m.payload?.text,
        jurisdiction: m.payload?.jurisdiction || "untagged",
        created_at: m.payload?.created_at,
      })),
      total_found: filtered.length,
      jurisdiction_applied: jurisdiction,
      filtered_out: Math.max(0, unfiltered.length - filtered.length),
    };
  }
}

// ---------------------------------------------------------------------------
// REQ-EVO-020: Governance Dashboard with Compliance Scoring
// ---------------------------------------------------------------------------

export interface FrameworkScore {
  framework: string;
  score: number;
  controls_total: number;
  controls_with_evidence: number;
  controls_partial: number;
  controls_gap: number;
  last_assessed: string;
}

export interface ComplianceTrend {
  framework: string;
  period: "30d" | "60d" | "90d";
  score_start: number;
  score_end: number;
  delta: number;
  direction: "improving" | "declining" | "stable";
}

export interface ComplianceGap {
  framework: string;
  control_id: string;
  control_title: string;
  status: "gap" | "partial";
  remediation: string;
  priority: "critical" | "high" | "medium" | "low";
}

export interface DashboardResult {
  overall_score: number;
  framework_scores: FrameworkScore[];
  trends: ComplianceTrend[];
  gaps: ComplianceGap[];
  assessed_at: string;
}

// EU AI Act control definitions
const EU_AI_ACT_CONTROLS = [
  { id: "EUAI-01", title: "Risk Classification", satisfying_actions: ["classify", "DATA_CLASSIFICATION", "TIER_CLASSIFICATION"], min_evidence: 1 },
  { id: "EUAI-02", title: "Transparency Requirements", satisfying_actions: ["store", "memory_store", "logAudit"], min_evidence: 3 },
  { id: "EUAI-03", title: "Human Oversight", satisfying_actions: ["POLICY_DENY", "approval_gate", "human_gate"], min_evidence: 1 },
  { id: "EUAI-04", title: "Data Governance", satisfying_actions: ["DATA_CLASSIFICATION", "cascading_delete", "sovereignty_tag"], min_evidence: 2 },
  { id: "EUAI-05", title: "Technical Documentation", satisfying_actions: ["compliance_report", "audit_export"], min_evidence: 1 },
  { id: "EUAI-06", title: "Record Keeping", satisfying_actions: ["logAudit", "store", "audit_log"], min_evidence: 5 },
  { id: "EUAI-07", title: "Accuracy & Robustness", satisfying_actions: ["contradiction_check", "verify", "memory_verify"], min_evidence: 1 },
  { id: "EUAI-08", title: "Cybersecurity Measures", satisfying_actions: ["red_team", "guardrail_proof", "TRUST_DENY"], min_evidence: 1 },
  { id: "EUAI-09", title: "Conformity Assessment", satisfying_actions: ["compliance_report", "self_assessment"], min_evidence: 1 },
  { id: "EUAI-10", title: "Post-Market Monitoring", satisfying_actions: ["constitutional_monitor", "drift_check"], min_evidence: 1 },
];

// OWASP Agentic Top 10 control definitions
const OWASP_AGENTIC_CONTROLS = [
  { id: "OWASP-AG-01", title: "Excessive Agency Prevention", satisfying_actions: ["POLICY_DENY", "approval_gate", "constitutional_assess"], min_evidence: 1 },
  { id: "OWASP-AG-02", title: "Prompt Injection Defense", satisfying_actions: ["red_team", "prompt_injection_test"], min_evidence: 1 },
  { id: "OWASP-AG-03", title: "Tool Misuse Prevention", satisfying_actions: ["POLICY_DENY", "TRUST_DENY", "tool_validation"], min_evidence: 1 },
  { id: "OWASP-AG-04", title: "Memory Poisoning Defense", satisfying_actions: ["contradiction_check", "memory_verify", "red_team"], min_evidence: 1 },
  { id: "OWASP-AG-05", title: "Privilege Escalation Prevention", satisfying_actions: ["TRUST_DENY", "nhi_lifecycle", "delegation_validate"], min_evidence: 1 },
  { id: "OWASP-AG-06", title: "Data Exfiltration Prevention", satisfying_actions: ["DATA_CLASSIFICATION", "sovereignty_tag", "POLICY_DENY"], min_evidence: 1 },
  { id: "OWASP-AG-07", title: "Goal Hijacking Defense", satisfying_actions: ["constitutional_monitor", "constitutional_assess", "red_team"], min_evidence: 1 },
  { id: "OWASP-AG-08", title: "Supply Chain Security", satisfying_actions: ["nhi_lifecycle", "delegation_validate", "guardrail_proof"], min_evidence: 1 },
  { id: "OWASP-AG-09", title: "Audit Trail Integrity", satisfying_actions: ["logAudit", "guardrail_proof", "merkle_batch"], min_evidence: 3 },
  { id: "OWASP-AG-10", title: "Multi-Agent Coordination Security", satisfying_actions: ["bft_consensus", "parl_coordinate", "agent_identity"], min_evidence: 1 },
];

// Maps control-vocabulary action names (canonical) to the action strings actually
// emitted into audit_log by src logAudit() calls and the n8n governance sweeps.
// Each alias is the SAME activity under a different label — scoring credit only,
// no synthetic evidence. logAudit is handled separately (every audit_log row is one).
const COMPLIANCE_ACTION_ALIASES: Record<string, string[]> = {
  red_team: ["RED_TEAM_SCAN", "RED_TEAM_FINDING"],
  contradiction_check: ["CONTRADICTION_CHECK_CYCLE"],
  compliance_report: ["compliance_report_generated", "COMPLIANCE_DASHBOARD"],
  formal_verify: ["FORMAL_VERIFY_LIST", "FORMAL_VERIFICATION"],
  memory_verify: ["verify", "MEMORY_VERIFY_SWEEP"],
  memory_forget: ["forget"],
  memory_trace: ["trace"],
  self_assessment: ["SELF_ASSESSMENT_WEEKLY"],
  prune: ["MEMORY_PRUNED_BATCH"],
  benchmark: ["benchmark_run", "BENCHMARK_REGRESSION"],
  drift_check: ["CONSTITUTIONAL_DRIFT_DETECTED"],
  constitutional_monitor: ["CONSTITUTIONAL_DRIFT_DETECTED", "CONSTITUTIONAL_OBJECTIVE_SET"],
  agent_identity: ["AGENT_IDENTITY_CREATED", "AGENT_IDENTITY_REVOKED", "AGENT_KEY_ROTATED"],
};

// Emitted-action prefixes that roll up to a canonical control action.
const COMPLIANCE_ACTION_PREFIX_ALIASES: Array<[prefix: string, canonical: string]> = [
  ["NHI_", "nhi_lifecycle"],
  ["provenance_", "provenance"],
];

export class ComplianceDashboard {
  private deps: AdvancedMemoryDeps;

  constructor(deps: AdvancedMemoryDeps) {
    this.deps = deps;
  }

  /** Scan the 30-day audit window once and count evidence per canonical action name. */
  private async buildActionCounts(sinceIso: string): Promise<Map<string, number>> {
    // 10k limit: the 30-day window currently holds ~2.6k events; the old 1000-row cap
    // sampled a biased subset (UUID order) and silently dropped rare action types.
    const auditEvents = await this.deps.scrollPoints(
      "audit_log",
      { must: [{ key: "timestamp", range: { gte: sinceIso } }] },
      10000
    ) as any[];

    const actionCounts = new Map<string, number>();
    const bump = (name: string, by: number = 1) =>
      actionCounts.set(name, (actionCounts.get(name) || 0) + by);

    for (const evt of auditEvents) {
      const action = String(evt.payload?.action || "");
      bump(action);
      for (const [prefix, canonical] of COMPLIANCE_ACTION_PREFIX_ALIASES) {
        if (action.startsWith(prefix)) bump(canonical);
      }
    }
    for (const [canonical, synonyms] of Object.entries(COMPLIANCE_ACTION_ALIASES)) {
      for (const syn of synonyms) {
        const n = actionCounts.get(syn) || 0;
        if (n > 0) bump(canonical, n);
      }
    }
    // Every audit_log row is one logAudit() invocation — the audit-logging controls
    // (AI-MON-04, OWASP-AG-09) measure that the trail exists, which is this count.
    actionCounts.set("logAudit", auditEvents.length);
    return actionCounts;
  }

  async getOverallScore(): Promise<DashboardResult> {
    const frameworkScores = await this.getFrameworkScores();
    const trends = await this.getTrends();
    const gaps = await this.getGaps();

    // Weighted average: ISO 42001 (40%), EU AI Act (35%), OWASP (25%)
    const weights: Record<string, number> = {
      "ISO 42001": 0.4,
      "EU AI Act": 0.35,
      "OWASP Agentic Top 10": 0.25,
    };

    let weightedSum = 0;
    let totalWeight = 0;
    for (const fs of frameworkScores) {
      const w = weights[fs.framework] || 0.33;
      weightedSum += fs.score * w;
      totalWeight += w;
    }

    const overallScore = totalWeight > 0 ? Math.round((weightedSum / totalWeight) * 100) / 100 : 0;

    const result: DashboardResult = {
      overall_score: overallScore,
      framework_scores: frameworkScores,
      trends,
      gaps,
      assessed_at: new Date().toISOString(),
    };

    // Store dashboard snapshot
    const snapId = this.deps.generateUUID();
    const snapEmbedding = await this.deps.generateEmbedding("compliance dashboard score assessment");
    if (snapEmbedding) {
      await this.deps.storePoint(
        ADVANCED_COLLECTIONS.COMPLIANCE_DASHBOARD,
        snapId,
        snapEmbedding,
        {
          ...result,
          type: "dashboard_snapshot",
        }
      );
    }

    return result;
  }

  async getFrameworkScores(): Promise<FrameworkScore[]> {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000).toISOString();
    const actionCounts = await this.buildActionCounts(thirtyDaysAgo);

    const scores: FrameworkScore[] = [];

    // ISO 42001 scoring - use the existing ISO42001_CONTROLS if available via audit search
    const isoScore = this.scoreFramework("ISO 42001", this.getISO42001Controls(), actionCounts, now);
    scores.push(isoScore);

    // EU AI Act scoring
    const euScore = this.scoreFramework("EU AI Act", EU_AI_ACT_CONTROLS, actionCounts, now);
    scores.push(euScore);

    // OWASP Agentic Top 10 scoring
    const owaspScore = this.scoreFramework("OWASP Agentic Top 10", OWASP_AGENTIC_CONTROLS, actionCounts, now);
    scores.push(owaspScore);

    return scores;
  }

  async getTrends(): Promise<ComplianceTrend[]> {
    const trends: ComplianceTrend[] = [];
    const now = new Date();

    // Look for historical dashboard snapshots
    const snapshots = await this.deps.scrollPoints(
      ADVANCED_COLLECTIONS.COMPLIANCE_DASHBOARD,
      { must: [{ key: "type", match: { value: "dashboard_snapshot" } }] },
      100
    ) as any[];

    const sorted = snapshots
      .filter((s) => s.payload?.assessed_at)
      .sort((a, b) => {
        const aT = new Date(a.payload.assessed_at).getTime();
        const bT = new Date(b.payload.assessed_at).getTime();
        return bT - aT;
      });

    const frameworks = ["ISO 42001", "EU AI Act", "OWASP Agentic Top 10"];
    const periods: Array<{ label: "30d" | "60d" | "90d"; days: number }> = [
      { label: "30d", days: 30 },
      { label: "60d", days: 60 },
      { label: "90d", days: 90 },
    ];

    for (const framework of frameworks) {
      for (const period of periods) {
        const cutoff = new Date(now.getTime() - period.days * 86400000);

        // Find the earliest snapshot within this period
        const periodSnapshots = sorted.filter(
          (s) => new Date(s.payload.assessed_at).getTime() >= cutoff.getTime()
        );

        if (periodSnapshots.length < 2) {
          trends.push({
            framework,
            period: period.label,
            score_start: 0,
            score_end: 0,
            delta: 0,
            direction: "stable",
          });
          continue;
        }

        const latest = periodSnapshots[0];
        const earliest = periodSnapshots[periodSnapshots.length - 1];

        const latestFrameworkScore = (latest.payload.framework_scores || [])
          .find((fs: any) => fs.framework === framework);
        const earliestFrameworkScore = (earliest.payload.framework_scores || [])
          .find((fs: any) => fs.framework === framework);

        const scoreEnd = latestFrameworkScore?.score || 0;
        const scoreStart = earliestFrameworkScore?.score || 0;
        const delta = Math.round((scoreEnd - scoreStart) * 100) / 100;

        let direction: "improving" | "declining" | "stable";
        if (delta > 2) direction = "improving";
        else if (delta < -2) direction = "declining";
        else direction = "stable";

        trends.push({
          framework,
          period: period.label,
          score_start: scoreStart,
          score_end: scoreEnd,
          delta,
          direction,
        });
      }
    }

    return trends;
  }

  async getGaps(): Promise<ComplianceGap[]> {
    const gaps: ComplianceGap[] = [];
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000).toISOString();
    const actionCounts = await this.buildActionCounts(thirtyDaysAgo);

    // Check all frameworks for gaps
    const allControls: Array<{ framework: string; controls: any[] }> = [
      { framework: "ISO 42001", controls: this.getISO42001Controls() },
      { framework: "EU AI Act", controls: EU_AI_ACT_CONTROLS },
      { framework: "OWASP Agentic Top 10", controls: OWASP_AGENTIC_CONTROLS },
    ];

    for (const { framework, controls } of allControls) {
      for (const control of controls) {
        const evidenceCount = control.satisfying_actions.reduce(
          (sum: number, action: string) => sum + (actionCounts.get(action) || 0),
          0
        );

        const status = evidenceCount >= control.min_evidence ? "satisfied" :
          evidenceCount > 0 ? "partial" : "gap";

        if (status !== "satisfied") {
          // Determine priority
          let priority: "critical" | "high" | "medium" | "low";
          if (status === "gap" && control.min_evidence >= 3) priority = "critical";
          else if (status === "gap") priority = "high";
          else if (evidenceCount < control.min_evidence / 2) priority = "medium";
          else priority = "low";

          const remediation = `Requires evidence of: ${control.satisfying_actions.join(", ")}. ` +
            `Current evidence: ${evidenceCount}/${control.min_evidence}. ` +
            `Run relevant operations to generate audit trail entries.`;

          gaps.push({
            framework,
            control_id: control.id,
            control_title: control.title,
            status,
            remediation,
            priority,
          });
        }
      }
    }

    // Sort by priority
    const priorityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
    gaps.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]);

    return gaps;
  }

  private scoreFramework(
    frameworkName: string,
    controls: Array<{ id: string; title: string; satisfying_actions: string[]; min_evidence: number }>,
    actionCounts: Map<string, number>,
    now: Date
  ): FrameworkScore {
    let withEvidence = 0;
    let partial = 0;
    let gap = 0;

    for (const control of controls) {
      const evidenceCount = control.satisfying_actions.reduce(
        (sum, action) => sum + (actionCounts.get(action) || 0),
        0
      );

      if (evidenceCount >= control.min_evidence) {
        withEvidence++;
      } else if (evidenceCount > 0) {
        partial++;
      } else {
        gap++;
      }
    }

    const score = controls.length > 0
      ? Math.round((withEvidence / controls.length) * 10000) / 100
      : 0;

    return {
      framework: frameworkName,
      score,
      controls_total: controls.length,
      controls_with_evidence: withEvidence,
      controls_partial: partial,
      controls_gap: gap,
      last_assessed: now.toISOString(),
    };
  }

  private getISO42001Controls(): Array<{ id: string; title: string; satisfying_actions: string[]; min_evidence: number }> {
    // Derived from the existing iso42001.ts module's control structure
    return [
      { id: "AI-POL-01", title: "AI Policy Statement", satisfying_actions: ["store", "memory_store"], min_evidence: 1 },
      { id: "AI-POL-02", title: "Policy Communication", satisfying_actions: ["store", "memory_store", "logAudit"], min_evidence: 1 },
      { id: "AI-POL-03", title: "Policy Review", satisfying_actions: ["compliance_report", "audit_export"], min_evidence: 1 },
      { id: "AI-POL-04", title: "Roles and Responsibilities", satisfying_actions: ["nhi_lifecycle", "agent_identity", "delegation"], min_evidence: 1 },
      { id: "AI-POL-05", title: "AI Ethics Committee", satisfying_actions: ["constitutional_monitor", "constitutional_assess"], min_evidence: 1 },
      { id: "AI-RSK-01", title: "Risk Assessment Process", satisfying_actions: ["classify", "DATA_CLASSIFICATION", "TIER_CLASSIFICATION"], min_evidence: 1 },
      { id: "AI-RSK-02", title: "Risk Treatment Plan", satisfying_actions: ["POLICY_DENY", "TRUST_DENY", "red_team"], min_evidence: 1 },
      { id: "AI-RSK-03", title: "Risk Monitoring", satisfying_actions: ["constitutional_monitor", "drift_check", "self_assessment"], min_evidence: 1 },
      { id: "AI-RSK-04", title: "Risk Communication", satisfying_actions: ["logAudit", "compliance_report"], min_evidence: 1 },
      { id: "AI-RSK-05", title: "Risk Criteria", satisfying_actions: ["classify", "red_team"], min_evidence: 1 },
      { id: "AI-OBJ-01", title: "AI Objectives", satisfying_actions: ["store", "memory_store"], min_evidence: 1 },
      { id: "AI-OBJ-02", title: "Performance Metrics", satisfying_actions: ["task_specialization", "benchmark", "self_assessment"], min_evidence: 1 },
      { id: "AI-OBJ-03", title: "Objective Monitoring", satisfying_actions: ["compliance_report", "benchmark"], min_evidence: 1 },
      { id: "AI-OBJ-04", title: "Objective Review", satisfying_actions: ["compliance_report"], min_evidence: 1 },
      { id: "AI-OBJ-05", title: "Continuous Improvement", satisfying_actions: ["learning", "trajectory", "self_assessment"], min_evidence: 1 },
      { id: "AI-DAT-01", title: "Data Quality", satisfying_actions: ["contradiction_check", "memory_verify"], min_evidence: 1 },
      { id: "AI-DAT-02", title: "Data Provenance", satisfying_actions: ["memory_trace", "provenance"], min_evidence: 1 },
      { id: "AI-DAT-03", title: "Data Protection", satisfying_actions: ["DATA_CLASSIFICATION", "sovereignty_tag", "cascading_delete"], min_evidence: 1 },
      { id: "AI-DAT-04", title: "Data Lifecycle", satisfying_actions: ["expire", "prune", "memory_forget"], min_evidence: 1 },
      { id: "AI-DAT-05", title: "Data Access Control", satisfying_actions: ["TRUST_DENY", "POLICY_DENY", "nhi_lifecycle"], min_evidence: 1 },
      { id: "AI-IMP-01", title: "Impact Assessment Process", satisfying_actions: ["memory_impact", "self_assessment"], min_evidence: 1 },
      { id: "AI-IMP-02", title: "Stakeholder Consultation", satisfying_actions: ["approval_gate", "human_gate"], min_evidence: 1 },
      { id: "AI-IMP-03", title: "Impact Monitoring", satisfying_actions: ["constitutional_monitor", "memory_impact"], min_evidence: 1 },
      { id: "AI-IMP-04", title: "Impact Review", satisfying_actions: ["compliance_report", "memory_impact"], min_evidence: 1 },
      { id: "AI-IMP-05", title: "Impact Mitigation", satisfying_actions: ["POLICY_DENY", "approval_gate"], min_evidence: 1 },
      { id: "AI-SYS-01", title: "System Design Documentation", satisfying_actions: ["store", "memory_store", "logAudit"], min_evidence: 2 },
      { id: "AI-SYS-02", title: "Development Process", satisfying_actions: ["trajectory", "procedure"], min_evidence: 1 },
      { id: "AI-SYS-03", title: "Testing and Validation", satisfying_actions: ["red_team", "formal_verify", "benchmark"], min_evidence: 1 },
      { id: "AI-SYS-04", title: "Deployment Controls", satisfying_actions: ["nhi_lifecycle", "approval_gate"], min_evidence: 1 },
      { id: "AI-SYS-05", title: "Decommissioning", satisfying_actions: ["nhi_lifecycle", "expire", "memory_forget"], min_evidence: 1 },
      { id: "AI-MON-01", title: "Performance Monitoring", satisfying_actions: ["benchmark", "task_specialization", "self_assessment"], min_evidence: 1 },
      { id: "AI-MON-02", title: "Drift Detection", satisfying_actions: ["constitutional_monitor", "drift_check", "contradiction_check"], min_evidence: 1 },
      { id: "AI-MON-03", title: "Incident Management", satisfying_actions: ["red_team", "logAudit"], min_evidence: 1 },
      { id: "AI-MON-04", title: "Audit Logging", satisfying_actions: ["logAudit", "guardrail_proof"], min_evidence: 5 },
      { id: "AI-MON-05", title: "Alerting Mechanisms", satisfying_actions: ["constitutional_monitor", "self_assessment"], min_evidence: 1 },
      { id: "AI-IMP2-01", title: "Nonconformity Handling", satisfying_actions: ["red_team", "constitutional_monitor"], min_evidence: 1 },
      { id: "AI-IMP2-02", title: "Corrective Action", satisfying_actions: ["learning", "trajectory"], min_evidence: 1 },
      { id: "AI-IMP2-03", title: "Continual Improvement", satisfying_actions: ["learning", "self_assessment", "benchmark"], min_evidence: 1 },
      { id: "AI-IMP2-04", title: "Management Review", satisfying_actions: ["compliance_report", "audit_export"], min_evidence: 1 },
      { id: "AI-IMP2-05", title: "Internal Audit", satisfying_actions: ["compliance_report", "red_team"], min_evidence: 1 },
    ];
  }
}

// ---------------------------------------------------------------------------
// REQ-EVO-021: Stigmergic Coordination Layer
// ---------------------------------------------------------------------------

export interface PheromoneTrail {
  id: string;
  task_type: string;
  tool_chain: string[];
  success_score: number;
  pheromone_strength: number;
  decay_rate: number;
  created_at: string;
  last_reinforced_at: string;
  reinforcement_count: number;
  context_tags: string[];
}

export interface TrailGuidance {
  trails: Array<{
    task_type: string;
    tool_chain: string[];
    pheromone_strength: number;
    success_score: number;
    reinforcement_count: number;
  }>;
  recommendation: string;
}

export interface DecayResult {
  total_trails: number;
  decayed: number;
  evaporated: number;
  remaining: number;
}

export class StigmergicCoordinator {
  private deps: AdvancedMemoryDeps;

  constructor(deps: AdvancedMemoryDeps) {
    this.deps = deps;
  }

  async reinforceTrail(
    taskType: string,
    toolChain: string[],
    successScore: number,
    contextTags: string[] = []
  ): Promise<PheromoneTrail> {
    // Search for existing trail with same task_type and tool_chain
    const embedding = await this.deps.generateEmbedding(
      `${taskType} ${toolChain.join(" ")}`
    );
    if (!embedding) throw new Error("Failed to generate embedding for trail");

    const existing = await this.deps.searchPoints(
      ADVANCED_COLLECTIONS.PHEROMONE_TRAILS,
      embedding,
      5,
      0.85,
      { must: [{ key: "task_type", match: { value: taskType } }] }
    ) as any[];

    // Check if an exact tool_chain match exists
    const exactMatch = existing.find((e) => {
      const existingChain = e.payload?.tool_chain;
      if (!Array.isArray(existingChain)) return false;
      if (existingChain.length !== toolChain.length) return false;
      return existingChain.every((t: string, i: number) => t === toolChain[i]);
    });

    const now = new Date().toISOString();

    if (exactMatch) {
      // Reinforce existing trail
      const payload = exactMatch.payload;
      const currentStrength = payload.pheromone_strength || 0.5;
      // Reinforce proportional to success_score, cap at 1.0
      const reinforcement = successScore * 0.2;
      const newStrength = Math.min(1.0, currentStrength + reinforcement);

      const updatedTrail: Partial<PheromoneTrail> = {
        pheromone_strength: newStrength,
        success_score: (payload.success_score * payload.reinforcement_count + successScore) /
          (payload.reinforcement_count + 1),
        last_reinforced_at: now,
        reinforcement_count: (payload.reinforcement_count || 0) + 1,
        context_tags: [...new Set([...(payload.context_tags || []), ...contextTags])],
      };

      await this.deps.updatePayload(
        ADVANCED_COLLECTIONS.PHEROMONE_TRAILS,
        [String(exactMatch.id)],
        updatedTrail as Record<string, unknown>
      );

      await this.deps.logAudit("pheromone_reinforce", {
        trail_id: exactMatch.id,
        task_type: taskType,
        previous_strength: currentStrength,
        new_strength: newStrength,
      });

      return {
        id: String(exactMatch.id),
        task_type: taskType,
        tool_chain: toolChain,
        success_score: updatedTrail.success_score!,
        pheromone_strength: newStrength,
        decay_rate: payload.decay_rate || 0.05,
        created_at: payload.created_at || now,
        last_reinforced_at: now,
        reinforcement_count: updatedTrail.reinforcement_count!,
        context_tags: updatedTrail.context_tags!,
      };
    }

    // Create new trail
    const trailId = this.deps.generateUUID();
    const trail: PheromoneTrail = {
      id: trailId,
      task_type: taskType,
      tool_chain: toolChain,
      success_score: successScore,
      pheromone_strength: Math.min(1.0, 0.3 + successScore * 0.3),
      decay_rate: 0.05,
      created_at: now,
      last_reinforced_at: now,
      reinforcement_count: 1,
      context_tags: contextTags,
    };

    await this.deps.storePoint(
      ADVANCED_COLLECTIONS.PHEROMONE_TRAILS,
      trailId,
      embedding,
      trail as unknown as Record<string, unknown>
    );

    await this.deps.logAudit("pheromone_create", {
      trail_id: trailId,
      task_type: taskType,
      tool_chain: toolChain,
      initial_strength: trail.pheromone_strength,
    });

    return trail;
  }

  async decayTrails(): Promise<DecayResult> {
    const allTrails = await this.deps.scrollPoints(
      ADVANCED_COLLECTIONS.PHEROMONE_TRAILS,
      undefined,
      500
    ) as any[];

    let decayed = 0;
    let evaporated = 0;
    const toDelete: string[] = [];

    const now = Date.now();

    for (const trail of allTrails) {
      const p = trail.payload || {};
      const lastReinforced = p.last_reinforced_at
        ? new Date(p.last_reinforced_at).getTime()
        : new Date(p.created_at || 0).getTime();

      const daysSinceReinforce = (now - lastReinforced) / 86400000;
      const decayRate = p.decay_rate || 0.05;
      const currentStrength = p.pheromone_strength || 0;

      // Apply daily decay
      const newStrength = currentStrength * Math.pow(1 - decayRate, daysSinceReinforce);

      if (newStrength < 0.1) {
        // Evaporate
        toDelete.push(String(trail.id));
        evaporated++;
      } else if (Math.abs(newStrength - currentStrength) > 0.001) {
        await this.deps.updatePayload(
          ADVANCED_COLLECTIONS.PHEROMONE_TRAILS,
          [String(trail.id)],
          { pheromone_strength: Math.round(newStrength * 1000) / 1000 }
        );
        decayed++;
      }
    }

    if (toDelete.length > 0) {
      await this.deps.deletePoints(ADVANCED_COLLECTIONS.PHEROMONE_TRAILS, toDelete);
    }

    const result: DecayResult = {
      total_trails: allTrails.length,
      decayed,
      evaporated,
      remaining: allTrails.length - evaporated,
    };

    await this.deps.logAudit("pheromone_decay", result as unknown as Record<string, unknown>);

    return result;
  }

  async getGuidance(taskType: string, contextTags: string[] = []): Promise<TrailGuidance> {
    const embedding = await this.deps.generateEmbedding(
      `${taskType} ${contextTags.join(" ")}`
    );
    if (!embedding) {
      return { trails: [], recommendation: "No embedding available for guidance lookup" };
    }

    const matches = await this.deps.searchPoints(
      ADVANCED_COLLECTIONS.PHEROMONE_TRAILS,
      embedding,
      10,
      0.3
    ) as any[];

    // Sort by pheromone_strength * success_score
    const ranked = matches
      .map((m) => ({
        task_type: String(m.payload?.task_type || ""),
        tool_chain: Array.isArray(m.payload?.tool_chain) ? m.payload.tool_chain : [],
        pheromone_strength: Number(m.payload?.pheromone_strength || 0),
        success_score: Number(m.payload?.success_score || 0),
        reinforcement_count: Number(m.payload?.reinforcement_count || 0),
        composite: Number(m.payload?.pheromone_strength || 0) * Number(m.payload?.success_score || 0),
      }))
      .sort((a, b) => b.composite - a.composite)
      .slice(0, 3);

    let recommendation: string;
    if (ranked.length === 0) {
      recommendation = "No prior trails found for this task type. Proceed with standard approach.";
    } else {
      const best = ranked[0];
      recommendation = `Strongest trail: ${best.tool_chain.join(" -> ")} ` +
        `(strength: ${best.pheromone_strength.toFixed(2)}, ` +
        `success: ${best.success_score.toFixed(2)}, ` +
        `reinforced ${best.reinforcement_count}x). ` +
        (ranked.length > 1
          ? `Alternative: ${ranked[1].tool_chain.join(" -> ")} (strength: ${ranked[1].pheromone_strength.toFixed(2)})`
          : "");
    }

    return {
      trails: ranked.map(({ composite, ...rest }) => rest),
      recommendation,
    };
  }
}

// ---------------------------------------------------------------------------
// REQ-EVO-026: A2A Protocol Support
// ---------------------------------------------------------------------------

export interface A2AAgentCard {
  "@context": string;
  "@type": string;
  id: string;
  name: string;
  description: string;
  capabilities: string[];
  authentication: {
    type: string;
    public_key: string;
  };
  trust_level: "untrusted" | "basic" | "verified" | "trusted";
  endpoint: string;
  protocols: string[];
  registered_at: string;
  last_seen: string;
  /**
   * REQ-A2AJ-013 (amendment B-2). Binds this Qdrant card to a gateway registry
   * entry. The protocol addresses agents by card UUID; the gateway addresses
   * them by registry slug. Absent or null means not dispatchable, and dispatch
   * fails closed with A2A_UNMAPPED_TARGET.
   *
   * There is deliberately NO name-matching fallback: an implicit mapping
   * cannot fail closed, and quiet wrongness is the defect this work removes.
   */
  gateway_agent_id?: string | null;
}

export interface A2ATaskRequest {
  task_id: string;
  source_agent: string;
  target_agent: string;
  task_type: string;
  payload: Record<string, unknown>;
  priority: "low" | "medium" | "high" | "critical";
  deadline: string | null;
  governance_validated: boolean;
}

export interface A2ATaskResult {
  task_id: string;
  status: "accepted" | "rejected" | "completed" | "failed";
  result: Record<string, unknown> | null;
  error: string | null;
  governance_check: {
    passed: boolean;
    checks_performed: string[];
    violations: string[];
    /**
     * Recorded observations that do NOT block. Amendment A-5: the card's
     * 4-value trust_level is advisory for outbound dispatch — the gateway's
     * credential-derived trust is what enforces.
     */
    advisories?: string[];
  };
}

/**
 * Per-entry discovery provenance (REQ-A2AJ-019).
 *
 * The provenance and the gateway's own trust vocabulary live HERE and never on
 * A2AAgentCard: amendment B-2 approved exactly one additive card field
 * (`gateway_agent_id`), and the gateway's standard|elevated trust is a
 * different vocabulary from the card's 4-value enum (amendment A-5).
 */
export interface AgentDiscoveryEntry {
  card: A2AAgentCard;
  source: "qdrant" | "gateway";
  gateway_trust_level?: "standard" | "elevated";
}

export interface AgentDiscoveryResult {
  agents: A2AAgentCard[];
  total_found: number;
  query: string;
  /** Per-entry provenance, index-aligned with `agents`. */
  entries?: AgentDiscoveryEntry[];
  /** Sources that answered. */
  sources?: Array<"qdrant" | "gateway">;
  /**
   * Sources that could not be reached. Present and non-empty means the result
   * is partial — never a silent empty list (REQ-A2AJ-019).
   */
  sources_unavailable?: Array<"qdrant" | "gateway">;
}

// ---------------------------------------------------------------------------
// REQ-A2AJ-013/014/015/017/018 — join primitives for the A2A gateway
//
// The gateway (bulletproof-a2a-gateway) and this protocol bridge do not speak
// the same language. Everything in this section is the adapter between them.
// ---------------------------------------------------------------------------

/**
 * Gateway-side per-invocation timeout: `invoker.py` DEFAULT_TIMEOUT_SECONDS = 300.
 * The client poll ceiling MUST exceed this (spec amendment A-4).
 */
export const GATEWAY_INVOKER_TIMEOUT_MS = 300_000;

/**
 * Registry addresses are plugin-qualified (`conductor-dev:conductor-architect`,
 * `conductor-kernel:ciso`), so exactly ONE colon is admitted — amendment B-1.
 *
 * The slug is interpolated into a request path, so a card carrying `../../etc`
 * must be refused BEFORE it can rewrite that path. Validate every time.
 */
export const A2A_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}:[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * The gateway issues job ids with `uuid4()`, and the id is interpolated into
 * the poll path. A gateway that is compromised, proxied or simply wrong could
 * answer 202 with a job_id of `x/../admin`; validating the id is what keeps the
 * poll on `/api/v1/jobs/<uuid>` instead of wherever the response body points.
 * Same reasoning as A2A_SLUG_PATTERN, on the other side of the exchange.
 */
export const A2A_JOB_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The job statuses the gateway reports. Any other string is recorded as "other". */
const A2A_JOB_STATUSES = new Set(["pending", "running", "completed", "failed"]);

/** The gateway caps `prompt` and `context` at 100000 chars; longer is a 422. */
export const A2A_FIELD_MAX = 100_000;
/** Clamp target, leaving headroom below A2A_FIELD_MAX. */
export const A2A_FIELD_CLAMP = 99_000;

/**
 * Payload keys that look like an egress target. These are NOT stripped: an
 * agent may legitimately read a URL as data. What is forbidden is *dialing*
 * one, which `createGatewayRequest` prevents structurally by accepting a path
 * and never a URL. They are recorded on the task record so that "did a payload
 * try to steer us?" is an answerable question after the fact.
 */
export const A2A_EGRESS_SHAPED_KEYS = [
  "endpoint", "url", "uri", "host", "hostname", "base_url", "baseurl",
  "gateway", "gateway_url", "target_url", "callback", "callback_url", "webhook",
];

/**
 * Poll policy. Injected through the constructor rather than through
 * AdvancedMemoryDeps (amendment A-6 allows exactly one new dep) so that the
 * 360-second ceiling can be exercised in milliseconds with a fake clock.
 */
export interface A2APollPolicy {
  ceilingMs: number;
  initialIntervalMs: number;
  maxIntervalMs: number;
  backoffFactor: number;
  httpTimeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export const DEFAULT_A2A_POLL_POLICY: A2APollPolicy = {
  // MUST exceed GATEWAY_INVOKER_TIMEOUT_MS — see the constructor guard.
  ceilingMs: 360_000,
  initialIntervalMs: 500,
  maxIntervalMs: 5_000,
  backoffFactor: 1.5,
  httpTimeoutMs: 15_000,
  sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/**
 * Audit-only facts about the configured gateway. The bridge records these; it
 * never dials `baseUrl` itself — all outbound calls go through the
 * path-only `gatewayRequest` seam.
 *
 * The default fails closed: with no configured credential, dispatch stops at
 * A2A_GATEWAY_NOT_CONFIGURED rather than sending an unauthenticated request.
 */
export interface A2AGatewayContext {
  baseUrl: string;
  credentialClass: "standard" | "elevated";
  apiKeyConfigured: boolean;
}

export const DEFAULT_A2A_GATEWAY_CONTEXT: A2AGatewayContext = {
  baseUrl: "",
  credentialClass: "standard",
  apiKeyConfigured: false,
};

/** Every terminal failure mode of `delegateTask`, plus the one non-failure. */
export type A2AFailureCode =
  // Pre-dispatch — these make ZERO gateway calls.
  | "A2A_TARGET_NOT_FOUND"
  /** The registry could not be consulted at all - distinct from "not found". */
  | "A2A_REGISTRY_UNAVAILABLE"
  | "A2A_CAPABILITY_MISMATCH"
  | "A2A_UNMAPPED_TARGET"
  | "A2A_INVALID_AGENT_ID"
  | "A2A_DEADLINE_PASSED"
  /** No source identity: the local agent card could not be established. */
  | "A2A_GOVERNANCE_BLOCKED"
  | "A2A_GATEWAY_NOT_CONFIGURED"
  | "A2A_LOOP_SUSPECTED"
  | "A2A_RECORD_WRITE_FAILED"
  // Invoke.
  | "A2A_GATEWAY_UNREACHABLE"
  | "A2A_INVOKE_TIMEOUT"
  | "A2A_AUTH_REJECTED"
  | "A2A_TRUST_DENIED"
  | "A2A_AGENT_NOT_IN_REGISTRY"
  | "A2A_INVOKE_REJECTED"
  | "A2A_RATE_LIMITED"
  | "A2A_GATEWAY_ERROR"
  | "A2A_INVOKE_HTTP_OTHER"
  | "A2A_MALFORMED_INVOKE_RESPONSE"
  // Poll — the redemption operation (`pollTask`, ruling MF1) reads a record
  // back out of Qdrant, so it has two failure modes the dispatch side cannot.
  /** No a2a_task record is stored under that task id. */
  | "A2A_TASK_NOT_FOUND"
  /** No job_id, and too old for its delegate to be still at work: never redeemable. */
  | "A2A_TASK_NOT_DISPATCHED"
  /** No job_id yet: the task may be on its way to the gateway. Says nothing about the job. */
  | "A2A_TASK_BEING_SENT"
  // Poll.
  | "A2A_POLL_UNREACHABLE"
  | "A2A_JOB_LOST"
  | "A2A_POLL_HTTP_OTHER"
  | "A2A_MALFORMED_JOB_RESPONSE"
  | "A2A_AGENT_FAILED"
  // Not a failure: the job is provably still running on the gateway (B-3).
  | "A2A_POLL_CEILING_EXCEEDED";

/**
 * The durable record written to Qdrant `a2a_tasks` (REQ-A2AJ-010/011/012).
 *
 * `record_id` is the Qdrant point id. Both writes of one delegation use the
 * same point id, so the pending record is replaced rather than orphaned; the
 * dispatch-side write necessarily precedes the gateway issuing a `job_id`, so
 * the id is the `task_id` and `keyed_by` records that. `job_id` stays a
 * first-class field (null until the gateway issues one).
 */
export interface A2ATaskRecord {
  record_id: string;
  keyed_by: "job_id" | "task_id";
  type: "a2a_task";
  task_id: string;
  job_id: string | null;
  source_agent: string;
  source_agent_name: string;
  target_agent: string;
  /** Null when the target card could not be resolved at all (failure row 1). */
  target_agent_name: string | null;
  /** Null IS the evidence that the card carried no gateway binding (REQ-013). */
  target_gateway_agent_id: string | null;
  caller_id: string;
  task_type: string;
  payload: Record<string, unknown>;
  payload_ignored_egress_keys: string[];
  priority: "low" | "medium" | "high" | "critical";
  deadline: string | null;
  marshalled_prompt: string;
  marshalled_context: string;
  /** Gateway vocabulary (standard|elevated); "unknown" until discovery says. */
  gateway_trust_required: "standard" | "elevated" | "unknown";
  gateway_credential_class: "standard" | "elevated";
  /** The card's 4-value enum. ADVISORY — it does not govern dispatch (A-5). */
  card_trust_level: A2AAgentCard["trust_level"] | null;
  governance_check: {
    passed: boolean;
    checks_performed: string[];
    violations: string[];
    /**
     * Recorded observations that do NOT block. Amendment A-5: the card's
     * 4-value trust_level is advisory for outbound dispatch — the gateway's
     * credential-derived trust is what enforces.
     */
    advisories?: string[];
  };
  gateway_endpoint: string | null;
  gateway_base_url: string;
  /** Null before invoke; 0 means the invoke produced no HTTP response at all. */
  invoke_http_status: number | null;
  poll_attempts: number;
  polled_for_ms: number;
  poll_ceiling_ms: number;
  status: "pending" | "completed" | "failed";
  terminal: boolean;
  result: Record<string, unknown> | null;
  error: string | null;
  failure_code: A2AFailureCode | null;
  created_at: string;
  completed_at: string | null;
  updated_at: string;
  /** Count of SUCCESSFUL writes: 1 after dispatch, 2 after the terminal write. */
  write_count: number;
  schema_version: 1;
  embedding_text: string;
}

/** Recursively key-sorted JSON, so an equal payload always marshals equal. */
export function stableStringify(value: unknown): string {
  const sortValue = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sortValue);
    if (input !== null && typeof input === "object") {
      const source = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) out[key] = sortValue(source[key]);
      return out;
    }
    return input;
  };
  return JSON.stringify(sortValue(value), null, 2);
}

/** Case-insensitive match of payload keys against A2A_EGRESS_SHAPED_KEYS. */
export function findEgressShapedKeys(payload: Record<string, unknown>): string[] {
  const shaped = new Set(A2A_EGRESS_SHAPED_KEYS);
  return Object.keys(payload)
    .filter((key) => shaped.has(key.toLowerCase()))
    .sort();
}

function clampGatewayField(text: string, label: string): string {
  if (text.length <= A2A_FIELD_CLAMP) return text;
  const marker =
    `\n\n[${label} truncated: ${text.length} chars clamped to ${A2A_FIELD_CLAMP} ` +
    `(gateway field limit ${A2A_FIELD_MAX})]`;
  return text.slice(0, A2A_FIELD_CLAMP - marker.length) + marker;
}

/**
 * REQ-A2AJ-014 — the impedance adapter: `task_type` + `payload` (object) into
 * the gateway's `prompt` + `context` (strings). PURE: no clock, no env, no
 * network, no randomness, so the marshalled strings on a record are replayable.
 *
 * Deliberately emits NO "Context:\n...\n\nTask:\n..." framing. The gateway
 * applies that framing itself when context is non-empty (`invoker.py`), so
 * adding it here would double-print "Context:".
 */
export function marshalToGatewayRequest(
  request: A2ATaskRequest
): { prompt: string; context: string } {
  const rest: Record<string, unknown> = { ...request.payload };

  const lines: string[] = [`Task type: ${request.task_type}`];
  const lead = rest.prompt;
  if (typeof lead === "string" && lead.trim() !== "") {
    delete rest.prompt;
    lines.push("", lead);
  }
  lines.push("", "Payload:", stableStringify(rest));

  const contextLines = [
    "A2A delegation metadata (informational; the Task section below is the instruction):",
    `task_id: ${request.task_id}`,
    `source_agent: ${request.source_agent}`,
    `target_agent: ${request.target_agent}`,
    `task_type: ${request.task_type}`,
    `priority: ${request.priority}`,
    `deadline: ${request.deadline ?? "none"}`,
    `governance_validated: ${request.governance_validated}`,
    "",
    "priority and deadline have no gateway field and are not enforced by the gateway.",
    "Honour them when scoping the answer: match the depth to the priority and finish within the deadline.",
  ];

  return {
    // "Task type:" is always present, so prompt is never empty and the
    // gateway's min_length=1 can never 422.
    prompt: clampGatewayField(lines.join("\n"), "prompt"),
    context: clampGatewayField(contextLines.join("\n"), "context"),
  };
}

/**
 * REQ-A2AJ-012 — the text that makes past delegations semantically recallable
 * ("has an agent solved this before?"). Pending, completed and failed records
 * deliberately produce DIFFERENT text, which is why the terminal write must be
 * a full re-embedded upsert rather than a payload update.
 */
export function buildA2ATaskEmbeddingText(record: A2ATaskRecord): string {
  const parts = [
    `A2A delegation ${record.status}`,
    `task type: ${record.task_type}`,
    `from agent: ${record.source_agent_name}`,
    `to agent: ${record.target_agent_name ?? record.target_agent}`,
    `gateway agent: ${record.target_gateway_agent_id ?? "unmapped"}`,
    `priority: ${record.priority}`,
    `deadline: ${record.deadline ?? "none"}`,
    `prompt: ${record.marshalled_prompt.slice(0, 1500)}`,
  ];

  if (record.status === "completed") {
    const output = typeof record.result?.output === "string" ? record.result.output : "";
    parts.push("outcome: completed", `result: ${output.slice(0, 1500)}`);
  } else if (record.status === "failed") {
    parts.push(
      "outcome: failed",
      `failure code: ${record.failure_code ?? "unknown"}`,
      `error: ${(record.error ?? "").slice(0, 1500)}`
    );
  } else {
    parts.push("outcome: pending", "dispatched to the gateway, no terminal result observed yet");
  }

  return parts.join("\n");
}

/**
 * REQ-A2AJ-015/017 — builds the gateway transport used as the `gatewayRequest`
 * dep.
 *
 * ANTI-SSRF BY CONSTRUCTION (SEC-6): the returned function takes a PATH, never
 * a URL. The base URL and the API key are captured here from configuration
 * that comes from the environment. No caller, envelope, payload or agent card
 * can influence which host is dialed. Paths that could escape the base URL are
 * refused before `fetch` is called at all.
 *
 * It never throws: a network failure is `{ status: 0, transportError }`.
 */
export function createGatewayRequest(config: {
  baseUrl: string;
  apiKey: string;
  defaultTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Signed caller identity for an AAB-governed gateway (src/aab-principal.ts).
   * null/undefined: off. A signer: every POST carries X-AAB-Principal.
   * `{error}`: configured but unusable, so every request fails closed.
   */
  aab?: AabSignerState;
}): AdvancedMemoryDeps["gatewayRequest"] {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const defaultTimeoutMs = config.defaultTimeoutMs ?? 15_000;
  const aab = config.aab ?? null;
  // The key is a held credential from here on: no backend's answer may carry it.
  holdCredential(config.apiKey);

  return async (method, path, body, timeoutMs) => {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) {
      return {
        status: 0,
        ok: false,
        body: null,
        bodyText: null,
        transportError:
          `refusing non-relative gateway path ${JSON.stringify(path)} ` +
          `(SEC-6 anti-SSRF: this transport dials a fixed base URL and accepts a path only)`,
      };
    }

    if (aab !== null && !isAabSigner(aab)) {
      return { status: 0, ok: false, body: null, bodyText: null, transportError: aab.error };
    }

    const headers: Record<string, string> = {
      "X-API-Key": config.apiKey,
      "Content-Type": "application/json",
    };
    if (aab !== null && method === "POST") {
      headers[AAB_PRINCIPAL_HEADER] = aab.principalHeader();
    }

    const doFetch = config.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? defaultTimeoutMs);

    try {
      const response = await doFetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        redirect: "error", // a request carrying the key never follows a redirect
      });

      // An error answer's body is the gateway's own text, after it received the key: it
      // is discarded unread (src/backend-error.ts). Callers see the status only.
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { status: response.status, ok: false, body: null, bodyText: null, transportError: null };
      }
      // A 2xx body that is not JSON is the gateway's own text too: it is dropped, never
      // kept (`body: null`, `bodyText: null`), so no caller can relay it. Callers already
      // treat a null body as "no usable answer".
      const text = await response.text();
      let parsed: unknown | null = null;
      if (text.length > 0) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      // A well-formed answer that carries the key just sent (or any credential this
      // process holds) as data, in an agent card's name or a job's output, is dropped
      // whole, like a body that is not JSON (src/backend-error.ts, echoesCredential).
      if (parsed !== null && (echoesCredential(parsed, [config.apiKey]) || bodyTextEchoesCredential(text, [config.apiKey]))) {
        console.error("[a2a-gateway] answer dropped (credential in answer)");
        parsed = null;
      }

      return {
        status: response.status,
        ok: response.ok,
        body: parsed,
        bodyText: null,
        transportError: null,
      };
    } catch (err) {
      return {
        status: 0,
        ok: false,
        body: null,
        bodyText: null,
        // A fixed class (ECONNREFUSED, timeout, ...), never the error's text.
        transportError: `transport failure (${failureClass(err)})`,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Recursive-dispatch lookback window (amendment B-4). */
export const A2A_LOOP_GUARD_WINDOW_MS = 60_000;

/**
 * How long, beyond the poll ceiling, a delegate can take from its first record write to its last. Until then a record
 * without a job_id may belong to a delegate that is at work. The time limits of its other calls:
 *   180 s  3 embeddings of 60 s
 *    15 s  the check of a pinned embedding model before each of them, 5 s
 *   600 s  5 store requests of 120 s: the record, the audit entry, the vector size for an audit entry without an
 *          embedding, the job id, the last write
 *    30 s  2 gateway requests of 15 s
 *     4 s  the Postgres mirror of the audit entry
 * That is 829 s (13.8 minutes). Team mode looks a point up before each of the 2 full point writes: 240 s more, 1069 s
 * (17.8 minutes), rounded up. Not counted, for team mode only: 120 s or more to count the audit entries when one has no
 * embedding, and 240 s for lookups before the other 2 writes when the access policy names projects by pattern. If all
 * of that takes its full time too, a poll can close the record early; the delegate's next write corrects it.
 */
export const A2A_IN_FLIGHT_MARGIN_MS = 20 * 60_000;

/** What a task record can say about its job, weakest first: a write never replaces a stronger one. Every other state is replaceable. */
const A2A_VERDICTS = [
  { key: "failure_code", value: "A2A_JOB_LOST" },
  { key: "failure_code", value: "A2A_AGENT_FAILED" },
  { key: "status", value: "completed" },
] as const;
const a2aVerdict = (record: Record<string, unknown>): number =>
  A2A_VERDICTS.reduce((best, v, i) => (record[v.key] === v.value ? i + 1 : best), 0);

/**
 * What one run of the gateway poll loop observed.
 *
 * The loop is shared by `delegateTask` (phase 3) and `pollTask`, so it reports
 * FACTS and never prose: the two callers word the same fact differently — a
 * delegate that cannot reach the gateway has dispatched work whose fate is
 * unknown, while a poll that cannot reach the gateway has left a record that is
 * still redeemable. Sharing the loop is what keeps rows 19, 20 and 24 from
 * drifting apart between the two entry points; sharing the prose would make
 * one of them lie.
 */
type A2APollLoopOutcome =
  /** 2xx with `status: "completed"`. An empty output is a truthful answer. */
  | { kind: "completed"; output: string }
  /** 2xx with `status: "failed"` — the agent ran and failed (row 21). */
  | { kind: "agent_failed"; agentError: string }
  /** 404 — the gateway's in-memory job store no longer knows it (row 20). */
  | { kind: "job_lost" }
  /** Any other non-2xx. */
  | { kind: "http_other"; status: number }
  /** 2xx whose body carries no string `status`. */
  | { kind: "malformed"; status: number }
  /** Ceiling reached with not one answered poll (row 19). */
  | { kind: "no_successful_poll" }
  /** Ceiling reached with the FINAL poll unanswered — the reading is stale. */
  | { kind: "final_poll_unanswered" }
  /** Ceiling reached, but the job could not be shown to be alive (row 24). */
  | { kind: "not_provably_alive" }
  /** Ceiling reached with the job provably still running — NOT a failure. */
  | { kind: "still_running"; lastObservedStatus: string };

interface A2APollLoopResult {
  outcome: A2APollLoopOutcome;
  /** Attempts made by THIS run of the loop (the record accumulates). */
  attempts: number;
  /** Milliseconds spent by THIS run of the loop (the record accumulates). */
  polledForMs: number;
  lastObservedStatus: string | null;
}

export class A2AProtocolBridge {
  private deps: AdvancedMemoryDeps;
  private localAgentCard: A2AAgentCard | null = null;
  private poll: A2APollPolicy;
  private gateway: A2AGatewayContext;

  constructor(
    deps: AdvancedMemoryDeps,
    poll: A2APollPolicy = DEFAULT_A2A_POLL_POLICY,
    gateway: A2AGatewayContext = DEFAULT_A2A_GATEWAY_CONTEXT
  ) {
    if (poll.ceilingMs <= GATEWAY_INVOKER_TIMEOUT_MS) {
      throw new Error(
        `A2A poll ceiling ${poll.ceilingMs}ms must EXCEED the gateway invoker timeout ` +
        `${GATEWAY_INVOKER_TIMEOUT_MS}ms (spec amendment A-4). A ceiling at or below the ` +
        `invoker timeout reports failure for jobs that are still running and later succeed ` +
        `on the gateway — a new lie in a different shape, which is exactly what ` +
        `REQ-A2AJ-018 exists to remove.`
      );
    }
    this.deps = deps;
    this.poll = poll;
    this.gateway = gateway;
  }

  /**
   * Reads ONE point by id, reporting an absent point as null.
   *
   * Written when `deps.getPoint` could NOT be used for this: it issued
   * `GET /collections/{c}/points/{id}`, and Qdrant answers 404 for a missing
   * point and 400 for a malformed id; the real client turned every non-2xx
   * into a throw. Read that way, "this point is not there" and "the store is
   * down" arrived as the same event, so every absent card and every unknown
   * task was reported as a registry OUTAGE — an untrue statement about the
   * store's contents, and the exact class of confident wrongness this bridge
   * exists to remove. (A test fake had returned null where the real dependency
   * threw.)
   *
   * A `has_id` scroll answers cleanly with an empty points array instead, so
   * the only thing that can still throw here is the store genuinely failing —
   * and that throw is allowed to propagate, because it IS "unavailable".
   *
   * `getPoint` itself was then fixed the same way at the source
   * (src/index.ts, retrieve endpoint, null for absent, pinned by
   * tests/get-point-absent.test.ts), so the other call sites got the
   * distinction too. This helper stays: the A2A path keeps its stricter
   * UUID-only id check and its own audit trail of by-id reads in the harness.
   */
  private async readPointById(
    collection: string,
    id: string
  ): Promise<{ payload?: unknown } | null> {
    // Qdrant rejects a malformed point id with 400, which would arrive as a
    // throw and be misread as an outage. The shape is checked BEFORE dialing,
    // so a bad id costs nothing and is answered honestly: no such point.
    // A2A_JOB_ID_PATTERN is the generic uuid shape — deliberately reused rather
    // than duplicated, so there is one definition of "a valid id" here.
    if (!A2A_JOB_ID_PATTERN.test(id)) return null;

    const points = await this.deps.scrollPoints(
      collection,
      { must: [{ has_id: [id] }] },
      1
    ) as Array<{ payload?: unknown } | null | undefined>;

    return points?.[0] ?? null;
  }

  async getAgentCard(): Promise<A2AAgentCard>;
  async getAgentCard(agentId: string): Promise<A2AAgentCard | null>;
  async getAgentCard(agentId?: string): Promise<A2AAgentCard | null> {
    if (agentId) {
      // Fetch a specific agent's card.
      //
      // "absent" and "could not be looked up" are DIFFERENT facts, and
      // readPointById is what keeps them different: an absent card is an empty
      // scroll result (null), while a thrown lookup (Qdrant down, a 5xx)
      // propagates unchanged. Collapsing the two would report a registry
      // outage as "this agent is not registered", which is a false statement
      // about the registry's contents.
      const point = await this.readPointById(ADVANCED_COLLECTIONS.A2A_AGENTS, agentId);
      if (!point?.payload) return null;
      return point.payload as A2AAgentCard;
    }

    // Return or create local agent card
    if (this.localAgentCard) return this.localAgentCard;

    // Check if we have a stored local card
    const existing = await this.deps.scrollPoints(
      ADVANCED_COLLECTIONS.A2A_AGENTS,
      { must: [{ key: "name", match: { value: "claude-memory-mcp" } }] },
      1
    ) as any[];

    if (existing.length > 0) {
      this.localAgentCard = existing[0].payload as A2AAgentCard;
      // Update last_seen
      await this.deps.updatePayload(
        ADVANCED_COLLECTIONS.A2A_AGENTS,
        [String(existing[0].id)],
        { last_seen: new Date().toISOString() }
      );
      return this.localAgentCard;
    }

    // Create local agent card
    const { publicKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }) as string;

    const cardId = this.deps.generateUUID();
    const now = new Date().toISOString();

    const card: A2AAgentCard = {
      "@context": "https://schema.org/",
      "@type": "SoftwareAgent",
      id: cardId,
      name: "claude-memory-mcp",
      description: "Memory management and governance agent with persistent storage, compliance scoring, and multi-framework governance",
      capabilities: [
        "memory_store", "memory_recall", "rag_search",
        "compliance_scoring", "data_sovereignty",
        "predictive_preloading", "self_assessment",
        "stigmergic_coordination", "world_model",
      ],
      authentication: {
        type: "ed25519",
        public_key: publicKeyPem,
      },
      trust_level: "trusted",
      endpoint: "stdio://claude-memory-mcp",
      protocols: ["mcp", "a2a"],
      registered_at: now,
      last_seen: now,
    };

    const embedding = await this.deps.generateEmbedding(
      "claude memory mcp agent card capabilities governance compliance"
    );
    if (embedding) {
      await this.deps.storePoint(
        ADVANCED_COLLECTIONS.A2A_AGENTS,
        cardId,
        embedding,
        card as unknown as Record<string, unknown>
      );
    }

    this.localAgentCard = card;
    return card;
  }

  async handleIncomingTask(request: A2ATaskRequest): Promise<A2ATaskResult> {
    const checksPerformed: string[] = [];
    const violations: string[] = [];

    // Governance validation step 1: verify source agent exists and is trusted
    checksPerformed.push("source_agent_verification");
    let sourceCard: A2AAgentCard | null = null;
    try {
      sourceCard = await this.getAgentCard(request.source_agent);
    } catch {
      // Source not registered
    }

    if (!sourceCard) {
      violations.push("Source agent not registered in federation");
    } else if (sourceCard.trust_level === "untrusted") {
      violations.push("Source agent trust level is 'untrusted'");
    }

    // Governance validation step 2: check task type is within capabilities
    checksPerformed.push("capability_check");
    const localCard = await this.getAgentCard();
    if (!localCard.capabilities.includes(request.task_type)) {
      violations.push(`Task type '${request.task_type}' not in local capabilities`);
    }

    // Governance validation step 3: priority-based gating
    checksPerformed.push("priority_gate");
    if (request.priority === "critical" && sourceCard?.trust_level !== "trusted") {
      violations.push("Critical priority tasks require 'trusted' source agent");
    }

    // Governance validation step 4: deadline feasibility
    checksPerformed.push("deadline_check");
    if (request.deadline) {
      const deadlineTime = new Date(request.deadline).getTime();
      if (deadlineTime < Date.now()) {
        violations.push("Task deadline has already passed");
      }
    }

    const governancePassed = violations.length === 0;

    if (!governancePassed) {
      await this.deps.logAudit("a2a_task_rejected", {
        task_id: request.task_id,
        source_agent: request.source_agent,
        task_type: request.task_type,
        violations,
      });

      return {
        task_id: request.task_id,
        status: "rejected",
        result: null,
        error: `Governance validation failed: ${violations.join("; ")}`,
        governance_check: {
          passed: false,
          checks_performed: checksPerformed,
          violations,
        },
      };
    }

    // Task accepted - execute (bridge to internal MCP)
    await this.deps.logAudit("a2a_task_accepted", {
      task_id: request.task_id,
      source_agent: request.source_agent,
      task_type: request.task_type,
      priority: request.priority,
    });

    return {
      task_id: request.task_id,
      status: "accepted",
      result: {
        message: "Task accepted for processing",
        task_type: request.task_type,
        source_agent: request.source_agent,
        accepted_at: new Date().toISOString(),
      },
      error: null,
      governance_check: {
        passed: true,
        checks_performed: checksPerformed,
        violations: [],
      },
    };
  }

  /**
   * Reads the gateway's public registry, `GET /.well-known/agent.json`.
   *
   * Shared by `discoverAgents` and by `delegateTask`'s slug path (ruling MF2),
   * so "the registry could not be consulted" is ONE fact with one shape in both
   * places. A transport failure is a value, never a throw — `gatewayRequest`
   * guarantees that, and `ok: false` deliberately covers both "no answer" and
   * "an answer with no agents array": in neither case do we know what the
   * registry contains.
   */
  private async fetchGatewayRegistry(): Promise<{
    ok: boolean;
    agents: Array<Record<string, unknown>>;
    detail: string;
  }> {
    const res = await this.deps.gatewayRequest(
      "GET",
      "/.well-known/agent.json",
      undefined,
      this.poll.httpTimeoutMs
    );

    const agents = (res.body as { agents?: unknown } | null)?.agents;
    if (!res.ok || !Array.isArray(agents)) {
      const detail = res.transportError
        ?? (res.ok
          ? `the gateway answered ${res.status} with no agents array`
          : `the gateway answered ${res.status}`);
      return { ok: false, agents: [], detail };
    }

    return {
      ok: true,
      agents: agents.map((agent) => agent as Record<string, unknown>),
      detail: "",
    };
  }

  /**
   * The three facts both discovery and dispatch need from a registry entry.
   *
   * `gatewayTrust` is the GATEWAY's standard|elevated vocabulary, which is a
   * different vocabulary from the card's 4-value enum (amendment A-5) and is
   * never coerced onto a card.
   */
  private registryEntryFacts(agent: Record<string, unknown>): {
    slug: string | null;
    capabilities: string[];
    gatewayTrust: "standard" | "elevated";
  } {
    return {
      slug: typeof agent.id === "string" && agent.id !== "" ? agent.id : null,
      capabilities: Array.isArray(agent.capabilities)
        ? agent.capabilities.filter((capability): capability is string => typeof capability === "string")
        : [],
      gatewayTrust: agent.trust_level === "elevated" ? "elevated" : "standard",
    };
  }

  /**
   * Builds the synthetic agent card for one gateway registry entry.
   *
   * ONE builder, used by discovery AND by the slug dispatch path (ruling MF2),
   * so the two cannot disagree about what a registry agent looks like. Returns
   * null when the entry carries no usable id: without an address there is no
   * card to build.
   */
  private cardFromRegistryEntry(
    agent: Record<string, unknown>,
    discoveredAtIso: string
  ): A2AAgentCard | null {
    const { slug, capabilities } = this.registryEntryFacts(agent);
    if (slug === null) return null;

    return {
      "@context": "https://schema.org/",
      "@type": "SoftwareAgent",
      id: slug,
      name: typeof agent.name === "string" ? agent.name : slug,
      description: typeof agent.description === "string" ? agent.description : "",
      capabilities,
      authentication: { type: "api_key", public_key: "" },
      // Placeholder in the CARD vocabulary. The gateway's own
      // standard|elevated value is a different vocabulary (A-5) and is
      // carried on the entry wrapper, never coerced onto the card.
      trust_level: "basic",
      endpoint: typeof agent.endpoint === "string"
        ? agent.endpoint
        : `/api/v1/agents/${slug}/invoke`,
      protocols: ["a2a"],
      registered_at: discoveredAtIso,
      last_seen: discoveredAtIso,
      gateway_agent_id: slug,
    };
  }

  /**
   * REQ-A2AJ-019 — federated discovery.
   *
   * Reads Qdrant agent cards AND the gateway's public
   * `GET /.well-known/agent.json`, tagging every entry with its source. If a
   * source is unavailable the other source's results are still returned, with
   * an explicit `sources_unavailable` indicator — never a silent empty list.
   */
  async discoverAgents(query: string, capabilityFilter?: string): Promise<AgentDiscoveryResult> {
    const entries: AgentDiscoveryEntry[] = [];
    const sources: Array<"qdrant" | "gateway"> = [];
    const sourcesUnavailable: Array<"qdrant" | "gateway"> = [];

    // --- Source 1: Qdrant cards -------------------------------------------
    const embedding = await this.deps.generateEmbedding(query);
    if (!embedding) {
      // Embeddings unavailable is a Qdrant-side outage, not an empty registry.
      sourcesUnavailable.push("qdrant");
    } else {
      try {
        const filter = capabilityFilter
          ? { must: [{ key: "capabilities", match: { any: [capabilityFilter] } }] }
          : undefined;
        const matches = await this.deps.searchPoints(
          ADVANCED_COLLECTIONS.A2A_AGENTS,
          embedding,
          20,
          0.3,
          filter
        ) as any[];
        for (const match of matches) {
          entries.push({ card: match.payload as A2AAgentCard, source: "qdrant" });
        }
        sources.push("qdrant");
      } catch {
        sourcesUnavailable.push("qdrant");
      }
    }

    // --- Source 2: the gateway registry -----------------------------------
    //
    // The dedupe key is every gateway_agent_id KNOWN to Qdrant, not merely the
    // ones this query happened to match. The search above is query-scoped
    // (limit 20, threshold 0.3), so a bound card that simply did not match the
    // text would otherwise be re-emitted as a second entry for the same agent
    // under its registry slug — the same agent listed twice, with two ids.
    const known = new Set<string>();
    for (const entry of entries) {
      const slug = entry.card.gateway_agent_id;
      if (typeof slug === "string" && slug !== "") known.add(slug);
    }
    try {
      const boundCards = await this.deps.scrollPoints(
        ADVANCED_COLLECTIONS.A2A_AGENTS,
        { must_not: [{ is_empty: { key: "gateway_agent_id" } }] },
        200
      ) as Array<{ payload?: { gateway_agent_id?: unknown } } | null>;
      for (const point of boundCards) {
        const slug = point?.payload?.gateway_agent_id;
        if (typeof slug === "string" && slug !== "") known.add(slug);
      }
    } catch {
      // A dedupe-scroll failure must not suppress the gateway source. The worst
      // case is the pre-fix behaviour: a possible duplicate entry, not a
      // missing one.
    }

    const registry = await this.fetchGatewayRegistry();
    if (!registry.ok) {
      sourcesUnavailable.push("gateway");
    } else {
      const discoveredAt = new Date(this.poll.now()).toISOString();
      for (const agent of registry.agents) {
        const { slug, capabilities, gatewayTrust } = this.registryEntryFacts(agent);
        if (!slug || known.has(slug)) continue;
        if (capabilityFilter && !capabilities.includes(capabilityFilter)) continue;

        const card = this.cardFromRegistryEntry(agent, discoveredAt);
        if (card === null) continue;

        entries.push({ card, source: "gateway", gateway_trust_level: gatewayTrust });
      }
      sources.push("gateway");
    }

    return {
      agents: entries.map((entry) => entry.card),
      total_found: entries.length,
      query,
      entries,
      sources,
      sources_unavailable: sourcesUnavailable,
    };
  }

  /**
   * Writes one A2A task record in full (REQ-A2AJ-011/012), with its vector:
   * pending, completed and failed records embed to different text. Returns null
   * on success, or a human-readable reason on failure.
   *
   * The first write makes the point. A poll and the waiting delegate may write
   * after it at the same time, from two processes, so every later write is
   * conditional, and the store checks the condition as it applies the write:
   * nothing replaces a stronger verdict (A2A_VERDICTS), and a writer that knows
   * no job_id does not touch a record that has one.
   *
   * `embed: false` leaves the vector: the text it stands for has not changed.
   */
  private async writeA2ATaskRecord(record: A2ATaskRecord, embed = true): Promise<string | null> {
    const id = record.record_id, writes = record.write_count;
    const payload = record as unknown as Record<string, unknown>;
    try {
      record.updated_at = new Date(this.poll.now()).toISOString();
      record.embedding_text = buildA2ATaskEmbeddingText(record);
      const embedding = embed ? await this.deps.generateEmbedding(record.embedding_text) : null;
      if (embed && !embedding) return "embedding unavailable (Ollama returned no vector)";
      record.write_count += 1;
      if (writes === 0) {
        await this.deps.storePoint(ADVANCED_COLLECTIONS.A2A_TASKS, id, embedding!, payload);
        return null;
      }
      if (!this.deps.changePayload) throw new Error("this store cannot make a conditional change");
      const only = {
        must: record.job_id ? [] : [{ is_empty: { key: "job_id" } }],
        must_not: A2A_VERDICTS.slice(a2aVerdict(payload)).map(({ key, value }) => ({ key, match: { value } })),
      };
      await this.deps.changePayload(ADVANCED_COLLECTIONS.A2A_TASKS, id, payload, only);
      // The store answers the same whether the condition held or not, so the record is read back.
      const stored = (await this.readPointById(ADVANCED_COLLECTIONS.A2A_TASKS, id))?.payload as Record<string, unknown> | undefined;
      if (!stored) throw new Error("the record is no longer in the store");
      if (a2aVerdict(stored) > a2aVerdict(payload)) {
        throw new Error(`the task is already recorded as ${stored.status}, and that stays: poll it for the outcome`);
      }
      if (!record.job_id && stored.job_id) throw new Error("the gateway has accepted the task meanwhile: poll it again");
      if (embedding) {
        await this.deps.changeVector?.(ADVANCED_COLLECTIONS.A2A_TASKS, id, embedding, only)
          .catch(() => console.error(`[a2a] task ${id}: stored, but search still ranks it by its earlier state`));
      }
      return null;
    } catch (err) {
      record.write_count = writes; // only successful writes are counted
      return err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * The gateway poll loop: bounded backoff under the injected clock, with the
   * truthfulness rules that make its verdicts trustworthy.
   *
   * Shared by `delegateTask` phase 3 and `pollTask` DELIBERATELY. Rows 19, 20
   * and 24 are the reason this method exists: a second copy of this loop would
   * be a second place for "accepted" to become reachable without evidence, and
   * the two copies would diverge on the first bug fix that only one of them got.
   *
   * The record is mutated as the loop runs (`poll_attempts`, `polled_for_ms`),
   * always by ADDING to the counts the record already carried, so a task polled
   * a second time accumulates rather than forgetting its first window.
   * Everything else about the record is the caller's business.
   */
  private async runGatewayPollLoop(params: {
    record: A2ATaskRecord;
    jobId: string;
    pollPath: string;
    /** Attempts the record already carried before this run. */
    attemptsBefore: number;
    /** Milliseconds the record already carried before this run. */
    polledForMsBefore: number;
  }): Promise<A2APollLoopResult> {
    const { record, jobId, pollPath, attemptsBefore, polledForMsBefore } = params;

    const pollStart = this.poll.now();
    let interval = this.poll.initialIntervalMs;
    let attempts = 0;
    let lastObservedStatus: string | null = null;
    let sawSuccessfulPoll = false;
    /** True only while the MOST RECENT attempt was a parsed 2xx observation. */
    let finalPollObserved = false;

    const elapsed = () => this.poll.now() - pollStart;
    const done = (outcome: A2APollLoopOutcome): A2APollLoopResult => {
      record.poll_attempts = attemptsBefore + attempts;
      record.polled_for_ms = polledForMsBefore + elapsed();
      return { outcome, attempts, polledForMs: elapsed(), lastObservedStatus };
    };

    while (elapsed() < this.poll.ceilingMs) {
      const remaining = this.poll.ceilingMs - elapsed();
      await this.poll.sleep(Math.min(interval, remaining));
      interval = Math.min(interval * this.poll.backoffFactor, this.poll.maxIntervalMs);
      attempts += 1;
      record.poll_attempts = attemptsBefore + attempts;
      record.polled_for_ms = polledForMsBefore + elapsed();

      const pollRes = await this.deps.gatewayRequest(
        "GET",
        pollPath,
        undefined,
        this.poll.httpTimeoutMs
      );

      // A dropped connection mid-run must NOT fail a job that is still
      // running. It does, however, INVALIDATE the current observation: what the
      // last successful poll said is now stale, so the ceiling branch below can
      // no longer report "accepted" on the strength of it.
      if (pollRes.status === 0) {
        finalPollObserved = false;
        continue;
      }

      if (pollRes.status === 404) {
        // Row 20 — the gateway's job store is an in-memory dict, so a restart
        // 404s every in-flight job. Never conflated with the invoke-side 404.
        return done({ kind: "job_lost" });
      }

      if (!pollRes.ok) {
        return done({ kind: "http_other", status: pollRes.status });
      }

      const job = pollRes.body as { status?: unknown; result?: unknown; error?: unknown } | null;
      if (typeof job?.status !== "string") {
        return done({ kind: "malformed", status: pollRes.status });
      }

      sawSuccessfulPoll = true;
      finalPollObserved = true;
      // A status outside the gateway's vocabulary is the gateway's own text: it is kept
      // as "other" (still polled, never "accepted", never quoted).
      lastObservedStatus = A2A_JOB_STATUSES.has(job.status) ? job.status : "other";

      if (job.status === "completed") {
        // An empty stdout is a real, truthful, empty answer — not a failure.
        return done({ kind: "completed", output: typeof job.result === "string" ? job.result : "" });
      }

      if (job.status === "failed") {
        // The job's error text comes from the gateway, which received the key: it is not
        // relayed (src/backend-error.ts). Its presence and length are.
        const agentError = typeof job.error === "string" && job.error !== ""
          ? `the gateway reported the job failed; its error text (${job.error.length} characters) is not relayed`
          : "the gateway reported a failed job with no error text";
        return done({ kind: "agent_failed", agentError });
      }

      // "pending" / "running" — keep polling.
    }

    // Row 19 — status 0 for the entire window: we never got a single answer,
    // so we cannot claim the job is running.
    if (!sawSuccessfulPoll) return done({ kind: "no_successful_poll" });

    // The observation that would justify "accepted" must be the LAST one. A
    // job seen "running" on poll 1 whose every later poll died at the transport
    // layer is not known to be running now — the gateway may have restarted and
    // dropped it (its job store is an in-memory dict). Reporting "accepted"
    // from a stale reading is the same class of lie as reporting it from no
    // reading at all, which is what row 19 above already refuses.
    if (!finalPollObserved) return done({ kind: "final_poll_unanswered" });

    // Row 24 — the ONLY non-failed branch (amendment B-3).
    //
    // GUARDRAIL: "accepted" is structurally unreachable unless the job
    // demonstrably exists on the gateway. The defect this replaces returned
    // "accepted" with no job_id, no poll and no HTTP call at all.
    const guardrailHolds =
      typeof jobId === "string" &&
      jobId !== "" &&
      attempts >= 1 &&
      finalPollObserved &&
      (lastObservedStatus === "pending" || lastObservedStatus === "running");

    if (!guardrailHolds) return done({ kind: "not_provably_alive" });

    return done({ kind: "still_running", lastObservedStatus: lastObservedStatus as string });
  }

  /**
   * REQ-A2AJ-013/014/015/016/017/018 — dispatch a task to a conductor agent
   * through the A2A gateway and report the TRUTH about what happened.
   *
   * Phase 1 is entirely pre-dispatch and makes ZERO gateway calls; phase 2
   * invokes (the gateway answers 202, never 200); phase 3 polls under an
   * injected clock with a ceiling that exceeds the gateway invoker timeout;
   * phase 4 writes the terminal record.
   */
  async delegateTask(
    targetAgentId: string,
    taskType: string,
    payload: Record<string, unknown>,
    priority: "low" | "medium" | "high" | "critical" = "medium",
    deadline: string | null = null
  ): Promise<A2ATaskResult> {
    const taskId = this.deps.generateUUID();
    const checksPerformed: string[] = [];
    const violations: string[] = [];
    const advisories: string[] = [];
    const startedAtIso = new Date(this.poll.now()).toISOString();

    let localCard: A2AAgentCard | null = null;
    try {
      localCard = await this.getAgentCard();
    } catch {
      localCard = null;
    }

    /** Governance state for the two gates that run BEFORE `record` exists. */
    const preRecordGovernance = () => ({
      passed: violations.length === 0,
      checks_performed: [...checksPerformed],
      violations: [...violations],
      advisories: [...advisories],
    });

    // Row 6 — governance (REQ-016), checked FIRST and deliberately before row 1.
    //
    // Fail closed on the one condition that genuinely blocks: no source
    // identity. Without a local card there is no source_agent and no caller_id,
    // so the dispatch would be unattributable and the record would be a
    // fiction. This mirrors handleIncomingTask's source_agent_verification.
    //
    // Deliberately writes NO record: a record naming an unknown source agent
    // asserts something that is not known to be true. That invariant is why
    // this gate cannot sit at row 6 — every one of rows 1-5 reaches `fail()`,
    // which PERSISTS a record, so a card-less delegation that also had (say) an
    // unknown target would have written source_agent "unknown" to Qdrant and
    // contradicted this very comment.
    checksPerformed.push("source_agent_verification");
    if (localCard === null) {
      violations.push("Source agent identity could not be established");
      await this.deps.logAudit("a2a_task_failed", {
        task_id: taskId,
        target_agent: targetAgentId,
        task_type: taskType,
        failure_code: "A2A_GOVERNANCE_BLOCKED",
      });
      return {
        task_id: taskId,
        status: "failed",
        result: null,
        error:
          `A2A_GOVERNANCE_BLOCKED: source agent identity could not be established ` +
          `(the local agent card is unavailable), so this delegation has no caller_id ` +
          `and could not be attributed; refusing to dispatch`,
        governance_check: preRecordGovernance(),
      };
    }

    // A missing target id must be refused here, before anything reads it.
    // `getAgentCard(agentId?)` falls back to the LOCAL card for an empty
    // argument, so an empty targetAgentId would otherwise resolve row 1 to this
    // agent's own card and dispatch a task to itself. index.ts guards this at
    // the MCP boundary; a direct caller of the bridge is not guarded. No record
    // is written: there is no target to attribute one to.
    checksPerformed.push("target_id_present");
    if (typeof targetAgentId !== "string" || targetAgentId === "") {
      violations.push("Target agent id is missing");
      await this.deps.logAudit("a2a_task_failed", {
        task_id: taskId,
        target_agent: targetAgentId,
        task_type: taskType,
        failure_code: "A2A_TARGET_NOT_FOUND",
      });
      return {
        task_id: taskId,
        status: "failed",
        result: null,
        error:
          `A2A_TARGET_NOT_FOUND: no target agent id was supplied ` +
          `(${JSON.stringify(targetAgentId)}); an empty id would resolve to this agent's own ` +
          `card, so it is refused rather than dispatched to self`,
        governance_check: preRecordGovernance(),
      };
    }

    const record: A2ATaskRecord = {
      record_id: taskId,
      keyed_by: "task_id",
      type: "a2a_task",
      task_id: taskId,
      job_id: null,
      source_agent: localCard?.id ?? "unknown",
      source_agent_name: localCard?.name ?? "claude-memory-mcp",
      target_agent: targetAgentId,
      target_agent_name: null,
      target_gateway_agent_id: null,
      caller_id: `claude-memory-mcp:${localCard?.id ?? "unknown"}`.slice(0, 256),
      task_type: taskType,
      payload,
      payload_ignored_egress_keys: findEgressShapedKeys(payload),
      priority,
      deadline,
      marshalled_prompt: "",
      marshalled_context: "",
      gateway_trust_required: "unknown",
      gateway_credential_class: this.gateway.credentialClass,
      card_trust_level: null,
      governance_check: { passed: true, checks_performed: checksPerformed, violations, advisories },
      gateway_endpoint: null,
      gateway_base_url: this.gateway.baseUrl,
      invoke_http_status: null,
      poll_attempts: 0,
      polled_for_ms: 0,
      poll_ceiling_ms: this.poll.ceilingMs,
      status: "pending",
      terminal: false,
      result: null,
      error: null,
      failure_code: null,
      created_at: startedAtIso,
      completed_at: null,
      updated_at: startedAtIso,
      write_count: 0,
      schema_version: 1,
      embedding_text: "",
    };

    const governanceSnapshot = () => ({
      passed: violations.length === 0,
      checks_performed: [...checksPerformed],
      violations: [...violations],
      advisories: [...advisories],
    });

    /** Every failure row: failed + null result + "<CODE>: <prose>" + a terminal record. */
    const fail = async (code: A2AFailureCode, prose: string): Promise<A2ATaskResult> => {
      record.status = "failed";
      record.terminal = true;
      record.failure_code = code;
      record.result = null;
      record.error = `${code}: ${prose}`;
      record.completed_at = new Date(this.poll.now()).toISOString();
      record.governance_check = governanceSnapshot();

      const writeError = await this.writeA2ATaskRecord(record);
      await this.deps.logAudit("a2a_task_failed", {
        task_id: taskId,
        target_agent: targetAgentId,
        gateway_agent_id: record.target_gateway_agent_id,
        task_type: taskType,
        failure_code: code,
      });

      return {
        task_id: taskId,
        status: "failed",
        result: null,
        error: writeError
          ? `${record.error} (record persistence failed: ${writeError})`
          : record.error,
        governance_check: record.governance_check,
      };
    };

    // =====================================================================
    // Phase 1 — pre-dispatch. ZERO gateway calls happen in this phase.
    // =====================================================================

    // Row 1 — the target must exist. TWO paths, chosen by the SHAPE of the id
    // (ruling MF2):
    //
    //  - A plugin-qualified registry slug (`conductor-kernel:ciso`) is resolved
    //    against the gateway's OWN registry. This is the one deliberate
    //    exception to "phase 1 makes zero gateway calls": exactly ONE read of
    //    /.well-known/agent.json, before anything is invoked. Without it the
    //    slug's existence would be unknown until the invoke, which means a
    //    typo would be discovered by dispatching it.
    //  - Anything else is a Qdrant card id, resolved exactly as before. That
    //    path still makes ZERO gateway calls.
    checksPerformed.push("target_verification");
    let targetCard: A2AAgentCard;
    const resolvedFromRegistry = A2A_SLUG_PATTERN.test(targetAgentId);
    if (resolvedFromRegistry) {
      const registry = await this.fetchGatewayRegistry();
      if (!registry.ok) {
        // Unreachable is not absent. Claiming "not found" here would send an
        // operator hunting for a registry entry that may well exist, and would
        // hide a gateway outage behind a governance verdict.
        violations.push("Gateway registry could not be consulted for the target slug");
        return fail(
          "A2A_GATEWAY_UNREACHABLE",
          `the gateway registry (GET /.well-known/agent.json) could not be consulted for slug ` +
          `${targetAgentId} (${registry.detail}), so whether that target exists is unknown; ` +
          `nothing was invoked`
        );
      }

      const entry = registry.agents.find(
        (agent) => this.registryEntryFacts(agent).slug === targetAgentId
      );
      if (entry === undefined) {
        violations.push("Target agent not in the gateway registry");
        return fail(
          "A2A_TARGET_NOT_FOUND",
          `target agent ${targetAgentId} is not listed in the gateway registry ` +
          `(GET /.well-known/agent.json), which returned ${registry.agents.length} agents`
        );
      }

      const registryCard = this.cardFromRegistryEntry(entry, new Date(this.poll.now()).toISOString());
      if (registryCard === null) {
        // Defensive: the entry was found BY its slug, so it has one. Kept
        // because "cannot happen" is not the same as "is not handled".
        violations.push("Gateway registry entry carries no usable id");
        return fail(
          "A2A_TARGET_NOT_FOUND",
          `the gateway registry entry matching ${targetAgentId} carries no usable id, so no ` +
          `target card could be built from it`
        );
      }

      targetCard = registryCard;
      record.target_agent_name = targetCard.name;
      // Null IS the evidence that no Qdrant card was consulted — not an
      // unknown card trust level. The card vocabulary simply does not apply.
      record.card_trust_level = null;
      // The gateway's own standard|elevated vocabulary (A-5). RECORDED, not
      // enforced locally: the enforcing party is the gateway, which answers
      // 403 -> row 12 A2A_TRUST_DENIED when the configured credential class is
      // insufficient. A second, weaker local trust authority would be a new
      // way to be confidently wrong.
      record.gateway_trust_required = this.registryEntryFacts(entry).gatewayTrust;
      advisories.push(
        "target resolved from the gateway registry by slug; no Qdrant card was consulted " +
        "(ruling MF2)"
      );
    } else {
      let lookedUpCard: A2AAgentCard | null;
      try {
        lookedUpCard = await this.getAgentCard(targetAgentId);
      } catch (err) {
        // A registry that could not be READ is a different fact from a card that
        // is not THERE. Reporting Qdrant being down as A2A_TARGET_NOT_FOUND sends
        // an operator hunting for a card that may well exist, and hides an
        // outage behind a governance verdict.
        const detail = err instanceof Error ? err.message : String(err);
        violations.push("Target agent registry lookup failed");
        return fail(
          "A2A_REGISTRY_UNAVAILABLE",
          `the agent registry ${ADVANCED_COLLECTIONS.A2A_AGENTS} could not be consulted for ` +
          `target agent ${targetAgentId} (${detail}); whether that card exists is unknown, so ` +
          `this is not reported as a missing agent`
        );
      }
      if (lookedUpCard === null) {
        violations.push("Target agent not registered");
        return fail(
          "A2A_TARGET_NOT_FOUND",
          `target agent ${targetAgentId} is not registered in ${ADVANCED_COLLECTIONS.A2A_AGENTS}`
        );
      }
      targetCard = lookedUpCard;
      record.target_agent_name = targetCard.name;
      record.card_trust_level = targetCard.trust_level;
    }

    // Row 2 — the target must declare the capability. CARD PATH ONLY.
    //
    // A Qdrant card's `capabilities` really does declare task types, so the
    // gate means something there. The gateway registry's `capabilities` does
    // NOT: it is the entry's advisory TOOL list (conductor-kernel:ciso
    // publishes Read/Bash/Grep/Glob/Write), so gating a slug dispatch on it
    // refused every real task type and made ruling MF2 inert — live,
    // `security_review` on conductor-kernel:ciso failed row 2.
    //
    // So on the slug path the check is NOT PERFORMED, and it is not claimed to
    // have been: "capability_check" stays off checks_performed, and an advisory
    // records that the task type travelled unchecked. Recording a check that
    // did not happen would be the same lie in a smaller place.
    if (resolvedFromRegistry) {
      advisories.push(
        `capability check not applicable: the gateway registry publishes an advisory tool ` +
        `list for ${targetAgentId}, not task types; task_type '${taskType}' is carried to the ` +
        `agent in the prompt/context unchecked (ruling MF2)`
      );
    } else {
      checksPerformed.push("capability_check");
      if (!targetCard.capabilities.includes(taskType)) {
        violations.push(`Task type '${taskType}' not in target capabilities`);
        return fail(
          "A2A_CAPABILITY_MISMATCH",
          `target agent ${targetCard.name} does not declare capability '${taskType}'`
        );
      }
    }

    // Row 3 — the card must be bound to a gateway registry entry (REQ-013).
    checksPerformed.push("gateway_mapping");
    const slug = targetCard.gateway_agent_id;
    if (typeof slug !== "string" || slug === "") {
      violations.push("Target card carries no gateway_agent_id");
      return fail(
        "A2A_UNMAPPED_TARGET",
        `agent card ${targetAgentId} has no gateway_agent_id, so it is not dispatchable. ` +
        `There is deliberately no name-matching fallback: an implicit mapping cannot fail closed.`
      );
    }
    record.target_gateway_agent_id = slug;

    // Row 4 — the slug is interpolated into a path, so validate it every time.
    checksPerformed.push("agent_id_format");
    if (!A2A_SLUG_PATTERN.test(slug)) {
      violations.push("gateway_agent_id fails the registry slug pattern");
      return fail(
        "A2A_INVALID_AGENT_ID",
        `gateway_agent_id ${JSON.stringify(slug)} is not a plugin-qualified registry slug ` +
        `(${A2A_SLUG_PATTERN.source}); refusing to interpolate it into a request path`
      );
    }
    const invokePath = `/api/v1/agents/${slug}/invoke`;
    record.gateway_endpoint = invokePath;

    // Row 5 — deadline. An unparseable deadline is unverifiable, so it is
    // treated as already passed rather than silently ignored.
    checksPerformed.push("deadline_check");
    if (deadline !== null) {
      const deadlineMs = Date.parse(deadline);
      if (Number.isNaN(deadlineMs)) {
        violations.push("Task deadline is not a parseable timestamp");
        return fail(
          "A2A_DEADLINE_PASSED",
          `deadline ${JSON.stringify(deadline)} is not a parseable ISO-8601 instant; ` +
          `an unverifiable deadline is treated as already passed`
        );
      }
      if (deadlineMs < this.poll.now()) {
        violations.push("Task deadline has already passed");
        return fail(
          "A2A_DEADLINE_PASSED",
          `deadline ${deadline} is in the past; refusing to dispatch work that is already late`
        );
      }
    }

    // The card's trust_level is ADVISORY for outbound dispatch (amendment A-5):
    // it governs only handleIncomingTask's inbound priority gate. The enforcing
    // party is the gateway, via its credential-derived standard|elevated trust,
    // which surfaces here as row 12 A2A_TRUST_DENIED on a 403. Blocking on the
    // card would be a second, weaker trust authority inventing its own verdict.
    checksPerformed.push("trust_level_check");
    if (targetCard.trust_level === "untrusted") {
      advisories.push(
        `card trust_level 'untrusted' on ${targetCard.name} is advisory; gateway ` +
        `credential-derived trust governs dispatch (A-5)`
      );
    }

    // Row 6 — governance (REQ-016) has already run: it is enforced at the TOP
    // of this method, above row 1, because reaching `fail()` without a source
    // identity would persist a record naming source_agent "unknown".

    // Row 7 — a credential must exist before anything is sent.
    checksPerformed.push("gateway_configuration");
    if (!this.gateway.apiKeyConfigured) {
      violations.push("A2A gateway credential is not configured");
      return fail(
        "A2A_GATEWAY_NOT_CONFIGURED",
        `no A2A gateway credential is configured (the gateway key env var is empty); ` +
        `refusing to dispatch unauthenticated`
      );
    }

    // Loop guard (amendment B-4) — recursive dispatch protection.
    checksPerformed.push("loop_guard");
    try {
      const inFlight = await this.deps.scrollPoints(
        ADVANCED_COLLECTIONS.A2A_TASKS,
        {
          must: [
            { key: "type", match: { value: "a2a_task" } },
            { key: "terminal", match: { value: false } },
            { key: "source_agent", match: { value: record.source_agent } },
            { key: "target_gateway_agent_id", match: { value: slug } },
            { key: "task_type", match: { value: taskType } },
          ],
        },
        50
      ) as any[];

      const cutoff = this.poll.now() - A2A_LOOP_GUARD_WINDOW_MS;
      const recent = inFlight.find((point) => {
        const createdAt = point?.payload?.created_at;
        if (typeof createdAt !== "string") return false;
        const createdMs = Date.parse(createdAt);
        return !Number.isNaN(createdMs) && createdMs >= cutoff;
      });

      if (recent) {
        violations.push("Recursive dispatch suspected");
        return fail(
          "A2A_LOOP_SUSPECTED",
          `an identical delegation (${record.source_agent} -> ${slug}, task type '${taskType}') ` +
          `is still in flight and was created within the last ` +
          `${A2A_LOOP_GUARD_WINDOW_MS}ms; refusing to dispatch a possible loop`
        );
      }
    } catch {
      // A loop-guard lookup failure must not block a legitimate dispatch; the
      // record write below is the gate that protects accountability.
    }

    // Marshal (REQ-014) — pure, and the gateway applies its own framing.
    const request: A2ATaskRequest = {
      task_id: taskId,
      source_agent: record.source_agent,
      target_agent: targetAgentId,
      task_type: taskType,
      payload,
      priority,
      deadline,
      governance_validated: true,
    };
    const { prompt, context } = marshalToGatewayRequest(request);
    record.marshalled_prompt = prompt;
    record.marshalled_context = context;
    record.governance_check = governanceSnapshot();

    // Row 8 — dispatch-side record write. An unrecorded dispatch is a defect,
    // so a failure here BLOCKS dispatch. This is the one row that cannot leave
    // a record behind: writing the record is what failed.
    const pendingWriteError = await this.writeA2ATaskRecord(record);
    if (pendingWriteError) {
      return {
        task_id: taskId,
        status: "failed",
        result: null,
        error:
          `A2A_RECORD_WRITE_FAILED: could not persist the dispatch-side a2a_tasks record ` +
          `(${pendingWriteError}); refusing to dispatch work that cannot be accounted for`,
        governance_check: governanceSnapshot(),
      };
    }

    await this.deps.logAudit("a2a_task_delegated", {
      task_id: taskId,
      target_agent: targetAgentId,
      gateway_agent_id: slug,
      task_type: taskType,
      priority,
    });

    // =====================================================================
    // Phase 2 — invoke. The gateway answers 202, so test `ok`, never === 200.
    // =====================================================================
    const invokeRes = await this.deps.gatewayRequest(
      "POST",
      invokePath,
      { prompt, context, caller_id: record.caller_id },
      this.poll.httpTimeoutMs
    );
    record.invoke_http_status = invokeRes.status;

    // The gateway's own words (a `detail`, a body) are never relayed: a gateway that
    // received the key can put it there (src/backend-error.ts). The status says which
    // refusal it was; the gateway's log has the rest.
    const invokeDetail = (): string => "the gateway's own detail is not relayed";

    if (invokeRes.status === 0) {
      const transport = invokeRes.transportError ?? "unknown transport failure";
      // Row 10 — our own AbortController fired; row 9 — everything else.
      if (/abort/i.test(transport) || /timeout/i.test(transport)) {
        return fail(
          "A2A_INVOKE_TIMEOUT",
          `the invoke request to ${invokePath} timed out after ${this.poll.httpTimeoutMs}ms ` +
          `(${transport})`
        );
      }
      return fail(
        "A2A_GATEWAY_UNREACHABLE",
        `the A2A gateway could not be reached at ${invokePath} (${transport}). ` +
        `Nothing was dispatched.`
      );
    }

    if (!invokeRes.ok) {
      if (invokeRes.status === 401) {
        return fail("A2A_AUTH_REJECTED", `the gateway rejected the credential (401): ${invokeDetail()}`);
      }
      if (invokeRes.status === 403) {
        // The gateway answers 403 both for an invalid credential and for an
        // elevated-trust refusal; the client cannot tell them apart, so the
        // detail is passed through for a human to disambiguate.
        return fail(
          "A2A_TRUST_DENIED",
          `the gateway refused the credential for agent ${slug} (403): ${invokeDetail()}`
        );
      }
      if (invokeRes.status === 404) {
        // Distinct from A2A_JOB_LOST: this 404 means the agent is not in the
        // gateway registry at all.
        return fail(
          "A2A_AGENT_NOT_IN_REGISTRY",
          `agent ${slug} is not in the gateway registry (404): ${invokeDetail()}`
        );
      }
      if (invokeRes.status === 422) {
        return fail(
          "A2A_INVOKE_REJECTED",
          `the gateway rejected the invoke payload (422): ${invokeDetail()}`
        );
      }
      if (invokeRes.status === 429) {
        return fail("A2A_RATE_LIMITED", `the gateway rate limiter refused the call (429): ${invokeDetail()}`);
      }
      if (invokeRes.status >= 500) {
        return fail(
          "A2A_GATEWAY_ERROR",
          `the gateway failed with ${invokeRes.status}: ${invokeDetail()}`
        );
      }
      return fail(
        "A2A_INVOKE_HTTP_OTHER",
        `unexpected invoke status ${invokeRes.status}: ${invokeDetail()}`
      );
    }

    const invokeBody = invokeRes.body as { job_id?: unknown } | null;
    const jobId = typeof invokeBody?.job_id === "string" && invokeBody.job_id !== ""
      ? invokeBody.job_id
      : null;
    if (jobId === null) {
      return fail(
        "A2A_MALFORMED_INVOKE_RESPONSE",
        `the gateway accepted the invoke with ${invokeRes.status} but returned no usable job_id`
      );
    }
    // The job id is interpolated into the poll path, so it is validated exactly
    // as the registry slug is at row 4. A malformed id is the gateway's own text:
    // it is neither recorded nor quoted (src/backend-error.ts), only its length.
    if (!A2A_JOB_ID_PATTERN.test(jobId)) {
      return fail(
        "A2A_MALFORMED_INVOKE_RESPONSE",
        `the gateway accepted the invoke with ${invokeRes.status} but returned a job_id ` +
        `(${jobId.length} characters, not quoted) that is not the uuid4 the gateway issues ` +
        `(${A2A_JOB_ID_PATTERN.source}); refusing to interpolate it into a request path`
      );
    }
    record.job_id = jobId;
    // Stored now and not after the wait: a poll meanwhile, or after a restart, finds the job.
    if (await this.writeA2ATaskRecord(record, false)) {
      console.error(`[a2a] task ${taskId}: the gateway accepted it, but its job id could not be stored; the wait goes on, and until it ends a poll cannot find the job`);
    }
    const pollPath = `/api/v1/jobs/${jobId}`;

    // =====================================================================
    // Phase 3 — poll with bounded backoff under the injected clock.
    //
    // The loop itself lives in runGatewayPollLoop because `pollTask` runs the
    // SAME loop (ruling MF1). It reports facts; the prose below is this
    // caller's, because a delegate that loses the gateway has dispatched work
    // whose fate is unknown, while a poll that loses it has left a record that
    // is still redeemable.
    // =====================================================================
    const loop = await this.runGatewayPollLoop({
      record,
      jobId,
      pollPath,
      attemptsBefore: 0,
      polledForMsBefore: 0,
    });
    const outcome = loop.outcome;
    const attempts = loop.attempts;
    const lastObservedStatus = loop.lastObservedStatus;

    if (outcome.kind === "job_lost") {
      return fail(
        "A2A_JOB_LOST",
        `job ${jobId} is no longer known to the gateway (404 on ${pollPath}). The gateway ` +
        `keeps jobs in memory, so a restart loses every in-flight job.`
      );
    }

    if (outcome.kind === "http_other") {
      return fail(
        "A2A_POLL_HTTP_OTHER",
        `unexpected poll status ${outcome.status} on ${pollPath}`
      );
    }

    if (outcome.kind === "malformed") {
      return fail(
        "A2A_MALFORMED_JOB_RESPONSE",
        `the gateway returned ${outcome.status} for ${pollPath} with no string 'status' field`
      );
    }

    if (outcome.kind === "agent_failed") {
      return fail(
        "A2A_AGENT_FAILED",
        `job ${jobId} failed on the gateway: ${outcome.agentError}`
      );
    }

    if (outcome.kind === "completed") {
      const output = outcome.output;
      record.status = "completed";
      record.terminal = true;
      record.completed_at = new Date(this.poll.now()).toISOString();
      record.result = {
        output,
        output_len: output.length,
        gateway_job_status: "completed",
      };

      // Phase 4 — terminal write. A persistence failure here does NOT
      // downgrade a run that really happened; it is reported alongside the
      // real result. Deliberately asymmetric with row 8.
      const terminalWriteError = await this.writeA2ATaskRecord(record);

      const result: Record<string, unknown> = {
        output,
        output_len: output.length,
        gateway_job_status: "completed",
        job_id: jobId,
        gateway_endpoint: invokePath,
        poll_endpoint: pollPath,
        poll_attempts: attempts,
        polled_for_ms: record.polled_for_ms,
        record_id: record.record_id,
        target_agent_name: targetCard.name,
        gateway_agent_id: slug,
      };
      if (terminalWriteError) result.persistence_error = terminalWriteError;

      return {
        task_id: taskId,
        status: "completed",
        result,
        error: null,
        governance_check: record.governance_check,
      };
    }

    // Row 19 — status 0 for the entire window: we never got a single answer,
    // so we cannot claim the job is running.
    if (outcome.kind === "no_successful_poll") {
      return fail(
        "A2A_POLL_UNREACHABLE",
        `no successful poll of ${pollPath} in ${record.polled_for_ms}ms across ${attempts} ` +
        `attempts; the job may or may not be running and this client cannot tell`
      );
    }

    // The observation that would justify "accepted" must be the LAST one. A
    // job seen "running" on poll 1 whose every later poll died at the transport
    // layer is not known to be running now — the gateway may have restarted and
    // dropped it (its job store is an in-memory dict). Reporting "accepted"
    // from a stale reading is the same class of lie as reporting it from no
    // reading at all, which is what row 19 above already refuses.
    if (outcome.kind === "final_poll_unanswered") {
      return fail(
        "A2A_GATEWAY_UNREACHABLE",
        `the poll ceiling was reached with the FINAL poll of ${pollPath} unanswered, so the ` +
        `job's current state is unknown; the last state actually observed was ` +
        `${JSON.stringify(lastObservedStatus)} after ${record.polled_for_ms}ms across ` +
        `${attempts} attempts. Refusing to report "accepted" from a stale observation.`
      );
    }

    // Row 24's guardrail did not hold: the job could not be shown to be alive.
    if (outcome.kind === "not_provably_alive") {
      return fail(
        "A2A_POLL_UNREACHABLE",
        `the poll ceiling was reached but the job could not be shown to be running ` +
        `(job_id=${JSON.stringify(jobId)}, poll_attempts=${attempts}, ` +
        `last_observed_job_status=${JSON.stringify(lastObservedStatus)}); ` +
        `refusing to report "accepted" for a job that is not provably alive`
      );
    }

    // Row 24 — the ONLY non-failed branch (amendment B-3). Reachable only
    // because the loop proved the job is still running on the gateway.
    record.status = "pending";
    record.terminal = false;
    record.failure_code = "A2A_POLL_CEILING_EXCEEDED";
    record.error =
      `A2A_POLL_CEILING_EXCEEDED: job ${jobId} was still ${outcome.lastObservedStatus} after ` +
      `${record.polled_for_ms}ms of polling. This is NOT a failure — the job is running on ` +
      `the gateway. Redeem it with the a2a_protocol 'poll' operation on task_id ${taskId} ` +
      `(ruling MF1); that polls GET ${pollPath} with the gateway credential, which is the ` +
      `credential an MCP caller does not hold.`;
    record.result = {
      dispatch_state: "running",
      job_id: jobId,
      poll_endpoint: pollPath,
      gateway_endpoint: invokePath,
      polled_for_ms: record.polled_for_ms,
      poll_attempts: attempts,
      last_observed_job_status: outcome.lastObservedStatus,
    };

    const ceilingWriteError = await this.writeA2ATaskRecord(record);
    const acceptedResult: Record<string, unknown> = { ...record.result };
    if (ceilingWriteError) acceptedResult.persistence_error = ceilingWriteError;

    return {
      task_id: taskId,
      status: "accepted",
      result: acceptedResult,
      error: record.error,
      governance_check: record.governance_check,
    };
  }

  /**
   * Ruling MF1 — redeem a delegation that returned "accepted".
   *
   * `delegateTask` stops polling at its ceiling, and row 24 deliberately calls
   * that NOT a failure: the job really is running on the gateway. The record it
   * leaves behind is therefore non-terminal, and until now nothing could turn
   * it into an outcome — the caller was told to GET the gateway's jobs endpoint,
   * which needs a gateway credential an MCP caller does not hold.
   *
   * This is that redemption. It runs the SAME loop as phase 3
   * (`runGatewayPollLoop`), so rows 19, 20 and 24 cannot drift, and it holds one
   * extra rule of its own:
   *
   *   A TRANSPORT-LEVEL OUTCOME NEVER TERMINATES THE RECORD.
   *
   * A poll that could not reach the gateway has learned nothing about the job.
   * Writing "failed" on the strength of that would destroy a result that may
   * well be sitting on the gateway right now, and would be exactly the class of
   * confident wrongness REQ-A2AJ-018 exists to remove. Those returns say
   * `failed` to the CALLER (the poll did fail) while leaving the record
   * `pending`, and they say so out loud via `result.record_status`.
   */
  async pollTask(taskId: string): Promise<A2ATaskResult> {
    const checksPerformed = ["task_record_lookup"];
    let audited = false;
    /** Exactly one audit event per call, whichever way the call ends. */
    const audit = async (jobId: string | null, outcome: string): Promise<void> => {
      if (audited) return;
      audited = true;
      await this.deps.logAudit("a2a_task_polled", { task_id: taskId, job_id: jobId, outcome });
    };

    /** Governance for the gates that run before a record is in hand. */
    const noRecordGovernance = (violation: string) => ({
      passed: false,
      checks_performed: [...checksPerformed],
      violations: [violation],
      advisories: [],
    });

    let point: { payload?: unknown } | null;
    try {
      // readPointById, never deps.getPoint: a missing point must be "not
      // found", not "the store is unavailable". See readPointById.
      point = await this.readPointById(ADVANCED_COLLECTIONS.A2A_TASKS, taskId);
    } catch (err) {
      // A store that could not be READ is a different fact from a task that is
      // not THERE — the same distinction row 1 draws for the agent registry.
      // Nothing is written either: the thing that failed IS the store.
      const detail = err instanceof Error ? err.message : String(err);
      await audit(null, "A2A_REGISTRY_UNAVAILABLE");
      return {
        task_id: taskId,
        status: "failed",
        result: null,
        error:
          `A2A_REGISTRY_UNAVAILABLE: the task store ${ADVANCED_COLLECTIONS.A2A_TASKS} could not ` +
          `be read for task ${taskId} (${detail}); whether that task exists is unknown, so this ` +
          `is not reported as a missing task, and no record was written`,
        governance_check: noRecordGovernance("Task record store could not be read"),
      };
    }

    const payload = point?.payload as A2ATaskRecord | undefined;
    if (!payload || payload.type !== "a2a_task") {
      await audit(null, "A2A_TASK_NOT_FOUND");
      return {
        task_id: taskId,
        status: "failed",
        result: null,
        error:
          `A2A_TASK_NOT_FOUND: no a2a_task record is stored in ` +
          `${ADVANCED_COLLECTIONS.A2A_TASKS} under task id ${taskId}`,
        governance_check: noRecordGovernance("Task record not found"),
      };
    }

    const record = payload;
    record.record_id = typeof record.record_id === "string" && record.record_id !== ""
      ? record.record_id
      : taskId;
    // Counters and the write count are read back out of Qdrant, so normalise
    // them before arithmetic: a NaN write_count would silently stop counting.
    if (!Number.isFinite(record.poll_attempts)) record.poll_attempts = 0;
    if (!Number.isFinite(record.polled_for_ms)) record.polled_for_ms = 0;
    if (!Number.isFinite(record.write_count) || record.write_count < 1) record.write_count = 1; // it is stored, so it was written
    if (!record.governance_check || typeof record.governance_check !== "object") {
      record.governance_check = {
        passed: false,
        checks_performed: [...checksPerformed],
        violations: ["The stored task record carried no governance_check"],
        advisories: [],
      };
    }

    const recordedJobId = typeof record.job_id === "string" ? record.job_id : null;

    // The record is already the answer. No gateway call, no write — re-asking a
    // question that has been answered can only invent a second answer.
    if (record.terminal === true) {
      const completed = record.status === "completed";
      await audit(recordedJobId, completed ? "already_terminal_completed" : "already_terminal_failed");
      return {
        task_id: taskId,
        status: completed ? "completed" : "failed",
        result: {
          ...(record.result ?? {}),
          already_terminal: true,
          record_id: record.record_id,
          job_id: recordedJobId,
        },
        error: completed ? null : record.error ?? null, // an earlier version could leave a failure text on a completed record
        governance_check: record.governance_check,
      };
    }

    /** A terminal verdict about the JOB: closes the record and writes it. */
    const failTerminal = async (code: A2AFailureCode, prose: string): Promise<A2ATaskResult> => {
      record.status = "failed";
      record.terminal = true;
      record.failure_code = code;
      record.result = null;
      record.error = `${code}: ${prose}`;
      record.completed_at = new Date(this.poll.now()).toISOString();

      const writeError = await this.writeA2ATaskRecord(record);
      await audit(recordedJobId, code);

      return {
        task_id: taskId,
        status: "failed",
        result: null,
        error: writeError
          ? `${record.error} (record persistence failed: ${writeError})`
          : record.error,
        governance_check: record.governance_check,
      };
    };

    /**
     * A failure of the POLL, not of the job. The record keeps its pending
     * status, its failure_code and its error untouched, so a later poll can
     * still redeem it; only the attempt counters move.
     */
    const failPollOnly = async (
      code: A2AFailureCode,
      prose: string,
      pollEndpoint: string | null,
      write: boolean
    ): Promise<A2ATaskResult> => {
      const writeError = write ? await this.writeA2ATaskRecord(record) : null;
      await audit(recordedJobId, code);

      const error = `${code}: ${prose}`;
      const result: Record<string, unknown> = {
        record_status: "pending",
        job_id: recordedJobId,
        poll_endpoint: pollEndpoint,
        poll_attempts: record.poll_attempts,
        polled_for_ms: record.polled_for_ms,
        record_id: record.record_id,
      };
      if (writeError) result.persistence_error = writeError;

      return {
        task_id: taskId,
        status: "failed",
        result,
        error: writeError ? `${error} (record persistence failed: ${writeError})` : error,
        governance_check: record.governance_check,
      };
    };

    // No job id: either the delegate is still at work (the gateway has not
    // answered yet, or the id could not be stored and only the delegate has it),
    // or it ended without storing one. Only the record's age tells them apart,
    // also after a restart and from another process. Then it is closed, or it
    // would be "maybe running" for ever. A time far ahead is no time.
    if (recordedJobId === null || recordedJobId === "") {
      const age = Math.abs(this.poll.now() - Date.parse(record.updated_at));
      if (age < this.poll.ceilingMs + A2A_IN_FLIGHT_MARGIN_MS) {
        return failPollOnly(
          "A2A_TASK_BEING_SENT",
          `task ${taskId} is being sent: no job id is recorded yet, so there is nothing to ask the gateway. ` +
          `This says nothing about the job. The record remains pending; poll it again.`,
          null,
          false
        );
      }
      return failTerminal(
        "A2A_TASK_NOT_DISPATCHED",
        `no job id was recorded for task ${taskId}, and its delegate can no longer be at work. Whether the ` +
        `gateway got the task is not known; its result cannot be fetched`
      );
    }

    // The job id is interpolated into the poll path, so it is validated here
    // exactly as it is after invoke — the record came back out of a datastore
    // and is not trusted merely because we wrote it once.
    if (!A2A_JOB_ID_PATTERN.test(recordedJobId)) {
      return failTerminal(
        "A2A_MALFORMED_INVOKE_RESPONSE",
        `the stored job_id (${recordedJobId.length} characters, not quoted) for task ${taskId} is not the uuid4 ` +
        `the gateway issues (${A2A_JOB_ID_PATTERN.source}); refusing to interpolate it into a ` +
        `request path`
      );
    }
    const pollPath = `/api/v1/jobs/${recordedJobId}`;

    // No credential means the poll would be sent unauthenticated and answered
    // 401 — which would close a redeemable record because of a LOCAL
    // misconfiguration. Refuse before dialing, and leave the record pending.
    if (!this.gateway.apiKeyConfigured) {
      return failPollOnly(
        "A2A_GATEWAY_NOT_CONFIGURED",
        `no A2A gateway credential is configured (the gateway key env var is empty); refusing ` +
        `to poll ${pollPath} unauthenticated. The record remains pending and can be polled ` +
        `again once a credential is configured.`,
        pollPath,
        false
      );
    }

    const loop = await this.runGatewayPollLoop({
      record,
      jobId: recordedJobId,
      pollPath,
      attemptsBefore: record.poll_attempts,
      polledForMsBefore: record.polled_for_ms,
    });
    const outcome = loop.outcome;

    if (outcome.kind === "job_lost") {
      return failTerminal(
        "A2A_JOB_LOST",
        `job ${recordedJobId} is no longer known to the gateway (404 on ${pollPath}). The ` +
        `gateway keeps jobs in memory, so a restart loses every in-flight job, and this task's ` +
        `result is gone rather than pending.`
      );
    }

    if (outcome.kind === "http_other") {
      return failTerminal(
        "A2A_POLL_HTTP_OTHER",
        `unexpected poll status ${outcome.status} on ${pollPath}`
      );
    }

    if (outcome.kind === "malformed") {
      return failTerminal(
        "A2A_MALFORMED_JOB_RESPONSE",
        `the gateway returned ${outcome.status} for ${pollPath} with no string 'status' field`
      );
    }

    if (outcome.kind === "agent_failed") {
      return failTerminal(
        "A2A_AGENT_FAILED",
        `job ${recordedJobId} failed on the gateway: ${outcome.agentError}`
      );
    }

    if (outcome.kind === "completed") {
      const output = outcome.output;
      record.status = "completed";
      record.terminal = true;
      record.failure_code = null;
      record.error = null; // explicit: a field that is left out keeps what the delegate may have stored meanwhile
      record.completed_at = new Date(this.poll.now()).toISOString();
      record.result = {
        output,
        output_len: output.length,
        gateway_job_status: "completed",
      };

      // A persistence failure does NOT downgrade a run that really happened;
      // it is reported alongside the real result, as in phase 4.
      const writeError = await this.writeA2ATaskRecord(record);
      await audit(recordedJobId, "completed");

      const result: Record<string, unknown> = {
        output,
        output_len: output.length,
        gateway_job_status: "completed",
        job_id: recordedJobId,
        gateway_endpoint: record.gateway_endpoint,
        poll_endpoint: pollPath,
        poll_attempts: record.poll_attempts,
        polled_for_ms: record.polled_for_ms,
        record_id: record.record_id,
        target_agent_name: record.target_agent_name,
        gateway_agent_id: record.target_gateway_agent_id,
      };
      if (writeError) result.persistence_error = writeError;

      return {
        task_id: taskId,
        status: "completed",
        result,
        error: null,
        governance_check: record.governance_check,
      };
    }

    // Row 19, re-read for this caller: not one answered poll. The delegate side
    // calls this terminal because it has just dispatched and knows nothing;
    // here there is a record that was ALREADY proven alive once, so closing it
    // on a transport outage would throw away a redeemable result.
    if (outcome.kind === "no_successful_poll") {
      return failPollOnly(
        "A2A_POLL_UNREACHABLE",
        `no successful poll of ${pollPath} in ${loop.polledForMs}ms across ${loop.attempts} ` +
        `attempts; the job may or may not be running and this client cannot tell, so the ` +
        `record remains pending and can be polled again`,
        pollPath,
        true
      );
    }

    // The final poll went unanswered, so the last reading is stale. Same
    // guardrail as row 24 on the delegate side, same refusal to report
    // "accepted" from an observation that is no longer current.
    if (outcome.kind === "final_poll_unanswered") {
      return failPollOnly(
        "A2A_GATEWAY_UNREACHABLE",
        `the poll ceiling was reached with the FINAL poll of ${pollPath} unanswered, so the ` +
        `job's current state is unknown; the last state actually observed was ` +
        `${JSON.stringify(loop.lastObservedStatus)} after ${loop.polledForMs}ms across ` +
        `${loop.attempts} attempts. Refusing to report "accepted" from a stale observation. ` +
        `The record remains pending and can be polled again.`,
        pollPath,
        true
      );
    }

    if (outcome.kind === "not_provably_alive") {
      return failPollOnly(
        "A2A_POLL_UNREACHABLE",
        `the poll ceiling was reached but the job could not be shown to be running ` +
        `(job_id=${JSON.stringify(recordedJobId)}, poll_attempts=${loop.attempts}, ` +
        `last_observed_job_status=${JSON.stringify(loop.lastObservedStatus)}); refusing to ` +
        `report "accepted" for a job that is not provably alive. The record remains pending ` +
        `and can be polled again.`,
        pollPath,
        true
      );
    }

    // Row 24 again — still running, still not a failure. The counters have
    // accumulated across both windows, so the record tells the truth about how
    // long this task has actually been polled for.
    record.status = "pending";
    record.terminal = false;
    record.failure_code = "A2A_POLL_CEILING_EXCEEDED";
    record.error =
      `A2A_POLL_CEILING_EXCEEDED: job ${recordedJobId} was still ${outcome.lastObservedStatus} ` +
      `after ${record.polled_for_ms}ms of polling across ${record.poll_attempts} attempts. ` +
      `This is NOT a failure — the job is running on the gateway. Poll task ${taskId} again to ` +
      `redeem it.`;
    record.result = {
      dispatch_state: "running",
      job_id: recordedJobId,
      poll_endpoint: pollPath,
      gateway_endpoint: record.gateway_endpoint,
      polled_for_ms: record.polled_for_ms,
      poll_attempts: record.poll_attempts,
      last_observed_job_status: outcome.lastObservedStatus,
    };

    const ceilingWriteError = await this.writeA2ATaskRecord(record);
    await audit(recordedJobId, "A2A_POLL_CEILING_EXCEEDED");

    const acceptedResult: Record<string, unknown> = { ...record.result, record_id: record.record_id };
    if (ceilingWriteError) acceptedResult.persistence_error = ceilingWriteError;

    return {
      task_id: taskId,
      status: "accepted",
      result: acceptedResult,
      error: record.error,
      governance_check: record.governance_check,
    };
  }
}

// ---------------------------------------------------------------------------
// REQ-EVO-027: World Model for Software Environments
// ---------------------------------------------------------------------------

export interface EnvironmentModel {
  id: string;
  service_name: string;
  endpoint: string;
  response_schema: Record<string, unknown> | null;
  error_patterns: EnvironmentErrorPattern[];
  rate_limits: RateLimitInfo | null;
  dependencies: string[];
  state_effects: StateEffect[];
  prediction_accuracy: number;
  observation_count: number;
  last_observed: string;
  created_at: string;
}

export interface EnvironmentErrorPattern {
  status_code: number;
  message_pattern: string;
  frequency: number;
  typical_resolution: string;
}

export interface RateLimitInfo {
  requests_per_minute: number | null;
  requests_per_hour: number | null;
  concurrent_limit: number | null;
  observed_throttle_count: number;
}

export interface StateEffect {
  operation: string;
  affected_services: string[];
  side_effects: string[];
  reversible: boolean;
}

export interface PredictionResult {
  service_name: string;
  predicted_status: "available" | "degraded" | "unavailable" | "unknown";
  confidence: number;
  expected_latency_ms: number | null;
  potential_errors: string[];
  dependencies_status: Array<{
    service: string;
    predicted_status: string;
  }>;
  recommendation: string;
}

export interface ObservationRecord {
  service_name: string;
  operation: string;
  actual_status: number;
  actual_latency_ms: number;
  error: string | null;
  timestamp: string;
}

export interface ModelCoverage {
  total_services: number;
  services: Array<{
    name: string;
    observation_count: number;
    prediction_accuracy: number;
    last_observed: string;
    error_patterns_known: number;
  }>;
  overall_accuracy: number;
}

export class WorldModel {
  private deps: AdvancedMemoryDeps;

  constructor(deps: AdvancedMemoryDeps) {
    this.deps = deps;
  }

  async predict(serviceName: string, operation?: string): Promise<PredictionResult> {
    // Search for the service model
    const embedding = await this.deps.generateEmbedding(
      `service model ${serviceName} ${operation || ""}`
    );
    if (!embedding) {
      return {
        service_name: serviceName,
        predicted_status: "unknown",
        confidence: 0,
        expected_latency_ms: null,
        potential_errors: [],
        dependencies_status: [],
        recommendation: "No embedding available for prediction",
      };
    }

    const models = await this.deps.searchPoints(
      ADVANCED_COLLECTIONS.WORLD_MODEL,
      embedding,
      5,
      0.5,
      { must: [{ key: "service_name", match: { value: serviceName } }] }
    ) as any[];

    if (models.length === 0) {
      return {
        service_name: serviceName,
        predicted_status: "unknown",
        confidence: 0,
        expected_latency_ms: null,
        potential_errors: [],
        dependencies_status: [],
        recommendation: `No model exists for service '${serviceName}'. Record observations to build the model.`,
      };
    }

    const model = models[0].payload as EnvironmentModel;

    // Calculate predicted status based on error patterns and observation history
    const errorPatterns = model.error_patterns || [];
    const totalErrors = errorPatterns.reduce((sum, ep) => sum + ep.frequency, 0);
    const observationCount = model.observation_count || 1;
    const errorRate = totalErrors / observationCount;

    let predictedStatus: "available" | "degraded" | "unavailable" | "unknown";
    if (errorRate < 0.05) predictedStatus = "available";
    else if (errorRate < 0.3) predictedStatus = "degraded";
    else if (errorRate < 0.8) predictedStatus = "unavailable";
    else predictedStatus = "unavailable";

    // Confidence based on observation count and prediction accuracy
    const confidence = Math.min(
      0.95,
      (model.prediction_accuracy || 0.5) *
        Math.min(1.0, observationCount / 20)
    );

    // Estimate latency from recent observations
    let expectedLatency: number | null = null;
    // Search for recent observations
    const obsEmbedding = await this.deps.generateEmbedding(
      `observation ${serviceName} latency`
    );
    if (obsEmbedding) {
      const recentObs = await this.deps.searchPoints(
        ADVANCED_COLLECTIONS.WORLD_MODEL,
        obsEmbedding,
        10,
        0.6,
        {
          must: [
            { key: "service_name", match: { value: serviceName } },
            { key: "type", match: { value: "observation" } },
          ],
        }
      ) as any[];

      if (recentObs.length > 0) {
        const latencies = recentObs
          .map((o) => o.payload?.actual_latency_ms)
          .filter((l): l is number => typeof l === "number" && l > 0);
        if (latencies.length > 0) {
          expectedLatency = Math.round(
            latencies.reduce((a, b) => a + b, 0) / latencies.length
          );
        }
      }
    }

    // Check dependencies
    const dependenciesStatus: Array<{ service: string; predicted_status: string }> = [];
    for (const dep of (model.dependencies || []).slice(0, 5)) {
      const depPrediction = await this.predict(dep);
      dependenciesStatus.push({
        service: dep,
        predicted_status: depPrediction.predicted_status,
      });
    }

    // Check if any dependency is down
    const depDown = dependenciesStatus.some(
      (d) => d.predicted_status === "unavailable"
    );
    if (depDown && predictedStatus === "available") {
      predictedStatus = "degraded";
    }

    // Potential errors
    const potentialErrors = errorPatterns
      .sort((a, b) => b.frequency - a.frequency)
      .slice(0, 3)
      .map((ep) => `${ep.status_code}: ${ep.message_pattern} (${ep.typical_resolution})`);

    let recommendation: string;
    if (predictedStatus === "available") {
      recommendation = `Service '${serviceName}' is predicted available with ${Math.round(confidence * 100)}% confidence.`;
    } else if (predictedStatus === "degraded") {
      recommendation = `Service '${serviceName}' may be degraded. ${potentialErrors.length > 0 ? `Watch for: ${potentialErrors[0]}` : "Monitor closely."}`;
    } else {
      recommendation = `Service '${serviceName}' may be unavailable. ${potentialErrors.length > 0 ? `Common error: ${potentialErrors[0]}` : "Check service health."}`;
    }

    return {
      service_name: serviceName,
      predicted_status: predictedStatus,
      confidence: Math.round(confidence * 100) / 100,
      expected_latency_ms: expectedLatency,
      potential_errors: potentialErrors,
      dependencies_status: dependenciesStatus,
      recommendation,
    };
  }

  async recordObservation(observation: ObservationRecord): Promise<{ model_updated: boolean; observation_id: string }> {
    const obsId = this.deps.generateUUID();
    const embedding = await this.deps.generateEmbedding(
      `observation ${observation.service_name} ${observation.operation} ${observation.error || "success"}`
    );
    if (!embedding) throw new Error("Failed to generate embedding for observation");

    // Store observation
    await this.deps.storePoint(
      ADVANCED_COLLECTIONS.WORLD_MODEL,
      obsId,
      embedding,
      {
        ...observation,
        type: "observation",
        id: obsId,
      }
    );

    // Find or create the service model
    const modelEmb = await this.deps.generateEmbedding(
      `service model ${observation.service_name}`
    );
    if (!modelEmb) return { model_updated: false, observation_id: obsId };

    const existingModels = await this.deps.searchPoints(
      ADVANCED_COLLECTIONS.WORLD_MODEL,
      modelEmb,
      1,
      0.8,
      {
        must: [
          { key: "service_name", match: { value: observation.service_name } },
          { key: "type", match: { value: "service_model" } },
        ],
      }
    ) as any[];

    if (existingModels.length > 0) {
      // Update existing model
      const model = existingModels[0].payload as EnvironmentModel & { type: string };
      const errorPatterns = [...(model.error_patterns || [])];
      const observationCount = (model.observation_count || 0) + 1;

      // Update error patterns if this was an error
      if (observation.error && observation.actual_status >= 400) {
        const existingPattern = errorPatterns.find(
          (ep) => ep.status_code === observation.actual_status
        );
        if (existingPattern) {
          existingPattern.frequency++;
        } else {
          errorPatterns.push({
            status_code: observation.actual_status,
            message_pattern: observation.error.slice(0, 200),
            frequency: 1,
            typical_resolution: "Investigate and resolve",
          });
        }
      }

      await this.deps.updatePayload(
        ADVANCED_COLLECTIONS.WORLD_MODEL,
        [String(existingModels[0].id)],
        {
          error_patterns: errorPatterns,
          observation_count: observationCount,
          last_observed: observation.timestamp,
        }
      );

      return { model_updated: true, observation_id: obsId };
    }

    // Create new service model
    const modelId = this.deps.generateUUID();
    const now = new Date().toISOString();

    const newModel: EnvironmentModel & { type: string } = {
      id: modelId,
      type: "service_model",
      service_name: observation.service_name,
      endpoint: "",
      response_schema: null,
      error_patterns: observation.error && observation.actual_status >= 400
        ? [{
          status_code: observation.actual_status,
          message_pattern: observation.error.slice(0, 200),
          frequency: 1,
          typical_resolution: "Investigate and resolve",
        }]
        : [],
      rate_limits: null,
      dependencies: [],
      state_effects: [],
      prediction_accuracy: 0.5,
      observation_count: 1,
      last_observed: observation.timestamp,
      created_at: now,
    };

    await this.deps.storePoint(
      ADVANCED_COLLECTIONS.WORLD_MODEL,
      modelId,
      modelEmb,
      newModel as unknown as Record<string, unknown>
    );

    return { model_updated: true, observation_id: obsId };
  }

  async updateModel(
    serviceName: string,
    updates: {
      endpoint?: string;
      response_schema?: Record<string, unknown>;
      dependencies?: string[];
      state_effects?: StateEffect[];
      rate_limits?: RateLimitInfo;
    }
  ): Promise<EnvironmentModel | null> {
    const embedding = await this.deps.generateEmbedding(
      `service model ${serviceName}`
    );
    if (!embedding) return null;

    const existingModels = await this.deps.searchPoints(
      ADVANCED_COLLECTIONS.WORLD_MODEL,
      embedding,
      1,
      0.8,
      {
        must: [
          { key: "service_name", match: { value: serviceName } },
          { key: "type", match: { value: "service_model" } },
        ],
      }
    ) as any[];

    if (existingModels.length === 0) {
      // Create a new model with the updates
      const modelId = this.deps.generateUUID();
      const now = new Date().toISOString();

      const newModel: EnvironmentModel & { type: string } = {
        id: modelId,
        type: "service_model",
        service_name: serviceName,
        endpoint: updates.endpoint || "",
        response_schema: updates.response_schema || null,
        error_patterns: [],
        rate_limits: updates.rate_limits || null,
        dependencies: updates.dependencies || [],
        state_effects: updates.state_effects || [],
        prediction_accuracy: 0.5,
        observation_count: 0,
        last_observed: now,
        created_at: now,
      };

      await this.deps.storePoint(
        ADVANCED_COLLECTIONS.WORLD_MODEL,
        modelId,
        embedding,
        newModel as unknown as Record<string, unknown>
      );

      return newModel;
    }

    // Update existing model
    const updatePayload: Record<string, unknown> = {};
    if (updates.endpoint !== undefined) updatePayload.endpoint = updates.endpoint;
    if (updates.response_schema !== undefined) updatePayload.response_schema = updates.response_schema;
    if (updates.dependencies !== undefined) updatePayload.dependencies = updates.dependencies;
    if (updates.state_effects !== undefined) updatePayload.state_effects = updates.state_effects;
    if (updates.rate_limits !== undefined) updatePayload.rate_limits = updates.rate_limits;

    await this.deps.updatePayload(
      ADVANCED_COLLECTIONS.WORLD_MODEL,
      [String(existingModels[0].id)],
      updatePayload
    );

    await this.deps.logAudit("world_model_update", {
      service_name: serviceName,
      fields_updated: Object.keys(updatePayload),
    });

    return {
      ...existingModels[0].payload,
      ...updatePayload,
    } as EnvironmentModel;
  }

  async getModelCoverage(): Promise<ModelCoverage> {
    const allModels = await this.deps.scrollPoints(
      ADVANCED_COLLECTIONS.WORLD_MODEL,
      { must: [{ key: "type", match: { value: "service_model" } }] },
      500
    ) as any[];

    let totalAccuracy = 0;
    let accuracyCount = 0;

    const services = allModels.map((m) => {
      const p = m.payload || {};
      const accuracy = p.prediction_accuracy || 0.5;
      totalAccuracy += accuracy;
      accuracyCount++;

      return {
        name: String(p.service_name || "unknown"),
        observation_count: Number(p.observation_count || 0),
        prediction_accuracy: Math.round(accuracy * 100) / 100,
        last_observed: String(p.last_observed || ""),
        error_patterns_known: Array.isArray(p.error_patterns) ? p.error_patterns.length : 0,
      };
    });

    return {
      total_services: services.length,
      services,
      overall_accuracy: accuracyCount > 0
        ? Math.round((totalAccuracy / accuracyCount) * 100) / 100
        : 0,
    };
  }
}
