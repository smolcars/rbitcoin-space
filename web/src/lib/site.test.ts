import { describe, expect, it } from "vitest";
import { basePath, stripBase, underBase } from "./site";

describe("the base path", () => {
  it("is what the server wrote, or the root for anything it never writes", () => {
    for (const ok of ["", "/explorer", "/a/b", "/space-1.2_x~y"]) expect(basePath(ok)).toBe(ok);
    for (const bad of [
      undefined,
      "/",
      "explorer",
      "/explorer/",
      "//x",
      "/a//b",
      "/./a",
      "/a/..",
      "/a b",
      '/"x',
      "https://example.com/a",
    ])
      expect(basePath(bad)).toBe("");
  });

  it("comes off a page's path on a segment boundary and goes back on", () => {
    expect(stripBase("/explorer/tx/ab", "/explorer")).toBe("/tx/ab");
    expect(stripBase("/explorer", "/explorer")).toBe("/");
    expect(stripBase("/explorer/", "/explorer")).toBe("/");
    expect(stripBase("/explorerx/tx", "/explorer")).toBe("/explorerx/tx");
    expect(stripBase("/signet/tx/ab", "")).toBe("/signet/tx/ab");
    expect(underBase("/app/config", "/explorer")).toBe("/explorer/app/config");
    expect(underBase("/app/config", "")).toBe("/app/config");
  });
});
