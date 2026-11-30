// Lightweight, zero-dependency PSBT detection shared by Decode, Search, Palette, and Broadcast so
// that neither valid nor damaged/wrapped PSBTs can ever be sent to `/app/decode`, `/app/tx/check`,
// Lightning search/suggestions, or a URL fragment.

/** Invisible format/control characters (Unicode Cf, CGJ, MVS) that may wrap or split pasted text. */
const INVISIBLE = /[\p{Cf}\u034F\u180E]/gu;

/** Standard Base64 (or URL-safe Base64) prefix for the 5-byte magic `psbt\xff` (`70736274ff`). */
const B64_STRICT = /^cHNidP[89+/\-_][A-Za-z0-9+/\-_]*={0,2}$/;
const HEX_STRICT = /^70736274ff[0-9a-f]*$/i;

/** Magic detectors that fail closed anywhere in a string without matching normal raw tx hex. */
const B64_MAGIC = "cHNidP";
const HEX_MAGIC_BOUNDARY = /(?:^|[^0-9a-f])70736274ff/i;
const HEX_COLON_MAGIC = /(?:^|[^0-9a-f])70:73:62:74:ff/i;
const PSBT_SCHEME_OR_PARAM = /(?:^|[?&\s"'`{(<])psbt\s*[:=]/i;

/** Extracts a Base64 or Hex PSBT run from wrappers like `PSBT ...`, `psbt=...`, `0x...`, `<...>`. */
const B64_EXTRACT = /cHNidP[89+/\-_][A-Za-z0-9+/\-_=%\s]*/;
const HEX_EXTRACT = /(?:^|[^0-9a-f])(70736274ff[0-9a-f\s]*)/i;

const UTF8_LENIENT = new TextDecoder("utf-8", { fatal: false });

/** Decodes `%XX` escape runs leniently so stray `%` or invalid UTF-8 bytes never block decoding. */
function safeDecodePercent(s: string): string {
  if (!s.includes("%")) return s;
  return s.replaceAll(/(?:%[0-9a-f]{2})+/gi, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
    }
    return UTF8_LENIENT.decode(bytes);
  });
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
      const compact = candidate.replaceAll(/\s+/g, "");
      if (
        candidate.includes(B64_MAGIC) ||
        HEX_MAGIC_BOUNDARY.test(candidate) ||
        HEX_MAGIC_BOUNDARY.test(compact) ||
        /^0x70736274ff/i.test(compact)
      ) {
        return candidate;
      }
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

  if (s.includes("%")) {
    const decoded = safeDecodePercent(s).replaceAll(INVISIBLE, "").trim();
    if (
      decoded !== s &&
      (decoded.startsWith("{") ||
        decoded.includes(B64_MAGIC) ||
        HEX_MAGIC_BOUNDARY.test(decoded) ||
        PSBT_SCHEME_OR_PARAM.test(decoded))
    ) {
      s = decoded;
    }
  }

  const fromJson = unwrapJsonPsbt(s);
  if (fromJson !== null) s = fromJson;

  // Strip surrounding whitespace, quotes, brackets, angle brackets, and trailing punctuation.
  s = s.replace(/^[\s"'`[{(<\u201C\u2018]+/, "").replace(/[\s"'`\]})>,;\u201D\u2019]+$/, "");
  s = s.replace(/^(?:psbt|base64|hex)\s*[:=]\s*/i, "");
  s = s.replace(/^psbt\s+/i, "");
  // `0x` before the magic, even when the hex is grouped with spaces (`0x70 73 62 74 ff`).
  if (/^0x/i.test(s) && /^70736274ff/i.test(s.slice(2).replaceAll(/\s+/g, ""))) s = s.slice(2);
  s = s.replace(/^[\s"'`<\u201C\u2018]+/, "").replace(/[\s"'`>,;\u201D\u2019]+$/, "");

  if (s.startsWith(B64_MAGIC) || /^70736274ff/i.test(s)) return s;

  // Handle wrapped forms such as `bitcoin:?psbt=cHNidP8...` or `psbt=70736274ff...`.
  const b64Match = B64_EXTRACT.exec(s);
  if (b64Match) return b64Match[0].trim();
  const hexMatch = HEX_EXTRACT.exec(s);
  if (hexMatch?.[1]) return hexMatch[1].trim();

  return s;
}

/** Too much JSON to read through: the gate treats it as a PSBT rather than guess. */
const JSON_LIMIT = 1000;
const JSON_DEPTH = 8;

/**
 * Every string inside a JSON paste, so escapes (`\u0063HNidP…`) are read decoded; null when the
 * paste is bigger or deeper than the gate reads, so it fails closed.
 */
function jsonStrings(s: string): string[] | null {
  if (!/^[{[]/.test(s)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(s);
  } catch {
    return [];
  }
  const out: string[] = [];
  let incomplete = false;
  const walk = (v: unknown, depth: number) => {
    if (incomplete) return;
    if (out.length >= JSON_LIMIT || depth > JSON_DEPTH) {
      incomplete = true;
      return;
    }
    if (typeof v === "string") out.push(v.replaceAll(INVISIBLE, "").trim());
    else if (Array.isArray(v)) for (const item of v) walk(item, depth + 1);
    else if (typeof v === "object" && v !== null) {
      for (const [key, item] of Object.entries(v)) {
        out.push(key);
        walk(item, depth + 1);
      }
    }
  };
  walk(parsed, 0);
  return incomplete ? null : out;
}

/**
 * Fail-closed privacy gate: returns true if `input` looks like a PSBT — including damaged,
 * truncated, quoted, JSON-wrapped, JSON-RPC, percent-encoded, zero-width-split, `psbt:`/`psbt=`,
 * `0x`-prefixed, colon-separated, or odd-length hex pastes.
 * Anything returning true must NEVER be sent to `/app/decode`, `/app/tx/check`, search APIs, or
 * placed into a URL fragment or query string.
 */
export function mentionsPsbt(input: string): boolean {
  const norm = input.replaceAll(INVISIBLE, "").trim();
  if (norm === "") return false;
  const candidates = [norm];
  let cur = norm;
  for (let pass = 0; pass < 2 && cur.includes("%"); pass++) {
    const decoded = safeDecodePercent(cur)
      .replaceAll(INVISIBLE, "")
      .replaceAll("\uFFFD", "")
      .trim();
    if (decoded === cur) break;
    candidates.push(decoded);
    cur = decoded;
  }
  const inJson: string[] = [];
  for (const c of candidates) {
    const found = jsonStrings(c);
    if (found === null) return true;
    inJson.push(...found);
  }
  for (const c of [...candidates, ...inJson]) {
    if (PSBT_SCHEME_OR_PARAM.test(c)) return true;
    if (c.includes(B64_MAGIC) || HEX_MAGIC_BOUNDARY.test(c) || HEX_COLON_MAGIC.test(c)) return true;
    const compact = c.replaceAll(/\s+/g, "");
    if (
      compact.includes(B64_MAGIC) ||
      HEX_MAGIC_BOUNDARY.test(compact) ||
      HEX_COLON_MAGIC.test(compact)
    ) {
      return true;
    }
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
