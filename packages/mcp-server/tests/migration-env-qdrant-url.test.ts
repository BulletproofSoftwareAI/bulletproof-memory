// The migration scripts (scripts/migrations/**) send QDRANT_API_KEY to QDRANT_URL, both
// read from the operator's env file. QDRANT_URL is checked before any request is made:
// an http(s) base URL with a host, no credentials, no query, no fragment.

import { describe, it, expect } from "vitest";

import { validateQdrantUrl } from "../scripts/migrations/stage-8/lib/env.js";

describe("migration env: QDRANT_URL is validated before the API key is sent to it", () => {
  it.each([
    "http://localhost:6333",
    "https://qdrant.example.com",
    "http://127.0.0.1:6334",
    "https://qdrant.example.com:443/prefix",
  ])("accepted unchanged: %s", (url) => {
    expect(validateQdrantUrl(url)).toBe(url);
  });

  it.each([
    ["not a URL", "localhost:6333/x y", /not a URL|must be http/],
    ["another scheme", "file:///etc/passwd", /must be http:\/\/ or https:\/\//],
    ["another scheme (ftp)", "ftp://qdrant.example.com", /must be http:\/\/ or https:\/\//],
    ["credentials in the URL", "http://user:pass@qdrant.example.com", /must not carry credentials/],
    ["a query", "http://qdrant.example.com/?redirect=elsewhere", /query or fragment/],
    ["an empty query", "http://qdrant.example.com/?", /query or fragment/],
    ["a fragment", "http://qdrant.example.com#x", /query or fragment/],
    ["empty", "", /not a URL/],
  ])("refused: %s", (_name, url, why) => {
    expect(() => validateQdrantUrl(url)).toThrow(why);
  });

  it("the refusal never echoes the configured value", () => {
    const url = "http://operator:s3cr3t-value@qdrant.example.com";
    let message = "";
    try {
      validateQdrantUrl(url);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("s3cr3t-value");
  });
});
