#!/bin/bash
# Initialize Qdrant collection for Claude memories

set -e

# Load environment variables if a .env is present alongside the stack.
[ -f "$(dirname "$0")/../.env" ] && source "$(dirname "$0")/../.env"

QDRANT_URL="${QDRANT_URL:-http://localhost:6333}"
QDRANT_API_KEY="${QDRANT_API_KEY:-}"

# Qdrant's answers are never printed: a server that received the api-key can put it in
# its body. Each request prints its HTTP status only (000: no answer); summaries print a
# value only where it is the number expected.
http_status() { curl -s -o /dev/null -w '%{http_code}' "$@" 2>/dev/null || true; }

echo "Waiting for Qdrant to be ready at $QDRANT_URL ..."
tries=0
until curl -s "$QDRANT_URL/collections" -H "api-key: $QDRANT_API_KEY" 2>/dev/null | grep -q "collections"; do
    tries=$((tries + 1))
    if [ "$tries" -ge 30 ]; then
        echo "ERROR: Qdrant not ready after 60s (last answer: HTTP $(http_status "$QDRANT_URL/collections" -H "api-key: $QDRANT_API_KEY")). Check QDRANT_URL and QDRANT_API_KEY." >&2
        exit 1
    fi
    echo "Qdrant not ready, waiting... ($tries/30)"
    sleep 2
done

echo "Qdrant is ready. Creating collection..."

# Create the claude_memories collection with API key
code=$(http_status -X PUT "$QDRANT_URL/collections/claude_memories" \
  -H "Content-Type: application/json" \
  -H "api-key: $QDRANT_API_KEY" \
  -d '{
    "vectors": {
      "size": 768,
      "distance": "Cosine"
    }
  }')
echo "  PUT collection claude_memories: HTTP $code"

echo ""
echo "Collection created successfully!"

# Verify collection: the vector size and point count, each shown only when a number.
echo "Verifying collection..."
curl -s "$QDRANT_URL/collections/claude_memories" \
  -H "api-key: $QDRANT_API_KEY" 2>/dev/null \
  | jq -r 'def num(x): if (x|type) == "number" then x else "unknown" end;
           "  vector size: \(num(.result.config.params.vectors.size)), points: \(num(.result.points_count))"' 2>/dev/null \
  || echo "  (the answer could not be read)"

echo ""
echo "Qdrant initialization complete!"
