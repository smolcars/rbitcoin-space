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

  it("drops a 0x prefix before grouped hex magic", () => {
    expect(unwrapPsbtText("0x70 73 62 74 ff 01 00")).toBe("70 73 62 74 ff 01 00");
    expect(unwrapPsbtText("0x70736274ff0100")).toBe("70736274ff0100");
    expect(mentionsPsbt("0x70 73 62 74 ff 01 00")).toBe(true);
    expect(unwrapPsbtText(`psbt:${B64}`)).toBe(B64);
  });
});
