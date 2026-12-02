// Every test that renders runs Solid's development build and fails on any diagnostic it reports
// (a strict untracked read, a primitive or onCleanup in a ref or effect callback, a leak), so a
// slip fails CI instead of passing with a warning in the log. Rules: docs/FRONTEND.md, rule 10.
import { DEV, OBSERVE } from "solid-js";
import { afterEach, expect } from "vitest";

if (DEV === undefined || OBSERVE === undefined) {
  throw new Error("Solid's production build was loaded: its strict checks would not run");
}

let found: string[] = [];
OBSERVE.diagnostics.subscribe((e) => {
  if (e.severity !== "info") found.push(`[${e.code}] ${e.message}${e.loc ? ` at ${e.loc}` : ""}`);
});

afterEach(() => {
  const seen = found;
  found = [];
  expect(seen.join("\n"), "Solid's diagnostics while the test ran").toBe("");
});
