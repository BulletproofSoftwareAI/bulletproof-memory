// src/past-sessions/mask.ts — output masker for past-session search.
//
// The pattern set is kept in sync with the reference redaction pattern list, in
// its order, limited to nine categories: EMAIL, PHONE, APIKEY, SECRET, JWT,
// PEMKEY, CONNSTR, BEARER, CARD. Address and home-path patterns are not
// included.
//
// Notes on the patterns:
//   - Each match becomes a bare `[CATEGORY]` tag. Masked text is never stored,
//     so no digest for co-reference is added.
//   - Case-insensitive patterns use the JS `iu` flags. The `u` is required:
//     with it, `TOKEN=` spelt with the Kelvin sign (U+212A) or `paſſword=` with
//     long s (U+017F) is still a key name; JS `i` without `u` misses both.
//     Residual gap: JS `iu` does not fold İ (U+0130) or ı (U+0131) to `i`, so a
//     key name spelt with either is missed.
//   - Outside case-insensitive matching, JS `\d`, `\w` and `\b` are
//     ASCII-only. Results can differ from Unicode-aware engines only next to
//     non-ASCII letters or digits.
//
// The corpus tests/fixtures/past-sessions-mask-corpus.json pins the expected
// output (tests/past-sessions-mask.test.ts).

export type MaskCategory =
  | "EMAIL" | "PHONE" | "APIKEY" | "SECRET" | "JWT" | "PEMKEY" | "CONNSTR" | "BEARER" | "CARD";

// Ordered longest/most-specific first, as in the reference list. A match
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

// KEY = VALUE / KEY: VALUE assignments. The key name is kept; only the value
// is masked. The `(?!\[[A-Z]+\])` guard skips a value that is already a tag;
// the value class cannot start with `[`, so the guard is belt-and-braces.
const ASSIGNED_SECRET =
  /\b([A-Za-z0-9_\-]{0,40}(?:api[_\-]?key|secret|token|password|passwd|pwd|credential|auth[_\-]?key)[A-Za-z0-9_\-]{0,40})(\s*[:=]\s*["']?)(?!\[[A-Z]+\])([A-Za-z0-9+\/=_.\-]{8,})/giu;

// Payment cards: 13-19 digits with optional space/hyphen grouping, Luhn-checked.
const CARD = /(?<![\w.])(?:\d[ \-]?){12,18}\d(?![\w.])/g;

// --- proximity entropy pass ------------------------------------------------
const CANDIDATE_TOKEN = /(?<![\w\/+=-])[A-Za-z0-9+\/=_\-]{24,}(?![\w\/+=-])/g;
const KEYWORD_NEAR =
  /(api[_\- ]?key|secret|token|password|passwd|credential|bearer|auth|signing|private[_\- ]?key|access[_\- ]?key)/iu;
const ENTROPY_WINDOW = 48;
// This module's tags. Stripped from the entropy window: `[SECRET]`, `[APIKEY]`
// and `[BEARER]` literally contain keywords and would otherwise trigger the next
// redaction.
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
 * distinct categories that fired, in first-seen order. Pass order: ordered
 * patterns, then KEY=VALUE assignments, then
 * Luhn-checked cards, then the keyword-proximity entropy pass.
 */
export function maskText(
  text: string,
  opts: { only?: ReadonlySet<MaskCategory> } = {},
): { text: string; categories: MaskCategory[] } {
  if (!text) return { text, categories: [] };

  // `only`: mask just these categories (the memory screen keeps EMAIL and PHONE).
  // Omitted: every category, exactly as before.
  const on = (c: MaskCategory): boolean => !opts.only || opts.only.has(c);
  const seen = new Set<MaskCategory>();
  let out = text;

  for (const [category, pattern] of PATTERNS) {
    if (!on(category)) continue;
    out = out.replace(pattern, () => {
      seen.add(category);
      return tag(category);
    });
  }

  if (on("SECRET")) out = out.replace(ASSIGNED_SECRET, (_m: string, key: string, sep: string) => {
    seen.add("SECRET");
    return `${key}${sep}${tag("SECRET")}`;
  });

  if (on("CARD")) out = out.replace(CARD, (raw: string) => {
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 13 || digits.length > 19 || !luhnOk(digits)) return raw;
    seen.add("CARD");
    return tag("CARD");
  });

  if (on("SECRET")) out = out.replace(CANDIDATE_TOKEN, (tok: string, offset: number, whole: string) => {
    // Two of {lower, upper, digit}; git SHAs, sha256 and UUIDs are exempt.
    if (classCount(tok) < 2 || NOT_A_SECRET.test(tok)) return tok;
    const window = whole.slice(Math.max(0, offset - ENTROPY_WINDOW), offset).replace(PLACEHOLDER, " ");
    if (!KEYWORD_NEAR.test(window)) return tok;
    seen.add("SECRET");
    return tag("SECRET");
  });

  return { text: out, categories: [...seen] };
}
