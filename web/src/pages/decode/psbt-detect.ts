// Lightweight, zero-dependency PSBT detection shared by Decode, Search, and Broadcast so that
// neither valid nor damaged PSBTs can ever be sent to `/app/decode`, `/app/tx/check`, Lightning
// search, or a URL fragment.

/** Standard Base64 (or URL-safe Base64) prefix for the 5-byte magic `psbt\xff` (`70736274ff`). */
const B64_STRICT = /^cHNidP[89+/\-_][A-Za-z0-9+/\-_=\s]*$/;
const HEX_STRICT = /^70736274ff[0-9a-fA-F\s]*$/i;

/** Loose magic prefix checks used to fail closed before any network call or URL write. */
const B64_MAGIC_PREFIX = "cHNidP";
const HEX_MAGIC = /^70736274ff/i;
const JSON_PSBT_HINT = /["']?psbt["']?\s*:\s*["']?\s*(?:cHNidP|70736274ff)/i;

/**
 * Unwraps common copy/paste wrappers around a PSBT string:
 * - leading `psbt:` URI prefix
 * - JSON objects printed by `bitcoin-cli` (`{"psbt": "cHNidP8..."}`)
 * - surrounding quotes, brackets, or trailing punctuation (`,`, `;`)
 */
export function unwrapPsbtText(input: string): string {
  let s = input.trim();
  if (s === "") return "";

  if (s.startsWith("{") && s.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "psbt" in parsed &&
        typeof parsed.psbt === "string"
      ) {
        s = parsed.psbt.trim();
      }
    } catch {
      // Malformed JSON stays intact so `mentionsPsbt` still catches it locally.
    }
  }

  // Strip surrounding whitespace, quotes, brackets, and trailing commas/semicolons.
  s = s.replace(/^[\s"'`[{(\u201C\u2018]+/, "").replace(/[\s"'`\]}),;\u201D\u2019]+$/, "");
  if (/^psbt:/i.test(s)) {
    s = s.slice(5).trim();
    s = s.replace(/^[\s"'`\u201C\u2018]+/, "").replace(/[\s"'`,;\u201D\u2019]+$/, "");
  }
  return s;
}

/**
 * Fail-closed privacy gate: returns true if `input` looks like a PSBT — including damaged,
 * truncated, quoted, JSON-wrapped, `psbt:`-prefixed, odd-length hex, or percent-encoded pastes.
 * Anything returning true must NEVER be sent to `/app/decode`, `/app/tx/check`, search APIs, or
 * placed into a URL fragment or query string.
 */
export function mentionsPsbt(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed === "") return false;
  if (/^psbt:/i.test(trimmed)) return true;
  if (JSON_PSBT_HINT.test(trimmed)) return true;
  const unwrapped = unwrapPsbtText(trimmed);
  if (unwrapped.startsWith(B64_MAGIC_PREFIX)) return true;
  const compact = unwrapped.replaceAll(/\s+/g, "");
  if (compact.startsWith(B64_MAGIC_PREFIX) || HEX_MAGIC.test(compact)) return true;
  return false;
}

/** Strict format check for a syntactically complete Base64 or Hex PSBT string. */
export function looksLikePsbt(input: string): boolean {
  const compact = unwrapPsbtText(input).replaceAll(/\s+/g, "");
  if (compact.length < 10) return false;
  if (B64_STRICT.test(compact)) return true;
  if (HEX_STRICT.test(compact)) {
    return compact.length >= 12 && compact.length % 2 === 0;
  }
  return false;
}
