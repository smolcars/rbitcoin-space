import { useLocation } from "@solidjs/router";
import { createEffect, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "../../components/test-utils";
import { clearApiCache } from "../../lib/api";
import { fromHex, reversed, toHex } from "../timestamp/hashes";
import DecodePage from "./DecodePage";

let sent: { url: string; method: string | undefined; body: unknown }[];
let services: Record<string, (init?: RequestInit) => Response | Promise<Response>>;

beforeEach(() => {
  clearApiCache();
  sent = [];
  services = {};
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    sent.push({ url, method: init?.method, body: init?.body });
    const handler = services[url];
    return handler ? handler(init) : Response.json({ error: "unexpected" }, { status: 500 });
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

const cs = (n: number): Uint8Array => {
  if (n < 0xfd) return new Uint8Array([n]);
  const b = new Uint8Array(3);
  b[0] = 0xfd;
  new DataView(b.buffer).setUint16(1, n, true);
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

function makeSamplePsbt(
  opts: { withUtxo?: boolean; finalized?: boolean; inputs?: number } = {},
): Uint8Array {
  const count = opts.inputs ?? 1;
  const vinParts: Uint8Array[] = [];
  const inMaps: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const txidBytes = new Uint8Array(32).fill(0x11);
    txidBytes[0] = i & 0xff;
    txidBytes[1] = (i >> 8) & 0xff;
    vinParts.push(
      count === 1 ? reversed(hex(PREV_TXID)) : txidBytes,
      u32(i),
      cs(0),
      u32(0xffff_fffd),
    );
    const entries: Uint8Array[] = [];
    if (opts.withUtxo !== false) {
      const utxo = cat(u64(100_000), cs(P2TR.length), P2TR);
      entries.push(kv(0x01, new Uint8Array(0), utxo));
    }
    if (opts.finalized) {
      const sig = new Uint8Array(64).fill(0xcd);
      entries.push(kv(0x08, new Uint8Array(0), cat(cs(1), cs(sig.length), sig)));
    }
    inMaps.push(map(...entries));
  }
  const unsigned = cat(
    u32(2),
    cs(count),
    ...vinParts,
    cs(2),
    u64(80_000),
    cs(P2WPKH_1.length),
    P2WPKH_1,
    u64(19_500),
    cs(P2WPKH_2.length),
    P2WPKH_2,
    u32(0),
  );
  return cat(
    hex("70736274ff"),
    map(kv(0x00, new Uint8Array(0), unsigned)),
    ...inMaps,
    map(),
    map(),
  );
}

const text = (el: HTMLElement) => (el.textContent ?? "").replaceAll("\u202F", " ");

function submitBox(el: HTMLElement, value: string) {
  const ta = el.querySelector<HTMLTextAreaElement>("textarea");
  const btn = el.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!ta || !btn) throw new Error("missing form");
  ta.value = value;
  ta.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  btn.click();
  flush();
}

describe("PSBT decoding on /decode", () => {
  it("decodes Base64 and Hex PSBTs locally with zero network requests, no URL hash, and switches networks", async () => {
    const raw = makeSamplePsbt({ withUtxo: true });
    for (const encoded of [toBase64(raw), toHex(raw)]) {
      sent = [];
      const el = mount(() => <DecodePage />, "/decode");
      submitBox(el, encoded);
      await vi.waitFor(() => expect(text(el)).toContain("PSBT v0"));
      expect(sent).toStrictEqual([]);
      expect(window.location.hash).toBe("");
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

  it("never sends damaged or wrapped PSBTs to /app/decode or /app/tx/check (S-2, F-1, F-6, F-15)", async () => {
    const validB64 = toBase64(makeSamplePsbt({ withUtxo: true }));
    const validHex = toHex(makeSamplePsbt({ withUtxo: true }));
    const cases = [
      `"${validB64}"`,
      `${validB64},`,
      `{"psbt": "${validB64}"}`,
      `{"result": "${validB64}", "error": null, "id": 1}`,
      `PSBT ${validB64}`,
      `psbt:${validB64}`,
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
      "70736274ff0",
      "70736274ffZZ",
      "cHNidP8%2BAAA=",
      "cHNidP8=foo",
    ];
    for (const sample of cases) {
      sent = [];
      const el = mount(() => <DecodePage />, "/decode");
      submitBox(el, sample);
      await vi.waitFor(() =>
        expect(
          el.querySelector(".psbt") !== null || el.querySelector(".state--empty") !== null,
        ).toBe(true),
      );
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

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await vi.waitFor(() => expect(text(el)).toContain("Look up missing inputs"));
    expect(sent).toStrictEqual([]);
    expect(text(el)).toContain("Missing input amounts");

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

  it("asks the user to pick the exact chain when multiple testnet chains are served and never falls back to mainnet (S-4, F-7)", async () => {
    const raw = makeSamplePsbt({ withUtxo: true, finalized: true });
    services["/app/config"] = () =>
      Response.json({
        networks: ["mainnet", "signet", "testnet4"],
        version: "0.5.0",
        broadcast: true,
      });

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await vi.waitFor(() => expect(text(el)).toContain("Open in Broadcast"));

    // Switch to Testnet / Signet
    const testBtn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__net-btn")].find(
      (b) => b.textContent === "Testnet / Signet",
    );
    testBtn?.click();
    flush();

    const broadcastBtn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find(
      (b) => b.textContent?.includes("Open in Broadcast"),
    );
    broadcastBtn?.click();
    await vi.waitFor(() => expect(text(el)).toContain("Pick chain for Broadcast"));
    expect(text(el)).toContain("Signet");
    expect(text(el)).toContain("Testnet4");

    // Switch to Regtest (not served) -> must refuse, NEVER fall back to mainnet!
    const regBtn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__net-btn")].find(
      (b) => b.textContent === "Regtest",
    );
    regBtn?.click();
    flush();
    broadcastBtn?.click();
    await vi.waitFor(() => expect(text(el)).toContain("No matching network is enabled"));
  });

  it("advances past 100 missing inputs and rotates retry batches past persistent misses (S-10)", async () => {
    const raw = makeSamplePsbt({ withUtxo: false, inputs: 205 });
    const batches: { txid: string; vout: number }[][] = [];
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.5.0", broadcast: false });
    services["/api/v1/prevouts"] = (init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "[]";
      const req = JSON.parse(rawBody) as { txid: string; vout: number }[];
      batches.push(req);
      return Response.json(Array.from({ length: req.length }, () => null));
    };

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await vi.waitFor(() => expect(text(el)).toContain("Look up missing inputs"));

    const lookupBtn = () =>
      [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
        b.textContent?.includes("Look up"),
      );
    const retryBtn = () =>
      [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
        b.textContent?.includes("Retry"),
      );

    // Initial lookup advances through 100 / 100 / 5
    lookupBtn()?.click();
    await vi.waitFor(() => expect(text(el)).toContain("Look up next 100 inputs"));
    lookupBtn()?.click();
    await vi.waitFor(() => expect(text(el)).toContain("Look up next 5 inputs"));
    lookupBtn()?.click();
    await vi.waitFor(() => expect(text(el)).toContain("Found 0 inputs of 5 on Mainnet"));
    expect(batches.map((b) => b.length)).toStrictEqual([100, 100, 5]);

    // Retry clicks rotate through 0..99, then 100..199, then 200..204
    const clickRetry = async (expectedCount: number, expectedNote: string) => {
      const btn = retryBtn();
      if (!btn) throw new Error("missing retry button");
      btn.click();
      flush();
      await vi.waitFor(() => {
        expect(batches).toHaveLength(expectedCount);
        expect(text(el)).toContain(expectedNote);
        expect(retryBtn()?.disabled).toBe(false);
      });
    };

    await clickRetry(4, "Found 0 inputs of 100 on Mainnet");
    expect(batches[3]?.[0]?.vout).toBe(0);
    await clickRetry(5, "Found 0 inputs of 100 on Mainnet");
    expect(batches[4]?.[0]?.vout).toBe(100);
    await clickRetry(6, "Found 0 inputs of 5 on Mainnet");
    expect(batches[5]?.[0]?.vout).toBe(200);
  });

  it("hides the Finalized panel and marks Invalid final data when a fetched prevout contradicts a finalized witness (F-19)", async () => {
    // Finalized with a 64-byte Taproot key-path sig, missing UTXO at parse time
    const raw = makeSamplePsbt({ withUtxo: false, finalized: true });
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.5.0", broadcast: true });
    // Node returns P2WPKH prevout -> 1-item witness is INVALID for P2WPKH!
    services["/api/v1/prevouts"] = () =>
      Response.json([
        {
          prevout: {
            scriptpubkey: toHex(P2WPKH_1),
            scriptpubkey_asm: "",
            scriptpubkey_type: "v0_p2wpkh",
            value: 100_000,
          },
          unconfirmed: false,
        },
      ]);

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await vi.waitFor(() => expect(text(el)).toContain("Finalized transaction"));

    const lookupBtn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
      b.textContent?.includes("Look up missing inputs"),
    );
    lookupBtn?.click();
    await vi.waitFor(() => expect(text(el)).toContain("Invalid final data"));
    expect(text(el)).not.toContain("Open in Broadcast");
  });

  it("cancels an in-flight Broadcast handoff if a prevout lookup invalidates the finalized witness (F-19 race)", async () => {
    const raw = makeSamplePsbt({ withUtxo: false, finalized: true });
    let configCalls = 0;
    let resolveBroadcastConfig!: (res: Response) => void;
    let resolvePrevouts!: (res: Response) => void;
    services["/app/config"] = () => {
      configCalls++;
      if (configCalls === 1) {
        return Response.json({ networks: ["mainnet"], version: "0.5.0", broadcast: true });
      }
      return new Promise<Response>((resolve) => {
        resolveBroadcastConfig = resolve;
      });
    };
    services["/api/v1/prevouts"] = () =>
      new Promise<Response>((resolve) => {
        resolvePrevouts = resolve;
      });

    let currentPath = "";
    const TrackedDecode = () => {
      const loc = useLocation();
      createEffect(
        () => loc.pathname,
        (p) => {
          currentPath = p;
        },
      );
      return <DecodePage />;
    };
    const el = mount(() => <TrackedDecode />, "/decode");
    submitBox(el, toBase64(raw));
    await vi.waitFor(() => expect(text(el)).toContain("Finalized transaction"));

    const lookupBtn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find((b) =>
      b.textContent?.includes("Look up missing inputs"),
    );
    const broadcastBtn = [...el.querySelectorAll<HTMLButtonElement>(".psbt__action-btn")].find(
      (b) => b.textContent?.includes("Open in Broadcast"),
    );
    lookupBtn?.click();
    await vi.waitFor(() => expect(sent.some((r) => r.url === "/api/v1/prevouts")).toBe(true));

    // Start Broadcast handoff while prevouts lookup is still in flight
    broadcastBtn?.click();
    await vi.waitFor(() => expect(configCalls).toBe(2));

    // Lookup returns a contradicting P2WPKH prevout before Broadcast's config request finishes
    resolvePrevouts(
      Response.json([
        {
          prevout: {
            scriptpubkey: toHex(P2WPKH_1),
            scriptpubkey_asm: "",
            scriptpubkey_type: "v0_p2wpkh",
            value: 100_000,
          },
          unconfirmed: false,
        },
      ]),
    );
    await vi.waitFor(() => expect(text(el)).toContain("Invalid final data"));

    // Broadcast's delayed config now resolves: it MUST NOT navigate to /tx/push
    resolveBroadcastConfig(
      Response.json({ networks: ["mainnet"], version: "0.5.0", broadcast: true }),
    );
    await Promise.resolve();
    flush();
    expect(currentPath).toBe("/decode");
    expect(text(el)).toContain("Invalid final data");
  });

  it("extracts a finalized PSBT locally and checks broadcast config only on click", async () => {
    const raw = makeSamplePsbt({ withUtxo: true, finalized: true });
    services["/app/config"] = () =>
      Response.json({ networks: ["mainnet"], version: "0.5.0", broadcast: false });

    const el = mount(() => <DecodePage />, "/decode");
    submitBox(el, toBase64(raw));
    await vi.waitFor(() => expect(text(el)).toContain("Finalized transaction"));
    expect(sent).toStrictEqual([]);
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
