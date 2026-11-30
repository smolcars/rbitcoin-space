// Local Bitcoin address & xpub encoding for client-side PSBT inspection.
// Pure TypeScript, zero dependencies, never sends data over the network.
import type { ScriptType } from "../../lib/esplora";
import { hash } from "../timestamp/hashes";

/** Address encoding family: signet, testnet4, and testnet5 all share testnet's address prefixes. */
export type AddressNetwork = "mainnet" | "testnet" | "regtest";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;

/** Double SHA-256 (`SHA256(SHA256(data))`). */
export function doubleSha256(data: Uint8Array): Uint8Array {
  return hash("sha256", hash("sha256", data));
}

/** Encodes raw bytes in Base58Check (`payload` + 4-byte double-SHA256 checksum). */
export function encodeBase58Check(payload: Uint8Array): string {
  const checksum = doubleSha256(payload);
  const full = new Uint8Array(payload.length + 4);
  full.set(payload);
  full.set(checksum.subarray(0, 4), payload.length);

  let n = 0n;
  for (const b of full) n = (n << 8n) | BigInt(b);

  let chars = "";
  while (n > 0n) {
    const rem = Number(n % 58n);
    n /= 58n;
    chars = (BASE58_ALPHABET[rem] ?? "") + chars;
  }
  let leading = "";
  for (const b of full) {
    if (b !== 0) break;
    leading += "1";
  }
  return leading + chars;
}

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if (((top >>> i) & 1) !== 0) chk ^= BECH32_GEN[i] ?? 0;
    }
  }
  return chk >>> 0;
}

function expandHrp(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push((hrp.codePointAt(i) ?? 0) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push((hrp.codePointAt(i) ?? 0) & 31);
  return out;
}

function toFiveBitGroups(bytes: Uint8Array): number[] {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

/** Encodes a SegWit address using BIP 173 (v0) or BIP 350 bech32m (v1..v16). */
export function encodeSegwitAddress(
  hrp: string,
  witnessVersion: number,
  program: Uint8Array,
): string | null {
  if (witnessVersion < 0 || witnessVersion > 16) return null;
  if (program.length < 2 || program.length > 40) return null;
  if (witnessVersion === 0 && program.length !== 20 && program.length !== 32) return null;
  const data = [witnessVersion, ...toFiveBitGroups(program)];
  const spec = witnessVersion === 0 ? BECH32_CONST : BECH32M_CONST;
  const mod = bech32Polymod([...expandHrp(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ spec;
  const checksum: number[] = [];
  for (let p = 0; p < 6; p++) checksum.push((mod >>> (5 * (5 - p))) & 31);
  return `${hrp}1${[...data, ...checksum].map((v) => BECH32_CHARSET[v] ?? "").join("")}`;
}

const BECH32_HRP: Record<AddressNetwork, string> = {
  mainnet: "bc",
  testnet: "tb",
  regtest: "bcrt",
};

/** Derives a display address from a scriptPubKey for the selected network, or null if none exists. */
export function scriptToAddress(script: Uint8Array, net: AddressNetwork): string | null {
  const n = script.length;
  // P2PKH: OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG
  if (
    n === 25 &&
    script[0] === 0x76 &&
    script[1] === 0xa9 &&
    script[2] === 20 &&
    script[23] === 0x88 &&
    script[24] === 0xac
  ) {
    const payload = new Uint8Array(21);
    payload[0] = net === "mainnet" ? 0x00 : 0x6f;
    payload.set(script.subarray(3, 23), 1);
    return encodeBase58Check(payload);
  }
  // P2SH: OP_HASH160 <20> OP_EQUAL
  if (n === 23 && script[0] === 0xa9 && script[1] === 20 && script[22] === 0x87) {
    const payload = new Uint8Array(21);
    payload[0] = net === "mainnet" ? 0x05 : 0xc4;
    payload.set(script.subarray(2, 22), 1);
    return encodeBase58Check(payload);
  }
  // SegWit v0..v16: <OP_0 | OP_1..OP_16> <2..40 byte push>
  if (n >= 4 && n <= 42) {
    const op = script[0] ?? -1;
    const version = op === 0 ? 0 : op >= 0x51 && op <= 0x60 ? op - 0x50 : -1;
    if (version >= 0 && script[1] === n - 2) {
      return encodeSegwitAddress(BECH32_HRP[net], version, script.subarray(2));
    }
  }
  return null;
}

const isPubkeyPush = (b: Uint8Array, i: number) =>
  (b[i] === 33 && (b[i + 1] === 2 || b[i + 1] === 3)) || (b[i] === 65 && b[i + 1] === 4);

/** Checks whether `b` is a bare `OP_m <pk1>...<pkn> OP_n OP_CHECKMULTISIG` script; returns `[m, n]`. */
export function parseMultisig(b: Uint8Array): [number, number] | null {
  const m = (b[0] ?? 0) - 0x50;
  if (m < 1 || m > 16 || b.at(-1) !== 0xae) return null;
  let i = 1;
  let keys = 0;
  while (i < b.length - 2 && isPubkeyPush(b, i)) {
    i += (b[i] ?? 0) + 1;
    keys++;
  }
  const n = (b[i] ?? 0) - 0x50;
  return i === b.length - 2 && n === keys && m <= n ? [m, n] : null;
}

/** Maps a scriptPubKey to Esplora's `scriptpubkey_type` names so `checkPrivacy` reads it cleanly. */
export function esploraScriptType(b: Uint8Array): ScriptType {
  const n = b.length;
  if (n === 25 && b[0] === 0x76 && b[1] === 0xa9 && b[2] === 20 && b[23] === 0x88 && b[24] === 0xac)
    return "p2pkh";
  if (n === 23 && b[0] === 0xa9 && b[1] === 20 && b[22] === 0x87) return "p2sh";
  if (n === 22 && b[0] === 0 && b[1] === 20) return "v0_p2wpkh";
  if (n === 34 && b[0] === 0 && b[1] === 32) return "v0_p2wsh";
  if (n === 34 && b[0] === 0x51 && b[1] === 32) return "v1_p2tr";
  if (n > 0 && b[0] === 0x6a) return "op_return";
  if ((n === 35 || n === 67) && isPubkeyPush(b, 0) && b[n - 1] === 0xac) return "p2pk";
  if (parseMultisig(b) !== null) return "multisig";
  return "unknown";
}

// BIP 32 / SLIP-132 public extended key version prefixes for network inference.
const MAINNET_XPUB_VERSIONS = new Set([
  0x0488b21e, // xpub
  0x049d7cb2, // ypub
  0x04b24746, // zpub
  0x0295b43f, // Ypub
  0x02aa7ed3, // Zpub
]);
const TESTNET_XPUB_VERSIONS = new Set([
  0x043587cf, // tpub
  0x044a5262, // upub
  0x045f1cf6, // vpub
  0x024289ef, // Upub
  0x02575483, // Vpub
]);

/** Encodes a 78-byte BIP 32 extended public key to Base58Check and infers its network when known. */
export function decodeGlobalXpubKey(
  keyBytes: Uint8Array,
): { encoded: string; network: AddressNetwork | null } | null {
  if (keyBytes.length !== 78) return null;
  const view = new DataView(keyBytes.buffer, keyBytes.byteOffset, keyBytes.byteLength);
  const version = view.getUint32(0, false);
  const network: AddressNetwork | null = MAINNET_XPUB_VERSIONS.has(version)
    ? "mainnet"
    : TESTNET_XPUB_VERSIONS.has(version)
      ? "testnet"
      : null;
  return { encoded: encodeBase58Check(keyBytes), network };
}
