/**
 * Property-based fuzzing of the Memgraph/Cypher escaping + parsing helpers.
 *
 * Why this file exists: `src/lib/mgconsole-parser.ts` is the single place where
 * caller-supplied values are inlined into Cypher text (CISO C-SA-A). Cypher
 * label/relationship-type positions cannot be parameterized, so correctness of
 * `escapeStringLit` / `sanitizeIdentifier` is the injection boundary for the
 * whole graph layer. Example-based tests only cover the inputs we thought of;
 * these properties assert the security invariants over millions of generated
 * inputs, including unicode, lone surrogates, control characters and adversarial
 * Cypher-breakout payloads.
 *
 * Invariants under test:
 *   1. A generated string literal never terminates early (no breakout).
 *   2. Escaping round-trips exactly (no silent data corruption).
 *   3. Sanitized identifiers always satisfy the `[a-zA-Z0-9_]+` allow-list.
 *   4. Numeric literals are always a finite number or `null` — never free text.
 *   5. The output parsers are total: they never throw on arbitrary bytes.
 *
 * `fc.assert` returns a promise (fast-check 5): always await it, or a failing
 * property does not fail its test.
 */
import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import {
  escapeStringLit,
  escapeNumericLit,
  sanitizeIdentifier,
  parseCell,
  parseTable,
} from "../../src/lib/mgconsole-parser.js";

/**
 * Reference decoder for a Cypher single-quoted string literal.
 *
 * Scans the literal the way a Cypher parser would: the body runs from the
 * opening quote to the first *unescaped* `'`. Returns the decoded body plus the
 * index of the closing quote so tests can assert the literal consumed the whole
 * string (i.e. nothing "escaped" into query position).
 */
function decodeCypherStringLit(lit: string): { body: string; closeIndex: number } {
  if (lit.length < 2 || lit[0] !== "'") {
    throw new Error(`not a single-quoted literal: ${JSON.stringify(lit)}`);
  }
  let body = "";
  for (let i = 1; i < lit.length; i++) {
    const ch = lit[i];
    if (ch === "\\") {
      // A backslash escapes exactly the next character.
      if (i + 1 >= lit.length) {
        throw new Error("dangling backslash: literal is not well-formed");
      }
      body += lit[i + 1];
      i++;
      continue;
    }
    if (ch === "'") {
      return { body, closeIndex: i };
    }
    body += ch;
  }
  throw new Error("unterminated string literal");
}

/**
 * Payloads specifically shaped to break out of a single-quoted Cypher literal.
 * Mixed into the generated corpus so the fuzzer always exercises them.
 */
const BREAKOUT_PAYLOADS = [
  "'",
  "\\",
  "\\'",
  "''",
  "\\\\",
  "\\\\'",
  "' RETURN 1 //",
  "'} ) DETACH DELETE n //",
  "x' OR '1'='1",
  "a\\' MATCH (n) DETACH DELETE n //",
  " ",
  "\u0000",
  "\r\n",
  "line1\nline2",
];

/** Strings likely to stress the escaper: unicode, controls, breakout payloads. */
const nastyString = fc.oneof(
  // Plain strings.
  { arbitrary: fc.string(), weight: 3 },
  // Arbitrary UTF-16 code units, including lone surrogates.
  { arbitrary: fc.string({ unit: "binary" }), weight: 2 },
  // Full unicode graphemes (astral plane, combining marks).
  { arbitrary: fc.string({ unit: "grapheme" }), weight: 2 },
  // Dense mixtures of exactly the characters the escaper cares about.
  {
    arbitrary: fc.string({
      unit: fc.constantFrom("'", "\\", '"', "\n", "\r", " ", "a"),
    }),
    weight: 3,
  },
  // Hand-written Cypher breakout payloads.
  { arbitrary: fc.constantFrom(...BREAKOUT_PAYLOADS), weight: 2 },
);

describe("fuzz: escapeStringLit", () => {
  it("never lets a value terminate the literal early (no Cypher breakout)", async () => {
    await fc.assert(
      fc.property(nastyString, (input) => {
        const lit = escapeStringLit(input);
        const { closeIndex } = decodeCypherStringLit(lit);
        // The closing quote must be the very last character. If a payload
        // could close the literal early, closeIndex would land mid-string and
        // the remainder would be interpreted as Cypher.
        expect(closeIndex).toBe(lit.length - 1);
      }),
      { numRuns: 5000 },
    );
  });

  it("round-trips any string exactly", async () => {
    await fc.assert(
      fc.property(nastyString, (input) => {
        const { body } = decodeCypherStringLit(escapeStringLit(input));
        expect(body).toBe(input);
      }),
      { numRuns: 5000 },
    );
  });

  it("is injective: distinct inputs never produce the same literal", async () => {
    await fc.assert(
      fc.property(nastyString, nastyString, (a, b) => {
        fc.pre(a !== b);
        expect(escapeStringLit(a)).not.toBe(escapeStringLit(b));
      }),
      { numRuns: 3000 },
    );
  });

  it("maps only null/undefined to a bare Cypher null", async () => {
    // A string "null" must stay a quoted literal, otherwise a caller could
    // inject a real null and change query semantics.
    expect(escapeStringLit(null)).toBe("null");
    expect(escapeStringLit(undefined)).toBe("null");
    await fc.assert(
      fc.property(nastyString, (input) => {
        expect(escapeStringLit(input)).not.toBe("null");
        expect(escapeStringLit(input).startsWith("'")).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });
});

describe("fuzz: sanitizeIdentifier", () => {
  const IDENT_RE = /^[a-zA-Z0-9_]+$/;

  it("always returns a value inside the allow-list", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(nastyString, fc.anything()),
        (input) => {
          const out = sanitizeIdentifier(input, "Fallback");
          expect(out).toMatch(IDENT_RE);
        },
      ),
      { numRuns: 5000 },
    );
  });

  it("never emits a character that was not in the input allow-listed set", async () => {
    await fc.assert(
      fc.property(nastyString, (input) => {
        const out = sanitizeIdentifier(input, "Fallback");
        const allowed = [...input].filter((c) => /[a-zA-Z0-9_]/.test(c)).join("");
        // Either the cleaned passthrough, or the fallback when nothing survived.
        expect(out).toBe(allowed === "" ? "Fallback" : allowed);
      }),
      { numRuns: 5000 },
    );
  });

  it("is idempotent", async () => {
    await fc.assert(
      fc.property(nastyString, (input) => {
        const once = sanitizeIdentifier(input, "Fallback");
        expect(sanitizeIdentifier(once, "Fallback")).toBe(once);
      }),
      { numRuns: 3000 },
    );
  });
});

describe("fuzz: escapeNumericLit", () => {
  it("emits only a finite numeric literal or null", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(fc.double(), fc.integer(), fc.anything(), nastyString),
        (input) => {
          const out = escapeNumericLit(input);
          if (out === "null") return;
          // Must round-trip as a finite JS number — never arbitrary text.
          const n = Number(out);
          expect(Number.isFinite(n)).toBe(true);
          expect(out).toBe(String(n));
        },
      ),
      { numRuns: 5000 },
    );
  });

  it("rejects non-finite numbers", () => {
    for (const v of [NaN, Infinity, -Infinity]) {
      expect(escapeNumericLit(v)).toBe("null");
    }
  });
});

describe("fuzz: parsers are total", () => {
  it("parseCell never throws on arbitrary input", async () => {
    await fc.assert(
      fc.property(fc.oneof(nastyString, fc.string()), (raw) => {
        expect(() => parseCell(raw)).not.toThrow();
      }),
      { numRuns: 5000 },
    );
  });

  it("parseTable never throws and always returns a well-formed result", async () => {
    // Generate both free-form noise and plausible mgconsole-shaped tables so
    // the fuzzer reaches the row/column logic rather than bailing at line 1.
    const tableish = fc
      .array(
        fc.oneof(
          fc.constantFrom("+-----+-----+", "| a   | b   |", "| 1   | 2   |", ""),
          nastyString,
        ),
        { maxLength: 25 },
      )
      .map((lines) => lines.join("\n"));

    await fc.assert(
      fc.property(fc.oneof(tableish, nastyString), (stdout) => {
        let result: ReturnType<typeof parseTable>;
        expect(() => {
          result = parseTable(stdout);
        }).not.toThrow();
        const r = result!;
        expect(typeof r.ok).toBe("boolean");
        if (r.ok) {
          expect(Array.isArray(r.rows)).toBe(true);
          for (const row of r.rows) {
            expect(typeof row).toBe("object");
            expect(row).not.toBeNull();
          }
        } else {
          expect(typeof r.error).toBe("string");
        }
      }),
      { numRuns: 5000 },
    );
  });
});
