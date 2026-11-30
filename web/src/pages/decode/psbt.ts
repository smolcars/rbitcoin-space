// Pure client-side PSBT v0 (BIP 174) & PSBT v2 (BIP 370) parser, Taproot (BIP 371) and MuSig2
// (BIP 373) field decoder, pre-sign analyzer, and finalized transaction extractor.
// Zero DOM, zero network I/O, zero dependencies; never throws on untrusted bytes.
import type { Transaction, Vin, Vout } from "../../lib/esplora";
import { formatFeeRate, groupDigits } from "../../lib/format";
import { fromHex, reversed, toHex } from "../timestamp/hashes";
import { classify, disassemble, parseBareMultisig } from "../tx/script";
import {
  type AddressNetwork,
  decodeGlobalXpubKey,
  doubleSha256,
  esploraScriptType,
  hash160,
  isCompressedPubkey,
  scriptToAddress,
  sha256,
  taggedHash,
  taprootTweakKey,
} from "./psbt-address";
import { mentionsPsbt, unwrapPsbtText } from "./psbt-detect";

export { looksLikePsbt, mentionsPsbt, unwrapPsbtText } from "./psbt-detect";

/** Largest PSBT accepted in the browser (1 MB), preventing memory exhaustion on hostile input. */
export const MAX_PSBT_BYTES = 1_000_000;
const MAX_MAP_ENTRIES = 10_000;
const MAX_IO = 10_000;
const MAX_SATS = 2_100_000_000_000_000n;
const LOCKTIME_THRESHOLD = 500_000_000;
const HARDENED_OFFSET = 0x8000_0000;
const MAGIC = [0x70, 0x73, 0x62, 0x74, 0xff] as const;

export type PsbtErrorCode =
  | "not_psbt"
  | "too_large"
  | "truncated"
  | "duplicate_key"
  | "unsupported_version"
  | "malformed";

export interface PsbtParseError {
  ok: false;
  code: PsbtErrorCode;
  message: string;
}

export interface Bip32Origin {
  pubkey: string;
  fingerprint: string;
  path: readonly number[];
  pathText: string;
  /** Non-empty for BIP 371 `TAP_BIP32_DERIVATION` entries that commit to specific leaf hashes. */
  leafHashes?: readonly string[];
}

export interface GlobalXpub {
  xpub: string;
  network: AddressNetwork | null;
  fingerprint: string;
  path: readonly number[];
  pathText: string;
}

export interface PartialSig {
  pubkey: string;
  sigHex: string;
  sighashByte: number;
  sighashName: string;
  nonStandardSighash: boolean;
}

export interface TapScriptSig {
  xonlyPubkey: string;
  leafHash: string;
  sigHex: string;
  sighashByte: number;
  sighashName: string;
  nonStandardSighash: boolean;
}

export interface TapLeafScript {
  controlBlockHex: string;
  leafVersion: number;
  scriptHex: string;
}

export interface TapTreeLeaf {
  depth: number;
  leafVersion: number;
  scriptHex: string;
}

export interface HashPreimage {
  kind: "ripemd160" | "sha256" | "hash160" | "hash256";
  hashHex: string;
  preimageHex: string;
}

export interface ProprietaryField {
  identifierHex: string;
  identifierText: string | null;
  identifierBytes: number;
  subtype: number;
  keyDataHex: string;
  valueBytes: number;
  valueHex: string;
}

export interface Musig2Nonce {
  participantPubkey: string;
  aggPubkey: string;
  leafHash: string | null;
}

export interface Musig2PartialSig {
  participantPubkey: string;
  aggPubkey: string;
  leafHash: string | null;
}

export interface UnknownField {
  type: number;
  keyDataHex: string;
  valueBytes: number;
}

export interface TxOutputData {
  value: number;
  script: Uint8Array;
  scriptHex: string;
}

export interface ParsedTx {
  version: number;
  locktime: number;
  vin: readonly {
    txid: string;
    vout: number;
    scriptSig: Uint8Array;
    sequence: number;
    witness: readonly Uint8Array[];
  }[];
  vout: readonly TxOutputData[];
  txid: string;
  wtxid: string;
  hasWitness: boolean;
  size: number;
  weight: number;
}

export interface PsbtInput {
  index: number;
  txid: string;
  vout: number;
  sequence: number;
  /** Resolved UTXO from `NON_WITNESS_UTXO[vout]` (preferred when verified) or `WITNESS_UTXO`. */
  utxo: TxOutputData | null;
  /** Source of the embedded UTXO (`non_witness_utxo` is txid-verified; `witness_utxo` is claimed). */
  embeddedUtxoKind: "non_witness_utxo" | "witness_utxo" | "none";
  hasWitnessUtxo: boolean;
  hasNonWitnessUtxo: boolean;
  nonWitnessTxidMismatch: boolean;
  nonWitnessVoutOob: boolean;
  utxoMismatch: boolean;
  sighashType: number | null;
  sighashName: string | null;
  partialSigs: readonly PartialSig[];
  redeemScriptHex: string | null;
  witnessScriptHex: string | null;
  bip32Derivations: readonly Bip32Origin[];
  finalScriptSigHex: string | null;
  finalScriptWitness: readonly string[] | null;
  /** True when non-empty final scriptSig/witness is present and passes basic spend-type shape checks. */
  finalized: boolean;
  /** True when a final field was supplied but is empty or structurally incomplete for the spend type. */
  finalizedInvalid: boolean;
  finalizedInvalidReason: string | null;
  preimages: readonly HashPreimage[];
  requiredTimeLocktime: number | null;
  requiredHeightLocktime: number | null;
  tapKeySig: {
    sigHex: string;
    sighashByte: number;
    sighashName: string;
    nonStandardSighash: boolean;
  } | null;
  tapScriptSigs: readonly TapScriptSig[];
  tapLeafScripts: readonly TapLeafScript[];
  tapInternalKeyHex: string | null;
  tapMerkleRootHex: string | null;
  musig2ParticipantPubkeys: readonly { aggPubkey: string; participants: readonly string[] }[];
  musig2PubNonces: number;
  musig2PartialSigs: number;
  musig2NonceEntries: readonly Musig2Nonce[];
  musig2PartialSigEntries: readonly Musig2PartialSig[];
  /** Verified `[m, n]` multisig threshold from committed witnessScript or redeemScript, when present. */
  multisig: readonly [number, number] | null;
  proprietary: readonly ProprietaryField[];
  unknown: readonly UnknownField[];
}

export interface PsbtOutput {
  index: number;
  value: number;
  script: Uint8Array;
  scriptHex: string;
  redeemScriptHex: string | null;
  witnessScriptHex: string | null;
  bip32Derivations: readonly Bip32Origin[];
  tapInternalKeyHex: string | null;
  tapTree: readonly TapTreeLeaf[];
  musig2ParticipantPubkeys: readonly { aggPubkey: string; participants: readonly string[] }[];
  proprietary: readonly ProprietaryField[];
  unknown: readonly UnknownField[];
}

export interface FinalizedTx {
  hex: string;
  txid: string;
  wtxid: string;
  size: number;
  weight: number;
  vsize: number;
}

export interface ParsedPsbt {
  ok: true;
  source: "base64" | "hex" | "file";
  rawBytes: number;
  psbtVersion: 0 | 2;
  txVersion: number;
  locktime: number;
  locktimeConflict: boolean;
  fallbackLocktime: number | null;
  /** BIP 370 `PSBT_GLOBAL_TX_MODIFIABLE` flags, null for v0 or when absent. */
  modifiable: {
    inputsModifiable: boolean;
    outputsModifiable: boolean;
    hasSighashSingle: boolean;
  } | null;
  /** Unsigned transaction ID (double-SHA256 of stripped unsigned tx using current sequences and resolved locktime). */
  unsignedTxid: string;
  inferredNetwork: AddressNetwork | null;
  xpubs: readonly GlobalXpub[];
  inputs: readonly PsbtInput[];
  outputs: readonly PsbtOutput[];
  globalProprietary: readonly ProprietaryField[];
  globalUnknown: readonly UnknownField[];
  /**
   * Extracted signed transaction candidate when locktimes are consistent and every input is
   * finalized (or carries final fields awaiting a prevout). Only trust it when `analyzePsbt`
   * reports `status === "finalized"`.
   */
  finalizedTx: FinalizedTx | null;
}

export type PsbtParseResult = ParsedPsbt | PsbtParseError;

// ---- Encoding & signature helpers ---------------------------------------------------------------

function decodeBase64(clean: string): Uint8Array | null {
  const std = clean.replaceAll("-", "+").replaceAll("_", "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(std)) return null;
  const padded = std.length % 4 === 0 ? std : std + "=".repeat((4 - (std.length % 4)) % 4);
  if (padded.length === 0) return null;
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.codePointAt(i) ?? 0;
    return out;
  } catch {
    return null;
  }
}

export function formatBip32Path(path: readonly number[]): string {
  if (path.length === 0) return "m";
  const segs = path
    .map((idx) => (idx >= HARDENED_OFFSET ? `${idx - HARDENED_OFFSET}'` : `${idx}`))
    .join("/");
  return `m/${segs}`;
}

export function sighashName(
  flag: number,
  taproot = false,
): {
  name: string;
  nonStandard: boolean;
} {
  switch (flag) {
    case 0x00: {
      return taproot
        ? { name: "DEFAULT (ALL)", nonStandard: false }
        : { name: "Invalid (0x00)", nonStandard: true };
    }
    case 0x01: {
      return { name: "ALL", nonStandard: false };
    }
    case 0x02: {
      return { name: "NONE", nonStandard: false };
    }
    case 0x03: {
      return { name: "SINGLE", nonStandard: false };
    }
    case 0x81: {
      return { name: "ALL | ANYONECANPAY", nonStandard: false };
    }
    case 0x82: {
      return { name: "NONE | ANYONECANPAY", nonStandard: false };
    }
    case 0x83: {
      return { name: "SINGLE | ANYONECANPAY", nonStandard: false };
    }
    default: {
      return { name: `Unknown (0x${flag.toString(16).padStart(2, "0")})`, nonStandard: true };
    }
  }
}

export function isDangerousSighash(flag: number, taproot = false): boolean {
  if (taproot && flag === 0x00) return false;
  return flag !== 0x01;
}

// ---- Bounds-checked binary reader & writer ------------------------------------------------------

class BinaryError extends Error {
  readonly code: PsbtErrorCode;
  constructor(code: PsbtErrorCode, message: string) {
    super(message);
    this.name = "BinaryError";
    this.code = code;
  }
}

interface Reader {
  readonly remaining: () => number;
  readonly u8: () => number;
  readonly u16le: () => number;
  readonly u32le: () => number;
  readonly i32le: () => number;
  readonly u64leBig: () => bigint;
  readonly sats: () => number;
  readonly slice: (n: number) => Uint8Array;
  readonly compactSize: () => number;
  readonly varBytes: () => Uint8Array;
}

function createReader(buf: Uint8Array): Reader {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  const need = (n: number) => {
    if (n < 0 || pos + n > buf.length) {
      throw new BinaryError("truncated", "The PSBT ends before all fields are complete.");
    }
  };
  const u8 = () => {
    need(1);
    return buf[pos++] ?? 0;
  };
  const u16le = () => {
    need(2);
    const v = view.getUint16(pos, true);
    pos += 2;
    return v;
  };
  const u32le = () => {
    need(4);
    const v = view.getUint32(pos, true);
    pos += 4;
    return v;
  };
  const i32le = () => {
    need(4);
    const v = view.getInt32(pos, true);
    pos += 4;
    return v;
  };
  const u64leBig = () => {
    need(8);
    const lo = BigInt(view.getUint32(pos, true));
    const hi = BigInt(view.getUint32(pos + 4, true));
    pos += 8;
    return (hi << 32n) | lo;
  };
  const sats = () => {
    const v = u64leBig();
    if (v > MAX_SATS) {
      throw new BinaryError("malformed", "An output amount exceeds the maximum Bitcoin supply.");
    }
    return Number(v);
  };
  const slice = (n: number) => {
    need(n);
    const out = buf.subarray(pos, pos + n);
    pos += n;
    return out;
  };
  const compactSize = () => {
    const first = u8();
    if (first < 0xfd) return first;
    if (first === 0xfd) {
      const v = u16le();
      if (v < 0xfd) throw new BinaryError("malformed", "Non-canonical compact size encoding.");
      return v;
    }
    if (first === 0xfe) {
      const v = u32le();
      if (v <= 0xffff) throw new BinaryError("malformed", "Non-canonical compact size encoding.");
      return v;
    }
    const v = u64leBig();
    if (v <= 0xffff_ffffn) {
      throw new BinaryError("malformed", "Non-canonical compact size encoding.");
    }
    if (v > BigInt(buf.length)) {
      throw new BinaryError("truncated", "A length prefix exceeds the PSBT size.");
    }
    return Number(v);
  };
  const varBytes = () => slice(compactSize());
  return {
    remaining: () => buf.length - pos,
    u8,
    u16le,
    u32le,
    i32le,
    u64leBig,
    sats,
    slice,
    compactSize,
    varBytes,
  };
}

function compactSizeBytes(n: number): Uint8Array {
  if (n < 0xfd) return new Uint8Array([n]);
  if (n <= 0xffff) {
    const b = new Uint8Array(3);
    b[0] = 0xfd;
    new DataView(b.buffer).setUint16(1, n, true);
    return b;
  }
  const b = new Uint8Array(5);
  b[0] = 0xfe;
  new DataView(b.buffer).setUint32(1, n, true);
  return b;
}

function compactSizeLen(n: number): number {
  return n < 0xfd ? 1 : n <= 0xffff ? 3 : 5;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function u32leBytes(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function i32leBytes(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, v, true);
  return b;
}

function u64leBytes(v: number): Uint8Array {
  const b = new Uint8Array(8);
  const big = BigInt(v);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, Number(big & 0xffff_ffffn), true);
  dv.setUint32(4, Number((big >> 32n) & 0xffff_ffffn), true);
  return b;
}

// ---- Bitcoin transaction parser & serializer ----------------------------------------------------

function parseTransaction(bytes: Uint8Array, allowWitness: boolean): ParsedTx {
  if (!allowWitness) {
    try {
      return parseTransactionInner(bytes, false);
    } catch (err) {
      // Distinguish a SegWit-serialized unsigned tx (which BIP 174 forbids) from a genuine
      // malformed legacy tx, while still permitting valid zero-input legacy transactions.
      if (bytes.length >= 6 && bytes[4] === 0x00 && bytes[5] === 0x01) {
        throw new BinaryError(
          "malformed",
          "PSBT v0 unsigned transaction must not include witness data.",
        );
      }
      throw err;
    }
  }
  return parseTransactionInner(bytes, true);
}

function parseTransactionInner(bytes: Uint8Array, allowWitness: boolean): ParsedTx {
  const r = createReader(bytes);
  const version = r.i32le();
  let hasWitness = false;
  let inCount = r.compactSize();
  if (inCount === 0 && allowWitness) {
    const flag = r.u8();
    if (flag !== 0x01) {
      throw new BinaryError("malformed", "Invalid SegWit transaction flag.");
    }
    hasWitness = true;
    inCount = r.compactSize();
  }
  if (inCount > MAX_IO) {
    throw new BinaryError("malformed", "Transaction input count exceeds safety limit.");
  }

  const vinRaw: {
    prevTxidRaw: Uint8Array;
    txid: string;
    vout: number;
    scriptSig: Uint8Array;
    sequence: number;
    witness: Uint8Array[];
  }[] = [];
  for (let i = 0; i < inCount; i++) {
    const prevTxidRaw = r.slice(32);
    const vout = r.u32le();
    const scriptSig = r.varBytes();
    const sequence = r.u32le();
    vinRaw.push({
      prevTxidRaw,
      txid: toHex(reversed(prevTxidRaw)),
      vout,
      scriptSig,
      sequence,
      witness: [],
    });
  }

  const outCount = r.compactSize();
  if (outCount > MAX_IO) {
    throw new BinaryError("malformed", "Transaction output count exceeds safety limit.");
  }
  const vout: TxOutputData[] = [];
  for (let i = 0; i < outCount; i++) {
    const value = r.sats();
    const script = r.varBytes();
    vout.push({ value, script, scriptHex: toHex(script) });
  }

  if (hasWitness) {
    let anyNonEmpty = false;
    for (const inp of vinRaw) {
      const stackCount = r.compactSize();
      if (stackCount > MAX_MAP_ENTRIES) {
        throw new BinaryError("malformed", "Witness stack exceeds safety limit.");
      }
      if (stackCount > 0) anyNonEmpty = true;
      for (let j = 0; j < stackCount; j++) {
        inp.witness.push(r.varBytes());
      }
    }
    if (!anyNonEmpty) {
      throw new BinaryError("malformed", "SegWit transaction carries empty witness stacks.");
    }
  }

  const locktime = r.u32le();
  if (r.remaining() !== 0) {
    throw new BinaryError("malformed", "Unexpected trailing bytes inside embedded transaction.");
  }

  const legacy = serializeTransaction(
    version,
    vinRaw.map((i) => ({
      prevTxidRaw: i.prevTxidRaw,
      vout: i.vout,
      scriptSig: i.scriptSig,
      sequence: i.sequence,
      witness: [],
    })),
    vout,
    locktime,
    false,
  );
  const txid = toHex(reversed(doubleSha256(legacy)));
  const wtxid = hasWitness ? toHex(reversed(doubleSha256(bytes))) : txid;
  const size = bytes.length;
  const weight = legacy.length * 3 + size;

  return {
    version,
    locktime,
    vin: vinRaw.map(({ txid: t, vout: idx, scriptSig, sequence, witness }) => ({
      txid: t,
      vout: idx,
      scriptSig,
      sequence,
      witness,
    })),
    vout,
    txid,
    wtxid,
    hasWitness,
    size,
    weight,
  };
}

function serializeTransaction(
  version: number,
  vin: readonly {
    prevTxidRaw: Uint8Array;
    vout: number;
    scriptSig: Uint8Array;
    sequence: number;
    witness: readonly Uint8Array[];
  }[],
  vout: readonly { value: number; script: Uint8Array }[],
  locktime: number,
  includeWitness: boolean,
): Uint8Array {
  const parts: Uint8Array[] = [i32leBytes(version)];
  if (includeWitness) parts.push(new Uint8Array([0x00, 0x01]));
  parts.push(compactSizeBytes(vin.length));
  for (const i of vin) {
    parts.push(
      i.prevTxidRaw,
      u32leBytes(i.vout),
      compactSizeBytes(i.scriptSig.length),
      i.scriptSig,
      u32leBytes(i.sequence),
    );
  }
  parts.push(compactSizeBytes(vout.length));
  for (const o of vout) {
    parts.push(u64leBytes(o.value), compactSizeBytes(o.script.length), o.script);
  }
  if (includeWitness) {
    for (const i of vin) {
      parts.push(compactSizeBytes(i.witness.length));
      for (const item of i.witness) {
        parts.push(compactSizeBytes(item.length), item);
      }
    }
  }
  parts.push(u32leBytes(locktime));
  return concatBytes(parts);
}

// ---- Key-value map & BIP field readers ----------------------------------------------------------

interface MapEntry {
  keyType: number;
  keyData: Uint8Array;
  value: Uint8Array;
}

function readMap(r: Reader): MapEntry[] {
  const seen = new Set<string>();
  const entries: MapEntry[] = [];
  while (true) {
    const keyLen = r.compactSize();
    if (keyLen === 0) break;
    if (entries.length >= MAX_MAP_ENTRIES) {
      throw new BinaryError("malformed", "A PSBT map has too many entries.");
    }
    const rawKey = r.slice(keyLen);
    const keyHex = toHex(rawKey);
    if (seen.has(keyHex)) {
      throw new BinaryError("duplicate_key", "The PSBT contains a duplicate key in a map.");
    }
    seen.add(keyHex);
    const kr = createReader(rawKey);
    const keyType = kr.compactSize();
    const keyData = kr.slice(kr.remaining());
    const value = r.varBytes();
    entries.push({ keyType, keyData, value });
  }
  return entries;
}

function parseOriginValue(value: Uint8Array): { fingerprint: string; path: number[] } {
  if (value.length < 4 || (value.length - 4) % 4 !== 0) {
    throw new BinaryError("malformed", "Invalid BIP 32 derivation value length.");
  }
  const fingerprint = toHex(value.subarray(0, 4));
  const dv = new DataView(value.buffer, value.byteOffset, value.byteLength);
  const path: number[] = [];
  for (let off = 4; off < value.length; off += 4) {
    path.push(dv.getUint32(off, true));
  }
  return { fingerprint, path };
}

function parseTapOriginValue(value: Uint8Array): {
  leafHashes: string[];
  fingerprint: string;
  path: number[];
} {
  const r = createReader(value);
  const count = r.compactSize();
  if (count > MAX_MAP_ENTRIES) {
    throw new BinaryError("malformed", "Taproot derivation leaf count exceeds limit.");
  }
  const leafHashes: string[] = [];
  for (let i = 0; i < count; i++) leafHashes.push(toHex(r.slice(32)));
  const origin = parseOriginValue(r.slice(r.remaining()));
  return { leafHashes, ...origin };
}

const MAX_IDENT_DISPLAY_BYTES = 64;

function parseProprietary(keyData: Uint8Array, value: Uint8Array): ProprietaryField {
  const r = createReader(keyData);
  const ident = r.varBytes();
  const subtype = r.compactSize();
  const rest = r.slice(r.remaining());
  const shown = ident.subarray(0, MAX_IDENT_DISPLAY_BYTES);
  let identifierText: string | null = null;
  if (shown.length > 0 && shown.every((b) => b >= 0x20 && b <= 0x7e)) {
    let text = "";
    for (const b of shown) text += String.fromCodePoint(b);
    identifierText = ident.length > MAX_IDENT_DISPLAY_BYTES ? `${text}…` : text;
  }
  return {
    identifierHex: toHex(shown),
    identifierText,
    identifierBytes: ident.length,
    subtype,
    keyDataHex: toHex(rest.subarray(0, MAX_IDENT_DISPLAY_BYTES)),
    valueBytes: value.length,
    valueHex: toHex(value.subarray(0, 64)),
  };
}

function parseWitnessStack(value: Uint8Array): Uint8Array[] {
  const r = createReader(value);
  const count = r.compactSize();
  if (count > MAX_MAP_ENTRIES) {
    throw new BinaryError("malformed", "Final witness stack exceeds safety limit.");
  }
  const items: Uint8Array[] = [];
  for (let i = 0; i < count; i++) items.push(r.varBytes());
  if (r.remaining() !== 0) {
    throw new BinaryError("malformed", "Trailing bytes in final scriptWitness.");
  }
  return items;
}

function parseTapTree(value: Uint8Array): TapTreeLeaf[] {
  const r = createReader(value);
  const leaves: TapTreeLeaf[] = [];
  while (r.remaining() > 0) {
    if (leaves.length >= MAX_MAP_ENTRIES) {
      throw new BinaryError("malformed", "Taproot tree exceeds safety limit.");
    }
    const depth = r.u8();
    const leafVersion = r.u8();
    const script = r.varBytes();
    leaves.push({ depth, leafVersion, scriptHex: toHex(script) });
  }
  return leaves;
}

/** BIP 341 consensus limit: control block holds 33-byte header + at most 128 Merkle hashes. */
const MAX_TAPROOT_CONTROL_LEN = 33 + 32 * 128;

function parseMusig2Participants(
  keyData: Uint8Array,
  value: Uint8Array,
): { aggPubkey: string; participants: string[] } {
  if (!isCompressedPubkey(keyData) || value.length === 0 || value.length % 33 !== 0) {
    throw new BinaryError("malformed", "Invalid MuSig2 participant pubkeys field.");
  }
  const participants: string[] = [];
  for (let off = 0; off < value.length; off += 33) {
    const pk = value.subarray(off, off + 33);
    if (!isCompressedPubkey(pk)) {
      throw new BinaryError("malformed", "MuSig2 participant pubkey must be 33-byte compressed.");
    }
    participants.push(toHex(pk));
  }
  return { aggPubkey: toHex(keyData), participants };
}

function parseMusig2Key(
  keyData: Uint8Array,
  field: string,
): {
  participantPubkey: string;
  aggPubkey: string;
  leafHash: string | null;
} {
  if (keyData.length !== 66 && keyData.length !== 98) {
    throw new BinaryError("malformed", `${field} key must be 66 or 98 bytes.`);
  }
  const participant = keyData.subarray(0, 33);
  const agg = keyData.subarray(33, 66);
  if (!isCompressedPubkey(participant) || !isCompressedPubkey(agg)) {
    throw new BinaryError("malformed", `${field} pubkeys must be 33-byte compressed.`);
  }
  return {
    participantPubkey: toHex(participant),
    aggPubkey: toHex(agg),
    leafHash: keyData.length === 98 ? toHex(keyData.subarray(66, 98)) : null,
  };
}

function parseMusig2PubNonce(keyData: Uint8Array, value: Uint8Array): Musig2Nonce {
  const key = parseMusig2Key(keyData, "PSBT_IN_MUSIG2_PUB_NONCE");
  if (
    value.length !== 66 ||
    !isCompressedPubkey(value.subarray(0, 33)) ||
    !isCompressedPubkey(value.subarray(33, 66))
  ) {
    throw new BinaryError(
      "malformed",
      "PSBT_IN_MUSIG2_PUB_NONCE value must be two 33-byte compressed points.",
    );
  }
  return key;
}

function parseMusig2PartialSig(keyData: Uint8Array, value: Uint8Array): Musig2PartialSig {
  const key = parseMusig2Key(keyData, "PSBT_IN_MUSIG2_PARTIAL_SIG");
  if (value.length !== 32) {
    throw new BinaryError("malformed", "PSBT_IN_MUSIG2_PARTIAL_SIG value must be 32 bytes.");
  }
  return key;
}

// ---- Script commitment, push-only scriptSig, and signature inspection helpers -------------------

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Parses a push-only script (e.g. P2PKH / P2SH scriptSig) into its pushed byte slices, or null. */
function scriptDataPushes(script: Uint8Array): Uint8Array[] | null {
  const pushes: Uint8Array[] = [];
  let i = 0;
  while (i < script.length) {
    const op = script[i] ?? 0;
    i++;
    if (op === 0x00) {
      pushes.push(new Uint8Array(0));
    } else if (op >= 0x01 && op <= 0x4b) {
      if (i + op > script.length) return null;
      pushes.push(script.subarray(i, i + op));
      i += op;
    } else if (op === 0x4c) {
      if (i >= script.length) return null;
      const len = script[i] ?? 0;
      i++;
      if (i + len > script.length) return null;
      pushes.push(script.subarray(i, i + len));
      i += len;
    } else if (op === 0x4d) {
      if (i + 2 > script.length) return null;
      const len = (script[i] ?? 0) | ((script[i + 1] ?? 0) << 8);
      i += 2;
      if (i + len > script.length) return null;
      pushes.push(script.subarray(i, i + len));
      i += len;
    } else if (op === 0x4e) {
      if (i + 4 > script.length) return null;
      const dv = new DataView(script.buffer, script.byteOffset + i, 4);
      const len = dv.getUint32(0, true);
      i += 4;
      if (i + len > script.length) return null;
      pushes.push(script.subarray(i, i + len));
      i += len;
    } else if (op >= 0x51 && op <= 0x60) {
      pushes.push(new Uint8Array([op - 0x50]));
    } else {
      return null;
    }
  }
  return pushes;
}

/** Validates BIP 66 strict DER integer encoding (non-empty, non-negative, minimal padding). */
function isValidDerInt(bytes: Uint8Array, pos: number, len: number): boolean {
  if (len === 0) return false;
  const first = bytes[pos] ?? 0;
  if ((first & 0x80) !== 0) return false;
  if (len > 1 && first === 0x00 && ((bytes[pos + 1] ?? 0) & 0x80) === 0) return false;
  return true;
}

/** Validates BIP 66 DER ECDSA signature + trailing sighash byte. */
function parseDerSig(bytes: Uint8Array): { valid: boolean; sighashByte: number } {
  if (bytes.length < 9 || bytes.length > 73) return { valid: false, sighashByte: 0 };
  if (bytes[0] !== 0x30 || bytes[1] !== bytes.length - 3) return { valid: false, sighashByte: 0 };
  if (bytes[2] !== 0x02) return { valid: false, sighashByte: 0 };
  const rLen = bytes[3] ?? 0;
  if (rLen === 0 || 4 + rLen >= bytes.length - 2) return { valid: false, sighashByte: 0 };
  if (!isValidDerInt(bytes, 4, rLen)) return { valid: false, sighashByte: 0 };
  const sPos = 4 + rLen;
  if (bytes[sPos] !== 0x02) return { valid: false, sighashByte: 0 };
  const sLen = bytes[sPos + 1] ?? 0;
  if (sLen === 0 || sPos + 2 + sLen !== bytes.length - 1) {
    return { valid: false, sighashByte: 0 };
  }
  if (!isValidDerInt(bytes, sPos + 2, sLen)) return { valid: false, sighashByte: 0 };
  return { valid: true, sighashByte: bytes.at(-1) ?? 0 };
}

/** Validates BIP 341 Schnorr signature framing (64 bytes, or 65 bytes with valid non-zero sighash). */
function parseSchnorrSig(bytes: Uint8Array): {
  valid: boolean;
  sighashByte: number;
  invalidReason?: string;
} {
  if (bytes.length === 64) return { valid: true, sighashByte: 0x00 };
  if (bytes.length === 65) {
    const flag = bytes[64] ?? 0;
    if (flag === 0x00) {
      return {
        valid: false,
        sighashByte: 0x00,
        invalidReason: "65-byte Schnorr signature ends in 0x00 (BIP 341 forbids explicit DEFAULT)",
      };
    }
    const sh = sighashName(flag, true);
    if (sh.nonStandard) {
      return {
        valid: false,
        sighashByte: flag,
        invalidReason: `Invalid Schnorr sighash byte 0x${flag.toString(16).padStart(2, "0")}`,
      };
    }
    return { valid: true, sighashByte: flag };
  }
  return {
    valid: false,
    sighashByte: 0,
    invalidReason: "Schnorr signature must be 64 or 65 bytes",
  };
}

interface ScriptCommitmentResult {
  verifiedRedeemScript: Uint8Array | null;
  verifiedWitnessScript: Uint8Array | null;
  errors: string[];
}

/** Verifies PSBT redeemScript (P2SH HASH160) and witnessScript (P2WSH SHA256) commitments. */
function verifyScriptCommitments(
  spk: Uint8Array | null,
  redeemScript: Uint8Array | null,
  witnessScript: Uint8Array | null,
): ScriptCommitmentResult {
  const errors: string[] = [];
  if (spk === null) {
    return { verifiedRedeemScript: null, verifiedWitnessScript: null, errors };
  }
  const isP2sh = spk.length === 23 && spk[0] === 0xa9 && spk[1] === 20 && spk[22] === 0x87;
  const isP2wsh = spk.length === 34 && spk[0] === 0x00 && spk[1] === 32;

  let verifiedRedeemScript: Uint8Array | null = null;
  if (redeemScript !== null) {
    if (!isP2sh) {
      errors.push("redeemScript supplied for a non-P2SH locking script");
    } else if (bytesEqual(hash160(redeemScript), spk.subarray(2, 22))) {
      verifiedRedeemScript = redeemScript;
    } else {
      errors.push("redeemScript hash does not match the P2SH scriptPubKey");
    }
  }

  let verifiedWitnessScript: Uint8Array | null = null;
  if (witnessScript !== null) {
    let expectedHash: Uint8Array | null = null;
    if (isP2wsh) {
      expectedHash = spk.subarray(2, 34);
    } else if (
      verifiedRedeemScript !== null &&
      verifiedRedeemScript.length === 34 &&
      verifiedRedeemScript[0] === 0x00 &&
      verifiedRedeemScript[1] === 32
    ) {
      expectedHash = verifiedRedeemScript.subarray(2, 34);
    }
    if (expectedHash === null) {
      errors.push("witnessScript supplied for a script that is neither P2WSH nor P2SH-P2WSH");
    } else if (bytesEqual(sha256(witnessScript), expectedHash)) {
      verifiedWitnessScript = witnessScript;
    } else {
      errors.push("witnessScript hash does not match the P2WSH script hash");
    }
  }

  return { verifiedRedeemScript, verifiedWitnessScript, errors };
}

/** BIP 147: OP_CHECKMULTISIG's extra stack item must be empty. */
const NULLDUMMY_REASON = "Final multisig dummy element must be empty (BIP 147 NULLDUMMY).";

interface FinalCheckResult {
  valid: boolean;
  incompleteReason: string | null;
  observedSighashes: { flag: number; taproot: boolean }[];
  invalidSigReasons: string[];
  uninspected: boolean;
  /** HASH160-verified redeemScript extracted from `finalScriptSig` on P2SH spends, if present. */
  verifiedFinalRedeemScript: Uint8Array | null;
}

/** Validates finalized scriptSig/scriptWitness shape and inspects embedded sighash flags. */
function inspectFinalizedInput(
  finalScriptSig: Uint8Array | null,
  finalScriptWitness: readonly Uint8Array[] | null,
  utxo: TxOutputData | null,
): FinalCheckResult {
  const sig = finalScriptSig ?? new Uint8Array(0);
  const wit = finalScriptWitness ?? [];
  const observedSighashes: { flag: number; taproot: boolean }[] = [];
  const invalidSigReasons: string[] = [];
  let verifiedFinalRedeemScript: Uint8Array | null = null;

  const done = (
    valid: boolean,
    incompleteReason: string | null,
    uninspected: boolean,
  ): FinalCheckResult => {
    const finalValid = valid && invalidSigReasons.length === 0;
    const reason = finalValid
      ? null
      : (incompleteReason ?? invalidSigReasons[0] ?? "Invalid final signature.");
    return {
      valid: finalValid,
      incompleteReason: reason,
      observedSighashes,
      invalidSigReasons,
      uninspected,
      verifiedFinalRedeemScript,
    };
  };

  const spk = utxo?.script ?? null;
  const kind = utxo ? classify(utxo.scriptHex).kind : null;

  // Pay-to-Anchor (P2A) is validly anyone-can-spend with empty witness/scriptSig.
  if (kind === "anchor") {
    const ok = sig.length === 0 && wit.length === 0;
    return done(
      ok,
      ok ? null : "Pay-to-Anchor input should have empty scriptSig and witness.",
      false,
    );
  }

  // Empty final scriptSig and empty witness is never a valid finalized spend for other types.
  if (sig.length === 0 && wit.length === 0) {
    return done(false, "Final scriptSig and scriptWitness are both empty.", false);
  }

  const scanDerItems = (items: readonly Uint8Array[]) => {
    for (const item of items) {
      const der = parseDerSig(item);
      if (der.valid) observedSighashes.push({ flag: der.sighashByte, taproot: false });
    }
  };
  const checkDerItem = (item: Uint8Array, invalidMsg: string) => {
    const der = parseDerSig(item);
    if (der.valid) observedSighashes.push({ flag: der.sighashByte, taproot: false });
    else invalidSigReasons.push(invalidMsg);
  };
  const checkDerItems = (items: readonly Uint8Array[], invalidMsg: string) => {
    for (const item of items) checkDerItem(item, invalidMsg);
  };

  if (spk !== null && kind === "p2wpkh") {
    if (sig.length > 0 || wit.length !== 2) {
      return done(false, "Final P2WPKH witness must contain exactly signature and pubkey.", false);
    }
    const sigItem = wit[0] ?? new Uint8Array(0);
    const pkItem = wit[1] ?? new Uint8Array(0);
    checkDerItem(sigItem, "Final P2WPKH witness signature has invalid DER encoding.");
    if (
      (pkItem.length !== 33 && pkItem.length !== 65) ||
      !bytesEqual(hash160(pkItem), spk.subarray(2, 22))
    ) {
      return done(
        false,
        "Final P2WPKH witness pubkey does not match the locking script hash.",
        false,
      );
    }
    return done(true, null, false);
  }

  if (spk !== null && kind === "p2tr") {
    if (sig.length > 0 || wit.length === 0) {
      return done(
        false,
        "Final P2TR input must have empty scriptSig and non-empty witness.",
        false,
      );
    }
    // BIP 341: if witness has >= 2 items and the last item starts with 0x50, it is the annex.
    const lastWit = wit.at(-1);
    const hasAnnex =
      wit.length >= 2 && lastWit !== undefined && lastWit.length > 0 && lastWit[0] === 0x50;
    const stack = hasAnnex ? wit.slice(0, -1) : wit;
    if (stack.length === 1) {
      const schnorr = parseSchnorrSig(stack[0] ?? new Uint8Array(0));
      if (!schnorr.valid) {
        invalidSigReasons.push(schnorr.invalidReason ?? "Invalid P2TR key-path Schnorr signature.");
        return done(
          false,
          schnorr.invalidReason ?? "Invalid P2TR key-path Schnorr signature.",
          false,
        );
      }
      observedSighashes.push({ flag: schnorr.sighashByte, taproot: true });
      return done(true, null, false);
    }
    const control = stack.at(-1) ?? new Uint8Array(0);
    if (
      control.length < 33 ||
      control.length > MAX_TAPROOT_CONTROL_LEN ||
      (control.length - 33) % 32 !== 0
    ) {
      return done(false, "Final P2TR script-path control block has invalid length.", true);
    }
    // BIP 341: only leaf version 0xc0 defines BIP 342 Tapscript semantics; future leaf versions
    // remain uninspected so valid future spends keep transaction extraction.
    const leafVersion = (control[0] ?? 0) & 0xfe;
    const tapscript = stack.at(-2) ?? new Uint8Array(0);
    if (!taprootScriptPathCommits(control, tapscript, spk.subarray(2, 34))) {
      return done(
        false,
        "Final P2TR control block and script do not commit to the output key.",
        false,
      );
    }
    const simple = leafVersion === 0xc0 ? parseSimpleTapscriptThreshold(tapscript) : null;
    const args = stack.slice(0, -2);
    if (simple !== null) {
      if (args.length !== simple.n) {
        return done(
          false,
          `Final P2TR script-path witness must carry ${simple.n} signature slot${simple.n === 1 ? "" : "s"} (found ${args.length}).`,
          false,
        );
      }
      let validSchnorrCount = 0;
      for (const item of args) {
        // BIP 342: an empty stack item skips an unsigned key in OP_CHECKSIGADD; any non-empty
        // item must be a structurally valid 64- or 65-byte Schnorr signature.
        if (item.length === 0) continue;
        const schnorr = parseSchnorrSig(item);
        if (schnorr.valid) {
          validSchnorrCount++;
          observedSighashes.push({ flag: schnorr.sighashByte, taproot: true });
        } else {
          invalidSigReasons.push(schnorr.invalidReason ?? "Invalid Taproot script-path signature.");
        }
      }
      const thresholdOk = simple.exact
        ? validSchnorrCount === simple.m
        : validSchnorrCount >= simple.m;
      if (!thresholdOk) {
        return done(
          false,
          simple.exact
            ? `Final P2TR script-path witness requires exactly ${simple.m} valid signature${simple.m === 1 ? "" : "s"} (found ${validSchnorrCount}).`
            : `Final P2TR script-path witness carries fewer than ${simple.m} valid signature${simple.m === 1 ? "" : "s"}.`,
          false,
        );
      }
      return done(true, null, false);
    }
    // Custom (non-simple) Tapscript: stack items may be arbitrary preimages or data pushes, so
    // only record structurally valid Schnorr-shaped sighashes without rejecting non-signature data.
    for (const item of args) {
      if (item.length === 64 || item.length === 65) {
        const schnorr = parseSchnorrSig(item);
        if (schnorr.valid) observedSighashes.push({ flag: schnorr.sighashByte, taproot: true });
      }
    }
    return done(true, null, true);
  }

  if (spk !== null && kind === "p2wsh") {
    if (sig.length > 0 || wit.length === 0) {
      return done(
        false,
        "Final P2WSH input must have empty scriptSig and non-empty witness.",
        false,
      );
    }
    const ws = wit.at(-1) ?? new Uint8Array(0);
    if (!bytesEqual(sha256(ws), spk.subarray(2, 34))) {
      return done(
        false,
        "Final P2WSH witnessScript hash does not match the locking script.",
        false,
      );
    }
    const ms = parseBareMultisig(ws);
    if (ms !== null) {
      const sigItems = wit.slice(1, -1);
      if (sigItems.length !== ms.m) {
        return done(
          false,
          `Final P2WSH ${ms.m}-of-${ms.n} multisig must carry exactly ${ms.m} signatures.`,
          false,
        );
      }
      if ((wit[0]?.length ?? 0) !== 0) return done(false, NULLDUMMY_REASON, false);
      checkDerItems(sigItems, "Final P2WSH multisig contains invalid DER signature.");
      return done(true, null, false);
    }
    scanDerItems(wit.slice(0, -1));
    return done(true, null, true);
  }

  if (spk !== null && kind === "p2pkh") {
    if (sig.length === 0 || wit.length > 0) {
      return done(false, "Final P2PKH input must have non-empty scriptSig and no witness.", false);
    }
    const pushes = scriptDataPushes(sig);
    if (!pushes || pushes.length !== 2) {
      return done(false, "Final P2PKH scriptSig must push signature and pubkey.", false);
    }
    const sigItem = pushes[0] ?? new Uint8Array(0);
    const pkItem = pushes[1] ?? new Uint8Array(0);
    checkDerItem(sigItem, "Final P2PKH scriptSig has invalid DER signature.");
    if (
      (pkItem.length !== 33 && pkItem.length !== 65) ||
      !bytesEqual(hash160(pkItem), spk.subarray(3, 23))
    ) {
      return done(false, "Final P2PKH pubkey does not match the locking script hash.", false);
    }
    return done(true, null, false);
  }

  if (spk !== null && kind === "p2sh") {
    if (sig.length === 0) {
      return done(false, "Final P2SH input must have a non-empty scriptSig.", false);
    }
    const pushes = scriptDataPushes(sig);
    if (!pushes || pushes.length === 0) {
      return done(false, "Final P2SH scriptSig must be push-only.", false);
    }
    const redeem = pushes.at(-1) ?? new Uint8Array(0);
    if (!bytesEqual(hash160(redeem), spk.subarray(2, 22))) {
      return done(false, "Final P2SH redeemScript hash does not match the locking script.", false);
    }
    verifiedFinalRedeemScript = redeem;
    // Nested P2SH-P2WPKH
    if (redeem.length === 22 && redeem[0] === 0x00 && redeem[1] === 20) {
      if (pushes.length !== 1 || wit.length !== 2) {
        return done(
          false,
          "Final P2SH-P2WPKH input requires redeemScript push and 2 witness items.",
          false,
        );
      }
      const pkItem = wit[1] ?? new Uint8Array(0);
      checkDerItem(
        wit[0] ?? new Uint8Array(0),
        "Final P2SH-P2WPKH witness has invalid DER signature.",
      );
      if (
        (pkItem.length !== 33 && pkItem.length !== 65) ||
        !bytesEqual(hash160(pkItem), redeem.subarray(2, 22))
      ) {
        return done(
          false,
          "Final P2SH-P2WPKH witness pubkey does not match redeemScript hash.",
          false,
        );
      }
      return done(true, null, false);
    }
    // Nested P2SH-P2WSH
    if (redeem.length === 34 && redeem[0] === 0x00 && redeem[1] === 32) {
      if (pushes.length !== 1 || wit.length === 0) {
        return done(
          false,
          "Final P2SH-P2WSH input requires redeemScript push and non-empty witness.",
          false,
        );
      }
      const ws = wit.at(-1) ?? new Uint8Array(0);
      if (!bytesEqual(sha256(ws), redeem.subarray(2, 34))) {
        return done(
          false,
          "Final P2SH-P2WSH witnessScript hash does not match redeemScript.",
          false,
        );
      }
      const ms = parseBareMultisig(ws);
      if (ms !== null) {
        const sigItems = wit.slice(1, -1);
        if (sigItems.length !== ms.m) {
          return done(
            false,
            `Final P2SH-P2WSH ${ms.m}-of-${ms.n} multisig must carry exactly ${ms.m} signatures.`,
            false,
          );
        }
        if ((wit[0]?.length ?? 0) !== 0) return done(false, NULLDUMMY_REASON, false);
        checkDerItems(sigItems, "Final P2SH-P2WSH multisig has invalid DER signature.");
        return done(true, null, false);
      }
      scanDerItems(wit.slice(0, -1));
      return done(true, null, true);
    }
    // Legacy P2SH multisig
    const ms = parseBareMultisig(redeem);
    if (ms !== null) {
      const sigPushes = pushes.slice(1, -1);
      if (wit.length > 0 || sigPushes.length !== ms.m) {
        return done(
          false,
          `Final P2SH ${ms.m}-of-${ms.n} multisig must carry exactly ${ms.m} signatures.`,
          false,
        );
      }
      if ((pushes[0]?.length ?? 0) !== 0) return done(false, NULLDUMMY_REASON, false);
      checkDerItems(sigPushes, "Final P2SH multisig has invalid DER signature.");
      return done(true, null, false);
    }
    scanDerItems(pushes.slice(0, -1));
    scanDerItems(wit);
    return done(true, null, true);
  }

  // Unknown script or missing UTXO: heuristically scan for DER/Schnorr sigs and flag uninspected.
  const pushes = sig.length > 0 ? scriptDataPushes(sig) : null;
  if (pushes) scanDerItems(pushes);
  scanDerItems(wit);
  if (wit.length === 1 && (wit[0]?.length === 64 || wit[0]?.length === 65)) {
    const schnorr = parseSchnorrSig(wit[0]);
    if (schnorr.valid) observedSighashes.push({ flag: schnorr.sighashByte, taproot: true });
    else invalidSigReasons.push(schnorr.invalidReason ?? "Invalid Schnorr signature.");
  }
  return done(true, null, true);
}

function hasFinalFields(inp: PsbtInput): boolean {
  return inp.finalScriptSigHex !== null || inp.finalScriptWitness !== null;
}

function inferNetworkFromPath(path: readonly number[]): AddressNetwork | null {
  // BIP 44 / 49 / 84 / 86 / 48: coin type is index 1 (0' = mainnet, 1' = testnet/signet/regtest).
  const purpose = path[0];
  const coinType = path[1];
  if (
    purpose !== undefined &&
    coinType !== undefined &&
    purpose >= HARDENED_OFFSET &&
    coinType >= HARDENED_OFFSET
  ) {
    const p = purpose - HARDENED_OFFSET;
    if (p === 44 || p === 48 || p === 49 || p === 84 || p === 86) {
      const c = coinType - HARDENED_OFFSET;
      if (c === 0) return "mainnet";
      if (c === 1) return "testnet";
    }
  }
  return null;
}

function expectEmptyKey(keyData: Uint8Array, field: string): void {
  if (keyData.length > 0) {
    throw new BinaryError("malformed", `Unexpected key data on ${field}.`);
  }
}

function readExactU32(value: Uint8Array, field: string): number {
  if (value.length !== 4) {
    throw new BinaryError("malformed", `${field} must be 4 bytes.`);
  }
  return new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(0, true);
}

function readExactI32(value: Uint8Array, field: string): number {
  if (value.length !== 4) {
    throw new BinaryError("malformed", `${field} must be 4 bytes.`);
  }
  return new DataView(value.buffer, value.byteOffset, value.byteLength).getInt32(0, true);
}

// ---- Main PSBT parser ---------------------------------------------------------------------------

/** Parses a PSBT from pasted Base64 or Hex text (including common JSON/quoted/`psbt:` wrappers). Never throws. */
export function parsePsbtText(raw: string): PsbtParseResult {
  const unwrapped = unwrapPsbtText(raw);
  const clean = unwrapped.replaceAll(/\s+/g, "");
  if (clean.length === 0) {
    return { ok: false, code: "not_psbt", message: "No PSBT data provided." };
  }
  if (/^70736274ff/i.test(clean)) {
    if (clean.length > MAX_PSBT_BYTES * 2) {
      return { ok: false, code: "too_large", message: "This PSBT is larger than the 1 MB limit." };
    }
    if (clean.length % 2 !== 0) {
      return { ok: false, code: "malformed", message: "Hex PSBT has an odd number of hex digits." };
    }
    if (!/^[0-9a-f]+$/i.test(clean)) {
      return { ok: false, code: "malformed", message: "Invalid hex characters in PSBT." };
    }
    const bytes = fromHex(clean);
    if (!bytes) return { ok: false, code: "malformed", message: "Invalid hex characters in PSBT." };
    return parsePsbtBytes(bytes, "hex");
  }
  if (clean.startsWith("cHNidP")) {
    if (clean.length > Math.ceil((MAX_PSBT_BYTES * 4) / 3) + 4) {
      return { ok: false, code: "too_large", message: "This PSBT is larger than the 1 MB limit." };
    }
    if (!/^cHNidP[89+/\-_][A-Za-z0-9+/\-_]*={0,2}$/.test(clean)) {
      return {
        ok: false,
        code: "malformed",
        message: "Damaged or invalid Base64 characters in PSBT.",
      };
    }
    const bytes = decodeBase64(clean);
    if (!bytes) {
      return { ok: false, code: "malformed", message: "Invalid Base64 characters in PSBT." };
    }
    return parsePsbtBytes(bytes, "base64");
  }
  if (mentionsPsbt(raw)) {
    return {
      ok: false,
      code: "malformed",
      message:
        "Damaged or incomplete PSBT — kept locally in your browser and not sent to the server.",
    };
  }
  return { ok: false, code: "not_psbt", message: "Not a PSBT." };
}

/** Parses raw PSBT bytes (from Base64, Hex, or a `.psbt` file). Never throws. */
export function parsePsbtBytes(
  bytes: Uint8Array,
  source: "base64" | "hex" | "file",
): PsbtParseResult {
  if (bytes.length > MAX_PSBT_BYTES) {
    return { ok: false, code: "too_large", message: "This PSBT is larger than the 1 MB limit." };
  }
  if (bytes.length < 5 || MAGIC.some((m, i) => bytes[i] !== m)) {
    return {
      ok: false,
      code: "not_psbt",
      message: "Missing PSBT magic header (expected 70736274ff / cHNidP8).",
    };
  }
  try {
    return parsePsbtInner(bytes, source);
  } catch (e) {
    if (e instanceof BinaryError) {
      return { ok: false, code: e.code, message: e.message };
    }
    return { ok: false, code: "malformed", message: "The PSBT could not be parsed." };
  }
}

function parsePsbtInner(bytes: Uint8Array, source: "base64" | "hex" | "file"): ParsedPsbt {
  const r = createReader(bytes);
  r.slice(5); // magic

  const globalEntries = readMap(r);
  let psbtVersionNum = 0;
  let unsignedTx: ParsedTx | null = null;
  let v2TxVersion: number | null = null;
  let fallbackLocktime: number | null = null;
  let v2InputCount: number | null = null;
  let v2OutputCount: number | null = null;
  let modifiable: ParsedPsbt["modifiable"] = null;
  const xpubs: GlobalXpub[] = [];
  const globalProprietary: ProprietaryField[] = [];
  const globalUnknown: UnknownField[] = [];
  let hasV2GlobalField = false;

  for (const e of globalEntries) {
    switch (e.keyType) {
      case 0x00: {
        expectEmptyKey(e.keyData, "PSBT_GLOBAL_UNSIGNED_TX");
        unsignedTx = parseTransaction(e.value, false);
        for (const inp of unsignedTx.vin) {
          if (inp.scriptSig.length > 0) {
            throw new BinaryError(
              "malformed",
              "PSBT v0 unsigned transaction must have empty scriptSigs.",
            );
          }
        }
        break;
      }
      case 0x01: {
        const decoded = decodeGlobalXpubKey(e.keyData);
        if (!decoded) {
          throw new BinaryError(
            "malformed",
            "PSBT_GLOBAL_XPUB key must be a 78-byte extended public key with a valid secp256k1 key.",
          );
        }
        const origin = parseOriginValue(e.value);
        xpubs.push({
          xpub: decoded.encoded,
          network: decoded.network,
          fingerprint: origin.fingerprint,
          path: origin.path,
          pathText: formatBip32Path(origin.path),
        });
        break;
      }
      case 0x02: {
        expectEmptyKey(e.keyData, "PSBT_GLOBAL_TX_VERSION");
        v2TxVersion = readExactI32(e.value, "PSBT_GLOBAL_TX_VERSION");
        hasV2GlobalField = true;
        break;
      }
      case 0x03: {
        expectEmptyKey(e.keyData, "PSBT_GLOBAL_FALLBACK_LOCKTIME");
        fallbackLocktime = readExactU32(e.value, "PSBT_GLOBAL_FALLBACK_LOCKTIME");
        hasV2GlobalField = true;
        break;
      }
      case 0x04: {
        expectEmptyKey(e.keyData, "PSBT_GLOBAL_INPUT_COUNT");
        const cr = createReader(e.value);
        v2InputCount = cr.compactSize();
        if (cr.remaining() !== 0) {
          throw new BinaryError("malformed", "Trailing bytes in PSBT_GLOBAL_INPUT_COUNT.");
        }
        hasV2GlobalField = true;
        break;
      }
      case 0x05: {
        expectEmptyKey(e.keyData, "PSBT_GLOBAL_OUTPUT_COUNT");
        const cr = createReader(e.value);
        v2OutputCount = cr.compactSize();
        if (cr.remaining() !== 0) {
          throw new BinaryError("malformed", "Trailing bytes in PSBT_GLOBAL_OUTPUT_COUNT.");
        }
        hasV2GlobalField = true;
        break;
      }
      case 0x06: {
        expectEmptyKey(e.keyData, "PSBT_GLOBAL_TX_MODIFIABLE");
        if (e.value.length !== 1) {
          throw new BinaryError("malformed", "PSBT_GLOBAL_TX_MODIFIABLE must be 1 byte.");
        }
        const flags = e.value[0] ?? 0;
        modifiable = {
          inputsModifiable: (flags & 0x01) !== 0,
          outputsModifiable: (flags & 0x02) !== 0,
          hasSighashSingle: (flags & 0x04) !== 0,
        };
        hasV2GlobalField = true;
        break;
      }
      case 0xfb: {
        expectEmptyKey(e.keyData, "PSBT_GLOBAL_VERSION");
        psbtVersionNum = readExactU32(e.value, "PSBT_GLOBAL_VERSION");
        break;
      }
      case 0xfc: {
        globalProprietary.push(parseProprietary(e.keyData, e.value));
        break;
      }
      default: {
        globalUnknown.push({
          type: e.keyType,
          keyDataHex: toHex(e.keyData),
          valueBytes: e.value.length,
        });
      }
    }
  }

  if (psbtVersionNum !== 0 && psbtVersionNum !== 2) {
    throw new BinaryError(
      "unsupported_version",
      `Unsupported PSBT version ${psbtVersionNum} (only v0 and v2 are defined).`,
    );
  }
  const psbtVersion: 0 | 2 = psbtVersionNum;

  let inputCount: number;
  let outputCount: number;
  let txVersion: number;

  if (psbtVersion === 0) {
    if (!unsignedTx) {
      throw new BinaryError("malformed", "PSBT v0 is missing PSBT_GLOBAL_UNSIGNED_TX.");
    }
    if (hasV2GlobalField) {
      throw new BinaryError("malformed", "PSBT v0 cannot contain PSBT v2 global fields.");
    }
    inputCount = unsignedTx.vin.length;
    outputCount = unsignedTx.vout.length;
    txVersion = unsignedTx.version;
  } else {
    if (unsignedTx !== null) {
      throw new BinaryError("malformed", "PSBT v2 must not contain PSBT_GLOBAL_UNSIGNED_TX.");
    }
    if (v2TxVersion === null || v2InputCount === null || v2OutputCount === null) {
      throw new BinaryError(
        "malformed",
        "PSBT v2 requires TX_VERSION, INPUT_COUNT, and OUTPUT_COUNT in the global map.",
      );
    }
    // BIP 370 Creator rule: TX_VERSION >= 2 is required when inputs/outputs are modifiable for
    // collaborative construction, while non-modifiable v2 PSBTs may carry a v1 transaction.
    if (
      v2TxVersion < 2 &&
      modifiable !== null &&
      (modifiable.inputsModifiable || modifiable.outputsModifiable)
    ) {
      throw new BinaryError("malformed", "Modifiable PSBT v2 requires transaction version >= 2.");
    }
    if (v2InputCount > MAX_IO || v2OutputCount > MAX_IO) {
      throw new BinaryError("malformed", "PSBT input or output count exceeds safety limit.");
    }
    inputCount = v2InputCount;
    outputCount = v2OutputCount;
    txVersion = v2TxVersion;
  }

  // ---- Input maps -------------------------------------------------------------------------------
  const inputs: PsbtInput[] = [];
  const rawInputPrevTxids: Uint8Array[] = [];
  const rawFinalScriptSigs: (Uint8Array | null)[] = [];
  const rawFinalWitnesses: (Uint8Array[] | null)[] = [];

  for (let i = 0; i < inputCount; i++) {
    const entries = readMap(r);
    const baseIn = unsignedTx?.vin[i];
    let prevTxidRaw: Uint8Array | null = baseIn
      ? reversed(fromHex(baseIn.txid) ?? new Uint8Array(32))
      : null;
    let txid = baseIn?.txid ?? "";
    let vout: number | null = baseIn ? baseIn.vout : null;
    let sequence = baseIn ? baseIn.sequence : 0xffff_ffff;
    let witnessUtxo: TxOutputData | null = null;
    let nonWitnessTx: ParsedTx | null = null;
    let sighashType: number | null = null;
    const partialSigs: PartialSig[] = [];
    let redeemScript: Uint8Array | null = null;
    let witnessScript: Uint8Array | null = null;
    const bip32Derivations: Bip32Origin[] = [];
    let finalScriptSig: Uint8Array | null = null;
    let finalScriptWitness: Uint8Array[] | null = null;
    const preimages: HashPreimage[] = [];
    let requiredTimeLocktime: number | null = null;
    let requiredHeightLocktime: number | null = null;
    let tapKeySig: PsbtInput["tapKeySig"] = null;
    const tapScriptSigs: TapScriptSig[] = [];
    const tapLeafScripts: TapLeafScript[] = [];
    let tapInternalKeyHex: string | null = null;
    let tapMerkleRootHex: string | null = null;
    const musig2ParticipantPubkeys: { aggPubkey: string; participants: string[] }[] = [];
    const musig2NonceEntries: Musig2Nonce[] = [];
    const musig2PartialSigEntries: Musig2PartialSig[] = [];
    const proprietary: ProprietaryField[] = [];
    const unknown: UnknownField[] = [];

    for (const e of entries) {
      switch (e.keyType) {
        case 0x00: {
          expectEmptyKey(e.keyData, "PSBT_IN_NON_WITNESS_UTXO");
          nonWitnessTx = parseTransaction(e.value, true);
          break;
        }
        case 0x01: {
          expectEmptyKey(e.keyData, "PSBT_IN_WITNESS_UTXO");
          const ur = createReader(e.value);
          const value = ur.sats();
          const script = ur.varBytes();
          if (ur.remaining() !== 0) {
            throw new BinaryError("malformed", "Trailing bytes in PSBT_IN_WITNESS_UTXO.");
          }
          witnessUtxo = { value, script, scriptHex: toHex(script) };
          break;
        }
        case 0x02: {
          if (e.keyData.length !== 33 && e.keyData.length !== 65) {
            throw new BinaryError(
              "malformed",
              "PSBT_IN_PARTIAL_SIG pubkey must be 33 or 65 bytes.",
            );
          }
          if (e.value.length < 2) {
            throw new BinaryError("malformed", "PSBT_IN_PARTIAL_SIG signature is too short.");
          }
          const flag = e.value.at(-1) ?? 0;
          const sh = sighashName(flag, false);
          partialSigs.push({
            pubkey: toHex(e.keyData),
            sigHex: toHex(e.value),
            sighashByte: flag,
            sighashName: sh.name,
            nonStandardSighash: sh.nonStandard,
          });
          break;
        }
        case 0x03: {
          expectEmptyKey(e.keyData, "PSBT_IN_SIGHASH_TYPE");
          sighashType = readExactU32(e.value, "PSBT_IN_SIGHASH_TYPE");
          break;
        }
        case 0x04: {
          expectEmptyKey(e.keyData, "PSBT_IN_REDEEM_SCRIPT");
          redeemScript = e.value;
          break;
        }
        case 0x05: {
          expectEmptyKey(e.keyData, "PSBT_IN_WITNESS_SCRIPT");
          witnessScript = e.value;
          break;
        }
        case 0x06: {
          if (e.keyData.length !== 33 && e.keyData.length !== 65) {
            throw new BinaryError(
              "malformed",
              "PSBT_IN_BIP32_DERIVATION pubkey must be 33 or 65 bytes.",
            );
          }
          const origin = parseOriginValue(e.value);
          bip32Derivations.push({
            pubkey: toHex(e.keyData),
            fingerprint: origin.fingerprint,
            path: origin.path,
            pathText: formatBip32Path(origin.path),
          });
          break;
        }
        case 0x07: {
          expectEmptyKey(e.keyData, "PSBT_IN_FINAL_SCRIPTSIG");
          finalScriptSig = e.value;
          break;
        }
        case 0x08: {
          expectEmptyKey(e.keyData, "PSBT_IN_FINAL_SCRIPTWITNESS");
          finalScriptWitness = parseWitnessStack(e.value);
          break;
        }
        case 0x0a:
        case 0x0b:
        case 0x0c:
        case 0x0d: {
          const kind: HashPreimage["kind"] =
            e.keyType === 0x0a
              ? "ripemd160"
              : e.keyType === 0x0b
                ? "sha256"
                : e.keyType === 0x0c
                  ? "hash160"
                  : "hash256";
          const expectedLen = kind === "ripemd160" || kind === "hash160" ? 20 : 32;
          if (e.keyData.length !== expectedLen) {
            throw new BinaryError("malformed", `Invalid ${kind} hash length in PSBT input.`);
          }
          preimages.push({ kind, hashHex: toHex(e.keyData), preimageHex: toHex(e.value) });
          break;
        }
        case 0x0e: {
          if (psbtVersion === 0) {
            throw new BinaryError("malformed", "PSBT v0 cannot contain PSBT_IN_PREVIOUS_TXID.");
          }
          expectEmptyKey(e.keyData, "PSBT_IN_PREVIOUS_TXID");
          if (e.value.length !== 32) {
            throw new BinaryError("malformed", "PSBT_IN_PREVIOUS_TXID must be 32 bytes.");
          }
          prevTxidRaw = e.value;
          txid = toHex(reversed(e.value));
          break;
        }
        case 0x0f: {
          if (psbtVersion === 0) {
            throw new BinaryError("malformed", "PSBT v0 cannot contain PSBT_IN_OUTPUT_INDEX.");
          }
          expectEmptyKey(e.keyData, "PSBT_IN_OUTPUT_INDEX");
          vout = readExactU32(e.value, "PSBT_IN_OUTPUT_INDEX");
          break;
        }
        case 0x10: {
          if (psbtVersion === 0) {
            throw new BinaryError("malformed", "PSBT v0 cannot contain PSBT_IN_SEQUENCE.");
          }
          expectEmptyKey(e.keyData, "PSBT_IN_SEQUENCE");
          sequence = readExactU32(e.value, "PSBT_IN_SEQUENCE");
          break;
        }
        case 0x11: {
          if (psbtVersion === 0) {
            throw new BinaryError(
              "malformed",
              "PSBT v0 cannot contain PSBT_IN_REQUIRED_TIME_LOCKTIME.",
            );
          }
          expectEmptyKey(e.keyData, "PSBT_IN_REQUIRED_TIME_LOCKTIME");
          const t = readExactU32(e.value, "PSBT_IN_REQUIRED_TIME_LOCKTIME");
          if (t < LOCKTIME_THRESHOLD) {
            throw new BinaryError("malformed", "REQUIRED_TIME_LOCKTIME must be >= 500 000 000.");
          }
          requiredTimeLocktime = t;
          break;
        }
        case 0x12: {
          if (psbtVersion === 0) {
            throw new BinaryError(
              "malformed",
              "PSBT v0 cannot contain PSBT_IN_REQUIRED_HEIGHT_LOCKTIME.",
            );
          }
          expectEmptyKey(e.keyData, "PSBT_IN_REQUIRED_HEIGHT_LOCKTIME");
          const h = readExactU32(e.value, "PSBT_IN_REQUIRED_HEIGHT_LOCKTIME");
          if (h === 0 || h >= LOCKTIME_THRESHOLD) {
            throw new BinaryError(
              "malformed",
              "REQUIRED_HEIGHT_LOCKTIME must be in 1..499 999 999.",
            );
          }
          requiredHeightLocktime = h;
          break;
        }
        case 0x13: {
          expectEmptyKey(e.keyData, "PSBT_IN_TAP_KEY_SIG");
          if (e.value.length !== 64 && e.value.length !== 65) {
            throw new BinaryError("malformed", "PSBT_IN_TAP_KEY_SIG must be 64 or 65 bytes.");
          }
          const flag = e.value.length === 65 ? (e.value[64] ?? 0) : 0x00;
          const sh = sighashName(flag, true);
          tapKeySig = {
            sigHex: toHex(e.value),
            sighashByte: flag,
            sighashName: sh.name,
            nonStandardSighash: sh.nonStandard || (e.value.length === 65 && flag === 0x00),
          };
          break;
        }
        case 0x14: {
          if (e.keyData.length !== 64) {
            throw new BinaryError("malformed", "PSBT_IN_TAP_SCRIPT_SIG key must be 64 bytes.");
          }
          if (e.value.length !== 64 && e.value.length !== 65) {
            throw new BinaryError(
              "malformed",
              "PSBT_IN_TAP_SCRIPT_SIG value must be 64 or 65 bytes.",
            );
          }
          const flag = e.value.length === 65 ? (e.value[64] ?? 0) : 0x00;
          const sh = sighashName(flag, true);
          tapScriptSigs.push({
            xonlyPubkey: toHex(e.keyData.subarray(0, 32)),
            leafHash: toHex(e.keyData.subarray(32, 64)),
            sigHex: toHex(e.value),
            sighashByte: flag,
            sighashName: sh.name,
            nonStandardSighash: sh.nonStandard || (e.value.length === 65 && flag === 0x00),
          });
          break;
        }
        case 0x15: {
          if (
            e.keyData.length < 33 ||
            e.keyData.length > MAX_TAPROOT_CONTROL_LEN ||
            (e.keyData.length - 33) % 32 !== 0 ||
            e.value.length === 0
          ) {
            throw new BinaryError(
              "malformed",
              "Invalid PSBT_IN_TAP_LEAF_SCRIPT control block or script.",
            );
          }
          tapLeafScripts.push({
            controlBlockHex: toHex(e.keyData),
            leafVersion: e.value.at(-1) ?? 0,
            scriptHex: toHex(e.value.subarray(0, -1)),
          });
          break;
        }
        case 0x16: {
          if (e.keyData.length !== 32) {
            throw new BinaryError(
              "malformed",
              "PSBT_IN_TAP_BIP32_DERIVATION key must be 32 bytes.",
            );
          }
          const origin = parseTapOriginValue(e.value);
          bip32Derivations.push({
            pubkey: toHex(e.keyData),
            fingerprint: origin.fingerprint,
            path: origin.path,
            pathText: formatBip32Path(origin.path),
            leafHashes: origin.leafHashes,
          });
          break;
        }
        case 0x17: {
          expectEmptyKey(e.keyData, "PSBT_IN_TAP_INTERNAL_KEY");
          if (e.value.length !== 32) {
            throw new BinaryError("malformed", "PSBT_IN_TAP_INTERNAL_KEY must be 32 bytes.");
          }
          tapInternalKeyHex = toHex(e.value);
          break;
        }
        case 0x18: {
          expectEmptyKey(e.keyData, "PSBT_IN_TAP_MERKLE_ROOT");
          if (e.value.length !== 32) {
            throw new BinaryError("malformed", "PSBT_IN_TAP_MERKLE_ROOT must be 32 bytes.");
          }
          tapMerkleRootHex = toHex(e.value);
          break;
        }
        case 0x1a: {
          musig2ParticipantPubkeys.push(parseMusig2Participants(e.keyData, e.value));
          break;
        }
        case 0x1b: {
          musig2NonceEntries.push(parseMusig2PubNonce(e.keyData, e.value));
          break;
        }
        case 0x1c: {
          musig2PartialSigEntries.push(parseMusig2PartialSig(e.keyData, e.value));
          break;
        }
        case 0xfc: {
          proprietary.push(parseProprietary(e.keyData, e.value));
          break;
        }
        default: {
          unknown.push({
            type: e.keyType,
            keyDataHex: toHex(e.keyData),
            valueBytes: e.value.length,
          });
        }
      }
    }

    if (psbtVersion === 2 && (!prevTxidRaw || vout === null)) {
      throw new BinaryError(
        "malformed",
        `PSBT v2 input #${i} is missing PREVIOUS_TXID or OUTPUT_INDEX.`,
      );
    }
    const resolvedVout = vout ?? 0;
    rawInputPrevTxids.push(prevTxidRaw ?? new Uint8Array(32));
    rawFinalScriptSigs.push(finalScriptSig);
    rawFinalWitnesses.push(finalScriptWitness);

    const nonWitnessTxidMismatch = nonWitnessTx !== null && nonWitnessTx.txid !== txid;
    const nonWitnessOut =
      nonWitnessTx !== null && !nonWitnessTxidMismatch
        ? (nonWitnessTx.vout[resolvedVout] ?? null)
        : null;
    const nonWitnessVoutOob =
      nonWitnessTx !== null && !nonWitnessTxidMismatch && nonWitnessOut === null;
    const utxoMismatch =
      witnessUtxo !== null &&
      nonWitnessOut !== null &&
      (witnessUtxo.value !== nonWitnessOut.value ||
        witnessUtxo.scriptHex !== nonWitnessOut.scriptHex);

    // Prefer the txid-verified NON_WITNESS_UTXO over claimed WITNESS_UTXO. If NON_WITNESS_UTXO
    // failed verification (wrong txid or OOB vout), do not fall back to an unverified WITNESS_UTXO.
    let utxo: TxOutputData | null;
    let embeddedUtxoKind: PsbtInput["embeddedUtxoKind"];
    if (nonWitnessTxidMismatch || nonWitnessVoutOob) {
      utxo = null;
      embeddedUtxoKind = "none";
    } else if (nonWitnessOut !== null) {
      utxo = nonWitnessOut;
      embeddedUtxoKind = "non_witness_utxo";
    } else if (witnessUtxo === null) {
      utxo = null;
      embeddedUtxoKind = "none";
    } else {
      utxo = witnessUtxo;
      embeddedUtxoKind = "witness_utxo";
    }

    const isTaproot =
      (utxo !== null && classify(utxo.scriptHex).kind === "p2tr") ||
      (utxo === null &&
        (tapKeySig !== null ||
          tapScriptSigs.length > 0 ||
          tapLeafScripts.length > 0 ||
          tapInternalKeyHex !== null ||
          tapMerkleRootHex !== null));
    const resolvedSighashName =
      sighashType === null ? null : sighashName(sighashType, isTaproot).name;

    const commitments = verifyScriptCommitments(utxo?.script ?? null, redeemScript, witnessScript);
    const msParsed =
      (commitments.verifiedWitnessScript
        ? parseBareMultisig(commitments.verifiedWitnessScript)
        : null) ??
      (commitments.verifiedRedeemScript
        ? parseBareMultisig(commitments.verifiedRedeemScript)
        : null) ??
      (utxo === null && witnessScript ? parseBareMultisig(witnessScript) : null) ??
      (utxo === null && redeemScript ? parseBareMultisig(redeemScript) : null);
    const ms: readonly [number, number] | null = msParsed ? [msParsed.m, msParsed.n] : null;

    const hasFinalField = finalScriptSig !== null || finalScriptWitness !== null;
    const finalCheck = hasFinalField
      ? inspectFinalizedInput(finalScriptSig, finalScriptWitness, utxo)
      : null;
    const finalized = finalCheck !== null && finalCheck.valid;
    const finalizedInvalid = finalCheck !== null && !finalCheck.valid;

    inputs.push({
      index: i,
      txid,
      vout: resolvedVout,
      sequence,
      utxo,
      embeddedUtxoKind,
      hasWitnessUtxo: witnessUtxo !== null,
      hasNonWitnessUtxo: nonWitnessTx !== null,
      nonWitnessTxidMismatch,
      nonWitnessVoutOob,
      utxoMismatch,
      sighashType,
      sighashName: resolvedSighashName,
      partialSigs,
      redeemScriptHex: redeemScript ? toHex(redeemScript) : null,
      witnessScriptHex: witnessScript ? toHex(witnessScript) : null,
      bip32Derivations,
      finalScriptSigHex: finalScriptSig ? toHex(finalScriptSig) : null,
      finalScriptWitness: finalScriptWitness ? finalScriptWitness.map((w) => toHex(w)) : null,
      finalized,
      finalizedInvalid,
      finalizedInvalidReason: finalCheck?.incompleteReason ?? null,
      preimages,
      requiredTimeLocktime,
      requiredHeightLocktime,
      tapKeySig,
      tapScriptSigs,
      tapLeafScripts,
      tapInternalKeyHex,
      tapMerkleRootHex,
      musig2ParticipantPubkeys,
      musig2PubNonces: musig2NonceEntries.length,
      musig2PartialSigs: musig2PartialSigEntries.length,
      musig2NonceEntries,
      musig2PartialSigEntries,
      multisig: ms,
      proprietary,
      unknown,
    });
  }

  // ---- Output maps ------------------------------------------------------------------------------
  const outputs: PsbtOutput[] = [];
  for (let i = 0; i < outputCount; i++) {
    const entries = readMap(r);
    const baseOut = unsignedTx?.vout[i];
    let value: number | null = baseOut ? baseOut.value : null;
    let script: Uint8Array | null = baseOut ? baseOut.script : null;
    let redeemScriptHex: string | null = null;
    let witnessScriptHex: string | null = null;
    const bip32Derivations: Bip32Origin[] = [];
    let tapInternalKeyHex: string | null = null;
    let tapTree: TapTreeLeaf[] = [];
    const musig2ParticipantPubkeys: { aggPubkey: string; participants: string[] }[] = [];
    const proprietary: ProprietaryField[] = [];
    const unknown: UnknownField[] = [];

    for (const e of entries) {
      switch (e.keyType) {
        case 0x00: {
          expectEmptyKey(e.keyData, "PSBT_OUT_REDEEM_SCRIPT");
          redeemScriptHex = toHex(e.value);
          break;
        }
        case 0x01: {
          expectEmptyKey(e.keyData, "PSBT_OUT_WITNESS_SCRIPT");
          witnessScriptHex = toHex(e.value);
          break;
        }
        case 0x02: {
          if (e.keyData.length !== 33 && e.keyData.length !== 65) {
            throw new BinaryError(
              "malformed",
              "PSBT_OUT_BIP32_DERIVATION pubkey must be 33 or 65 bytes.",
            );
          }
          const origin = parseOriginValue(e.value);
          bip32Derivations.push({
            pubkey: toHex(e.keyData),
            fingerprint: origin.fingerprint,
            path: origin.path,
            pathText: formatBip32Path(origin.path),
          });
          break;
        }
        case 0x03: {
          if (psbtVersion === 0) {
            throw new BinaryError("malformed", "PSBT v0 cannot contain PSBT_OUT_AMOUNT.");
          }
          expectEmptyKey(e.keyData, "PSBT_OUT_AMOUNT");
          const vr = createReader(e.value);
          value = vr.sats();
          if (vr.remaining() !== 0) {
            throw new BinaryError("malformed", "PSBT_OUT_AMOUNT must be 8 bytes.");
          }
          break;
        }
        case 0x04: {
          if (psbtVersion === 0) {
            throw new BinaryError("malformed", "PSBT v0 cannot contain PSBT_OUT_SCRIPT.");
          }
          expectEmptyKey(e.keyData, "PSBT_OUT_SCRIPT");
          script = e.value;
          break;
        }
        case 0x05: {
          expectEmptyKey(e.keyData, "PSBT_OUT_TAP_INTERNAL_KEY");
          if (e.value.length !== 32) {
            throw new BinaryError("malformed", "PSBT_OUT_TAP_INTERNAL_KEY must be 32 bytes.");
          }
          tapInternalKeyHex = toHex(e.value);
          break;
        }
        case 0x06: {
          expectEmptyKey(e.keyData, "PSBT_OUT_TAP_TREE");
          tapTree = parseTapTree(e.value);
          break;
        }
        case 0x07: {
          if (e.keyData.length !== 32) {
            throw new BinaryError(
              "malformed",
              "PSBT_OUT_TAP_BIP32_DERIVATION key must be 32 bytes.",
            );
          }
          const origin = parseTapOriginValue(e.value);
          bip32Derivations.push({
            pubkey: toHex(e.keyData),
            fingerprint: origin.fingerprint,
            path: origin.path,
            pathText: formatBip32Path(origin.path),
            leafHashes: origin.leafHashes,
          });
          break;
        }
        case 0x08: {
          musig2ParticipantPubkeys.push(parseMusig2Participants(e.keyData, e.value));
          break;
        }
        case 0xfc: {
          proprietary.push(parseProprietary(e.keyData, e.value));
          break;
        }
        default: {
          unknown.push({
            type: e.keyType,
            keyDataHex: toHex(e.keyData),
            valueBytes: e.value.length,
          });
        }
      }
    }

    if (psbtVersion === 2 && (value === null || script === null)) {
      throw new BinaryError("malformed", `PSBT v2 output #${i} is missing AMOUNT or SCRIPT.`);
    }
    const resolvedScript = script ?? new Uint8Array(0);
    outputs.push({
      index: i,
      value: value ?? 0,
      script: resolvedScript,
      scriptHex: toHex(resolvedScript),
      redeemScriptHex,
      witnessScriptHex,
      bip32Derivations,
      tapInternalKeyHex,
      tapTree,
      musig2ParticipantPubkeys,
      proprietary,
      unknown,
    });
  }

  if (r.remaining() !== 0) {
    throw new BinaryError("malformed", "Unexpected trailing bytes after PSBT output maps.");
  }

  // ---- Locktime resolution (BIP 370 for v2) -----------------------------------------------------
  let locktime = unsignedTx ? unsignedTx.locktime : (fallbackLocktime ?? 0);
  let locktimeConflict = false;
  if (psbtVersion === 2) {
    const constrained = inputs.filter(
      (inp) => inp.requiredHeightLocktime !== null || inp.requiredTimeLocktime !== null,
    );
    if (constrained.length > 0) {
      if (constrained.every((inp) => inp.requiredHeightLocktime !== null)) {
        locktime = Math.max(...constrained.map((inp) => inp.requiredHeightLocktime ?? 0));
      } else if (constrained.every((inp) => inp.requiredTimeLocktime !== null)) {
        locktime = Math.max(...constrained.map((inp) => inp.requiredTimeLocktime ?? 0));
      } else {
        locktimeConflict = true;
      }
    }
  }

  // ---- Unsigned txid & finalized extraction -----------------------------------------------------
  const unsignedTxid =
    unsignedTx?.txid ??
    toHex(
      reversed(
        doubleSha256(
          serializeTransaction(
            txVersion,
            inputs.map((inp, idx) => ({
              prevTxidRaw: rawInputPrevTxids[idx] ?? new Uint8Array(32),
              vout: inp.vout,
              scriptSig: new Uint8Array(0),
              sequence: inp.sequence,
              witness: [],
            })),
            outputs.map((o) => ({ value: o.value, script: o.script })),
            locktime,
            false,
          ),
        ),
      ),
    );

  let finalizedTx: FinalizedTx | null = null;
  if (
    inputs.length > 0 &&
    !locktimeConflict &&
    // An input without an embedded prevout is re-checked by `analyzePsbt` once its prevout is
    // fetched, so its candidate is built here and the analysis status alone gates the handoff.
    inputs.every((inp) => inp.finalized || (inp.utxo === null && hasFinalFields(inp)))
  ) {
    const hasWitness = rawFinalWitnesses.some((w) => w !== null && w.length > 0);
    const finVin = inputs.map((inp, idx) => ({
      prevTxidRaw: rawInputPrevTxids[idx] ?? new Uint8Array(32),
      vout: inp.vout,
      scriptSig: rawFinalScriptSigs[idx] ?? new Uint8Array(0),
      sequence: inp.sequence,
      witness: rawFinalWitnesses[idx] ?? [],
    }));
    const finVout = outputs.map((o) => ({ value: o.value, script: o.script }));
    const raw = serializeTransaction(txVersion, finVin, finVout, locktime, hasWitness);
    const legacy = hasWitness
      ? serializeTransaction(txVersion, finVin, finVout, locktime, false)
      : raw;
    const txid = toHex(reversed(doubleSha256(legacy)));
    const wtxid = hasWitness ? toHex(reversed(doubleSha256(raw))) : txid;
    const size = raw.length;
    const weight = legacy.length * 3 + size;
    finalizedTx = {
      hex: toHex(raw),
      txid,
      wtxid,
      size,
      weight,
      vsize: Math.ceil(weight / 4),
    };
  }

  // ---- Infer default address network from xpubs or BIP 44/49/84/86 coin type --------------------
  let inferredNetwork: AddressNetwork | null = null;
  for (const x of xpubs) {
    if (x.network !== null) {
      inferredNetwork = x.network;
      break;
    }
  }
  if (inferredNetwork === null) {
    const allDerivations = [
      ...inputs.flatMap((inp) => inp.bip32Derivations),
      ...outputs.flatMap((out) => out.bip32Derivations),
    ];
    for (const d of allDerivations) {
      const net = inferNetworkFromPath(d.path);
      if (net !== null) {
        inferredNetwork = net;
        break;
      }
    }
  }

  return {
    ok: true,
    source,
    rawBytes: bytes.length,
    psbtVersion,
    txVersion,
    locktime,
    locktimeConflict,
    fallbackLocktime,
    modifiable,
    unsignedTxid,
    inferredNetwork,
    xpubs,
    inputs,
    outputs,
    globalProprietary,
    globalUnknown,
    finalizedTx,
  };
}

// ---- Pre-sign analysis, weight estimation, warnings, and Esplora Transaction projection ---------

export type PsbtRoleStatus =
  | "finalized"
  | "invalid_final"
  | "ready_to_finalize"
  | "partially_signed"
  | "unsigned"
  | "needs_utxos";

export interface PsbtWarning {
  severity: "danger" | "caution";
  code:
    | "utxo_txid_mismatch"
    | "utxo_vout_oob"
    | "utxo_mismatch"
    | "legacy_witness_utxo_only"
    | "script_commitment_mismatch"
    | "incomplete_final_input"
    | "invalid_signature_encoding"
    | "sighash_mismatch"
    | "uninspected_final_sighash"
    | "duplicate_outpoint"
    | "value_overflow"
    | "locktime_conflict"
    | "outputs_exceed_inputs"
    | "dangerous_sighash"
    | "derivation_mismatch"
    | "high_fee_rate"
    | "high_fee_share"
    | "op_return_burn"
    | "segwit_missing_non_witness_utxo"
    | "truc_vsize";
  message: string;
}

export interface PsbtInputSummary {
  index: number;
  utxo: TxOutputData | null;
  utxoSource: "non_witness_utxo" | "witness_utxo" | "fetched" | "missing";
  scriptKind: string;
  scriptLabel: string;
  address: string | null;
  /** Number of signatures matching the committed spend key/script (or valid finalization). */
  sigCount: number;
  /** Total signature records present on the input (including unmatched or threshold-unknown). */
  presentSigCount: number;
  /** Required signature threshold when known for the committed spend type, else null. */
  sigTarget: number | null;
  /** True only when MuSig2 partial sigs are tracked (require aggregation into tapKeySig). */
  musig2Tracking: boolean;
  /** True when the input is finalized or satisfies a known committed threshold. */
  signed: boolean;
  finalized: boolean;
  finalizedInvalid: boolean;
  rbf: boolean;
  dangerousSighashes: readonly string[];
}

export interface PsbtOutputSummary {
  index: number;
  value: number;
  scriptKind: string;
  scriptLabel: string;
  address: string | null;
  /** True when untrusted BIP 32 / Taproot / MuSig2 metadata is attached (unverified without wallet). */
  hasDerivationMetadata: boolean;
  /** True when attached derivation pubkeys provably do not match the output's locking script. */
  derivationMismatch: boolean;
}

export interface PsbtAnalysis {
  status: PsbtRoleStatus;
  signedInputs: number;
  finalizedInputs: number;
  missingUtxoInputs: number;
  totalIn: number | null;
  totalOut: number | null;
  totalsInvalid: boolean;
  fee: number | null;
  /** Exact finalized vsize, estimated finalized vsize, or null when spend paths are unknown. */
  vsize: number | null;
  vsizeEstimated: boolean;
  feeRate: number | null;
  rbfSignaled: boolean;
  /** True only when every prevout is present, consistent, and fees are valid. */
  canRunPrivacy: boolean;
  /** True when at least one input prevout comes from an unverified `WITNESS_UTXO` claim. */
  hasClaimedWitnessUtxo: boolean;
  warnings: readonly PsbtWarning[];
  inputs: readonly PsbtInputSummary[];
  outputs: readonly PsbtOutputSummary[];
  /** Reconstructed Esplora-shaped Transaction for `checkPrivacy` (only read when `canRunPrivacy`). */
  esploraTx: Transaction;
}

const TAPLEAF_TAG_HASH = sha256(new TextEncoder().encode("TapLeaf"));

/** Computes the BIP 341 tagged TapLeaf hash (`SHA256(tag||tag||leaf_ver||compact_size||script)`). */
function tapLeafHashHex(leafVersion: number, script: Uint8Array): string {
  const csLen = compactSizeLen(script.length);
  const pre = new Uint8Array(64 + 1 + csLen + script.length);
  pre.set(TAPLEAF_TAG_HASH, 0);
  pre.set(TAPLEAF_TAG_HASH, 32);
  pre[64] = leafVersion;
  let off = 65;
  if (script.length < 0xfd) {
    pre[off++] = script.length;
  } else if (script.length <= 0xffff) {
    pre[off++] = 0xfd;
    pre[off++] = script.length & 0xff;
    pre[off++] = (script.length >> 8) & 0xff;
  } else {
    pre[off++] = 0xfe;
    pre[off++] = script.length & 0xff;
    pre[off++] = (script.length >> 8) & 0xff;
    pre[off++] = (script.length >> 16) & 0xff;
    pre[off++] = (script.length >> 24) & 0xff;
  }
  pre.set(script, off);
  return toHex(sha256(pre));
}

/**
 * BIP 341 script-path commitment: folds the leaf hash up the control block's Merkle path,
 * tweaks the internal key with the root, and requires the result to be the output key with
 * the control block's y parity. Holds for every leaf version without interpreting the script.
 */
function taprootScriptPathCommits(
  control: Uint8Array,
  script: Uint8Array,
  outputKey: Uint8Array,
): boolean {
  const header = control[0] ?? 0;
  let node = fromHex(tapLeafHashHex(header & 0xfe, script)) ?? new Uint8Array(32);
  for (let at = 33; at + 32 <= control.length; at += 32) {
    const sibling = control.subarray(at, at + 32);
    const pair = new Uint8Array(64);
    const nodeFirst = compareBytes(node, sibling) <= 0;
    pair.set(nodeFirst ? node : sibling, 0);
    pair.set(nodeFirst ? sibling : node, 32);
    node = taggedHash("TapBranch", pair);
  }
  const q = taprootTweakKey(control.subarray(1, 33), node);
  return q !== null && bytesEqual(q.x, outputKey) && q.yOdd === ((header & 1) === 1);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** Recognizes simple Tapscript single-key or k-of-n OP_CHECKSIG/OP_CHECKSIGADD leaves. */
function parseSimpleTapscriptThreshold(
  script: Uint8Array,
): { m: number; n: number; exact: boolean; pubkeys: string[] } | null {
  // Single key: <32-byte x-only pubkey> OP_CHECKSIG
  if (script.length === 34 && script[0] === 0x20 && script[33] === 0xac) {
    return { m: 1, n: 1, exact: true, pubkeys: [toHex(script.subarray(1, 33))] };
  }
  // k-of-n CHECKSIGADD: <32> OP_CHECKSIG (<32> OP_CHECKSIGADD)* OP_m (OP_NUMEQUAL | OP_GREATERTHANOREQUAL)
  if (script.length < 36 || script[0] !== 0x20 || script[33] !== 0xac) return null;
  const pubkeys = [toHex(script.subarray(1, 33))];
  let off = 34;
  let n = 1;
  while (off + 34 <= script.length - 2 && script[off] === 0x20 && script[off + 33] === 0xba) {
    pubkeys.push(toHex(script.subarray(off + 1, off + 33)));
    off += 34;
    n++;
  }
  if (off !== script.length - 2) return null;
  const opM = script[off] ?? 0;
  const opCmp = script[off + 1] ?? 0;
  if (opCmp !== 0x9c && opCmp !== 0xa2) return null; // OP_NUMEQUAL / OP_GREATERTHANOREQUAL
  const m = opM >= 0x51 && opM <= 0x60 ? opM - 0x50 : -1;
  return m >= 1 && m <= n ? { m, n, exact: opCmp === 0x9c, pubkeys } : null;
}

interface InputWeightEstimate {
  /** Non-witness bytes * 4. */
  baseWu: number;
  /** Witness bytes (0 for non-SegWit inputs; caller adds 1 byte for empty witness if tx is SegWit). */
  witnessBytes: number;
  isSegwit: boolean;
}

/** Estimates base WU and witness bytes for one input, or returns null when spend path is unknown. */
function estimateInputWeight(
  inp: PsbtInput,
  utxo: TxOutputData | null,
  verifiedRedeem: Uint8Array | null,
  verifiedWitness: Uint8Array | null,
): InputWeightEstimate | null {
  const emptyBaseWu = 41 * 4; // 32 txid + 4 vout + 1 scriptSigLen + 4 sequence
  if (inp.finalized && !inp.finalizedInvalid) {
    const scriptSigBytes = inp.finalScriptSigHex ? inp.finalScriptSigHex.length / 2 : 0;
    const baseWu = (32 + 4 + compactSizeLen(scriptSigBytes) + scriptSigBytes + 4) * 4;
    if (!inp.finalScriptWitness || inp.finalScriptWitness.length === 0) {
      return { baseWu, witnessBytes: 0, isSegwit: false };
    }
    let witnessBytes = compactSizeLen(inp.finalScriptWitness.length);
    for (const itemHex of inp.finalScriptWitness) {
      const len = itemHex.length / 2;
      witnessBytes += compactSizeLen(len) + len;
    }
    return { baseWu, witnessBytes, isSegwit: true };
  }

  if (utxo === null) return null;
  const kind = classify(utxo.scriptHex).kind;

  if (kind === "p2tr") {
    if (inp.tapKeySig !== null) {
      const sigLen = inp.tapKeySig.sigHex.length / 2;
      return {
        baseWu: emptyBaseWu,
        witnessBytes: 1 + compactSizeLen(sigLen) + sigLen,
        isSegwit: true,
      };
    }
    // Explicit non-DEFAULT sighash adds 1 byte to each 64-byte Schnorr signature (65 bytes).
    const defaultSigLen = inp.sighashType !== null && inp.sighashType !== 0x00 ? 65 : 64;
    if (inp.tapLeafScripts.length > 0 || inp.tapScriptSigs.length > 0) {
      if (inp.tapLeafScripts.length !== 1) return null;
      const leaf = inp.tapLeafScripts[0];
      if (!leaf || leaf.leafVersion !== 0xc0) return null;
      const leafBytes = fromHex(leaf.scriptHex);
      if (!leafBytes) return null;
      const thresh = parseSimpleTapscriptThreshold(leafBytes);
      if (!thresh) return null;
      const cbLen = leaf.controlBlockHex.length / 2;
      const stackItems = thresh.n + 2;
      // Match attached script-path signatures strictly to this leaf's BIP 341 TapLeaf hash and
      // leaf x-only pubkeys before falling back to defaultSigLen for remaining unsigned slots.
      const expectedLeafHash = tapLeafHashHex(leaf.leafVersion, leafBytes);
      const allowedKeys = new Set(thresh.pubkeys);
      const seenKeys = new Set<string>();
      const attachedLens: number[] = [];
      for (const s of inp.tapScriptSigs) {
        if (s.leafHash !== expectedLeafHash || !allowedKeys.has(s.xonlyPubkey)) continue;
        if (seenKeys.has(s.xonlyPubkey)) continue;
        const raw = fromHex(s.sigHex);
        if (raw !== null && parseSchnorrSig(raw).valid) {
          seenKeys.add(s.xonlyPubkey);
          attachedLens.push(raw.length);
        }
      }
      const used = Math.min(thresh.m, attachedLens.length);
      let sigWitnessBytes = 0;
      for (let i = 0; i < used; i++) {
        sigWitnessBytes += 1 + (attachedLens[i] ?? defaultSigLen);
      }
      if (used < thresh.m) {
        sigWitnessBytes += (thresh.m - used) * (1 + defaultSigLen);
      }
      const witnessBytes =
        compactSizeLen(stackItems) +
        sigWitnessBytes +
        (thresh.n - thresh.m) * 1 +
        compactSizeLen(leafBytes.length) +
        leafBytes.length +
        compactSizeLen(cbLen) +
        cbLen;
      return { baseWu: emptyBaseWu, witnessBytes, isSegwit: true };
    }
    // Key-path spend: 1 witness item of 64-byte (or 65-byte explicit sighash) Schnorr signature.
    return { baseWu: emptyBaseWu, witnessBytes: 1 + 1 + defaultSigLen, isSegwit: true };
  }

  if (kind === "p2wpkh") {
    // 2 items (72-byte DER sig + 33-byte pubkey) -> 1 + 73 + 34 = 108 witness bytes.
    return { baseWu: emptyBaseWu, witnessBytes: 108, isSegwit: true };
  }

  if (kind === "p2wsh") {
    if (!verifiedWitness) return null;
    const ms = parseBareMultisig(verifiedWitness);
    if (!ms) return null;
    const wsLen = verifiedWitness.length;
    const witnessBytes = compactSizeLen(ms.m + 2) + 1 + ms.m * 73 + compactSizeLen(wsLen) + wsLen;
    return { baseWu: emptyBaseWu, witnessBytes, isSegwit: true };
  }

  if (kind === "p2sh") {
    if (!verifiedRedeem) return null;
    const rsKind = classify(toHex(verifiedRedeem)).kind;
    if (rsKind === "p2wpkh") {
      // Nested P2SH-P2WPKH: 23-byte scriptSig + 108 witness bytes.
      return { baseWu: (32 + 4 + 1 + 23 + 4) * 4, witnessBytes: 108, isSegwit: true };
    }
    if (rsKind === "p2wsh") {
      if (!verifiedWitness) return null;
      const ms = parseBareMultisig(verifiedWitness);
      if (!ms) return null;
      const wsLen = verifiedWitness.length;
      const witnessBytes = compactSizeLen(ms.m + 2) + 1 + ms.m * 73 + compactSizeLen(wsLen) + wsLen;
      return { baseWu: (32 + 4 + 1 + 35 + 4) * 4, witnessBytes, isSegwit: true };
    }
    const ms = parseBareMultisig(verifiedRedeem);
    if (!ms) return null;
    const rsLen = verifiedRedeem.length;
    const pushPrefix = rsLen < 76 ? 1 : rsLen <= 0xff ? 2 : 3;
    const scriptSigLen = 1 + ms.m * 73 + pushPrefix + rsLen;
    return {
      baseWu: (32 + 4 + compactSizeLen(scriptSigLen) + scriptSigLen + 4) * 4,
      witnessBytes: 0,
      isSegwit: false,
    };
  }

  if (kind === "p2pkh") {
    // Legacy P2PKH: ~107-byte scriptSig (72 sig + 33 pubkey + pushes) -> 592 WU.
    return { baseWu: (32 + 4 + 1 + 107 + 4) * 4, witnessBytes: 0, isSegwit: false };
  }

  if (kind === "anchor") {
    return { baseWu: emptyBaseWu, witnessBytes: 0, isSegwit: true };
  }

  return null;
}

function estimatePsbtVsize(
  psbt: ParsedPsbt,
  resolvedUtxos: readonly (TxOutputData | null)[],
  verifiedRedeems: readonly (Uint8Array | null)[],
  verifiedWitnesses: readonly (Uint8Array | null)[],
): { vsize: number | null; estimated: boolean } {
  if (psbt.finalizedTx) {
    return { vsize: psbt.finalizedTx.vsize, estimated: false };
  }
  const estimates: InputWeightEstimate[] = [];
  for (let i = 0; i < psbt.inputs.length; i++) {
    const inp = psbt.inputs[i];
    if (!inp) continue;
    const est = estimateInputWeight(
      inp,
      resolvedUtxos[i] ?? null,
      verifiedRedeems[i] ?? null,
      verifiedWitnesses[i] ?? null,
    );
    if (est === null) return { vsize: null, estimated: true };
    estimates.push(est);
  }

  const anySegwit = estimates.some((e) => e.isSegwit);
  let weight =
    (4 + 4 + compactSizeLen(psbt.inputs.length) + compactSizeLen(psbt.outputs.length)) * 4;
  if (anySegwit) weight += 2; // SegWit marker + flag (2 witness bytes = 2 WU)

  for (const est of estimates) {
    weight += est.baseWu;
    if (anySegwit) {
      // Every input in a SegWit tx serializes a witness stack; non-witness inputs emit 1 byte `0x00`.
      weight += est.witnessBytes > 0 ? est.witnessBytes : 1;
    }
  }
  for (const o of psbt.outputs) {
    weight += (8 + compactSizeLen(o.script.length) + o.script.length) * 4;
  }
  return { vsize: Math.ceil(weight / 4), estimated: true };
}

/**
 * Checks whether derivation pubkeys provably disagree with a recognized verifiable output script
 * template (P2PKH, P2WPKH, P2SH-P2WPKH, bare multisig, P2PK). Arbitrary scripts and Taproot
 * tweaked output keys remain unverified (never marked as verified ownership).
 */
function checkOutputDerivationMatch(
  out: PsbtOutput,
  verifiedRedeem: Uint8Array | null,
  verifiedWitness: Uint8Array | null,
): boolean {
  if (out.bip32Derivations.length === 0) return false;
  const spk = out.script;
  const kind = classify(out.scriptHex).kind;

  const hasHash160Match = (expected20: Uint8Array): boolean =>
    out.bip32Derivations.some((d) => {
      const pk = fromHex(d.pubkey);
      return (
        pk !== null && (pk.length === 33 || pk.length === 65) && bytesEqual(hash160(pk), expected20)
      );
    });

  /** Checks derivation pubkeys only against recognized spending templates (never raw byte search). */
  const matchesRecognizedScript = (script: Uint8Array): boolean | null => {
    const sKind = classify(toHex(script)).kind;
    if (sKind === "p2pkh") return hasHash160Match(script.subarray(3, 23));
    if (sKind === "p2wpkh") return hasHash160Match(script.subarray(2, 22));
    if (sKind === "p2pk") {
      const pkHex = toHex(script.subarray(1, -1));
      return out.bip32Derivations.some((d) => d.pubkey === pkHex);
    }
    const ms = parseBareMultisig(script);
    if (ms !== null) {
      const msSet = new Set(ms.pubkeys.map((pk) => toHex(pk)));
      return out.bip32Derivations.some((d) => msSet.has(d.pubkey));
    }
    return null;
  };

  const direct = matchesRecognizedScript(spk);
  if (direct !== null) return !direct;
  if (kind === "p2wsh" && verifiedWitness !== null) {
    const res = matchesRecognizedScript(verifiedWitness);
    return res === false;
  }
  if (kind === "p2sh" && verifiedRedeem !== null) {
    const rKind = classify(toHex(verifiedRedeem)).kind;
    if (rKind === "p2wpkh") return !hasHash160Match(verifiedRedeem.subarray(2, 22));
    if (rKind === "p2wsh" && verifiedWitness !== null) {
      const res = matchesRecognizedScript(verifiedWitness);
      return res === false;
    }
    if (rKind !== "p2wsh") {
      const res = matchesRecognizedScript(verifiedRedeem);
      return res === false;
    }
  }
  // On P2TR, we cannot verify the tweaked output key without EC math; flag only clearly wrong
  // non-Taproot (33/65-byte) BIP32_DERIVATION keys attached without any 32-byte Taproot derivation.
  if (kind === "p2tr" && out.bip32Derivations.every((d) => d.pubkey.length !== 64)) {
    return true;
  }
  return false;
}

function isStructurallyValidPartialSig(sigHex: string): boolean {
  const raw = fromHex(sigHex);
  return raw !== null && parseDerSig(raw).valid;
}

function evaluateInputSigning(
  inp: PsbtInput,
  utxo: TxOutputData | null,
  scriptKind: string,
  commitments: ScriptCommitmentResult,
  isFinalValid: boolean,
  presentSigCount: number,
): { sigCount: number; sigTarget: number | null; musig2Tracking: boolean; satisfied: boolean } {
  if (isFinalValid) {
    return { sigCount: 1, sigTarget: 1, musig2Tracking: false, satisfied: true };
  }
  if (scriptKind === "anchor") {
    return { sigCount: 0, sigTarget: 0, musig2Tracking: false, satisfied: true };
  }
  if (utxo === null) {
    return { sigCount: presentSigCount, sigTarget: null, musig2Tracking: false, satisfied: false };
  }
  const spk = utxo.script;
  const validPartials = inp.partialSigs.filter((s) => isStructurallyValidPartialSig(s.sigHex));
  const verifiedMs =
    (commitments.verifiedWitnessScript
      ? parseBareMultisig(commitments.verifiedWitnessScript)
      : null) ??
    (commitments.verifiedRedeemScript ? parseBareMultisig(commitments.verifiedRedeemScript) : null);
  const redeemKind = commitments.verifiedRedeemScript
    ? classify(toHex(commitments.verifiedRedeemScript)).kind
    : null;

  if (scriptKind === "p2pkh" || scriptKind === "p2wpkh") {
    const expected20 = scriptKind === "p2pkh" ? spk.subarray(3, 23) : spk.subarray(2, 22);
    const matched = validPartials.filter((s) => {
      const pk = fromHex(s.pubkey);
      return pk !== null && bytesEqual(hash160(pk), expected20);
    }).length;
    return { sigCount: matched, sigTarget: 1, musig2Tracking: false, satisfied: matched >= 1 };
  }
  if (scriptKind === "p2sh" && redeemKind === "p2wpkh" && commitments.verifiedRedeemScript) {
    const expected20 = commitments.verifiedRedeemScript.subarray(2, 22);
    const matched = validPartials.filter((s) => {
      const pk = fromHex(s.pubkey);
      return pk !== null && bytesEqual(hash160(pk), expected20);
    }).length;
    return { sigCount: matched, sigTarget: 1, musig2Tracking: false, satisfied: matched >= 1 };
  }
  if (verifiedMs !== null) {
    const allowedKeys = new Set(verifiedMs.pubkeys.map((pk) => toHex(pk)));
    const matched = validPartials.filter((s) => allowedKeys.has(s.pubkey)).length;
    return {
      sigCount: matched,
      sigTarget: verifiedMs.m,
      musig2Tracking: false,
      satisfied: matched >= verifiedMs.m,
    };
  }
  if (scriptKind === "p2tr") {
    const rawTapKey = inp.tapKeySig ? fromHex(inp.tapKeySig.sigHex) : null;
    if (rawTapKey !== null && parseSchnorrSig(rawTapKey).valid) {
      return { sigCount: 1, sigTarget: 1, musig2Tracking: false, satisfied: true };
    }
    if (inp.musig2ParticipantPubkeys.length > 0) {
      const matchedAgg = inp.musig2ParticipantPubkeys.find(
        (m) => inp.tapInternalKeyHex === null || m.aggPubkey.slice(2) === inp.tapInternalKeyHex,
      );
      if (matchedAgg) {
        const participantSet = new Set(matchedAgg.participants);
        const matchedParticipants = new Set(
          inp.musig2PartialSigEntries
            .filter(
              (ps) =>
                ps.aggPubkey === matchedAgg.aggPubkey &&
                ps.leafHash === null &&
                participantSet.has(ps.participantPubkey),
            )
            .map((ps) => ps.participantPubkey),
        );
        // MuSig2 partial sigs still need aggregation into tapKeySig before finalization.
        return {
          sigCount: matchedParticipants.size,
          sigTarget: matchedAgg.participants.length,
          musig2Tracking: true,
          satisfied: false,
        };
      }
      return {
        sigCount: presentSigCount,
        sigTarget: null,
        musig2Tracking: false,
        satisfied: false,
      };
    }
    if (inp.tapLeafScripts.length > 0 || inp.tapScriptSigs.length > 0) {
      return {
        sigCount: inp.tapScriptSigs.length,
        sigTarget: null,
        musig2Tracking: false,
        satisfied: false,
      };
    }
    return { sigCount: 0, sigTarget: 1, musig2Tracking: false, satisfied: false };
  }
  return { sigCount: presentSigCount, sigTarget: null, musig2Tracking: false, satisfied: false };
}

/**
 * Computes signing progress, fee/vsize estimates, safety warnings, and an Esplora-shaped
 * Transaction for the local privacy check. `fetchedPrevouts` holds optional user-requested
 * prevouts keyed by input index.
 */
export function analyzePsbt(
  psbt: ParsedPsbt,
  network: AddressNetwork,
  fetchedPrevouts: ReadonlyMap<number, TxOutputData> = new Map(),
): PsbtAnalysis {
  const warnings: PsbtWarning[] = [];
  const resolvedUtxos: (TxOutputData | null)[] = [];
  const verifiedRedeems: (Uint8Array | null)[] = [];
  const verifiedWitnesses: (Uint8Array | null)[] = [];
  const inputSummaries: PsbtInputSummary[] = [];

  let signedInputs = 0;
  let finalizedInputs = 0;
  let missingUtxoInputs = 0;
  let sumInBig = 0n;
  let rbfSignaled = false;
  let anySignaturePresent = false;
  let anyUtxoContradictory = false;
  let anyUtxoInvalid = false;
  let anyCommitmentError = false;
  let anyFinalizedInvalid = false;
  let anyInvalidFetchedValue = false;

  const seenOutpoints = new Set<string>();
  let hasDuplicateOutpoint = false;

  const seenDangerousSighashes = new Set<string>();
  let anySegwitMissingNonWitness = false;
  let anyUninspectedFinalSighash = false;

  for (const inp of psbt.inputs) {
    const outpointKey = `${inp.txid}:${inp.vout}`;
    if (seenOutpoints.has(outpointKey)) hasDuplicateOutpoint = true;
    seenOutpoints.add(outpointKey);

    const fetchedRaw = fetchedPrevouts.get(inp.index) ?? null;
    const fetched =
      fetchedRaw !== null &&
      Number.isSafeInteger(fetchedRaw.value) &&
      fetchedRaw.value >= 0 &&
      BigInt(fetchedRaw.value) <= MAX_SATS
        ? fetchedRaw
        : null;
    if (fetchedRaw !== null && fetched === null) anyInvalidFetchedValue = true;

    const utxo = inp.utxo ?? fetched;
    const utxoSource: PsbtInputSummary["utxoSource"] =
      inp.utxo === null
        ? fetched === null
          ? "missing"
          : "fetched"
        : inp.embeddedUtxoKind === "non_witness_utxo"
          ? "non_witness_utxo"
          : "witness_utxo";
    resolvedUtxos.push(utxo);

    if (utxo === null) missingUtxoInputs++;
    else sumInBig += BigInt(utxo.value);

    const sc = utxo ? classify(utxo.scriptHex) : { kind: "nonstandard" as const, label: "Unknown" };
    const address = utxo ? scriptToAddress(utxo.script, network) : null;
    const isTaproot =
      sc.kind === "p2tr" ||
      (utxo === null &&
        (inp.tapKeySig !== null ||
          inp.tapScriptSigs.length > 0 ||
          inp.tapLeafScripts.length > 0 ||
          inp.tapInternalKeyHex !== null ||
          inp.tapMerkleRootHex !== null));

    const redeemBytes = inp.redeemScriptHex === null ? null : fromHex(inp.redeemScriptHex);
    const witnessBytes = inp.witnessScriptHex === null ? null : fromHex(inp.witnessScriptHex);
    const commitments = verifyScriptCommitments(utxo?.script ?? null, redeemBytes, witnessBytes);
    verifiedRedeems.push(commitments.verifiedRedeemScript);
    verifiedWitnesses.push(commitments.verifiedWitnessScript);
    for (const err of commitments.errors) {
      anyCommitmentError = true;
      warnings.push({
        severity: "danger",
        code: "script_commitment_mismatch",
        message: `Input #${inp.index}: ${err}.`,
      });
    }

    if (inp.nonWitnessTxidMismatch) {
      anyUtxoContradictory = true;
      warnings.push({
        severity: "danger",
        code: "utxo_txid_mismatch",
        message: `Input #${inp.index}'s embedded previous transaction does not match outpoint ${inp.txid.slice(0, 12)}…`,
      });
    }
    if (inp.nonWitnessVoutOob) {
      anyUtxoContradictory = true;
      warnings.push({
        severity: "danger",
        code: "utxo_vout_oob",
        message: `Input #${inp.index} references output #${inp.vout}, which does not exist in its embedded previous transaction.`,
      });
    }
    if (inp.utxoMismatch) {
      anyUtxoContradictory = true;
      warnings.push({
        severity: "danger",
        code: "utxo_mismatch",
        message: `Input #${inp.index}'s WITNESS_UTXO disagrees with its txid-verified NON_WITNESS_UTXO.`,
      });
    }

    // Re-check finalized input once fetched prevout is known (before UTXO classification so a
    // finalized P2SH-P2WPKH / P2SH-P2WSH input's verified final scriptSig redeemScript is reused).
    const hasFinalField = inp.finalScriptSigHex !== null || inp.finalScriptWitness !== null;
    const finSigBytes = inp.finalScriptSigHex ? fromHex(inp.finalScriptSigHex) : null;
    const finWitBytes = inp.finalScriptWitness
      ? inp.finalScriptWitness.map((h) => fromHex(h) ?? new Uint8Array(0))
      : null;
    const finalCheck = hasFinalField ? inspectFinalizedInput(finSigBytes, finWitBytes, utxo) : null;
    const isFinalValid = finalCheck !== null && finalCheck.valid;
    const isFinalInvalid = finalCheck !== null && !finalCheck.valid;
    if (isFinalInvalid) {
      anyFinalizedInvalid = true;
      warnings.push({
        severity: "danger",
        code: "incomplete_final_input",
        message: `Input #${inp.index} has incomplete or invalid finalized data: ${finalCheck.incompleteReason ?? "unrecognized spend layout"}`,
      });
    }
    if (finalCheck?.uninspected) anyUninspectedFinalSighash = true;

    // Check BIP 174 UTXO verification rules for WITNESS_UTXO-only inputs.
    if (utxo !== null && utxoSource === "witness_utxo") {
      const effectiveRedeem =
        commitments.verifiedRedeemScript ?? finalCheck?.verifiedFinalRedeemScript ?? null;
      const redeemKind = effectiveRedeem ? classify(toHex(effectiveRedeem)).kind : null;
      const isNativeSegwitV0 = sc.kind === "p2wpkh" || sc.kind === "p2wsh";
      const isNestedSegwitV0 =
        sc.kind === "p2sh" && (redeemKind === "p2wpkh" || redeemKind === "p2wsh");
      // BIP 141: an OP_0 program of invalid length (not 20 or 32 bytes) is malformed v0, NOT v1+.
      const isSegwitV1Plus =
        sc.kind === "p2tr" ||
        sc.kind === "anchor" ||
        (sc.kind === "witness-unknown" && utxo.script[0] !== 0x00);

      if (isNativeSegwitV0 || isNestedSegwitV0) {
        if (!isFinalValid) anySegwitMissingNonWitness = true;
      } else if (!isSegwitV1Plus) {
        anyUtxoInvalid = true;
        warnings.push({
          severity: "danger",
          code: "legacy_witness_utxo_only",
          message: `Input #${inp.index} spends a non-SegWit (or unverified P2SH) output with only WITNESS_UTXO and no previous transaction — its amount is unverified and can be forged.`,
        });
      }
    }

    // Inspect sighashes across declared sighashType, partial sigs, Taproot sigs, and finalized inputs.
    const dangerous: string[] = [];
    const recordSighash = (flag: number, taprootFlag: boolean) => {
      const sh = sighashName(flag, taprootFlag);
      if (isDangerousSighash(flag, taprootFlag) || sh.nonStandard) {
        dangerous.push(sh.name);
        seenDangerousSighashes.add(sh.name);
      }
    };

    if (inp.sighashType !== null) {
      recordSighash(inp.sighashType, isTaproot);
    }
    for (const s of inp.partialSigs) {
      const rawSig = fromHex(s.sigHex);
      if (!rawSig || !parseDerSig(rawSig).valid) {
        warnings.push({
          severity: "danger",
          code: "invalid_signature_encoding",
          message: `Input #${inp.index} contains a partial ECDSA signature with invalid DER encoding.`,
        });
      }
      recordSighash(s.sighashByte, false);
      if (inp.sighashType !== null && s.sighashByte !== inp.sighashType) {
        warnings.push({
          severity: "danger",
          code: "sighash_mismatch",
          message: `Input #${inp.index} partial signature sighash (${s.sighashName}) disagrees with declared PSBT_IN_SIGHASH_TYPE (${inp.sighashName ?? inp.sighashType}).`,
        });
      }
    }
    if (inp.tapKeySig) {
      const rawSig = fromHex(inp.tapKeySig.sigHex);
      const schnorr = rawSig
        ? parseSchnorrSig(rawSig)
        : { valid: false, sighashByte: 0, invalidReason: "Invalid hex" };
      if (!schnorr.valid) {
        warnings.push({
          severity: "danger",
          code: "invalid_signature_encoding",
          message: `Input #${inp.index} Taproot key-path signature is invalid: ${schnorr.invalidReason ?? "invalid encoding"}.`,
        });
      }
      recordSighash(inp.tapKeySig.sighashByte, true);
      if (inp.sighashType !== null && inp.tapKeySig.sighashByte !== inp.sighashType) {
        warnings.push({
          severity: "danger",
          code: "sighash_mismatch",
          message: `Input #${inp.index} Taproot key-path sighash disagrees with declared PSBT_IN_SIGHASH_TYPE.`,
        });
      }
    }
    for (const s of inp.tapScriptSigs) {
      const rawSig = fromHex(s.sigHex);
      const schnorr = rawSig
        ? parseSchnorrSig(rawSig)
        : { valid: false, sighashByte: 0, invalidReason: "Invalid hex" };
      if (!schnorr.valid) {
        warnings.push({
          severity: "danger",
          code: "invalid_signature_encoding",
          message: `Input #${inp.index} Taproot script-path signature is invalid: ${schnorr.invalidReason ?? "invalid encoding"}.`,
        });
      }
      recordSighash(s.sighashByte, true);
      if (inp.sighashType !== null && s.sighashByte !== inp.sighashType) {
        warnings.push({
          severity: "danger",
          code: "sighash_mismatch",
          message: `Input #${inp.index} Taproot script-path sighash disagrees with declared PSBT_IN_SIGHASH_TYPE.`,
        });
      }
    }
    if (finalCheck !== null) {
      for (const reason of finalCheck.invalidSigReasons) {
        warnings.push({
          severity: "danger",
          code: "invalid_signature_encoding",
          message: `Input #${inp.index}: ${reason}`,
        });
      }
      for (const obs of finalCheck.observedSighashes) {
        recordSighash(obs.flag, obs.taproot);
        if (inp.sighashType !== null && obs.flag !== inp.sighashType) {
          warnings.push({
            severity: "danger",
            code: "sighash_mismatch",
            message: `Input #${inp.index} finalized signature sighash (${sighashName(obs.flag, obs.taproot).name}) disagrees with declared PSBT_IN_SIGHASH_TYPE (${inp.sighashName ?? inp.sighashType}).`,
          });
        }
      }
    }

    // Separate present signatures from structurally valid signatures and satisfiable thresholds.
    const presentSigCount =
      inp.partialSigs.length +
      (inp.tapKeySig ? 1 : 0) +
      inp.tapScriptSigs.length +
      inp.musig2PartialSigs;
    const validSigCount =
      inp.partialSigs.filter((s) => isStructurallyValidPartialSig(s.sigHex)).length +
      (inp.tapKeySig &&
      (() => {
        const raw = fromHex(inp.tapKeySig.sigHex);
        return raw !== null && parseSchnorrSig(raw).valid;
      })()
        ? 1
        : 0) +
      inp.tapScriptSigs.filter((s) => {
        const raw = fromHex(s.sigHex);
        return raw !== null && parseSchnorrSig(raw).valid;
      }).length +
      inp.musig2PartialSigs;

    if (validSigCount > 0 || isFinalValid) anySignaturePresent = true;

    const { sigCount, sigTarget, musig2Tracking, satisfied } = evaluateInputSigning(
      inp,
      utxo,
      sc.kind,
      commitments,
      isFinalValid,
      presentSigCount,
    );

    if (satisfied) signedInputs++;
    if (isFinalValid) finalizedInputs++;
    const rbf = inp.sequence < 0xffff_fffe;
    if (rbf) rbfSignaled = true;

    inputSummaries.push({
      index: inp.index,
      utxo,
      utxoSource,
      scriptKind: sc.kind,
      scriptLabel: sc.label,
      address,
      sigCount,
      presentSigCount,
      sigTarget,
      musig2Tracking,
      signed: satisfied,
      finalized: isFinalValid,
      finalizedInvalid: isFinalInvalid,
      rbf,
      dangerousSighashes: [...new Set(dangerous)],
    });
  }

  let sumOutBig = 0n;
  let opReturnBurnBig = 0n;
  const outputSummaries: PsbtOutputSummary[] = [];

  for (const out of psbt.outputs) {
    sumOutBig += BigInt(out.value);
    const sc = classify(out.scriptHex);
    const address = scriptToAddress(out.script, network);

    const outRedeem = out.redeemScriptHex === null ? null : fromHex(out.redeemScriptHex);
    const outWitness = out.witnessScriptHex === null ? null : fromHex(out.witnessScriptHex);
    const outCommitments = verifyScriptCommitments(out.script, outRedeem, outWitness);
    for (const err of outCommitments.errors) {
      anyCommitmentError = true;
      warnings.push({
        severity: "danger",
        code: "script_commitment_mismatch",
        message: `Output #${out.index}: ${err}.`,
      });
    }

    const hasDerivationMetadata =
      out.bip32Derivations.length > 0 ||
      out.tapInternalKeyHex !== null ||
      out.musig2ParticipantPubkeys.length > 0;
    const derivationMismatch = checkOutputDerivationMatch(
      out,
      outCommitments.verifiedRedeemScript,
      outCommitments.verifiedWitnessScript,
    );
    if (derivationMismatch) {
      warnings.push({
        severity: "caution",
        code: "derivation_mismatch",
        message: `Output #${out.index} carries derivation metadata that does not match its locking script — do not treat it as your change.`,
      });
    }
    if (sc.kind === "op_return" && out.value > 0) opReturnBurnBig += BigInt(out.value);
    outputSummaries.push({
      index: out.index,
      value: out.value,
      scriptKind: sc.kind,
      scriptLabel: sc.label,
      address,
      hasDerivationMetadata,
      derivationMismatch,
    });
  }

  let totalsInvalid = false;
  let outputsExceedInputs = false;
  if (hasDuplicateOutpoint) {
    totalsInvalid = true;
    warnings.push({
      severity: "danger",
      code: "duplicate_outpoint",
      message:
        "Duplicate input outpoint detected — this transaction spends the same coin twice and cannot be mined.",
    });
  }
  if (sumInBig > MAX_SATS || sumOutBig > MAX_SATS || anyInvalidFetchedValue) {
    totalsInvalid = true;
    warnings.push({
      severity: "danger",
      code: "value_overflow",
      message: "Input or output totals exceed the 21 million BTC money supply limit.",
    });
  }

  const totalOut = sumOutBig <= MAX_SATS ? Number(sumOutBig) : null;
  const inputsTrustedForFee =
    missingUtxoInputs === 0 &&
    psbt.inputs.length > 0 &&
    !totalsInvalid &&
    !anyUtxoContradictory &&
    !anyUtxoInvalid &&
    !anyCommitmentError;
  const totalIn = inputsTrustedForFee ? Number(sumInBig) : null;

  // Overspending is checked on every amount known, trusted or not: a fee is shown only from trusted
  // amounts, but any shortfall the PSBT's own amounts show keeps Broadcast off.
  if (missingUtxoInputs === 0 && psbt.inputs.length > 0 && !totalsInvalid && sumInBig < sumOutBig) {
    outputsExceedInputs = true;
    warnings.push({
      severity: "danger",
      code: "outputs_exceed_inputs",
      message:
        "Outputs exceed inputs: this transaction spends more satoshis than its inputs provide.",
    });
  }
  let fee: number | null = null;
  if (totalIn !== null && totalOut !== null && !outputsExceedInputs) fee = totalIn - totalOut;

  const { vsize, estimated: vsizeEstimated } = estimatePsbtVsize(
    psbt,
    resolvedUtxos,
    verifiedRedeems,
    verifiedWitnesses,
  );
  const feeRate = fee !== null && vsize !== null && vsize > 0 ? fee / vsize : null;

  if (psbt.locktimeConflict) {
    warnings.push({
      severity: "danger",
      code: "locktime_conflict",
      message:
        "Inputs require conflicting PSBT v2 locktimes (one requires block height while another requires unix time).",
    });
  }
  if (seenDangerousSighashes.size > 0) {
    warnings.push({
      severity: "danger",
      code: "dangerous_sighash",
      message: `Non-standard or partial sighash flag present (${[...seenDangerousSighashes].join(", ")}): verify carefully before signing.`,
    });
  }
  if (anyUninspectedFinalSighash) {
    warnings.push({
      severity: "caution",
      code: "uninspected_final_sighash",
      message:
        "One or more finalized inputs use a custom script or lack UTXO context; sighash flags could not be fully verified.",
    });
  }
  if (feeRate !== null && feeRate > 100) {
    warnings.push({
      severity: "caution",
      code: "high_fee_rate",
      message: `High ${vsizeEstimated ? "estimated " : ""}fee rate (${formatFeeRate(feeRate)} sat/vB). Double-check amounts before signing.`,
    });
  }
  if (fee !== null && totalOut !== null && totalOut > 0 && fee > totalOut * 0.1 && fee >= 10_000) {
    warnings.push({
      severity: "caution",
      code: "high_fee_share",
      message: `Fee is ${((fee / totalOut) * 100).toFixed(1)}% of total output value.`,
    });
  }
  if (opReturnBurnBig > 0n) {
    warnings.push({
      severity: "caution",
      code: "op_return_burn",
      message: `An OP_RETURN output burns ${opReturnBurnBig <= MAX_SATS ? groupDigits(Number(opReturnBurnBig)) : opReturnBurnBig.toString()} sats permanently.`,
    });
  }
  if (anySegwitMissingNonWitness) {
    warnings.push({
      severity: "caution",
      code: "segwit_missing_non_witness_utxo",
      message:
        "SegWit v0 (native or nested P2SH) input carries only WITNESS_UTXO without NON_WITNESS_UTXO; some hardware wallets require the full previous transaction to verify input amounts.",
    });
  }
  if (psbt.txVersion === 3 && vsize !== null) {
    if (vsize > 10_000) {
      warnings.push({
        severity: "danger",
        code: "truc_vsize",
        message:
          "Weight-based size exceeds the 10 000 vB limit for version 3 (TRUC) transactions (policy checks sigop-adjusted vsize).",
      });
    } else if (vsize > 1_000) {
      warnings.push({
        severity: "caution",
        code: "truc_vsize",
        message:
          "Weight-based size is over 1 000 vB: allowed for a v3 (TRUC) parent, but exceeds the 1 000 vB limit if spending an unconfirmed v3 output (policy checks sigop-adjusted vsize).",
      });
    }
  }

  let status: PsbtRoleStatus;
  if (anyFinalizedInvalid) {
    status = "invalid_final";
  } else if (
    psbt.inputs.length > 0 &&
    finalizedInputs === psbt.inputs.length &&
    psbt.finalizedTx !== null
  ) {
    // Every input's final data checks out, but a transaction-level fault keeps it unminable.
    // A transaction needs at least one output (consensus, tx_check).
    status =
      totalsInvalid || outputsExceedInputs || psbt.outputs.length === 0
        ? "invalid_final"
        : "finalized";
  } else if (psbt.inputs.length > 0 && signedInputs === psbt.inputs.length) {
    status = "ready_to_finalize";
  } else if (anySignaturePresent) {
    status = "partially_signed";
  } else if (missingUtxoInputs > 0) {
    status = "needs_utxos";
  } else {
    status = "unsigned";
  }

  const canRunPrivacy =
    psbt.inputs.length > 0 &&
    psbt.outputs.length > 0 &&
    missingUtxoInputs === 0 &&
    fee !== null &&
    !totalsInvalid &&
    !anyUtxoContradictory &&
    !anyUtxoInvalid &&
    !anyCommitmentError;

  const hasClaimedWitnessUtxo = inputSummaries.some((s) => s.utxoSource === "witness_utxo");
  const groupedWarnings = groupWarnings(warnings);

  // Reconstruct an Esplora-shaped Transaction so `checkPrivacy` can analyze the PSBT locally.
  const toEsploraOut = (u: TxOutputData): Vout => {
    const addr = scriptToAddress(u.script, network);
    return {
      scriptpubkey: u.scriptHex,
      scriptpubkey_asm: disassemble(u.scriptHex, 512).text,
      scriptpubkey_type: esploraScriptType(u.script),
      ...(addr === null ? {} : { scriptpubkey_address: addr }),
      value: u.value,
    };
  };
  const esploraVin: Vin[] = psbt.inputs.map((inp, idx) => {
    const u = resolvedUtxos[idx] ?? null;
    return {
      txid: inp.txid,
      vout: inp.vout,
      prevout: u ? toEsploraOut(u) : null,
      scriptsig: inp.finalScriptSigHex ?? "",
      ...(inp.finalScriptWitness ? { witness: [...inp.finalScriptWitness] } : {}),
      is_coinbase: false,
      sequence: inp.sequence,
    };
  });
  const esploraVout: Vout[] = psbt.outputs.map((o) =>
    toEsploraOut({ value: o.value, script: o.script, scriptHex: o.scriptHex }),
  );
  const fallbackSize = vsize ?? 0;
  const esploraTx: Transaction = {
    txid: psbt.finalizedTx?.txid ?? psbt.unsignedTxid,
    version: psbt.txVersion,
    locktime: psbt.locktime,
    vin: esploraVin,
    vout: esploraVout,
    size: psbt.finalizedTx?.size ?? fallbackSize,
    weight: psbt.finalizedTx?.weight ?? fallbackSize * 4,
    ...(fee === null ? {} : { fee }),
    status: { confirmed: false },
  };

  return {
    status,
    signedInputs,
    finalizedInputs,
    missingUtxoInputs,
    totalIn,
    totalOut,
    totalsInvalid,
    fee,
    vsize,
    vsizeEstimated,
    feeRate,
    rbfSignaled,
    canRunPrivacy,
    hasClaimedWitnessUtxo,
    warnings: groupedWarnings,
    inputs: inputSummaries,
    outputs: outputSummaries,
    esploraTx,
  };
}

/** Groups repeated warnings by severity + code so huge PSBTs render O(1) warning rows. */
function groupWarnings(raw: readonly PsbtWarning[]): PsbtWarning[] {
  const byKey = new Map<string, { first: PsbtWarning; count: number }>();
  for (const w of raw) {
    const key = `${w.severity}:${w.code}`;
    const prev = byKey.get(key);
    if (prev) prev.count++;
    else byKey.set(key, { first: w, count: 1 });
  }
  const out: PsbtWarning[] = [];
  for (const { first, count } of byKey.values()) {
    if (count === 1) {
      out.push(first);
    } else {
      out.push({
        severity: first.severity,
        code: first.code,
        message: `${first.message} (+${groupDigits(count - 1)} more affected)`,
      });
    }
  }
  return out;
}
