// Pins the key -> Qdrant point-id derivation used for scratch-pad (`scratch_<key>`) and
// memory-link (`link_<source>_<target>`) points.
//
// The digest IS the point id of every existing scratch/link point, so changing the
// algorithm silently re-keys stored data (duplicates on re-create, orphaned deletes).
// This is md5 by design (a non-cryptographic id derivation; see the comment on
// keyToUUID in src/index.ts). If this test fails, you are changing stored ids: that is a
// data migration with a re-key plan, not a refactor.
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { keyToUUID } from "../src/index.js";

describe("keyToUUID point-id derivation (data-compatibility pin)", () => {
  it("returns the md5-derived ids production data is stored under", () => {
    expect(keyToUUID("scratch_build-plan")).toBe("8f1eeb50-877b-4ee7-8765-60789870fa59");
    expect(keyToUUID("link_a_b")).toBe("1c785e87-e279-48df-8130-ebd79fd98430");
  });

  it("is the md5 digest laid out as a version-4 / variant-1 UUID", () => {
    const key = "scratch_any-key";
    const h = createHash("md5").update(key).digest("hex");
    const id = keyToUUID(key);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id.replace(/-/g, "").slice(0, 12)).toBe(h.slice(0, 12));
    expect(id.slice(-12)).toBe(h.slice(20, 32));
  });

  it("is not the sha256 derivation the 1.0.0 source briefly used", () => {
    const key = "link_a_b";
    const sha = createHash("sha256").update(key).digest("hex").slice(0, 32);
    expect(keyToUUID(key).replace(/-/g, "").slice(0, 12)).not.toBe(sha.slice(0, 12));
  });
});
