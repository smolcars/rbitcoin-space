import { flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "../../components/test-utils";
import { clearApiCache } from "../../lib/api";
import { fromHex, reversed, toHex } from "../timestamp/hashes";
import DecodePage from "./DecodePage";

let sent: { url: string; method: string | undefined; body: unknown }[];
let services: Record<string, () => Response>;

beforeEach(() => {
  clearApiCache();
  sent = [];
  services = {};
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    sent.push({ url, method: init?.method, body: init?.body });
    const handler = services[url];
    return handler ? handler() : Response.json({ error: "unexpected" }, { status: 500 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const hex = (s: string): Uint8Array => {
  const b = fromHex(s);
  if (!b) throw new Error(`bad hex: ${s}`);
  return b;
};

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const cs = (n: number): Uint8Array => new Uint8Array([n]);
const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};
const u64 = (n: number): Uint8Array => {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, Number(BigInt(n) & 0xffff_ffffn), true);
  dv.setUint32(4, Number((BigInt(n) >> 32n) & 0xffff_ffffn), true);
  return b;
};
const kv = (type: number, keyData: Uint8Array, value: Uint8Array): Uint8Array => {
  const key = cat(cs(type), keyData);
  return cat(cs(key.length), key, cs(value.length), value);
};
const map = (...entries: Uint8Array[]): Uint8Array => cat(...entries, new Uint8Array([0x00]));
const toBase64 = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCodePoint(b);
  return btoa(s);
};

const P2WPKH_1 = hex("0014751e76e8199196d454941c45d1b3a323f1433bd6");
const P2WPKH_2 = hex("0014aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const P2TR = hex("512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
const PREV_TXID = "11".repeat(32);

function makeSamplePsbt(opts: { withUtxo?: boolean; finalized?: boolean } = {}): Uint8Array {
  const unsigned = cat(
    u32(2),
    cs(1),
    reversed(hex(PREV_TXID)),
    u32(0),
    cs(0),
    u32(0xffff_fffd),
    cs(2),
    u64(80_000),
    cs(P2WPKH_1.length),
    P2WPKH_1,
    u64(19_500),
    cs(P2WPKH_2.length),
    P2WPKH_2,
    u32(0),
  );
  const inEntries: Uint8Array[] = [];
  if (opts.withUtxo !== false) {
    const utxo = cat(u64(100_000), cs(P2TR.length), P2TR);
    inEntries.push(kv(0x01, new Uint8Array(0), utxo));
  }
  if (opts.finalized) {
    const sig = new Uint8Array(64).fill(0xcd);
    inEntries.push(kv(0x08, new Uint8Array(0), cat(cs(1), cs(sig.length), sig)));
  }
  return cat(
    hex("70736274ff"),
    map(kv(0x00, new Uint8Array(0), unsigned)),
    map(...inEntries),
    map(),
    map(),
  );
}

const text = (el: HTMLElement) => (el.textContent ?? "").replaceAll("\u202F", " ");

describe("PSBT decoding on /decode", () => {
  it("decodes Base64 and Hex PSBTs locally with zero network requests and switches address networks", () => {
    const raw = makeSamplePsbt({ withUtxo: true });
    for (const encoded of [toBase64(raw), toHex(raw)]) {
      sent = [];
      const el = mount(() => <DecodePage />, `/decode#${encodeURIComponent(encoded)}`);
      flush();
      expect(sent).toStrictEqual([]);
      expect(text(el)).toContain("PSBT v0");
      expect(text(el)).toContain("Decoded locally in your browser");
      expect(text(el)).toContain("500 sats");
      expect(text(el)).toContain("bc1qw508d6qe");

      // Switch to Regtest -> addresses re-encode locally, still zero network requests.
      const regtestBtn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__net-btn")].find(
        (b) => b.textContent === "Regtest",
      );
      if (!regtestBtn) throw new Error("missing Regtest button");
      regtestBtn.click();
      flush();
      expect(text(el)).toContain("bcrt1qw508d6qe");
      expect(sent).toStrictEqual([]);
    }
  });

  it("offers opt-in prevout lookup when input UTXO amounts are missing, never fetching automatically", async () => {
    const raw = makeSamplePsbt({ withUtxo: false });
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.5.0", broadcast: true });
    services["/api/v1/prevouts"] = () =>
      Response.json([
        {
          prevout: {
            scriptpubkey: toHex(P2TR),
            scriptpubkey_asm: "",
            scriptpubkey_type: "v1_p2tr",
            value: 100_500,
          },
          unconfirmed: false,
        },
      ]);

    const el = mount(() => <DecodePage />, `/decode#${encodeURIComponent(toBase64(raw))}`);
    flush();
    expect(sent).toStrictEqual([]);
    expect(text(el)).toContain("Missing input amounts");
    expect(text(el)).toContain("Look up missing inputs");

    const btn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
      b.textContent?.includes("Look up missing inputs"),
    );
    if (!btn) throw new Error("missing lookup button");
    btn.click();

    await vi.waitFor(() => expect(text(el)).toContain("1 000 sats"));
    const prevoutReq = sent.find((r) => r.url === "/api/v1/prevouts");
    expect(prevoutReq?.method).toBe("POST");
    expect(prevoutReq?.body).toBe(JSON.stringify([{ txid: PREV_TXID, vout: 0 }]));
  });

  it("extracts a finalized PSBT locally and checks broadcast config only on click", async () => {
    const raw = makeSamplePsbt({ withUtxo: true, finalized: true });
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.5.0", broadcast: false });

    const el = mount(() => <DecodePage />, `/decode#${encodeURIComponent(toBase64(raw))}`);
    flush();
    expect(sent).toStrictEqual([]);
    expect(text(el)).toContain("Finalized transaction");
    expect(text(el)).toContain("Open in Broadcast");

    const btn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
      b.textContent?.includes("Open in Broadcast"),
    );
    if (!btn) throw new Error("missing broadcast button");
    btn.click();
    await vi.waitFor(() => expect(text(el)).toContain("broadcasting disabled"));
  });

  it("loads a binary .psbt file locally without sending any requests", async () => {
    const raw = makeSamplePsbt({ withUtxo: true });
    const el = mount(() => <DecodePage />, "/decode");
    flush();
    const input = el.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("missing file input");
    const file = new File([new Uint8Array(raw)], "spend.psbt", {
      type: "application/octet-stream",
    });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));

    await vi.waitFor(() => expect(text(el)).toContain("spend.psbt"));
    expect(text(el)).toContain("PSBT v0");
    expect(sent).toStrictEqual([]);
  });
});
