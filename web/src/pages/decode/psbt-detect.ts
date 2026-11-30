// Lightweight, zero-dependency PSBT detection shared by Decode, Search, Palette, and Broadcast so
// that neither valid nor damaged/wrapped PSBTs can ever be sent to `/app/decode`, `/app/tx/check`,
// Lightning search/suggestions, or a URL fragment.

/** Zero-width, BOM, and bidi control characters that may wrap or split pasted text. */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

/** Standard Base64 (or URL-safe Base64) prefix for the 5-byte magic `psbt\xff` (`70736274ff`). */
const B64_STRICT = /^cHNidP[89+/\-_][A-Za-z0-9+/\-_]*={0,2}$/;
const HEX_STRICT = /^70736274ff[0-9a-f]*$/i;

/** Magic detectors that fail closed anywhere in a string without matching normal raw tx hex. */
const B64_MAGIC = "cHNidP";
const HEX_MAGIC_BOUNDARY = /(?:^|[^0-9a-f])70736274ff/i;
const PSBT_SCHEME_OR_PARAM = /(?:^|[?&\s"'`{(<])psbt\s*[:=]/i;

/** Extracts a Base64 or Hex PSBT run from wrappers like `PSBT ...`, `psbt=...`, `0x...`, `<...>`. */
const B64_EXTRACT = /cHNidP[89+/\-_][A-Za-z0-9+/\-_=%\s]*/;
const HEX_EXTRACT = /(?:^|[^0-9a-f])(70736274ff[0-9a-f\s]*)/i;

/** Decodes valid `%XX` escape runs without throwing on stray `%` characters. */
function safeDecodePercent(s: string): string {
  if (!s.includes("%")) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s.replaceAll(/%[0-9a-f]{2}/gi, (m) => {
      const code = Number.parseInt(m.slice(1), 16);
      return code >= 0x20 && code <= 0x7e ? String.fromCodePoint(code) : m;
    });
  }
}

function unwrapJsonPsbt(s: string): string | null {
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(s);
    if (typeof parsed !== "object" || parsed === null) return null;
    const rec = parsed as Record<string, unknown>;
    for (const key of ["psbt", "result", "hex"]) {
      const val = rec[key];
      if (typeof val !== "string") continue;
      const candidate = val.replaceAll(INVISIBLE, "").trim();
      if (candidate.includes(B64_MAGIC) || HEX_MAGIC_BOUNDARY.test(candidate)) return candidate;
    }
  } catch {
    // Malformed JSON stays intact so `mentionsPsbt` still catches it locally.
  }
  return null;
}

/**
 * Unwraps common copy/paste wrappers around a PSBT string:
 * - zero-width / invisible characters
 * - JSON objects (`{"psbt": "..."}`, JSON-RPC `{"result": "..."}`, `{"hex": "70736274ff..."}`)
 * - `psbt:`, `psbt=`, `bitcoin:?psbt=`, `base64:`, `hex:`, `0x`, `PSBT ` prefixes
 * - surrounding quotes, angle brackets, brackets, or trailing punctuation (`,`, `;`)
 */
export function unwrapPsbtText(input: string): string {
  let s = input.replaceAll(INVISIBLE, "").trim();
  if (s === "") return "";

  const fromJson = unwrapJsonPsbt(s);
  if (fromJson !== null) s = fromJson;

  // Strip surrounding whitespace, quotes, brackets, angle brackets, and trailing punctuation.
  s = s.replace(/^[\s"'`[{(<\u201C\u2018]+/, "").replace(/[\s"'`\]})>,;\u201D\u2019]+$/, "");
  s = s.replace(/^(?:psbt|base64|hex)\s*[:=]\s*/i, "");
  s = s.replace(/^psbt\s+/i, "");
  s = s.replace(/^0x(?=70736274ff)/i, "");
  s = s.replace(/^[\s"'`<\u201C\u2018]+/, "").replace(/[\s"'`>,;\u201D\u2019]+$/, "");

  if (s.startsWith(B64_MAGIC) || /^70736274ff/i.test(s)) return s;

  // Handle wrapped forms such as `bitcoin:?psbt=cHNidP8...` or `psbt=70736274ff...`.
  const b64Match = B64_EXTRACT.exec(s);
  if (b64Match) return b64Match[0].trim();
  const hexMatch = HEX_EXTRACT.exec(s);
  if (hexMatch?.[1]) return hexMatch[1].trim();

  return s;
}

/**
 * Fail-closed privacy gate: returns true if `input` looks like a PSBT — including damaged,
 * truncated, quoted, JSON-wrapped, JSON-RPC, percent-encoded, zero-width-split, `psbt:`/`psbt=`,
 * `0x`-prefixed, or odd-length hex pastes.
 * Anything returning true must NEVER be sent to `/app/decode`, `/app/tx/check`, search APIs, or
 * placed into a URL fragment or query string.
 */
export function mentionsPsbt(input: string): boolean {
  const norm = input.replaceAll(INVISIBLE, "").trim();
  if (norm === "") return false;
  const candidates = [norm];
  if (norm.includes("%")) {
    const decoded = safeDecodePercent(norm).replaceAll(INVISIBLE, "").trim();
    if (decoded !== norm) candidates.push(decoded);
  }
  for (const c of candidates) {
    if (PSBT_SCHEME_OR_PARAM.test(c)) return true;
    if (c.includes(B64_MAGIC) || HEX_MAGIC_BOUNDARY.test(c)) return true;
    const compact = c.replaceAll(/\s+/g, "");
    if (compact.includes(B64_MAGIC) || HEX_MAGIC_BOUNDARY.test(compact)) return true;
  }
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
