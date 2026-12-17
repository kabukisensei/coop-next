import test from "node:test";
import assert from "node:assert/strict";

import { localPathProblem } from "../packages/config/src/project-file.ts";

test("#67 local path checks preserve dot and space component handling", () => {
  const dotsAndSpaces = "has a component of only dots and spaces, which Windows reads as '.' or '..'";
  const device = "names a Windows device (CON, NUL, COM1, ...)";
  for (const [input, expected] of [
    ["x.", undefined], ["x ", undefined], ["a. b", undefined], ["...", dotsAndSpaces],
    [". ", dotsAndSpaces], [".hidden", undefined], ["foo...bar", undefined],
    ["folder/CON. ", device], ["folder\\nul .txt", device],
  ] as const) {
    assert.equal(localPathProblem(input), expected, JSON.stringify(input));
  }
});

for (const [label, run] of [
  ["dots", ".".repeat(100_000)],
  ["spaces", " ".repeat(100_000)],
  ["mixed dots and spaces", ". ".repeat(50_000)],
] as const) {
  for (const [position, input] of [
    ["before a letter", "a" + run.slice(0, -2) + "x"],
    ["at the end", "a" + run.slice(0, -1)],
  ] as const) {
    test(`#67 local path checks handle 100,000 characters with ${label} ${position} within 250 ms`, () => {
      const started = performance.now();
      const problem = localPathProblem(input);
      const elapsed = performance.now() - started;

      assert.equal(problem, undefined);
      assert.ok(elapsed < 250, `local path check took ${elapsed.toFixed(1)} ms`);
    });
  }
}
