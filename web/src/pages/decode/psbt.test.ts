import { describe, expect, it } from "vitest";
import { fromHex, reversed, toHex } from "../timestamp/hashes";
import {
  analyzePsbt,
  looksLikePsbt,
  MAX_PSBT_BYTES,
  mentionsPsbt,
  type ParsedPsbt,
  parsePsbtBytes,
  parsePsbtText,
  type PsbtParseResult,
  sighashName,
} from "./psbt";
import {
  decodeGlobalXpubKey,
  doubleSha256,
  encodeBase58Check,
  esploraScriptType,
  encodeSegwitAddress,
  hash160,
  scriptToAddress,
  sha256,
  taggedHash,
  taprootTweakKey,
} from "./psbt-address";

// ---- Minimal binary builder for deterministic PSBT v0 / v2 test fixtures ------------------------

const hex = (s: string): Uint8Array => {
  const b = fromHex(s.replaceAll(/\s+/g, ""));
  if (!b) throw new Error(`bad hex: ${s}`);
  return b;
};

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const cs = (n: number): Uint8Array => {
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
};

const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};

const u64 = (n: number): Uint8Array => {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  const big = BigInt(n);
  dv.setUint32(0, Number(big & 0xffff_ffffn), true);
  dv.setUint32(4, Number((big >> 32n) & 0xffff_ffffn), true);
  return b;
};

const kv = (type: number, keyData: Uint8Array, value: Uint8Array): Uint8Array => {
  const key = cat(cs(type), keyData);
  return cat(cs(key.length), key, cs(value.length), value);
};

const map = (...entries: Uint8Array[]): Uint8Array => cat(...entries, new Uint8Array([0x00]));

const buildPsbt = (
  globalEntries: Uint8Array[],
  inMaps: Uint8Array[][],
  outMaps: Uint8Array[][],
): Uint8Array =>
  cat(
    hex("70736274ff"),
    map(...globalEntries),
    ...inMaps.map((m) => map(...m)),
    ...outMaps.map((m) => map(...m)),
  );

const toBase64 = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCodePoint(b);
  return btoa(s);
};

const buildLegacyTx = (
  version: number,
  vin: { txid: string; vout: number; scriptSig?: Uint8Array; sequence?: number }[],
  vout: { value: number; script: Uint8Array }[],
  locktime = 0,
): Uint8Array =>
  cat(
    u32(version),
    cs(vin.length),
    ...vin.map((i) => {
      const ss = i.scriptSig ?? new Uint8Array(0);
      return cat(
        reversed(hex(i.txid)),
        u32(i.vout),
        cs(ss.length),
        ss,
        u32(i.sequence ?? 0xffff_fffd),
      );
    }),
    cs(vout.length),
    ...vout.map((o) => cat(u64(o.value), cs(o.script.length), o.script)),
    u32(locktime),
  );

// Sample scripts and keys
const P2WPKH_SCRIPT = hex("0014751e76e8199196d454941c45d1b3a323f1433bd6");
const P2WPKH_SCRIPT_2 = hex("0014aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const P2TR_SCRIPT = hex("512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
const P2PKH_SCRIPT = hex("76a91489abcdefabbaabbaabbaabbaabbaabbaabbaabba88ac");
const P2SH_SCRIPT = hex("a91489abcdefabbaabbaabbaabbaabbaabbaabbaabba87");
const P2A_SCRIPT = hex("51024e73");
const OP_RETURN_SCRIPT = hex("6a0b68656c6c6f20776f726c64");
const PUBKEY_1 = hex("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
const PUBKEY_2 = hex("02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5");
const XONLY_1 = PUBKEY_1.subarray(1);
const PREV_TXID = "11".repeat(32);

/** BIP 341 script-path commitment: P2TR scriptPubKey and control block for one leaf. */
const tapCommit = (
  leafVersion: number,
  leaf: Uint8Array,
  internalKey: Uint8Array = XONLY_1,
  path: readonly Uint8Array[] = [],
): { spk: Uint8Array; control: Uint8Array } => {
  let node = taggedHash("TapLeaf", cat(new Uint8Array([leafVersion]), cs(leaf.length), leaf));
  for (const sibling of path) {
    const nodeFirst = toHex(node) <= toHex(sibling);
    node = taggedHash("TapBranch", nodeFirst ? cat(node, sibling) : cat(sibling, node));
  }
  const q = taprootTweakKey(internalKey, node);
  if (!q) throw new Error("bad taproot commitment fixture");
  return {
    spk: cat(new Uint8Array([0x51, 0x20]), q.x),
    control: cat(new Uint8Array([leafVersion | (q.yOdd ? 1 : 0)]), internalKey, ...path),
  };
};

describe("psbt-address", () => {
  it("encodes standard scriptPubKeys across mainnet, testnet, and regtest", () => {
    // BIP 173 known vector: hash160(G) = 751e76e8... -> bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4
    expect(scriptToAddress(P2WPKH_SCRIPT, "mainnet")).toBe(
      "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    );
    expect(scriptToAddress(P2WPKH_SCRIPT, "testnet")).toBe(
      "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    );
    expect(scriptToAddress(P2WPKH_SCRIPT, "regtest")).toBe(
      "bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080",
    );
    // BIP 350 Taproot vector: p2tr(xonly G)
    expect(scriptToAddress(P2TR_SCRIPT, "mainnet")).toBe(
      "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0",
    );
    // Pay to Anchor (P2A)
    expect(scriptToAddress(P2A_SCRIPT, "mainnet")).toBe("bc1pfeessrawgf");
    expect(scriptToAddress(P2A_SCRIPT, "testnet")).toBe("tb1pfees9rn5nz");
    expect(scriptToAddress(P2A_SCRIPT, "regtest")).toBe("bcrt1pfeesnyr2tx");
    // P2PKH & P2SH
    expect(scriptToAddress(P2PKH_SCRIPT, "mainnet")).toMatch(/^1[1-9A-HJ-NP-Za-km-z]+$/);
    expect(scriptToAddress(P2PKH_SCRIPT, "testnet")).toMatch(/^[mn][1-9A-HJ-NP-Za-km-z]+$/);
    expect(scriptToAddress(P2SH_SCRIPT, "mainnet")).toMatch(/^3[1-9A-HJ-NP-Za-km-z]+$/);
    expect(scriptToAddress(P2SH_SCRIPT, "testnet")).toMatch(/^2[1-9A-HJ-NP-Za-km-z]+$/);
    expect(scriptToAddress(OP_RETURN_SCRIPT, "mainnet")).toBeNull();
    expect(encodeSegwitAddress("bc", 0, new Uint8Array(19))).toBeNull();
    expect(
      encodeBase58Check(
        new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      ),
    ).toBe("1111111111111111111114oLvT2");
  });

  it("decodes global xpub bytes and infers mainnet vs testnet", () => {
    // BIP 32 test vector 1, chain m.
    const main = hex(
      "0488b21e000000000000000000873dff81c02f525623fd1fe5167eac3a55a049de3d314bb42ee227ffed37d508" +
        "0339a36013301597daef41fbe593a02cc513d0b55527ec2df1050e2e8ff49c85c2",
    );
    expect(decodeGlobalXpubKey(main)).toStrictEqual({
      encoded:
        "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8",
      network: "mainnet",
    });

    const test = new Uint8Array(main);
    new DataView(test.buffer).setUint32(0, 0x043587cf, false);
    expect(decodeGlobalXpubKey(test)?.network).toBe("testnet");
    expect(decodeGlobalXpubKey(test)?.encoded.startsWith("tpub")).toBe(true);
    expect(decodeGlobalXpubKey(new Uint8Array(77))).toBeNull();
  });

  it("types P2PK only when the key push spans the script up to OP_CHECKSIG", () => {
    expect(esploraScriptType(cat(new Uint8Array([33]), PUBKEY_1, new Uint8Array([0xac])))).toBe(
      "p2pk",
    );
    const uncompressed = cat(new Uint8Array([65, 4]), new Uint8Array(64).fill(1));
    expect(esploraScriptType(cat(uncompressed, new Uint8Array([0xac])))).toBe("p2pk");
    // 67 bytes: a 33-byte push followed by 33 unrelated bytes before OP_CHECKSIG.
    const shortPushLong = cat(new Uint8Array([33]), PUBKEY_1, new Uint8Array(32).fill(0x61));
    expect(esploraScriptType(cat(shortPushLong, new Uint8Array([0xac])))).toBe("unknown");
    // 35 bytes: claims a 65-byte push that the script cannot hold.
    const longPushShort = cat(new Uint8Array([65, 4]), new Uint8Array(32).fill(1));
    expect(esploraScriptType(cat(longPushShort, new Uint8Array([0xac])))).toBe("unknown");
  });

  it("rejects a global xpub whose key field is not a secp256k1 point", () => {
    const zeroKey = new Uint8Array(78);
    new DataView(zeroKey.buffer).setUint32(0, 0x0488b21e, false);
    expect(decodeGlobalXpubKey(zeroKey)).toBeNull();
    const zeroX = new Uint8Array(zeroKey);
    zeroX[45] = 0x02;
    expect(decodeGlobalXpubKey(zeroX)).toBeNull();
  });
});

describe("PSBT v0 (BIP 174) and v2 (BIP 370) parser", () => {
  it("detects Base64 and Hex PSBTs with whitespace", () => {
    expect(looksLikePsbt("cHNidP8BAHECAAAA")).toBe(true);
    expect(looksLikePsbt("  cHNidP8B\nAHECAAAA  ")).toBe(true);
    expect(looksLikePsbt("70736274ff010000")).toBe(true);
    expect(looksLikePsbt("7073 6274 FF01 0000")).toBe(true);
    // Raw transaction hex is NOT a PSBT.
    expect(looksLikePsbt(`0200000001${"00".repeat(40)}`)).toBe(false);
    expect(looksLikePsbt("lnbc20m1example")).toBe(false);
  });

  it("parses an unsigned P2WPKH PSBT v0 in Base64 & Hex, infers network, detects change, and estimates fee rate", () => {
    const unsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0, sequence: 0xffff_fffd }],
      [
        { value: 80_000, script: P2WPKH_SCRIPT },
        { value: 19_500, script: P2WPKH_SCRIPT_2 },
      ],
      850_000,
    );
    const witnessUtxo = cat(u64(100_000), cs(P2WPKH_SCRIPT.length), P2WPKH_SCRIPT);
    // m/84'/0'/0'/0/5 (mainnet coin type 0')
    const inDeriv = cat(
      hex("deadbeef"),
      u32(0x8000_0054),
      u32(0x8000_0000),
      u32(0x8000_0000),
      u32(0),
      u32(5),
    );
    // m/84'/0'/0'/1/2 (change output)
    const outDeriv = cat(
      hex("deadbeef"),
      u32(0x8000_0054),
      u32(0x8000_0000),
      u32(0x8000_0000),
      u32(1),
      u32(2),
    );
    const raw = buildPsbt(
      [kv(0x00, new Uint8Array(0), unsigned)],
      [[kv(0x01, new Uint8Array(0), witnessUtxo), kv(0x06, PUBKEY_1, inDeriv)]],
      [[], [kv(0x02, PUBKEY_2, outDeriv)]],
    );

    const fromB64 = parsePsbtText(toBase64(raw));
    const fromHexText = parsePsbtText(toHex(raw));
    expect(fromB64.ok).toBe(true);
    expect(fromHexText.ok).toBe(true);
    if (!fromB64.ok || !fromHexText.ok) return;

    expect(fromB64.psbtVersion).toBe(0);
    expect(fromB64.txVersion).toBe(2);
    expect(fromB64.locktime).toBe(850_000);
    expect(fromB64.inferredNetwork).toBe("mainnet");
    expect(fromB64.unsignedTxid).toBe(toHex(reversed(doubleSha256(unsigned))));
    expect(fromB64.inputs[0]?.bip32Derivations[0]?.pathText).toBe("m/84'/0'/0'/0/5");
    expect(fromB64.outputs[1]?.bip32Derivations[0]?.pathText).toBe("m/84'/0'/0'/1/2");

    const analysis = analyzePsbt(fromB64, "mainnet");
    expect(analysis.status).toBe("unsigned");
    expect(analysis.fee).toBe(500);
    expect(analysis.totalIn).toBe(100_000);
    expect(analysis.totalOut).toBe(99_500);
    expect(analysis.outputs[0]?.hasDerivationMetadata).toBe(false);
    expect(analysis.outputs[1]?.hasDerivationMetadata).toBe(true);
    expect(analysis.rbfSignaled).toBe(true);
    expect(analysis.vsizeEstimated).toBe(true);
    // 1 P2WPKH input + 2 P2WPKH outputs is ~141 vB
    expect(analysis.vsize).toBeGreaterThanOrEqual(140);
    expect(analysis.vsize).toBeLessThanOrEqual(142);
    expect(analysis.warnings.some((w) => w.code === "segwit_missing_non_witness_utxo")).toBe(true);
  });

  it("extracts a finalized SegWit transaction with exact txid, wtxid, and vsize", () => {
    const unsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 1, sequence: 0xffff_ffff }],
      [{ value: 99_000, script: P2TR_SCRIPT }],
    );
    const witnessUtxo = cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT);
    const schnorrSig = new Uint8Array(64).fill(0xab);
    const finalWitness = cat(cs(1), cs(schnorrSig.length), schnorrSig);
    const raw = buildPsbt(
      [kv(0x00, new Uint8Array(0), unsigned)],
      [[kv(0x01, new Uint8Array(0), witnessUtxo), kv(0x08, new Uint8Array(0), finalWitness)]],
      [[]],
    );

    const parsed = parsePsbtBytes(raw, "file");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.finalizedTx).not.toBeNull();
    expect(parsed.finalizedTx?.txid).toBe(parsed.unsignedTxid);
    expect(parsed.finalizedTx?.wtxid).not.toBe(parsed.finalizedTx?.txid);
    // 1 P2TR key-path input + 1 P2TR output = 111 vB
    expect(parsed.finalizedTx?.vsize).toBe(111);

    const analysis = analyzePsbt(parsed, "mainnet");
    expect(analysis.status).toBe("finalized");
    expect(analysis.vsizeEstimated).toBe(false);
    expect(analysis.vsize).toBe(111);
    expect(analysis.fee).toBe(1000);
    expect(analysis.warnings).toStrictEqual([]);
  });

  it("tracks multisig partial signatures and flags non-ALL sighashes", () => {
    // 2-of-2 witnessScript: OP_2 <pk1> <pk2> OP_2 OP_CHECKMULTISIG
    const ws = cat(
      new Uint8Array([0x52, 33]),
      PUBKEY_1,
      new Uint8Array([33]),
      PUBKEY_2,
      new Uint8Array([0x52, 0xae]),
    );
    const p2wsh = cat(hex("0020"), sha256(ws));
    const unsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0 }],
      [{ value: 49_000, script: P2WPKH_SCRIPT }],
    );
    const witnessUtxo = cat(u64(50_000), cs(p2wsh.length), p2wsh);
    // Partial sig with SIGHASH_SINGLE | ANYONECANPAY (0x83)
    const sig = cat(
      hex(`30440220${"11".repeat(32)}0220${"22".repeat(32)}`),
      new Uint8Array([0x83]),
    );
    const raw = buildPsbt(
      [kv(0x00, new Uint8Array(0), unsigned)],
      [
        [
          kv(0x01, new Uint8Array(0), witnessUtxo),
          kv(0x05, new Uint8Array(0), ws),
          kv(0x02, PUBKEY_1, sig),
        ],
      ],
      [[]],
    );
    const parsed = parsePsbtBytes(raw, "base64");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.inputs[0]?.multisig).toStrictEqual([2, 2]);
    expect(parsed.inputs[0]?.partialSigs[0]?.sighashName).toBe("SINGLE | ANYONECANPAY");

    const analysis = analyzePsbt(parsed, "mainnet");
    expect(analysis.status).toBe("partially_signed");
    expect(analysis.inputs[0]?.sigCount).toBe(1);
    expect(analysis.inputs[0]?.sigTarget).toBe(2);
    expect(analysis.warnings.some((w) => w.code === "dangerous_sighash")).toBe(true);
  });

  it("parses PSBT v2 (BIP 370) with locktime resolution, Taproot (BIP 371), and MuSig2 (BIP 373)", () => {
    const witnessUtxo = cat(u64(200_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT);
    const tapDeriv = cat(
      cs(1),
      new Uint8Array(32).fill(0x33),
      hex("cafebabe"),
      u32(0x8000_0056),
      u32(0x8000_0001),
    );
    const tapSig = new Uint8Array(64).fill(0x55);
    const raw = buildPsbt(
      [
        kv(0x02, new Uint8Array(0), u32(2)), // TX_VERSION
        kv(0x03, new Uint8Array(0), u32(100)), // FALLBACK_LOCKTIME
        kv(0x04, new Uint8Array(0), cs(1)), // INPUT_COUNT
        kv(0x05, new Uint8Array(0), cs(1)), // OUTPUT_COUNT
        kv(0x06, new Uint8Array(0), new Uint8Array([0x03])), // TX_MODIFIABLE (inputs+outputs)
        kv(0xfb, new Uint8Array(0), u32(2)), // PSBT_VERSION = 2
      ],
      [
        [
          kv(0x0e, new Uint8Array(0), reversed(hex(PREV_TXID))),
          kv(0x0f, new Uint8Array(0), u32(0)),
          kv(0x10, new Uint8Array(0), u32(0xffff_fffd)),
          kv(0x12, new Uint8Array(0), u32(840_000)), // REQUIRED_HEIGHT_LOCKTIME
          kv(0x01, new Uint8Array(0), witnessUtxo),
          kv(0x13, new Uint8Array(0), tapSig), // TAP_KEY_SIG
          kv(0x16, XONLY_1, tapDeriv), // TAP_BIP32_DERIVATION (coin type 1' -> testnet)
          kv(0x17, new Uint8Array(0), XONLY_1), // TAP_INTERNAL_KEY
          kv(0x1a, PUBKEY_1, cat(PUBKEY_1, PUBKEY_2)), // MUSIG2_PARTICIPANT_PUBKEYS
        ],
      ],
      [
        [
          kv(0x03, new Uint8Array(0), u64(199_000)),
          kv(0x04, new Uint8Array(0), P2TR_SCRIPT),
          kv(0x05, new Uint8Array(0), XONLY_1),
        ],
      ],
    );

    const parsed = parsePsbtBytes(raw, "base64");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.psbtVersion).toBe(2);
    expect(parsed.locktime).toBe(840_000);
    expect(parsed.locktimeConflict).toBe(false);
    expect(parsed.inferredNetwork).toBe("testnet");
    expect(parsed.modifiable).toStrictEqual({
      inputsModifiable: true,
      outputsModifiable: true,
      hasSighashSingle: false,
    });
    expect(parsed.inputs[0]?.tapKeySig?.sighashName).toBe("DEFAULT (ALL)");
    expect(parsed.inputs[0]?.musig2ParticipantPubkeys[0]?.participants).toHaveLength(2);

    const analysis = analyzePsbt(parsed, "testnet");
    expect(analysis.status).toBe("ready_to_finalize");
    expect(analysis.fee).toBe(1000);
    expect(analysis.outputs[0]?.hasDerivationMetadata).toBe(true);
    expect(analysis.outputs[0]?.derivationMismatch).toBe(false);
  });

  it("flags NON_WITNESS_UTXO txid mismatch, WITNESS_UTXO disagreement, locktime conflicts, and OP_RETURN burns", () => {
    const wrongPrevTx = buildLegacyTx(
      2,
      [{ txid: "22".repeat(32), vout: 0 }],
      [{ value: 50_000, script: P2PKH_SCRIPT }],
    );
    const matchingPrevTx = buildLegacyTx(
      2,
      [{ txid: "33".repeat(32), vout: 0 }],
      [{ value: 50_000, script: P2WPKH_SCRIPT }],
    );
    const matchingPrevTxid = toHex(reversed(doubleSha256(matchingPrevTx)));

    const raw = buildPsbt(
      [
        kv(0x02, new Uint8Array(0), u32(2)),
        kv(0x04, new Uint8Array(0), cs(2)),
        kv(0x05, new Uint8Array(0), cs(1)),
        kv(0xfb, new Uint8Array(0), u32(2)),
      ],
      [
        [
          kv(0x0e, new Uint8Array(0), reversed(hex(PREV_TXID))),
          kv(0x0f, new Uint8Array(0), u32(0)),
          kv(0x00, new Uint8Array(0), wrongPrevTx), // wrong txid!
          kv(0x11, new Uint8Array(0), u32(1_700_000_000)), // time-only locktime
        ],
        [
          kv(0x0e, new Uint8Array(0), reversed(hex(matchingPrevTxid))),
          kv(0x0f, new Uint8Array(0), u32(0)),
          kv(0x00, new Uint8Array(0), matchingPrevTx),
          kv(0x01, new Uint8Array(0), cat(u64(60_000), cs(P2WPKH_SCRIPT.length), P2WPKH_SCRIPT)), // disagrees with 50 000!
          kv(0x12, new Uint8Array(0), u32(850_000)), // height-only locktime -> conflicts with input 0
        ],
      ],
      [[kv(0x03, new Uint8Array(0), u64(5_000)), kv(0x04, new Uint8Array(0), OP_RETURN_SCRIPT)]],
    );

    const parsed = parsePsbtBytes(raw, "base64");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.locktimeConflict).toBe(true);
    const analysis = analyzePsbt(parsed, "mainnet");
    const codes = analysis.warnings.map((w) => w.code);
    expect(codes).toContain("utxo_txid_mismatch");
    expect(codes).toContain("utxo_mismatch");
    expect(codes).toContain("locktime_conflict");
    expect(codes).toContain("op_return_burn");
  });

  it("rejects hostile, truncated, duplicate-key, wrong-version, and oversized PSBTs without throwing", () => {
    // Missing magic
    expect(parsePsbtBytes(hex("0102030405"), "file")).toMatchObject({
      ok: false,
      code: "not_psbt",
    });
    // Oversized
    expect(parsePsbtBytes(new Uint8Array(MAX_PSBT_BYTES + 1), "file")).toMatchObject({
      ok: false,
      code: "too_large",
    });
    // Truncated map
    expect(parsePsbtBytes(hex("70736274ff0100"), "hex")).toMatchObject({
      ok: false,
      code: "truncated",
    });
    // Duplicate key in global map
    const unsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0 }],
      [{ value: 1000, script: P2WPKH_SCRIPT }],
    );
    const dup = buildPsbt(
      [kv(0x00, new Uint8Array(0), unsigned), kv(0x00, new Uint8Array(0), unsigned)],
      [[]],
      [[]],
    );
    expect(parsePsbtBytes(dup, "hex")).toMatchObject({ ok: false, code: "duplicate_key" });
    // Unsupported PSBT version 1
    const v1 = buildPsbt([kv(0xfb, new Uint8Array(0), u32(1))], [], []);
    expect(parsePsbtBytes(v1, "hex")).toMatchObject({ ok: false, code: "unsupported_version" });
    // Non-empty scriptSig in v0 unsigned tx
    const badUnsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0, scriptSig: hex("51") }],
      [{ value: 1000, script: P2WPKH_SCRIPT }],
    );
    expect(
      parsePsbtBytes(buildPsbt([kv(0x00, new Uint8Array(0), badUnsigned)], [[]], [[]]), "hex"),
    ).toMatchObject({ ok: false, code: "malformed" });
    // Sighash helper edge cases (F-12)
    expect(sighashName(0x00, true)).toStrictEqual({ name: "DEFAULT (ALL)", nonStandard: false });
    expect(sighashName(0x00, false)).toStrictEqual({ name: "Invalid (0x00)", nonStandard: true });
    expect(sighashName(0x101, false)).toStrictEqual({
      name: "Unknown (0x101)",
      nonStandard: true,
    });
    expect(sighashName(0x82, false)).toStrictEqual({
      name: "NONE | ANYONECANPAY",
      nonStandard: false,
    });
  });

  function expectOk(res: PsbtParseResult): ParsedPsbt {
    if (!res.ok) throw new Error(`expected valid PSBT, got ${res.code}: ${res.message}`);
    return res;
  }

  it("handles official BIP 174 zero-input vector, BIP 370 non-modifiable v1, and BIP 373 MuSig2 strict validation (S-8, F-9, F-10)", () => {
    // Official BIP 174 zero-input v0 PSBT (`createpsbt [] []`)
    const zeroIn = expectOk(parsePsbtText("cHNidP8BAAoCAAAAAAAAAAAAAA=="));
    expect(zeroIn.psbtVersion).toBe(0);
    expect(zeroIn.txVersion).toBe(2);
    expect(zeroIn.inputs).toHaveLength(0);
    expect(zeroIn.outputs).toHaveLength(0);
    const zeroAnalysis = analyzePsbt(zeroIn, "mainnet");
    expect(zeroAnalysis.fee).toBeNull();
    expect(zeroAnalysis.canRunPrivacy).toBe(false);

    // Zero-input v0 PSBT with 1 output (byte[5] === 0x01 must NOT be misread as SegWit flag!)
    const zeroInOneOutTx = buildLegacyTx(2, [], [{ value: 1000, script: P2WPKH_SCRIPT }]);
    const zeroInOneOut = parsePsbtBytes(
      buildPsbt([kv(0x00, new Uint8Array(0), zeroInOneOutTx)], [], [[]]),
      "base64",
    );
    expect(zeroInOneOut.ok).toBe(true);

    // BIP 174 invalid: unsigned tx carrying SegWit witness bytes MUST be rejected
    const segwitUnsigned = cat(
      u32(2),
      new Uint8Array([0x00, 0x01, 0x01]),
      reversed(hex(PREV_TXID)),
      u32(0),
      cs(0),
      u32(0xffff_ffff),
      cs(1),
      u64(1000),
      cs(P2WPKH_SCRIPT.length),
      P2WPKH_SCRIPT,
      cs(1),
      cs(1),
      new Uint8Array([0x01]),
      u32(0),
    );
    expect(
      parsePsbtBytes(buildPsbt([kv(0x00, new Uint8Array(0), segwitUnsigned)], [[]], [[]]), "hex"),
    ).toMatchObject({ ok: false, code: "malformed" });

    // BIP 370: non-modifiable PSBT v2 allows txVersion = 1, while modifiable v2 rejects txVersion = 1
    const v2NonModV1 = buildPsbt(
      [
        kv(0x02, new Uint8Array(0), u32(1)),
        kv(0x04, new Uint8Array(0), cs(0)),
        kv(0x05, new Uint8Array(0), cs(0)),
        kv(0xfb, new Uint8Array(0), u32(2)),
      ],
      [],
      [],
    );
    expect(parsePsbtBytes(v2NonModV1, "hex").ok).toBe(true);

    const v2ModV1 = buildPsbt(
      [
        kv(0x02, new Uint8Array(0), u32(1)),
        kv(0x04, new Uint8Array(0), cs(0)),
        kv(0x05, new Uint8Array(0), cs(0)),
        kv(0x06, new Uint8Array(0), new Uint8Array([0x01])), // inputs modifiable
        kv(0xfb, new Uint8Array(0), u32(2)),
      ],
      [],
      [],
    );
    expect(parsePsbtBytes(v2ModV1, "hex")).toMatchObject({ ok: false, code: "malformed" });

    // BIP 373 MuSig2 strict validation: valid nonce & partial sig + invalid lengths / non-compressed keys
    const baseUnsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0 }],
      [{ value: 1000, script: P2TR_SCRIPT }],
    );
    const goodNonce = cat(PUBKEY_1, PUBKEY_2);
    const badPrefixKey = cat(new Uint8Array([0x04]), new Uint8Array(32).fill(0x11));
    const validMusig = buildPsbt(
      [kv(0x00, new Uint8Array(0), baseUnsigned)],
      [
        [
          kv(0x1a, PUBKEY_1, cat(PUBKEY_1, PUBKEY_2)),
          kv(0x1b, cat(PUBKEY_1, PUBKEY_2), goodNonce),
          kv(
            0x1c,
            cat(PUBKEY_1, PUBKEY_2, new Uint8Array(32).fill(0xaa)),
            new Uint8Array(32).fill(0x55),
          ),
        ],
      ],
      [[]],
    );
    expect(parsePsbtBytes(validMusig, "hex").ok).toBe(true);

    const invalidMusigCases = [
      // Wrong nonce value length (65 instead of 66)
      kv(0x1b, cat(PUBKEY_1, PUBKEY_2), new Uint8Array(65).fill(0x02)),
      // Non-compressed point inside 66-byte nonce value
      kv(0x1b, cat(PUBKEY_1, PUBKEY_2), cat(badPrefixKey, PUBKEY_2)),
      // Wrong nonce key length (65 instead of 66 or 98)
      kv(0x1b, new Uint8Array(65).fill(0x02), goodNonce),
      // Non-compressed participant pubkey in nonce key
      kv(0x1b, cat(badPrefixKey, PUBKEY_2), goodNonce),
      // Wrong partial sig value length (31 instead of 32)
      kv(0x1c, cat(PUBKEY_1, PUBKEY_2), new Uint8Array(31).fill(0x55)),
      // Wrong partial sig key length (97 instead of 66 or 98)
      kv(0x1c, new Uint8Array(97).fill(0x02), new Uint8Array(32).fill(0x55)),
    ];
    for (const badEntry of invalidMusigCases) {
      const badPsbt = buildPsbt([kv(0x00, new Uint8Array(0), baseUnsigned)], [[badEntry]], [[]]);
      expect(parsePsbtBytes(badPsbt, "hex")).toMatchObject({ ok: false, code: "malformed" });
    }
  });

  it("enforces UTXO precedence, script commitments, legacy witness-only rejection, and output derivation binding (S-1, S-3, F-2, F-3)", () => {
    const prevTx = buildLegacyTx(
      2,
      [{ txid: "44".repeat(32), vout: 0 }],
      [{ value: 100_000, script: P2WPKH_SCRIPT }],
    );
    const prevTxid = toHex(reversed(doubleSha256(prevTx)));
    const unsigned = buildLegacyTx(
      2,
      [{ txid: prevTxid, vout: 0 }],
      [{ value: 90_000, script: P2WPKH_SCRIPT }],
    );

    // S-3 / F-3: NON_WITNESS_UTXO (100k) disagrees with WITNESS_UTXO (5M) -> prefers 100k AND suppresses fee/privacy
    const conflicting = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), unsigned)],
          [
            [
              kv(0x00, new Uint8Array(0), prevTx),
              kv(
                0x01,
                new Uint8Array(0),
                cat(u64(5_000_000), cs(P2WPKH_SCRIPT.length), P2WPKH_SCRIPT),
              ),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    expect(conflicting.inputs[0]?.utxo?.value).toBe(100_000);
    expect(conflicting.inputs[0]?.embeddedUtxoKind).toBe("non_witness_utxo");
    const conflictAnalysis = analyzePsbt(conflicting, "mainnet");
    expect(
      conflictAnalysis.warnings.some((w) => w.code === "utxo_mismatch" && w.severity === "danger"),
    ).toBe(true);
    expect(conflictAnalysis.fee).toBeNull();
    expect(conflictAnalysis.canRunPrivacy).toBe(false);

    // S-3 / F-3: Legacy P2PKH with ONLY WITNESS_UTXO -> danger warning & fee/privacy suppressed
    const legacyWitOnly = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), unsigned)],
          [[kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2PKH_SCRIPT.length), P2PKH_SCRIPT))]],
          [[]],
        ),
        "hex",
      ),
    );
    const legacyAnalysis = analyzePsbt(legacyWitOnly, "mainnet");
    expect(
      legacyAnalysis.warnings.some(
        (w) => w.code === "legacy_witness_utxo_only" && w.severity === "danger",
      ),
    ).toBe(true);
    expect(legacyAnalysis.fee).toBeNull();
    expect(legacyAnalysis.canRunPrivacy).toBe(false);

    // S-3 / F-3: Nested P2SH-P2WPKH with verified redeemScript and only WITNESS_UTXO -> segwit_missing_non_witness_utxo caution
    const p2shNested = cat(hex("a914"), hash160(P2WPKH_SCRIPT), hex("87"));
    const nested = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), unsigned)],
          [
            [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(p2shNested.length), p2shNested)),
              kv(0x04, new Uint8Array(0), P2WPKH_SCRIPT),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const nestedAnalysis = analyzePsbt(nested, "mainnet");
    expect(nestedAnalysis.warnings.some((w) => w.code === "segwit_missing_non_witness_utxo")).toBe(
      true,
    );
    expect(nestedAnalysis.fee).toBe(10_000);

    // S-3: Bogus redeemScript whose HASH160 does not match P2SH -> script_commitment_mismatch danger
    const bogusRedeem = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), unsigned)],
          [
            [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(p2shNested.length), p2shNested)),
              kv(0x04, new Uint8Array(0), hex("51")),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const bogusAnalysis = analyzePsbt(bogusRedeem, "mainnet");
    expect(
      bogusAnalysis.warnings.some(
        (w) => w.code === "script_commitment_mismatch" && w.severity === "danger",
      ),
    ).toBe(true);
    expect(bogusAnalysis.canRunPrivacy).toBe(false);

    // S-1 / F-2: Attacker attaches bogus BIP32_DERIVATION for an unrelated pubkey to a P2WPKH output
    const fakeDeriv = cat(
      hex("deadbeef"),
      u32(0x8000_0054),
      u32(0x8000_0000),
      u32(0x8000_0000),
      u32(1),
      u32(0),
    );
    const fakeChange = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), unsigned)],
          [[kv(0x00, new Uint8Array(0), prevTx)]],
          [[kv(0x02, PUBKEY_2, fakeDeriv)]], // PUBKEY_2 does NOT hash160 to P2WPKH_SCRIPT
        ),
        "hex",
      ),
    );
    const fakeAnalysis = analyzePsbt(fakeChange, "mainnet");
    expect(fakeAnalysis.outputs[0]?.derivationMismatch).toBe(true);
    expect(fakeAnalysis.warnings.some((w) => w.code === "derivation_mismatch")).toBe(true);
  });

  it("inspects finalized sighashes, rejects empty final fields, flags 65-byte 0x00 Schnorr, and guards sums/duplicates/mixed vsize (S-5, S-6, S-7, S-9, F-4, F-5, F-11)", () => {
    const unsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0 }],
      [{ value: 90_000, script: P2WPKH_SCRIPT }],
    );

    // S-5: Empty finalScriptWitness (`0x00`) must NOT mark input finalized or trigger extraction
    const emptyFinal = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), unsigned)],
          [
            [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT)),
              kv(0x08, new Uint8Array(0), new Uint8Array([0x00])),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    expect(emptyFinal.finalizedTx).toBeNull();
    const emptyAnalysis = analyzePsbt(emptyFinal, "mainnet");
    expect(emptyAnalysis.status).not.toBe("finalized");
    expect(emptyAnalysis.warnings.some((w) => w.code === "incomplete_final_input")).toBe(true);

    // S-6 / F-5: Finalized P2WPKH witness signed with NONE|ANYONECANPAY (0x82) MUST trigger dangerous_sighash
    const derNoneAcp = cat(
      hex(`30440220${"11".repeat(32)}0220${"22".repeat(32)}`),
      new Uint8Array([0x82]),
    );
    const finWit = cat(cs(2), cs(derNoneAcp.length), derNoneAcp, cs(PUBKEY_1.length), PUBKEY_1);
    const prevP2wpkh = buildLegacyTx(
      2,
      [{ txid: "55".repeat(32), vout: 0 }],
      [{ value: 100_000, script: P2WPKH_SCRIPT }],
    );
    const prevP2wpkhId = toHex(reversed(doubleSha256(prevP2wpkh)));
    const finUnsigned = buildLegacyTx(
      2,
      [{ txid: prevP2wpkhId, vout: 0 }],
      [{ value: 90_000, script: P2WPKH_SCRIPT }],
    );
    const finDangerous = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), finUnsigned)],
          [[kv(0x00, new Uint8Array(0), prevP2wpkh), kv(0x08, new Uint8Array(0), finWit)]],
          [[]],
        ),
        "hex",
      ),
    );
    const finAnalysis = analyzePsbt(finDangerous, "mainnet");
    expect(finAnalysis.status).toBe("finalized");
    expect(finAnalysis.warnings.some((w) => w.code === "dangerous_sighash")).toBe(true);
    expect(finAnalysis.inputs[0]?.dangerousSighashes).toContain("NONE | ANYONECANPAY");

    // S-6 / F-12: 65-byte Taproot Schnorr signature ending in 0x00 is INVALID per BIP 341
    const badSchnorr = cat(new Uint8Array(64).fill(0xaa), new Uint8Array([0x00]));
    const tapBad = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), unsigned)],
          [
            [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT)),
              kv(0x13, new Uint8Array(0), badSchnorr),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const tapBadAnalysis = analyzePsbt(tapBad, "mainnet");
    expect(tapBadAnalysis.warnings.some((w) => w.code === "invalid_signature_encoding")).toBe(true);
    expect(tapBadAnalysis.inputs[0]?.signed).toBe(false);

    // S-5 / F-4: Single Tapscript signature on a 2-key Tapscript leaf MUST NOT reach ready_to_finalize
    const tapLeaf2Key = cat(
      new Uint8Array([0x20]),
      XONLY_1,
      new Uint8Array([0xac, 0x20]),
      XONLY_1,
      new Uint8Array([0xba, 0x52, 0x9c]),
    );
    const tapScriptSigned = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), unsigned)],
          [
            [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT)),
              kv(
                0x15,
                cat(new Uint8Array([0xc0]), XONLY_1),
                cat(tapLeaf2Key, new Uint8Array([0xc0])),
              ),
              kv(0x14, cat(XONLY_1, new Uint8Array(32).fill(0x77)), new Uint8Array(64).fill(0xab)),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const tapScriptAnalysis = analyzePsbt(tapScriptSigned, "mainnet");
    expect(tapScriptAnalysis.status).toBe("partially_signed");
    expect(tapScriptAnalysis.inputs[0]?.sigTarget).toBeNull();
    expect(tapScriptAnalysis.inputs[0]?.signed).toBe(false);

    // S-7 / F-11: Duplicate outpoints and sums > 21M BTC suppress fee and flag danger
    const dupOutpointTx = buildLegacyTx(
      2,
      [
        { txid: PREV_TXID, vout: 0 },
        { txid: PREV_TXID, vout: 0 },
      ],
      [{ value: 50_000, script: P2TR_SCRIPT }],
    );
    const dupOutPsbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), dupOutpointTx)],
          [
            [kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT))],
            [kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT))],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const dupAnalysis = analyzePsbt(dupOutPsbt, "mainnet");
    expect(dupAnalysis.warnings.some((w) => w.code === "duplicate_outpoint")).toBe(true);
    expect(dupAnalysis.fee).toBeNull();

    const overflowTx = buildLegacyTx(
      2,
      [
        { txid: "61".repeat(32), vout: 0 },
        { txid: "62".repeat(32), vout: 0 },
      ],
      [{ value: 1000, script: P2TR_SCRIPT }],
    );
    const overflowPsbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), overflowTx)],
          [
            [
              kv(
                0x01,
                new Uint8Array(0),
                cat(u64(2_000_000_000_000_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT),
              ),
            ],
            [
              kv(
                0x01,
                new Uint8Array(0),
                cat(u64(2_000_000_000_000_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT),
              ),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const overflowAnalysis = analyzePsbt(overflowPsbt, "mainnet");
    expect(overflowAnalysis.warnings.some((w) => w.code === "value_overflow")).toBe(true);
    expect(overflowAnalysis.fee).toBeNull();

    // S-2 / F-1: mentionsPsbt catches damaged/wrapped PSBT shapes & unwraps JSON/quotes/psbt:
    const validB64 = "cHNidP8BAAoCAAAAAAAAAAAAAA==";
    expect(mentionsPsbt(`"${validB64}"`)).toBe(true);
    expect(mentionsPsbt(`${validB64},`)).toBe(true);
    expect(mentionsPsbt(`{"psbt": "${validB64}"}`)).toBe(true);
    expect(mentionsPsbt(`psbt:${validB64}`)).toBe(true);
    expect(mentionsPsbt("70736274ff0")).toBe(true);
    expect(mentionsPsbt("70736274ffZZ")).toBe(true);
    expect(mentionsPsbt("cHNidP8%2BAAA=")).toBe(true);
    expect(mentionsPsbt("cHNidP8=foo")).toBe(true);
    expect(parsePsbtText(`{"psbt": "${validB64}"}`).ok).toBe(true);
    expect(parsePsbtText(`psbt:${validB64}`).ok).toBe(true);
    expect(parsePsbtText(`"${validB64}",`).ok).toBe(true);
  });

  it("covers Round 2 edge cases: wrapped/percent-encoded/ZWSP detection, finalized nested SegWit, BIP 66 DER, commitment fee gate, secp256k1 MuSig2, malformed v0, Taproot 128-branch cap, grouped warnings", () => {
    const validB64 = "cHNidP8BAAoCAAAAAAAAAAAAAA==";
    const validHex = "70736274ff01000a0200000000000000000000";
    // S-2 / F-15: every wrapped, JSON-RPC, URI, percent-encoded, and zero-width shape stays local
    const mustCatch = [
      `{"result":"${validB64}","error":null,"id":1}`,
      `PSBT ${validB64}`,
      `psbt=${validB64}`,
      `bitcoin:?psbt=${validB64}`,
      `<${validB64}>`,
      `\u200B${validB64}`,
      `cHN\u200BidP8BAAoCAAAAAAAAAAAAAA==`,
      `0x${validHex}`,
      `base64:${validB64}`,
      `{"hex":"${validHex}"}`,
      encodeURIComponent(validB64),
      encodeURIComponent(`{"psbt":"${validB64}"}`),
    ];
    for (const s of mustCatch) expect(mentionsPsbt(s)).toBe(true);
    // Unwrapped shapes actually decode cleanly locally
    for (const s of [
      `{"result":"${validB64}","error":null,"id":1}`,
      `PSBT ${validB64}`,
      `psbt=${validB64}`,
      `bitcoin:?psbt=${validB64}`,
      `<${validB64}>`,
      `\u200B${validB64}`,
      `cHN\u200BidP8BAAoCAAAAAAAAAAAAAA==`,
      `0x${validHex}`,
      `base64:${validB64}`,
      `{"hex":"${validHex}"}`,
    ]) {
      expect(parsePsbtText(s).ok).toBe(true);
    }

    // S-14 / F-16: Finalized nested P2SH-P2WPKH with WITNESS_UTXO only (redeemScript cleared by finalizer)
    const p2shNested = cat(hex("a914"), hash160(P2WPKH_SCRIPT), hex("87"));
    const goodDerAll = cat(
      hex(`30440220${"11".repeat(32)}0220${"22".repeat(32)}`),
      new Uint8Array([0x01]),
    );
    const finNestedScriptSig = cat(new Uint8Array([P2WPKH_SCRIPT.length]), P2WPKH_SCRIPT);
    const finNestedWit = cat(
      cs(2),
      cs(goodDerAll.length),
      goodDerAll,
      cs(PUBKEY_1.length),
      PUBKEY_1,
    );
    const nestedUnsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0 }],
      [{ value: 99_000, script: P2WPKH_SCRIPT }],
    );
    const finNested = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), nestedUnsigned)],
          [
            [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(p2shNested.length), p2shNested)),
              kv(0x07, new Uint8Array(0), finNestedScriptSig),
              kv(0x08, new Uint8Array(0), finNestedWit),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const finNestedAnalysis = analyzePsbt(finNested, "mainnet");
    expect(finNestedAnalysis.status).toBe("finalized");
    expect(finNestedAnalysis.fee).toBe(1_000);
    expect(finNestedAnalysis.warnings.some((w) => w.code === "legacy_witness_utxo_only")).toBe(
      false,
    );

    // S-3: Commitment mismatch MUST suppress fee & rate too
    const badCommit = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), nestedUnsigned)],
          [
            [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(p2shNested.length), p2shNested)),
              kv(0x04, new Uint8Array(0), hex("51")),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const badCommitAnalysis = analyzePsbt(badCommit, "mainnet");
    expect(badCommitAnalysis.fee).toBeNull();
    expect(badCommitAnalysis.feeRate).toBeNull();

    // S-5 / F-18: Malformed DER partial sig does NOT reach ready_to_finalize; empty finalized P2WPKH sig does NOT extract
    const badPartial = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), nestedUnsigned)],
          [
            [
              kv(
                0x01,
                new Uint8Array(0),
                cat(u64(100_000), cs(P2WPKH_SCRIPT.length), P2WPKH_SCRIPT),
              ),
              kv(0x02, PUBKEY_1, hex("0101")),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const badPartialAnalysis = analyzePsbt(badPartial, "mainnet");
    expect(badPartialAnalysis.status).toBe("unsigned");
    expect(badPartialAnalysis.inputs[0]?.signed).toBe(false);

    const emptySigFinWit = cat(cs(2), cs(0), cs(PUBKEY_1.length), PUBKEY_1);
    const emptySigFin = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), nestedUnsigned)],
          [
            [
              kv(
                0x01,
                new Uint8Array(0),
                cat(u64(100_000), cs(P2WPKH_SCRIPT.length), P2WPKH_SCRIPT),
              ),
              kv(0x08, new Uint8Array(0), emptySigFinWit),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    expect(emptySigFin.finalizedTx).toBeNull();
    expect(analyzePsbt(emptySigFin, "mainnet").status).toBe("invalid_final");

    // S-6: Finalized sighash disagrees with declared PSBT_IN_SIGHASH_TYPE + BIP 66 negative DER integer
    const finSighashMismatch = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), nestedUnsigned)],
          [
            [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(p2shNested.length), p2shNested)),
              kv(0x03, new Uint8Array(0), u32(0x02)), // declared NONE, finalized sig is ALL (0x01)
              kv(0x07, new Uint8Array(0), finNestedScriptSig),
              kv(0x08, new Uint8Array(0), finNestedWit),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    expect(
      analyzePsbt(finSighashMismatch, "mainnet").warnings.some(
        (w) => w.code === "sighash_mismatch",
      ),
    ).toBe(true);

    // Negative R integer (leading 0x80 without 0x00 pad) violates BIP 66
    const negDer = cat(
      hex(`30440220${"80".repeat(32)}0220${"22".repeat(32)}`),
      new Uint8Array([0x01]),
    );
    const negDerPsbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), nestedUnsigned)],
          [
            [
              kv(
                0x01,
                new Uint8Array(0),
                cat(u64(100_000), cs(P2WPKH_SCRIPT.length), P2WPKH_SCRIPT),
              ),
              kv(0x02, PUBKEY_1, negDer),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    expect(
      analyzePsbt(negDerPsbt, "mainnet").warnings.some(
        (w) => w.code === "invalid_signature_encoding",
      ),
    ).toBe(true);

    // S-7: Negative fee suppresses privacy
    const negFeeUnsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0 }],
      [{ value: 200_000, script: P2WPKH_SCRIPT }],
    );
    const negFeePsbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), negFeeUnsigned)],
          [[kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT))]],
          [[]],
        ),
        "hex",
      ),
    );
    const negFeeAnalysis = analyzePsbt(negFeePsbt, "mainnet");
    expect(negFeeAnalysis.fee).toBeNull();
    expect(negFeeAnalysis.canRunPrivacy).toBe(false);

    // S-8: Out-of-field secp256k1 x-coordinate in MuSig2 nonce rejected
    const outOfFieldKey = cat(new Uint8Array([0x02]), new Uint8Array(32).fill(0xff));
    const badPointPsbt = buildPsbt(
      [kv(0x00, new Uint8Array(0), nestedUnsigned)],
      [[kv(0x1b, cat(PUBKEY_1, PUBKEY_2), cat(outOfFieldKey, PUBKEY_2))]],
      [[]],
    );
    expect(parsePsbtBytes(badPointPsbt, "hex")).toMatchObject({ ok: false, code: "malformed" });

    // S-15: Malformed v0 witness program (OP_0 <2 bytes>) is NOT treated as future v1+
    const malformedV0 = hex("00021234");
    const badV0Psbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), nestedUnsigned)],
          [[kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(malformedV0.length), malformedV0))]],
          [[]],
        ),
        "hex",
      ),
    );
    const badV0Analysis = analyzePsbt(badV0Psbt, "mainnet");
    expect(badV0Analysis.warnings.some((w) => w.code === "legacy_witness_utxo_only")).toBe(true);
    expect(badV0Analysis.fee).toBeNull();

    // S-16: Taproot control block with 129 Merkle branches rejected
    const oversizedCb = cat(new Uint8Array([0xc0]), XONLY_1, new Uint8Array(32 * 129));
    const badCbPsbt = buildPsbt(
      [kv(0x00, new Uint8Array(0), nestedUnsigned)],
      [[kv(0x15, oversizedCb, hex("51c0"))]],
      [[]],
    );
    expect(parsePsbtBytes(badCbPsbt, "hex")).toMatchObject({ ok: false, code: "malformed" });
  });

  it("covers Round 3 hardening (percent/ZWSP+stray %, custom vs simple Tapscript, top-level P2PK/multisig derivations, 65-byte script-path sizing)", () => {
    const baseUnsigned = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0 }],
      [{ value: 90_000, script: P2WPKH_SCRIPT }],
    );
    const sampleBytes = buildPsbt(
      [kv(0x00, new Uint8Array(0), baseUnsigned)],
      [[kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT))]],
      [[]],
    );
    const sampleB64 = toBase64(sampleBytes);

    // S-2 / F-15 + Fable P3 #1 & #2: percent-encoded ZWSP + stray `%` or adjacent invalid UTF-8
    // escape (`%FF%E2%80%8B`), extra Cf chars, colon hex, and clean decoding of percent-encoded PSBTs.
    expect(mentionsPsbt(`cHN%E2%80%8BidP8${sampleB64.slice(7)}%`)).toBe(true);
    expect(mentionsPsbt(`cHN%FF%E2%80%8BidP8${sampleB64.slice(7)}`)).toBe(true);
    expect(mentionsPsbt(`cHN%25E2%2580%258BidP8${sampleB64.slice(7)}%`)).toBe(true);
    expect(mentionsPsbt(`cHN\u00ADidP8${sampleB64.slice(7)}`)).toBe(true);
    expect(mentionsPsbt(`cHN\u034FidP8${sampleB64.slice(7)}`)).toBe(true);
    expect(mentionsPsbt(`cHN\u061CidP8${sampleB64.slice(7)}`)).toBe(true);
    expect(mentionsPsbt(`cHN\u180EidP8${sampleB64.slice(7)}`)).toBe(true);
    expect(mentionsPsbt(`cHN\u2061idP8${sampleB64.slice(7)}`)).toBe(true);
    expect(mentionsPsbt("70:73:62:74:ff:01:00")).toBe(true);
    expect(parsePsbtText(`bitcoin:?psbt=${encodeURIComponent(sampleB64)}`).ok).toBe(true);
    expect(parsePsbtText(encodeURIComponent(sampleB64)).ok).toBe(true);
    expect(parsePsbtText(encodeURIComponent(JSON.stringify({ psbt: sampleB64 }))).ok).toBe(true);

    // Valid custom Taproot hashlock spend with a 65-byte preimage ending in 0x42 keeps extraction.
    const preimage65 = cat(new Uint8Array(64).fill(0xaa), new Uint8Array([0x42]));
    const preimageHash = sha256(preimage65);
    const hashlockLeaf = cat(new Uint8Array([0xa8, 0x20]), preimageHash, new Uint8Array([0x87]));
    const hashlockCommit = tapCommit(0xc0, hashlockLeaf);
    const controlBlock = hashlockCommit.control;
    const hashlockWit = cat(
      cs(3),
      cs(preimage65.length),
      preimage65,
      cs(hashlockLeaf.length),
      hashlockLeaf,
      cs(controlBlock.length),
      controlBlock,
    );
    const hashlockPsbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), baseUnsigned)],
          [
            [
              kv(
                0x01,
                new Uint8Array(0),
                cat(u64(100_000), cs(hashlockCommit.spk.length), hashlockCommit.spk),
              ),
              kv(0x08, new Uint8Array(0), hashlockWit),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const hashlockAnalysis = analyzePsbt(hashlockPsbt, "mainnet");
    expect(hashlockAnalysis.status).toBe("finalized");
    expect(hashlockPsbt.finalizedTx).not.toBeNull();
    expect(hashlockAnalysis.warnings.some((w) => w.code === "uninspected_final_sighash")).toBe(
      true,
    );

    // Recognized Taproot 1-of-2 OP_CHECKSIG / OP_CHECKSIGADD OP_1 OP_NUMEQUAL:
    const xonly2 = PUBKEY_2.subarray(1, 33);
    const tap1of2 = cat(
      new Uint8Array([0x20]),
      XONLY_1,
      new Uint8Array([0xac]),
      new Uint8Array([0x20]),
      xonly2,
      new Uint8Array([0xba]),
      new Uint8Array([0x51, 0x9c]),
    );
    const validSchnorr64 = new Uint8Array(64).fill(0x22);
    const badNonEmptySig = hex("deadbeef");
    const tap1of2Commit = tapCommit(0xc0, tap1of2);
    const makeTap1of2Psbt = (slot0: Uint8Array, slot1: Uint8Array) => {
      const wit = cat(
        cs(4),
        cs(slot0.length),
        slot0,
        cs(slot1.length),
        slot1,
        cs(tap1of2.length),
        tap1of2,
        cs(tap1of2Commit.control.length),
        tap1of2Commit.control,
      );
      return expectOk(
        parsePsbtBytes(
          buildPsbt(
            [kv(0x00, new Uint8Array(0), baseUnsigned)],
            [
              [
                kv(
                  0x01,
                  new Uint8Array(0),
                  cat(u64(100_000), cs(tap1of2Commit.spk.length), tap1of2Commit.spk),
                ),
                kv(0x08, new Uint8Array(0), wit),
              ],
            ],
            [[]],
          ),
          "hex",
        ),
      );
    };
    // 1 valid sig + 1 malformed non-empty sig -> invalid_final (BIP 342)
    expect(analyzePsbt(makeTap1of2Psbt(validSchnorr64, badNonEmptySig), "mainnet").status).toBe(
      "invalid_final",
    );
    // 1 valid sig + 1 empty slot -> valid finalized
    expect(analyzePsbt(makeTap1of2Psbt(validSchnorr64, new Uint8Array(0)), "mainnet").status).toBe(
      "finalized",
    );
    // 2 valid sigs on OP_1 OP_NUMEQUAL -> invalid_final
    expect(analyzePsbt(makeTap1of2Psbt(validSchnorr64, validSchnorr64), "mainnet").status).toBe(
      "invalid_final",
    );

    // Future Taproot leaf version 0xc2 with an extra stack item stays finalized + uninspected (BIP 341).
    const futureLeaf = cat(new Uint8Array([0x20]), XONLY_1, new Uint8Array([0xac]));
    const futureCommit = tapCommit(0xc2, futureLeaf);
    const futureCb = futureCommit.control;
    const futureWit = cat(
      cs(4),
      cs(validSchnorr64.length),
      validSchnorr64,
      cs(2),
      hex("abcd"),
      cs(futureLeaf.length),
      futureLeaf,
      cs(futureCb.length),
      futureCb,
    );
    const futureLeafPsbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), baseUnsigned)],
          [
            [
              kv(
                0x01,
                new Uint8Array(0),
                cat(u64(100_000), cs(futureCommit.spk.length), futureCommit.spk),
              ),
              kv(0x08, new Uint8Array(0), futureWit),
            ],
          ],
          [[]],
        ),
        "hex",
      ),
    );
    const futureLeafAnalysis = analyzePsbt(futureLeafPsbt, "mainnet");
    expect(futureLeafAnalysis.status).toBe("finalized");
    expect(futureLeafPsbt.finalizedTx).not.toBeNull();
    expect(futureLeafAnalysis.warnings.some((w) => w.code === "uninspected_final_sighash")).toBe(
      true,
    );

    // S-1: Top-level P2PK and bare multisig outputs check BIP32 derivation pubkeys.
    const p2pkScript = cat(new Uint8Array([33]), PUBKEY_1, new Uint8Array([0xac]));
    const bareMsScript = cat(
      new Uint8Array([0x51]),
      new Uint8Array([33]),
      PUBKEY_1,
      new Uint8Array([0x51, 0xae]),
    );
    const p2pkTx = buildLegacyTx(
      2,
      [{ txid: PREV_TXID, vout: 0 }],
      [
        { value: 45_000, script: p2pkScript },
        { value: 45_000, script: bareMsScript },
      ],
    );
    const badDerivPsbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), p2pkTx)],
          [[kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT))]],
          [
            [kv(0x02, PUBKEY_2, cat(hex("11223344"), u32(0)))],
            [kv(0x02, PUBKEY_2, cat(hex("11223344"), u32(1)))],
          ],
        ),
        "hex",
      ),
    );
    const badDerivAnalysis = analyzePsbt(badDerivPsbt, "mainnet");
    expect(badDerivAnalysis.outputs.map((o) => o.derivationMismatch)).toStrictEqual([true, true]);
    const badDerivWarns = badDerivAnalysis.warnings.filter((w) => w.code === "derivation_mismatch");
    expect(badDerivWarns).toHaveLength(1);
    expect(badDerivWarns[0]?.message).toContain("(+1 more affected)");

    const goodDerivPsbt = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), p2pkTx)],
          [[kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT))]],
          [
            [kv(0x02, PUBKEY_1, cat(hex("11223344"), u32(0)))],
            [kv(0x02, PUBKEY_1, cat(hex("11223344"), u32(1)))],
          ],
        ),
        "hex",
      ),
    );
    expect(
      analyzePsbt(goodDerivPsbt, "mainnet").warnings.some((w) => w.code === "derivation_mismatch"),
    ).toBe(false);

    // S-9: Taproot script-path vsize sizing reflects matching attached 65-byte explicit-sighash
    // sigs (matching BIP 341 TapLeaf hash and leaf key) while ignoring unrelated leaves/keys.
    const singleKeyLeaf = cat(new Uint8Array([0x20]), XONLY_1, new Uint8Array([0xac]));
    const tapLeafTag = sha256(new TextEncoder().encode("TapLeaf"));
    const leafHash = sha256(
      cat(tapLeafTag, tapLeafTag, new Uint8Array([0xc0]), cs(singleKeyLeaf.length), singleKeyLeaf),
    );
    const otherLeafHash = sha256(new Uint8Array([0x99]));
    const sig64 = new Uint8Array(64).fill(0x33);
    const sig65 = cat(sig64, new Uint8Array([0x01]));
    const fourInTx = buildLegacyTx(
      2,
      [0, 1, 2, 3].map((vout) => ({ txid: PREV_TXID, vout })),
      [{ value: 390_000, script: P2WPKH_SCRIPT }],
    );
    const make4In = (sig: Uint8Array, key: Uint8Array, lh: Uint8Array) =>
      expectOk(
        parsePsbtBytes(
          buildPsbt(
            [kv(0x00, new Uint8Array(0), fourInTx)],
            [0, 1, 2, 3].map(() => [
              kv(0x01, new Uint8Array(0), cat(u64(100_000), cs(P2TR_SCRIPT.length), P2TR_SCRIPT)),
              kv(0x15, controlBlock, cat(singleKeyLeaf, new Uint8Array([0xc0]))),
              kv(0x14, cat(key, lh), sig),
            ]),
            [[]],
          ),
          "hex",
        ),
      );
    const v4_64 = analyzePsbt(make4In(sig64, XONLY_1, leafHash), "mainnet").vsize;
    const v4_65 = analyzePsbt(make4In(sig65, XONLY_1, leafHash), "mainnet").vsize;
    const v4_wrongLeaf = analyzePsbt(make4In(sig65, XONLY_1, otherLeafHash), "mainnet").vsize;
    const v4_wrongKey = analyzePsbt(make4In(sig65, xonly2, leafHash), "mainnet").vsize;
    expect((v4_65 ?? 0) - (v4_64 ?? 0)).toBe(1);
    expect(v4_wrongLeaf).toBe(v4_64);
    expect(v4_wrongKey).toBe(v4_64);
  });
});

describe("PSBT final data and transaction-level checks", () => {
  const expectOk = (res: PsbtParseResult): ParsedPsbt => {
    if (!res.ok) throw new Error(`expected valid PSBT, got ${res.code}: ${res.message}`);
    return res;
  };
  const derSig = cat(hex(`30440220${"11".repeat(32)}0220${"22".repeat(32)}`), new Uint8Array([1]));
  const schnorr64 = new Uint8Array(64).fill(0x22);
  const witnessUtxo = (spk: Uint8Array, value = 100_000) => cat(u64(value), cs(spk.length), spk);
  const witnessField = (items: readonly Uint8Array[]) =>
    cat(cs(items.length), ...items.flatMap((item) => [cs(item.length), item]));
  const pushes = (items: readonly Uint8Array[]) =>
    cat(
      ...items.map((item) =>
        item.length === 0 ? new Uint8Array([0]) : cat(cs(item.length), item),
      ),
    );
  const singleInputPsbt = (fields: Uint8Array[], outputScript = P2WPKH_SCRIPT) =>
    expectOk(
      parsePsbtBytes(
        buildPsbt(
          [
            kv(
              0x00,
              new Uint8Array(0),
              buildLegacyTx(
                2,
                [{ txid: PREV_TXID, vout: 0 }],
                [{ value: 90_000, script: outputScript }],
              ),
            ),
          ],
          [fields],
          [[]],
        ),
        "hex",
      ),
    );

  it("tweaks Taproot internal keys like the BIP 341 wallet test vectors", () => {
    expect(
      toHex(
        taprootTweakKey(
          hex("d6889cb081036e0faefa3a35157ad71086b123b2b144b649798b494c300a961d"),
          new Uint8Array(0),
        )?.x ?? new Uint8Array(0),
      ),
    ).toBe("53a1f6e454df1aa2776a2814a721372d6258050de330b3c6d10ee8f4e0dda343");
    const leaf = hex("20d85a959b0290bf19bb89ed43c916be835475d013da4b362117393e25a48229b8ac");
    const internal = hex("187791b6f712a8ea41c8ecdd0ee77fab3e85263b37e1ec18a3651926b3a6cf27");
    const commit = tapCommit(0xc0, leaf, internal);
    expect(toHex(commit.spk)).toBe(
      "5120147c9c57132f6e7ecddba9800bb0c4449251c92a1e60371ee77557b6620f3ea3",
    );
    expect(toHex(commit.control)).toBe(`c1${toHex(internal)}`);
    expect(
      taprootTweakKey(cat(new Uint8Array(31), new Uint8Array([5])), new Uint8Array(32)),
    ).toBeNull();
  });

  it("requires a Taproot script-path spend to commit to the prevout's output key (BIP 341)", () => {
    const leaf = cat(new Uint8Array([0x20]), XONLY_1, new Uint8Array([0xac]));
    const sibling = new Uint8Array(32).fill(0x33);
    const commit = tapCommit(0xc0, leaf, XONLY_1, [sibling]);
    const spend = (spk: Uint8Array, control: Uint8Array) =>
      singleInputPsbt([
        kv(0x01, new Uint8Array(0), witnessUtxo(spk)),
        kv(0x08, new Uint8Array(0), witnessField([schnorr64, leaf, control])),
      ]);

    const valid = spend(commit.spk, commit.control);
    expect(analyzePsbt(valid, "mainnet").status).toBe("finalized");
    expect(valid.finalizedTx).not.toBeNull();

    const wrongPath = cat(commit.control.subarray(0, 33), new Uint8Array(32).fill(0x34));
    const wrongPathAnalysis = analyzePsbt(spend(commit.spk, wrongPath), "mainnet");
    expect(wrongPathAnalysis.status).toBe("invalid_final");
    expect(wrongPathAnalysis.inputs[0]?.finalized).toBe(false);

    const wrongParity = cat(
      new Uint8Array([(commit.control[0] ?? 0) ^ 1]),
      commit.control.subarray(1),
    );
    expect(analyzePsbt(spend(commit.spk, wrongParity), "mainnet").status).toBe("invalid_final");

    // x = 5 has no point on secp256k1 (5^3 + 7 is not a square mod p).
    const offCurve = cat(new Uint8Array([0xc0]), new Uint8Array(31), new Uint8Array([5]), sibling);
    expect(analyzePsbt(spend(commit.spk, offCurve), "mainnet").status).toBe("invalid_final");
  });

  it("requires an empty CHECKMULTISIG dummy in final multisig spends (BIP 147)", () => {
    const ws = cat(new Uint8Array([0x51, 33]), PUBKEY_1, new Uint8Array([0x51, 0xae]));
    const p2wsh = cat(new Uint8Array([0x00, 0x20]), sha256(ws));
    const wshSpend = (dummy: Uint8Array) =>
      analyzePsbt(
        singleInputPsbt([
          kv(0x01, new Uint8Array(0), witnessUtxo(p2wsh)),
          kv(0x08, new Uint8Array(0), witnessField([dummy, derSig, ws])),
        ]),
        "mainnet",
      ).status;
    expect(wshSpend(new Uint8Array(0))).toBe("finalized");
    expect(wshSpend(new Uint8Array([1]))).toBe("invalid_final");

    const p2sh = cat(new Uint8Array([0xa9, 20]), hash160(ws), new Uint8Array([0x87]));
    const shSpend = (dummy: Uint8Array) =>
      analyzePsbt(
        singleInputPsbt([
          kv(0x01, new Uint8Array(0), witnessUtxo(p2sh)),
          kv(0x07, new Uint8Array(0), pushes([dummy, derSig, ws])),
        ]),
        "mainnet",
      );
    expect(shSpend(new Uint8Array(0)).inputs[0]?.finalized).toBe(true);
    const badSh = shSpend(new Uint8Array([1]));
    expect(badSh.status).toBe("invalid_final");
    expect(badSh.warnings.some((w) => w.message.includes("NULLDUMMY"))).toBe(true);

    // Nested: P2SH wrapping P2WSH, the scriptSig pushing the P2WSH program.
    const nested = cat(new Uint8Array([0xa9, 20]), hash160(p2wsh), new Uint8Array([0x87]));
    const nestedSpend = (dummy: Uint8Array) =>
      analyzePsbt(
        singleInputPsbt([
          kv(0x01, new Uint8Array(0), witnessUtxo(nested)),
          kv(0x07, new Uint8Array(0), pushes([p2wsh])),
          kv(0x08, new Uint8Array(0), witnessField([dummy, derSig, ws])),
        ]),
        "mainnet",
      );
    expect(nestedSpend(new Uint8Array(0)).status).toBe("finalized");
    const badNested = nestedSpend(new Uint8Array([1]));
    expect(badNested.status).toBe("invalid_final");
    expect(badNested.warnings.some((w) => w.message.includes("NULLDUMMY"))).toBe(true);
  });

  it("requires exactly m signatures in a final multisig stack", () => {
    const ws = cat(new Uint8Array([0x51, 33]), PUBKEY_1, new Uint8Array([0x51, 0xae]));
    const p2wsh = cat(new Uint8Array([0x00, 0x20]), sha256(ws));
    const spend = (sigs: Uint8Array[]) =>
      analyzePsbt(
        singleInputPsbt([
          kv(0x01, new Uint8Array(0), witnessUtxo(p2wsh)),
          kv(0x08, new Uint8Array(0), witnessField([new Uint8Array(0), ...sigs, ws])),
        ]),
        "mainnet",
      ).status;
    expect(spend([derSig])).toBe("finalized");
    // CHECKMULTISIG would take the first signature as its dummy, which NULLDUMMY rejects.
    expect(spend([derSig, derSig])).toBe("invalid_final");
  });

  it("keeps a finalized spend off Broadcast when outputs exceed inputs or there are none", () => {
    const ws = cat(new Uint8Array([0x51, 33]), PUBKEY_1, new Uint8Array([0x51, 0xae]));
    const p2wsh = cat(new Uint8Array([0x00, 0x20]), sha256(ws));
    const fields = (value: number) => [
      kv(0x01, new Uint8Array(0), witnessUtxo(p2wsh, value)),
      kv(0x08, new Uint8Array(0), witnessField([new Uint8Array(0), derSig, ws])),
    ];
    // The output pays 90 000 sats.
    const short = analyzePsbt(singleInputPsbt(fields(80_000)), "mainnet");
    expect(short.status).toBe("invalid_final");
    expect(short.fee).toBeNull();
    expect(short.warnings.some((w) => w.code === "outputs_exceed_inputs")).toBe(true);

    const noOutputs = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [kv(0x00, new Uint8Array(0), buildLegacyTx(2, [{ txid: PREV_TXID, vout: 0 }], []))],
          [fields(100_000)],
          [],
        ),
        "hex",
      ),
    );
    expect(noOutputs.finalizedTx).not.toBeNull();
    expect(analyzePsbt(noOutputs, "mainnet").status).toBe("invalid_final");
  });

  it("checks an empty redeemScript or witnessScript field against the committed hash", () => {
    const p2wsh = cat(new Uint8Array([0x00, 0x20]), new Uint8Array(32).fill(0x44));
    const inputEmpty = analyzePsbt(
      singleInputPsbt([
        kv(0x01, new Uint8Array(0), witnessUtxo(P2SH_SCRIPT)),
        kv(0x04, new Uint8Array(0), new Uint8Array(0)),
      ]),
      "mainnet",
    );
    expect(inputEmpty.warnings.some((w) => w.code === "script_commitment_mismatch")).toBe(true);

    const outputEmpty = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [
            kv(
              0x00,
              new Uint8Array(0),
              buildLegacyTx(2, [{ txid: PREV_TXID, vout: 0 }], [{ value: 90_000, script: p2wsh }]),
            ),
          ],
          [[kv(0x01, new Uint8Array(0), witnessUtxo(P2WPKH_SCRIPT))]],
          [[kv(0x01, new Uint8Array(0), new Uint8Array(0))]],
        ),
        "hex",
      ),
    );
    expect(
      analyzePsbt(outputEmpty, "mainnet").warnings.some(
        (w) => w.code === "script_commitment_mismatch",
      ),
    ).toBe(true);
  });

  it("does not report a fully finalized PSBT that spends one outpoint twice as finalized", () => {
    const inputFields = [
      kv(0x01, new Uint8Array(0), witnessUtxo(P2WPKH_SCRIPT, 50_000)),
      kv(0x08, new Uint8Array(0), witnessField([derSig, PUBKEY_1])),
    ];
    const parsed = expectOk(
      parsePsbtBytes(
        buildPsbt(
          [
            kv(
              0x00,
              new Uint8Array(0),
              buildLegacyTx(
                2,
                [
                  { txid: PREV_TXID, vout: 0 },
                  { txid: PREV_TXID, vout: 0 },
                ],
                [{ value: 90_000, script: P2WPKH_SCRIPT }],
              ),
            ),
          ],
          [inputFields, inputFields],
          [[]],
        ),
        "hex",
      ),
    );
    const analysis = analyzePsbt(parsed, "mainnet");
    expect(analysis.finalizedInputs).toBe(2);
    expect(analysis.totalsInvalid).toBe(true);
    expect(analysis.status).toBe("invalid_final");
    expect(analysis.warnings.some((w) => w.code === "duplicate_outpoint")).toBe(true);
  });

  it("extracts a final witness that only a fetched prevout can validate", () => {
    // A 65-byte witness script ending in 0x00 looks like a bad Schnorr signature without context.
    // 62 OP_NOPs, then a push of `01 00`: one true item left, as P2WSH requires.
    const ws = cat(new Uint8Array(62).fill(0x61), new Uint8Array([0x02, 0x01, 0x00]));
    const parsed = singleInputPsbt([kv(0x08, new Uint8Array(0), witnessField([ws]))]);
    expect(parsed.inputs[0]?.finalized).toBe(false);
    expect(parsed.finalizedTx).not.toBeNull();
    expect(analyzePsbt(parsed, "mainnet").status).toBe("invalid_final");

    const p2wsh = cat(new Uint8Array([0x00, 0x20]), sha256(ws));
    const fetched = new Map([[0, { value: 100_000, script: p2wsh, scriptHex: toHex(p2wsh) }]]);
    const resolved = analyzePsbt(parsed, "mainnet", fetched);
    expect(resolved.status).toBe("finalized");
    expect(resolved.inputs[0]?.finalized).toBe(true);

    // A lookup that contradicts the final witness keeps the handoff off.
    const other = new Map([
      [0, { value: 100_000, script: P2WPKH_SCRIPT, scriptHex: toHex(P2WPKH_SCRIPT) }],
    ]);
    expect(analyzePsbt(parsed, "mainnet", other).status).toBe("invalid_final");
  });
});
