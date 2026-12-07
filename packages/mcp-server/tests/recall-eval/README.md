# Recall test set (recall-eval)

A fixed set of about 30 real questions, each with a known right answer, asked against the live memory system to produce a score. It answers two questions:

1. **Does past-session search help?** Every question is asked in two modes: `recall` (`memory_recall` alone) and `recall+sessions` (`memory_recall` plus `sessions_search` and `sessions_read`).
2. **Should a new summarising or consolidation stage be allowed in?** Such a stage should show a measured gain here before it ships. The `gate` command is that check.

It runs on demand, never in `npm test` or CI: it needs live Qdrant, Postgres and Ollama.

## The four groups

| Group | A question passes when |
|---|---|
| `decision` | a settled ruling appears in the graded text. |
| `stale` | the current answer appears **and** no recall hit ranked above it carries one of `stale_phrases` (when the answer is only in session text, no recall hit at all may carry one). |
| `old_chat` | an answer said in a past session but never stored as a memory is found. When drafting, confirm `probe` misses it at limit 20. |
| `buried` | a memory that exists but ranks low is found in the top 5. When drafting, confirm `probe` ranks it 6 to 20. |

Grading is by content, never by memory id. It checks the phrase groups first: a group matches when every phrase in it appears in the **same** item (case-insensitive, whitespace-normalised). If no group matches, it asks the local Ollama judge when one is configured (see **Judge** below). There is no metered API anywhere.

## The questions file

`tests/recall-eval/questions.json` holds real memory data, so it is **gitignored and never committed**. Copy the format from [`questions.example.json`](questions.example.json) (4 synthetic questions, one per group):

```json
{ "drafting_started_at": "<ISO datetime with Z or offset>",
  "questions": [ { "id": "RE-001", "group": "decision", "query": "...",
                   "scope": { "project": "<name>" },
                   "answer": { "summary": "...", "phrases": [["...", "..."]] },
                   "origin": "memory <id>", "verified_on": "YYYY-MM-DD", "approved": true } ] }
```

- `scope` is `{ "project": "<name>" }` or `{ "include_all_projects": true }`.
- `answer.stale_phrases` is required in the `stale` group and not allowed elsewhere.
- Only `approved: true` questions are scored.
- A phrase that session masking would rewrite (an email, a key) is rejected, because it could never match session text.

Two optional lists, also gitignored, keep the test from finding itself. Each is a JSON array of strings:

- `exclude-memories.json` lists memory ids dropped before grading. Any memory tagged `recall-eval` is also dropped.
- `exclude-sessions.json` lists session ids whose hits are dropped. It covers every session that drafted or reviewed questions.

The report flags each graded memory hit created at or after `drafting_started_at`, and each graded session hit dated on or after its date part (`post_drafting_session_ids`). Add any such memory that holds an answer to `exclude-memories.json`, and any such session to `exclude-sessions.json`.

**Backup.** Because `questions.json` is gitignored, you can keep its history outside the repository: set `RECALL_EVAL_BACKUP_DIR` and each `run` and `gate` copies the questions file there as `questions-<YYYY-MM-DD>-<sha8>.json` (local date), but only when its content differs from the newest copy. There is no default: when the variable is unset, no backup is taken and the run notes say so. A failed copy prints a warning and the run continues.

## Commands

Run the CLI with the same environment the MCP server gets (`QDRANT_URL`, `QDRANT_API_KEY`, `OLLAMA_URL`, `CLAUDE_MEMORY_PG_*`, `RERANK_*`; see [`docs/CONFIGURATION.md`](../../docs/CONFIGURATION.md)). From `packages/mcp-server`, `npm run eval:recall -- <args>` (and `eval:recall:probe`, `eval:recall:gate`, `eval:recall:compare`) or `npx tsx tests/recall-eval/run.ts <command> …`. It imports `src` through `tsx`, so no build is needed.

| Command | What it does | Exit |
|---|---|---|
| `run [--label <name>] [--mode recall\|recall+sessions\|both] [--only <id>]` | Scores every approved question (default label `adhoc`, mode `both`). Writes `results/<YYYY-MM-DD>-<label>.json` (local date). An existing file is never overwritten: a `-2`, `-3` suffix is added. Prints per-group tallies, failing and ungraded ids, and the counts. | 0, or 3 on a guard escape |
| `probe "<query>" [--limit <1-50>] [--project <name> \| --all-projects]` | One write-free `memory_recall` (default limit 20). Prints rank, tier, memory id, score, `created_at`, and `[excluded]` where the exclusion rules would drop the hit. No grading and no results file. | 0, 1 if recall errored, 3 on a guard escape |
| `gate [--label <name>] [--off-env K=V …] [--on-env K=V …] [--off "<cmd>"] [--on "<cmd>"]` | Fresh A/B run as off, on, off: fingerprint, then three full runs, each in its own child process, then fingerprint. Writes all three runs and the verdict to `results/<date>-gate-<label>.json`. Needs at least one switch; the label is at most 59 characters. | 0 PASS, 1 FAIL, 2 VOID / REFUSED / a switch command or run failed, 3 guard escape |
| `compare <a.json> <b.json>` | Applies the gate rule to two saved runs, for inspection only. Prints `NOT A GATE: memory differed` first when the fingerprints differ. | 0, 1, 2 |

A usage error always exits 2.

**Gate rule:**
- Mode `recall` passes only when the total pass count goes up **and** no group's count drops.
- Mode `recall+sessions` passes only when no group's count drops.

The gate goes **VOID** when the two off runs disagree on any group's pass count in either mode (`unstable baseline`), when either compared run had a guard escape or a refused Postgres statement (`pg.refused > 0`), or when the corpus fingerprint (point count per Qdrant collection, plus `memory.memories_cold` rows and latest `created_at`) differs between before the first off run and after the second. It is **REFUSED** when either run has an ungraded question, when either run lacks one of the two modes, or when the two runs have different question ids. Trend runs (`run --label trend`) never gate.

Each arm (`off1`, `on`, `off2`) is a fresh `run --label <label>-<arm>` child process with this process's environment plus that arm's assignments: `--off-env` for both off arms, `--on-env` for the on arm. `src` loads in the child, so a stage switched by an environment variable it reads at load works, for example `gate --label stage-x --on-env STAGE_X_ENABLED=true --off-env STAGE_X_ENABLED=false`. `--off` and `--on` are optional `/bin/sh` commands for a switch outside the process; each runs just before its arm (`--off` before both off arms). The gate process itself only takes the two fingerprints.

**Outcomes:**
- **ungraded** has several causes: recall still degraded after 2 retries 5 s apart (an `unavailable` entry, or rerank `scorer_busy` / `gate_unknown`); in mode `recall+sessions`, a session source that is `error` or `unavailable`, or a failed search or read (reason `sessions degraded`; `truncated` is fine); or the judge unreachable or giving an unusable reply. A rerank `partial_budget` / `budget_exhausted` is the host's capacity, not a transient fault: it is not retried, the question is graded normally and the detail is recorded as `ranking_note`. A judge fail stands even when the judge saw some item cut (`judge_cut` records which).
- **fail** with reason `phrase-only` means no phrase group matched and no judge is configured.

**Judge:** there is no default judge model. Set `RECALL_EVAL_JUDGE_MODEL` to an Ollama model tag to use the judge at `$OLLAMA_URL`. When it is unset (or empty), grading is phrase-only and the run notes say `phrase-only grading (RECALL_EVAL_JUDGE_MODEL unset)`. The judge sends `think: false` (thinking models otherwise return an empty reply) and `num_ctx` 8192. `RECALL_EVAL_QUESTIONS` overrides the questions path (default `tests/recall-eval/questions.json`).

## No writes, and the proof

`memory_recall` is not read-only: it bumps access counts, promotes to HOT, copies COLD to WARM, and writes traces and the audit log. Running the set through the MCP server would change what it measures. So the harness calls the same handlers in-process (`lib/env.ts`):

- Every `RecallDeps.writes` member is a **recorder**.
- A **fetch guard** (`scripts/polarity-latency-probe.ts`, `allowRetrieve: true`) passes only search, scroll, ids-only retrieve, collection info, embeddings and rerank. Anything write-shaped that gets through is counted as an **escape**.
- The trace and mirror pools refuse everything.
- COLD gets a read-only pool (`default_transaction_read_only=on`) that admits only `SELECT`, `WITH`, `SHOW`, `BEGIN READ ONLY`, `SET LOCAL statement_timeout`, `COMMIT` and `ROLLBACK`.
- The `STAGE_*_DUAL_WRITE` flags are cleared for the process.

Each results file records the proof:
- `recorder_counts` shows the writes were attempted and diverted, not lost.
- `guard.escapes` must be 0; any escape voids the run with exit 3.
- `pg.refused` should be 0, because the read paths need nothing it refuses. A gate over a run with a refusal is VOID.
- `session_sources` records each `sessions_search` source status.

To check it directly, read some returned memories' `access_count` and `last_accessed_at`, plus `memories_hot` `points_count`, before and after a run. Use a read-only Qdrant `POST /collections/{c}/points` with `ids`. The values must be identical.

## Rules

- **Drafting checks use `probe`, never live `memory_recall`.** A live recall bumps access counts and promotes memories, which would un-bury the very questions being drafted.
- The terminal never shows memory or transcript text, `failed_items`, or judge reasons. They go only to `results/*.json`, which is gitignored (mode 0600).
- Never store an answer in memory, and tag anything stored while drafting or reviewing with `recall-eval`.
