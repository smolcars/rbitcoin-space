import { describe, expect, it } from "vitest";
import { fromHex, reversed, toHex } from "../timestamp/hashes";
import {
  analyzePsbt,
  looksLikePsbt,
  MAX_PSBT_BYTES,
  parsePsbtBytes,
  parsePsbtText,
  sighashName,
} from "./psbt";
import {
  decodeGlobalXpubKey,
  doubleSha256,
  encodeBase58Check,
  encodeSegwitAddress,
  scriptToAddress,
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
    const main = new Uint8Array(78);
    new DataView(main.buffer).setUint32(0, 0x0488b21e, false);
    expect(decodeGlobalXpubKey(main)?.network).toBe("mainnet");
    expect(decodeGlobalXpubKey(main)?.encoded.startsWith("xpub")).toBe(true);

    const test = new Uint8Array(78);
    new DataView(test.buffer).setUint32(0, 0x043587cf, false);
    expect(decodeGlobalXpubKey(test)?.network).toBe("testnet");
    expect(decodeGlobalXpubKey(test)?.encoded.startsWith("tpub")).toBe(true);
    expect(decodeGlobalXpubKey(new Uint8Array(77))).toBeNull();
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
    expect(analysis.hasWalletChangeInfo).toBe(true);
    expect(analysis.externalOut).toBe(80_000);
    expect(analysis.walletChangeOut).toBe(19_500);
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
    const p2wsh = cat(hex("0020"), new Uint8Array(32).fill(0x22));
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
    expect(analysis.status).toBe("unsigned");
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
    expect(analysis.outputs[0]?.isOwnWallet).toBe(true);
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
    // Sighash helper edge cases
    expect(sighashName(0x00, true)).toStrictEqual({ name: "DEFAULT (ALL)", nonStandard: false });
    expect(sighashName(0x00, false)).toStrictEqual({ name: "0x00", nonStandard: true });
    expect(sighashName(0x82, false)).toStrictEqual({
      name: "NONE | ANYONECANPAY",
      nonStandard: false,
    });
  });
});
