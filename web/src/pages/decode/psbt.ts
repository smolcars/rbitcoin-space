// Pure client-side PSBT v0 (BIP 174) & PSBT v2 (BIP 370) parser, Taproot (BIP 371) and MuSig2
// (BIP 373) field decoder, pre-sign analyzer, and finalized transaction extractor.
// Zero DOM, zero network I/O, zero dependencies; never throws on untrusted bytes.
import type { Transaction, Vin, Vout } from "../../lib/esplora";
import { formatFeeRate, groupDigits } from "../../lib/format";
import { fromHex, reversed, toHex } from "../timestamp/hashes";
import { classify, disassemble } from "../tx/script";
import {
  type AddressNetwork,
  decodeGlobalXpubKey,
  doubleSha256,
  esploraScriptType,
  parseMultisig,
  scriptToAddress,
} from "./psbt-address";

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
  subtype: number;
  keyDataHex: string;
  valueBytes: number;
  valueHex: string;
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
  /** Resolved UTXO from `WITNESS_UTXO` or `NON_WITNESS_UTXO[vout]`, if embedded. */
  utxo: TxOutputData | null;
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
  finalized: boolean;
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
  /** Detected `[m, n]` multisig threshold from witnessScript or redeemScript, when present. */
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
  /** Canonical unsigned txid (double-SHA256 of stripped legacy unsigned tx). */
  unsignedTxid: string;
  inferredNetwork: AddressNetwork | null;
  xpubs: readonly GlobalXpub[];
  inputs: readonly PsbtInput[];
  outputs: readonly PsbtOutput[];
  globalProprietary: readonly ProprietaryField[];
  globalUnknown: readonly UnknownField[];
  /** Extracted signed transaction when every input is finalized and locktimes are consistent. */
  finalizedTx: FinalizedTx | null;
}

export type PsbtParseResult = ParsedPsbt | PsbtParseError;

// ---- Detection & encoding helpers ---------------------------------------------------------------

/**
 * Fast, pure check for whether pasted text looks like a PSBT in Base64 (`cHNidP8…`) or Hex
 * (`70736274ff…`). Used by `/decode` before raw-transaction hex handling so hex PSBTs never get
 * uploaded to `POST /app/tx/check`.
 */
export function looksLikePsbt(raw: string): boolean {
  const s = raw.replaceAll(/\s+/g, "");
  if (s.length < 10) return false;
  if (/^70736274ff[0-9a-f]*$/i.test(s) && s.length % 2 === 0) return true;
  // Base64 for magic bytes `70 73 62 74 ff` always starts with `cHNidP` followed by 8/9/+/-/_/
  return /^cHNidP[89+/\-_][A-Za-z0-9+/\-_]*={0,2}$/.test(s);
}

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
  if (taproot && flag === 0x00) return { name: "DEFAULT (ALL)", nonStandard: false };
  const acp = (flag & 0x80) !== 0;
  const base = flag & 0x7f;
  const baseName = base === 0x01 ? "ALL" : base === 0x02 ? "NONE" : base === 0x03 ? "SINGLE" : null;
  if (baseName === null) {
    return { name: `0x${flag.toString(16).padStart(2, "0")}`, nonStandard: true };
  }
  return {
    name: acp ? `${baseName} | ANYONECANPAY` : baseName,
    nonStandard: false,
  };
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
  const r = createReader(bytes);
  const version = r.i32le();
  let hasWitness = false;
  let inCount = r.compactSize();
  if (inCount === 0) {
    if (!allowWitness) {
      throw new BinaryError(
        "malformed",
        "PSBT v0 unsigned transaction must not include witness data.",
      );
    }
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

function parseProprietary(keyData: Uint8Array, value: Uint8Array): ProprietaryField {
  const r = createReader(keyData);
  const ident = r.varBytes();
  const subtype = r.compactSize();
  const rest = r.slice(r.remaining());
  let identifierText: string | null = null;
  if (ident.length > 0 && ident.every((b) => b >= 0x20 && b <= 0x7e)) {
    identifierText = String.fromCodePoint(...ident);
  }
  return {
    identifierHex: toHex(ident),
    identifierText,
    subtype,
    keyDataHex: toHex(rest),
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

function parseMusig2Participants(
  keyData: Uint8Array,
  value: Uint8Array,
): { aggPubkey: string; participants: string[] } {
  if (keyData.length !== 33 || value.length === 0 || value.length % 33 !== 0) {
    throw new BinaryError("malformed", "Invalid MuSig2 participant pubkeys field.");
  }
  const participants: string[] = [];
  for (let off = 0; off < value.length; off += 33) {
    participants.push(toHex(value.subarray(off, off + 33)));
  }
  return { aggPubkey: toHex(keyData), participants };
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

/** Parses a PSBT from pasted Base64 or Hex text. Never throws. */
export function parsePsbtText(raw: string): PsbtParseResult {
  const clean = raw.replaceAll(/\s+/g, "");
  if (clean.length === 0) {
    return { ok: false, code: "not_psbt", message: "No PSBT data provided." };
  }
  if (/^70736274ff[0-9a-f]*$/i.test(clean) && clean.length % 2 === 0) {
    if (clean.length > MAX_PSBT_BYTES * 2) {
      return { ok: false, code: "too_large", message: "This PSBT is larger than the 1 MB limit." };
    }
    const bytes = fromHex(clean);
    if (!bytes) return { ok: false, code: "malformed", message: "Invalid hex characters in PSBT." };
    return parsePsbtBytes(bytes, "hex");
  }
  if (/^cHNidP[89+/\-_][A-Za-z0-9+/\-_]*={0,2}$/.test(clean)) {
    if (clean.length > Math.ceil((MAX_PSBT_BYTES * 4) / 3) + 4) {
      return { ok: false, code: "too_large", message: "This PSBT is larger than the 1 MB limit." };
    }
    const bytes = decodeBase64(clean);
    if (!bytes) {
      return { ok: false, code: "malformed", message: "Invalid Base64 characters in PSBT." };
    }
    return parsePsbtBytes(bytes, "base64");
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
          throw new BinaryError("malformed", "PSBT_GLOBAL_XPUB key must be 78 bytes.");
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
    if (v2TxVersion < 2) {
      throw new BinaryError("malformed", "PSBT v2 requires transaction version >= 2.");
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
    let musig2PubNonces = 0;
    let musig2PartialSigs = 0;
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
          if (e.keyData.length < 33 || (e.keyData.length - 33) % 32 !== 0 || e.value.length === 0) {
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
          musig2PubNonces++;
          break;
        }
        case 0x1c: {
          musig2PartialSigs++;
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

    const utxo = witnessUtxo ?? nonWitnessOut;
    const isTaproot = utxo !== null && classify(utxo.scriptHex).kind === "p2tr";
    const resolvedSighashName =
      sighashType === null ? null : sighashName(sighashType, isTaproot).name;

    const ms =
      (witnessScript ? parseMultisig(witnessScript) : null) ??
      (redeemScript ? parseMultisig(redeemScript) : null);

    inputs.push({
      index: i,
      txid,
      vout: resolvedVout,
      sequence,
      utxo,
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
      finalized: finalScriptSig !== null || finalScriptWitness !== null,
      preimages,
      requiredTimeLocktime,
      requiredHeightLocktime,
      tapKeySig,
      tapScriptSigs,
      tapLeafScripts,
      tapInternalKeyHex,
      tapMerkleRootHex,
      musig2ParticipantPubkeys,
      musig2PubNonces,
      musig2PartialSigs,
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
  if (inputs.length > 0 && !locktimeConflict && inputs.every((inp) => inp.finalized)) {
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
    | "locktime_conflict"
    | "outputs_exceed_inputs"
    | "dangerous_sighash"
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
  utxoSource: "embedded" | "fetched" | "missing";
  scriptKind: string;
  scriptLabel: string;
  address: string | null;
  sigCount: number;
  sigTarget: number | null;
  signed: boolean;
  finalized: boolean;
  rbf: boolean;
  dangerousSighashes: readonly string[];
}

export interface PsbtOutputSummary {
  index: number;
  value: number;
  scriptKind: string;
  scriptLabel: string;
  address: string | null;
  isOwnWallet: boolean;
}

export interface PsbtAnalysis {
  status: PsbtRoleStatus;
  signedInputs: number;
  finalizedInputs: number;
  missingUtxoInputs: number;
  totalIn: number | null;
  totalOut: number;
  /** Sum of outputs carrying wallet derivation metadata, when any output has it. */
  walletChangeOut: number;
  externalOut: number;
  hasWalletChangeInfo: boolean;
  fee: number | null;
  /** Exact finalized vsize when finalized, else estimated finalized vsize. */
  vsize: number;
  vsizeEstimated: boolean;
  feeRate: number | null;
  rbfSignaled: boolean;
  warnings: readonly PsbtWarning[];
  inputs: readonly PsbtInputSummary[];
  outputs: readonly PsbtOutputSummary[];
  /** Reconstructed Esplora-shaped Transaction for `checkPrivacy` (valid even with missing prevouts). */
  esploraTx: Transaction;
}

/** Counts signature witness/scriptsig items needed for one input to estimate finalized weight (WU). */
function estimateInputWeight(inp: PsbtInput, utxo: TxOutputData | null): number {
  const baseOverhead = 41 * 4; // 32 txid + 4 vout + 1 scriptSigLen + 4 sequence = 41 non-witness bytes
  if (inp.finalized) {
    const scriptSigBytes = inp.finalScriptSigHex ? inp.finalScriptSigHex.length / 2 : 0;
    const base = (32 + 4 + compactSizeLen(scriptSigBytes) + scriptSigBytes + 4) * 4;
    if (!inp.finalScriptWitness || inp.finalScriptWitness.length === 0) return base;
    let witnessBytes = compactSizeLen(inp.finalScriptWitness.length);
    for (const itemHex of inp.finalScriptWitness) {
      const len = itemHex.length / 2;
      witnessBytes += compactSizeLen(len) + len;
    }
    return base + witnessBytes;
  }
  const kind = utxo ? classify(utxo.scriptHex).kind : "nonstandard";
  if (kind === "p2tr") {
    // Key-path spend: 1 witness item of 64-byte Schnorr sig -> 1 + 1 + 64 = 66 witness bytes.
    return baseOverhead + 66;
  }
  if (kind === "p2wpkh") {
    // Witness: 2 items (72-byte DER sig + 33-byte pubkey) -> 1 + 73 + 34 = 108 witness bytes.
    return baseOverhead + 108;
  }
  if (kind === "p2wsh") {
    const wsLen = inp.witnessScriptHex ? inp.witnessScriptHex.length / 2 : 71;
    const m = inp.multisig ? inp.multisig[0] : 1;
    // Witness: dummy OP_0 (1) + m * (1 + 72) + compactSize(wsLen) + wsLen + itemCount(1)
    const witnessBytes = 1 + 1 + m * 73 + compactSizeLen(wsLen) + wsLen;
    return baseOverhead + witnessBytes;
  }
  if (kind === "p2sh") {
    const rsBytes = inp.redeemScriptHex ? fromHex(inp.redeemScriptHex) : null;
    const rsKind = rsBytes ? classify(inp.redeemScriptHex ?? "").kind : null;
    if (rsKind === "p2wpkh") {
      // Nested P2SH-P2WPKH: 23-byte scriptSig (22-byte push + 1 len) + 108 witness bytes = 364 WU.
      return (32 + 4 + 1 + 23 + 4) * 4 + 108;
    }
    if (rsKind === "p2wsh") {
      const wsLen = inp.witnessScriptHex ? inp.witnessScriptHex.length / 2 : 71;
      const m = inp.multisig ? inp.multisig[0] : 1;
      const witnessBytes = 1 + 1 + m * 73 + compactSizeLen(wsLen) + wsLen;
      return (32 + 4 + 1 + 35 + 4) * 4 + witnessBytes;
    }
    const rsLen = rsBytes ? rsBytes.length : 71;
    const m = inp.multisig ? inp.multisig[0] : 1;
    const scriptSigLen = 1 + m * 73 + (rsLen < 76 ? 1 : 2) + rsLen;
    return (32 + 4 + compactSizeLen(scriptSigLen) + scriptSigLen + 4) * 4;
  }
  if (kind === "p2pkh") {
    // Legacy P2PKH: ~107-byte scriptSig (72 sig + 33 pubkey + pushes) -> 592 WU.
    return (32 + 4 + 1 + 107 + 4) * 4;
  }
  if (kind === "anchor") {
    return baseOverhead + 1;
  }
  // Conservative default (P2WPKH-equivalent) when prevout script is unknown.
  return baseOverhead + 108;
}

function estimatePsbtVsize(
  psbt: ParsedPsbt,
  resolvedUtxos: readonly (TxOutputData | null)[],
): { vsize: number; estimated: boolean } {
  if (psbt.finalizedTx) {
    return { vsize: psbt.finalizedTx.vsize, estimated: false };
  }
  let anySegwit = false;
  let weight =
    (4 + 4 + compactSizeLen(psbt.inputs.length) + compactSizeLen(psbt.outputs.length)) * 4;
  for (let i = 0; i < psbt.inputs.length; i++) {
    const inp = psbt.inputs[i];
    const utxo = resolvedUtxos[i] ?? null;
    if (!inp) continue;
    const kind = utxo ? classify(utxo.scriptHex).kind : null;
    if (
      kind === "p2wpkh" ||
      kind === "p2wsh" ||
      kind === "p2tr" ||
      kind === "anchor" ||
      inp.hasWitnessUtxo ||
      inp.witnessScriptHex !== null ||
      inp.finalScriptWitness !== null ||
      inp.tapInternalKeyHex !== null ||
      inp.tapKeySig !== null ||
      (kind === "p2sh" &&
        inp.redeemScriptHex !== null &&
        (classify(inp.redeemScriptHex).kind === "p2wpkh" ||
          classify(inp.redeemScriptHex).kind === "p2wsh"))
    ) {
      anySegwit = true;
    }
    weight += estimateInputWeight(inp, utxo);
  }
  if (anySegwit) weight += 2; // SegWit marker + flag (2 witness bytes = 2 WU)
  for (const o of psbt.outputs) {
    weight += (8 + compactSizeLen(o.script.length) + o.script.length) * 4;
  }
  return { vsize: Math.ceil(weight / 4), estimated: true };
}

/**
 * Computes signing progress, fee/vsize estimates, safety warnings, wallet-change breakdown, and an
 * Esplora-shaped Transaction for the privacy check. `fetchedPrevouts` holds optional user-requested
 * prevouts keyed by input index.
 */
export function analyzePsbt(
  psbt: ParsedPsbt,
  network: AddressNetwork,
  fetchedPrevouts: ReadonlyMap<number, TxOutputData> = new Map(),
): PsbtAnalysis {
  const warnings: PsbtWarning[] = [];
  const resolvedUtxos: (TxOutputData | null)[] = [];
  const inputSummaries: PsbtInputSummary[] = [];
  let signedInputs = 0;
  let finalizedInputs = 0;
  let missingUtxoInputs = 0;
  let sumIn = 0;
  let rbfSignaled = false;

  const seenDangerousSighashes = new Set<string>();
  let anySegwitMissingNonWitness = false;

  for (const inp of psbt.inputs) {
    const fetched = fetchedPrevouts.get(inp.index) ?? null;
    const utxo = inp.utxo ?? fetched;
    const utxoSource: PsbtInputSummary["utxoSource"] = inp.utxo
      ? "embedded"
      : fetched
        ? "fetched"
        : "missing";
    resolvedUtxos.push(utxo);

    if (utxo === null) missingUtxoInputs++;
    else sumIn += utxo.value;

    const sc = utxo ? classify(utxo.scriptHex) : { kind: "nonstandard" as const, label: "Unknown" };
    const address = utxo ? scriptToAddress(utxo.script, network) : null;
    const isTaproot = sc.kind === "p2tr";

    if (inp.nonWitnessTxidMismatch) {
      warnings.push({
        severity: "danger",
        code: "utxo_txid_mismatch",
        message: `Input #${inp.index}'s embedded previous transaction does not match outpoint ${inp.txid.slice(0, 12)}…`,
      });
    }
    if (inp.nonWitnessVoutOob) {
      warnings.push({
        severity: "danger",
        code: "utxo_vout_oob",
        message: `Input #${inp.index} references output #${inp.vout}, which does not exist in its embedded previous transaction.`,
      });
    }
    if (inp.utxoMismatch) {
      warnings.push({
        severity: "danger",
        code: "utxo_mismatch",
        message: `Input #${inp.index}'s WITNESS_UTXO and NON_WITNESS_UTXO disagree on amount or script.`,
      });
    }

    const dangerous: string[] = [];
    if (inp.sighashType !== null && isDangerousSighash(inp.sighashType, isTaproot)) {
      const name = inp.sighashName ?? `0x${inp.sighashType.toString(16)}`;
      dangerous.push(name);
      seenDangerousSighashes.add(name);
    }
    for (const s of inp.partialSigs) {
      if (isDangerousSighash(s.sighashByte, false)) {
        dangerous.push(s.sighashName);
        seenDangerousSighashes.add(s.sighashName);
      }
    }
    if (inp.tapKeySig && isDangerousSighash(inp.tapKeySig.sighashByte, true)) {
      dangerous.push(inp.tapKeySig.sighashName);
      seenDangerousSighashes.add(inp.tapKeySig.sighashName);
    }
    for (const s of inp.tapScriptSigs) {
      if (isDangerousSighash(s.sighashByte, true)) {
        dangerous.push(s.sighashName);
        seenDangerousSighashes.add(s.sighashName);
      }
    }

    if (
      !inp.finalized &&
      inp.hasWitnessUtxo &&
      !inp.hasNonWitnessUtxo &&
      (sc.kind === "p2wpkh" || sc.kind === "p2wsh")
    ) {
      anySegwitMissingNonWitness = true;
    }

    const sigCount =
      inp.partialSigs.length +
      (inp.tapKeySig ? 1 : 0) +
      inp.tapScriptSigs.length +
      inp.musig2PartialSigs;
    const sigTarget = inp.multisig
      ? inp.multisig[0]
      : inp.musig2ParticipantPubkeys[0]
        ? inp.musig2ParticipantPubkeys[0].participants.length
        : inp.tapLeafScripts.length > 0 && inp.tapKeySig === null
          ? null
          : 1;
    const signed =
      inp.finalized ||
      inp.tapKeySig !== null ||
      (sigTarget === null ? sigCount > 0 : sigCount >= sigTarget);
    if (signed) signedInputs++;
    if (inp.finalized) finalizedInputs++;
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
      sigTarget,
      signed,
      finalized: inp.finalized,
      rbf,
      dangerousSighashes: [...new Set(dangerous)],
    });
  }

  let totalOut = 0;
  let walletChangeOut = 0;
  let externalOut = 0;
  let hasWalletChangeInfo = false;
  let opReturnBurn = 0;
  const outputSummaries: PsbtOutputSummary[] = [];

  for (const out of psbt.outputs) {
    totalOut += out.value;
    const sc = classify(out.scriptHex);
    const address = scriptToAddress(out.script, network);
    const isOwnWallet =
      out.bip32Derivations.length > 0 ||
      out.tapInternalKeyHex !== null ||
      out.musig2ParticipantPubkeys.length > 0;
    if (isOwnWallet) {
      hasWalletChangeInfo = true;
      walletChangeOut += out.value;
    } else {
      externalOut += out.value;
    }
    if (sc.kind === "op_return" && out.value > 0) opReturnBurn += out.value;
    outputSummaries.push({
      index: out.index,
      value: out.value,
      scriptKind: sc.kind,
      scriptLabel: sc.label,
      address,
      isOwnWallet,
    });
  }

  const totalIn = missingUtxoInputs === 0 && psbt.inputs.length > 0 ? sumIn : null;
  let fee: number | null = null;
  if (totalIn !== null) {
    if (totalIn < totalOut) {
      warnings.push({
        severity: "danger",
        code: "outputs_exceed_inputs",
        message:
          "Outputs exceed inputs: this transaction spends more satoshis than its inputs provide.",
      });
    } else {
      fee = totalIn - totalOut;
    }
  }

  const { vsize, estimated: vsizeEstimated } = estimatePsbtVsize(psbt, resolvedUtxos);
  const feeRate = fee !== null && vsize > 0 ? fee / vsize : null;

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
  if (feeRate !== null && feeRate > 100) {
    warnings.push({
      severity: "caution",
      code: "high_fee_rate",
      message: `High ${vsizeEstimated ? "estimated " : ""}fee rate (${formatFeeRate(feeRate)} sat/vB). Double-check amounts before signing.`,
    });
  }
  if (fee !== null && totalOut > 0 && fee > totalOut * 0.1 && fee >= 10_000) {
    warnings.push({
      severity: "caution",
      code: "high_fee_share",
      message: `Fee is ${((fee / totalOut) * 100).toFixed(1)}% of total output value.`,
    });
  }
  if (opReturnBurn > 0) {
    warnings.push({
      severity: "caution",
      code: "op_return_burn",
      message: `An OP_RETURN output burns ${groupDigits(opReturnBurn)} sats permanently.`,
    });
  }
  if (anySegwitMissingNonWitness) {
    warnings.push({
      severity: "caution",
      code: "segwit_missing_non_witness_utxo",
      message:
        "SegWit v0 input carries only WITNESS_UTXO without NON_WITNESS_UTXO; some hardware wallets require the full previous transaction to verify input amounts.",
    });
  }
  if (psbt.txVersion === 3 && vsize > 10_000) {
    warnings.push({
      severity: "caution",
      code: "truc_vsize",
      message:
        "Version 3 (TRUC) transactions are limited to 10 000 vB (1 000 vB if spending an unconfirmed v3 parent).",
    });
  }

  let status: PsbtRoleStatus;
  if (psbt.finalizedTx !== null) {
    status = "finalized";
  } else if (missingUtxoInputs > 0 && signedInputs === 0) {
    status = "needs_utxos";
  } else if (psbt.inputs.length > 0 && signedInputs === psbt.inputs.length) {
    status = "ready_to_finalize";
  } else if (signedInputs > 0 || finalizedInputs > 0) {
    status = "partially_signed";
  } else {
    status = "unsigned";
  }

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
  const esploraTx: Transaction = {
    txid: psbt.finalizedTx?.txid ?? psbt.unsignedTxid,
    version: psbt.txVersion,
    locktime: psbt.locktime,
    vin: esploraVin,
    vout: esploraVout,
    size: psbt.finalizedTx?.size ?? vsize,
    weight: psbt.finalizedTx?.weight ?? vsize * 4,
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
    walletChangeOut,
    externalOut,
    hasWalletChangeInfo,
    fee,
    vsize,
    vsizeEstimated,
    feeRate,
    rbfSignaled,
    warnings,
    inputs: inputSummaries,
    outputs: outputSummaries,
    esploraTx,
  };
}
