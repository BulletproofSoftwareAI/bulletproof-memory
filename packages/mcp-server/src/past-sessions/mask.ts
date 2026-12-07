// src/past-sessions/mask.ts — output masker for past-session search (spec §3 G3).
//
// SOURCE: scripts/lifecycle/redact.py v1.1.0 (REDACTION_VERSION "1.1.0").
// This is a port of that module's patterns, in that module's order, limited to
// the categories the spec names: EMAIL, PHONE, APIKEY, SECRET, JWT, PEMKEY,
// CONNSTR, BEARER, CARD. redact.py's ADDRESS and HOMEPATH patterns are not
// part of the spec's category list and are not ported.
//
// Differences from redact.py, all deliberate:
//   - Each match becomes a bare `[CATEGORY]` tag. redact.py's salted digest
//     (`[REDACTED:EMAIL:a3f1]`) exists for co-reference in stored text; masked
//     text here is never stored, so the digest is dropped.
//   - Python inline `(?i)` becomes the JS `iu` flags. The `u` is required:
//     Python folds case over Unicode, so `TOKEN=` spelt with the Kelvin sign
//     (U+212A) or `paſſword=` with long s (U+017F) is a key name there, and
//     JS `i` without `u` misses both. Residual gap: Python also folds İ
//     (U+0130) and ı (U+0131) to `i`; JS `iu` does not, so a key name spelt
//     with either is still masked by redact.py and missed here.
//   - Outside case-insensitive matching, JS `\d`, `\w` and `\b` are
//     ASCII-only; Python 3 `str` patterns are Unicode-aware. Results differ
//     only next to non-ASCII letters or digits.
//
// The shared corpus tests/fixtures/past-sessions-mask-corpus.json is run
// through both this file (tests/past-sessions-mask.test.ts) and redact.py
// (tests/lifecycle/test_mask_parity.py). If either changes, both must agree.

export type MaskCategory =
  | "EMAIL" | "PHONE" | "APIKEY" | "SECRET" | "JWT" | "PEMKEY" | "CONNSTR" | "BEARER" | "CARD";

// Ordered longest/most-specific first, exactly as redact.py _PATTERNS. A match
// consumes its span, so a connection string is masked whole rather than having
// its password picked out separately and its host left in clear.
const PATTERNS: ReadonlyArray<readonly [MaskCategory, RegExp]> = [
  // --- key material, whole blocks first ------------------------------------
  ["PEMKEY", /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]{1,8000}?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g],
  ["JWT", /\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g],
  ["CONNSTR", /\b(?:postgres|postgresql|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|ftp|sftp):\/\/[^\s:\/@]+:[^\s\/@]+@[^\s'"<>]+/g],
  ["BEARER", /\bauthorization\s*:\s*bearer\s+[A-Za-z0-9._\-~+\/=]{8,}/giu],
  // Inline credential flags: `curl -u user:pass` and `sshpass -p secret`.
  ["SECRET", /(?<![\w-])-u\s+[^\s:'"]+:[^\s'"]{3,}/giu],
  ["SECRET", /\bsshpass\s+-p\s*["']?[^\s"']{3,}/giu],

  // --- vendor-prefixed API keys --------------------------------------------
  ["APIKEY", /\bsk-ant-[A-Za-z0-9_\-]{20,}/g],
  ["APIKEY", /\bsk-(?:proj|live|test|svcacct)-[A-Za-z0-9_\-]{16,}/g],
  ["APIKEY", /\bsk_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ["APIKEY", /\brk_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ["APIKEY", /\bxox[baprse]-[A-Za-z0-9\-]{10,}/g],
  ["APIKEY", /\bAIza[0-9A-Za-z_\-]{30,}/g],
  ["APIKEY", /\bhf_[A-Za-z0-9]{16,}/g],
  ["APIKEY", /\bnpm_[A-Za-z0-9]{20,}/g],
  ["APIKEY", /\bglpat-[A-Za-z0-9_\-]{16,}/g],
  ["APIKEY", /\bgh[pousr]_[A-Za-z0-9]{20,}/g],
  ["APIKEY", /\bgithub_pat_[A-Za-z0-9_]{20,}/g],
  ["APIKEY", /\bAKIA[0-9A-Z]{16}\b/g],
  ["APIKEY", /\bASIA[0-9A-Z]{16}\b/g],
  // Telegram bot token: <numeric id>:<35-char secret>.
  ["APIKEY", /\b\d{8,10}:[A-Za-z0-9_\-]{35}\b/g],
  // Generic sk- fallback; the class includes - and _ so hyphenated vendor
  // prefixes are still caught.
  ["APIKEY", /\bsk-[A-Za-z0-9_\-]{24,}/g],

  // --- personal data --------------------------------------------------------
  ["EMAIL", /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g],
  // International, separator-tolerant: +44 7700 900123 and +14155552671.
  ["PHONE", /(?<![\w.+])\+\d{1,3}(?:[\s.\-]?\d){7,14}(?!\d)/g],
  // Parenthesised trunk digit: +44 (0)7700 900123.
  ["PHONE", /(?<![\w.+])\+\d{1,3}\s*\(0\)\s*(?:[\s.\-]?\d){7,14}(?!\d)/g],
  // Trunk-prefixed national (UK/EU style): 020 7946 0958, 07700 900123.
  ["PHONE", /(?<![\w.])0\d{2,4}[\s.\-]\d{3,4}[\s.\-]?\d{3,4}(?!\d)/g],
  // NANP 3-3-4. The leading (?<![\w.]) is what keeps 192.168.1.100 out.
  ["PHONE", /(?<![\w.])\(?\d{3}\)?[ .\-]\d{3}[ .\-]\d{4}(?!\d)/g],
];

// KEY = VALUE / KEY: VALUE assignments (redact.py _ASSIGNED_SECRET). The key
// name is kept; only the value is masked. redact.py's `(?!\[REDACTED)` guard
// is translated to this module's tag form; the value class cannot start with
// `[` in either version, so the guard is belt-and-braces.
const ASSIGNED_SECRET =
  /\b([A-Za-z0-9_\-]{0,40}(?:api[_\-]?key|secret|token|password|passwd|pwd|credential|auth[_\-]?key)[A-Za-z0-9_\-]{0,40})(\s*[:=]\s*["']?)(?!\[[A-Z]+\])([A-Za-z0-9+\/=_.\-]{8,})/giu;

// Payment cards: 13-19 digits with optional space/hyphen grouping, Luhn-checked
// (redact.py _CARD).
const CARD = /(?<![\w.])(?:\d[ \-]?){12,18}\d(?![\w.])/g;

// --- proximity entropy pass (redact.py _CANDIDATE_TOKEN et al.) ------------
const CANDIDATE_TOKEN = /(?<![\w\/+=-])[A-Za-z0-9+\/=_\-]{24,}(?![\w\/+=-])/g;
const KEYWORD_NEAR =
  /(api[_\- ]?key|secret|token|password|passwd|credential|bearer|auth|signing|private[_\- ]?key|access[_\- ]?key)/iu;
const ENTROPY_WINDOW = 48;
// This module's tags. Stripped from the entropy window for the same reason
// redact.py strips its placeholders: `[SECRET]`, `[APIKEY]` and `[BEARER]`
// literally contain keywords and would otherwise trigger the next redaction.
const PLACEHOLDER = /\[(?:EMAIL|PHONE|APIKEY|SECRET|JWT|PEMKEY|CONNSTR|BEARER|CARD)\]/g;
// Shapes that are legitimately long, high-entropy and NOT credentials.
const NOT_A_SECRET =
  /^(?:[0-9a-f]{40}|[0-9a-f]{64}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\[(?:EMAIL|PHONE|APIKEY|SECRET|JWT|PEMKEY|CONNSTR|BEARER|CARD)\])$/;

function classCount(tok: string): number {
  return (/[a-z]/.test(tok) ? 1 : 0) + (/[A-Z]/.test(tok) ? 1 : 0) + (/[0-9]/.test(tok) ? 1 : 0);
}

function luhnOk(digits: string): boolean {
  let total = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    total += d;
    alt = !alt;
  }
  return total % 10 === 0;
}

function tag(category: MaskCategory): string {
  return `[${category}]`;
}

/**
 * Mask secrets and personal data in `text`. Returns the masked copy and the
 * distinct categories that fired, in first-seen order. Pass order matches
 * redact.py v1.1.0: ordered patterns, then KEY=VALUE assignments, then
 * Luhn-checked cards, then the keyword-proximity entropy pass.
 */
export function maskText(text: string): { text: string; categories: MaskCategory[] } {
  if (!text) return { text, categories: [] };

  const seen = new Set<MaskCategory>();
  let out = text;

  for (const [category, pattern] of PATTERNS) {
    out = out.replace(pattern, () => {
      seen.add(category);
      return tag(category);
    });
  }

  out = out.replace(ASSIGNED_SECRET, (_m: string, key: string, sep: string) => {
    seen.add("SECRET");
    return `${key}${sep}${tag("SECRET")}`;
  });

  out = out.replace(CARD, (raw: string) => {
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 13 || digits.length > 19 || !luhnOk(digits)) return raw;
    seen.add("CARD");
    return tag("CARD");
  });

  out = out.replace(CANDIDATE_TOKEN, (tok: string, offset: number, whole: string) => {
    // Two of {lower, upper, digit}; git SHAs, sha256 and UUIDs are exempt.
    if (classCount(tok) < 2 || NOT_A_SECRET.test(tok)) return tok;
    const window = whole.slice(Math.max(0, offset - ENTROPY_WINDOW), offset).replace(PLACEHOLDER, " ");
    if (!KEYWORD_NEAR.test(window)) return tok;
    seen.add("SECRET");
    return tag("SECRET");
  });

  return { text: out, categories: [...seen] };
}
