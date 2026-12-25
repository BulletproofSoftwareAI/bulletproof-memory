#!/bin/bash
# REQ-EVO-001 + REQ-EVO-002: Create payload indexes for causal graph and temporal reasoning
# Idempotent — Qdrant returns 200 if index already exists

set -euo pipefail

QDRANT_URL="${QDRANT_URL:-http://localhost:6333}"
QDRANT_API_KEY="${QDRANT_API_KEY:-}"

echo "Creating REQ-EVO indexes on Qdrant at ${QDRANT_URL}..."
# Qdrant's answers are never printed (a server that received the api-key can put it in
# its body): each request prints its HTTP status only.

# REQ-EVO-001: Causal edge type index on memory_links
echo "  memory_links.edge_type (keyword)..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' -X PUT "${QDRANT_URL}/collections/memory_links/index" \
  -H "api-key: ${QDRANT_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"field_name": "edge_type", "field_schema": "keyword"}'

# REQ-EVO-001: Auto-generated flag on memory_links
echo "  memory_links.auto_generated (bool)..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' -X PUT "${QDRANT_URL}/collections/memory_links/index" \
  -H "api-key: ${QDRANT_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"field_name": "auto_generated", "field_schema": "bool"}'

# REQ-EVO-002: Temporal class index on claude_memories
echo "  claude_memories.temporal_class (keyword)..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' -X PUT "${QDRANT_URL}/collections/claude_memories/index" \
  -H "api-key: ${QDRANT_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"field_name": "temporal_class", "field_schema": "keyword"}'

# REQ-EVO-002: Last verified date index
echo "  claude_memories.last_verified_date (keyword)..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' -X PUT "${QDRANT_URL}/collections/claude_memories/index" \
  -H "api-key: ${QDRANT_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"field_name": "last_verified_date", "field_schema": "keyword"}'

# REQ-EVO-002: Deadline date index
echo "  claude_memories.deadline_date (keyword)..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' -X PUT "${QDRANT_URL}/collections/claude_memories/index" \
  -H "api-key: ${QDRANT_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"field_name": "deadline_date", "field_schema": "keyword"}'

# Team memory: whose a record is. The dashboard asks every collection whether a record has an owner.
for collection in claude_memories short_term_memory working_memory memories_hot memories_warm memories_cold \
    episodes learnings benchmarks procedures trajectories memory_links memory_quarantine session_transcripts; do
  echo "  ${collection}.owner (keyword)..."
  curl -s -o /dev/null -w '    HTTP %{http_code}\n' -X PUT "${QDRANT_URL}/collections/${collection}/index" \
    -H "api-key: ${QDRANT_API_KEY}" \
    -H "Content-Type: application/json" \
    -d '{"field_name": "owner", "field_schema": "keyword"}'
done

echo "Done. All REQ-EVO indexes created."
