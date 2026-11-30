import { describe, expect, it } from "vitest";
import { mentionsPsbt, unwrapPsbtText } from "./psbt-detect";

const B64 = "cHNidP8BAAoCAAAAAAAAAAAAAA==";

describe("the PSBT gate", () => {
  it("reads JSON strings decoded, so an escaped magic in any field still stays local", () => {
    const escaped = `\\u0063HNidP8BAAoCAAAAAAAAAAAAAA==`;
    expect(mentionsPsbt(`{"result":"${escaped}","error":null,"id":1}`)).toBe(true);
    expect(mentionsPsbt(`{"data":{"tx":["${escaped}"]}}`)).toBe(true);
    expect(mentionsPsbt(`[{"x":"\\u0037\\u0030736274ff0100"}]`)).toBe(true);
    expect(mentionsPsbt(`{"result":"0200000001","error":null}`)).toBe(false);
  });

  it("keeps JSON it cannot read to the end local", () => {
    const deep = `${"[".repeat(12)}"x"${"]".repeat(12)}`;
    expect(mentionsPsbt(deep)).toBe(true);
    expect(mentionsPsbt(JSON.stringify(Array.from({ length: 1200 }, () => "x")))).toBe(true);
    expect(mentionsPsbt(JSON.stringify(["a", { b: "c" }]))).toBe(false);
    // 1 000 numeric fields before a `result` whose magic is escaped: the scan stops, the gate holds.
    const padded = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, i]));
    const rpc = `${JSON.stringify(padded).slice(0, -1)},"result":"\\u0063HNidP8BAAoCAAAAAAAAAAAAAA=="}`;
    expect(rpc).not.toContain("cHNidP");
    expect(mentionsPsbt(rpc)).toBe(true);
  });

  it("unwraps grouped 0x hex inside a JSON field", () => {
    expect(unwrapPsbtText(`{"result":"0x70 73 62 74 ff 01 00"}`)).toBe("70 73 62 74 ff 01 00");
  });

  it("drops a 0x prefix before grouped hex magic", () => {
    expect(unwrapPsbtText("0x70 73 62 74 ff 01 00")).toBe("70 73 62 74 ff 01 00");
    expect(unwrapPsbtText("0x70736274ff0100")).toBe("70736274ff0100");
    expect(mentionsPsbt("0x70 73 62 74 ff 01 00")).toBe(true);
    expect(unwrapPsbtText(`psbt:${B64}`)).toBe(B64);
  });
});
