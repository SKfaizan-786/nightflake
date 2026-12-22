import { describe, expect, it } from "vitest";
import { guardDiff, isTest, type DiffFile } from "../src/guard.js";

const options = { protectedPaths: ["src/billing/"], testOnly: true };
const patch = (after: string, changes: Partial<DiffFile> = {}): DiffFile => ({
  path: "tests/cart.test.ts",
  status: "M",
  mode: "100644",
  before: 'test("cart", () => {})',
  after,
  ...changes,
});

describe("anti-cheat policy", () => {
  it.each([
    ['test.skip("cart", () => {})', "suppression .skip"],
    ['describe["only"]("cart", () => {})', "suppression .only"],
    ['it?.todo("cart")', "suppression .todo"],
    ['xit("cart", () => {})', "suppression xit"],
    ["await sleep(100)", "wait primitive sleep"],
    [
      "await new Promise(resolve => setTimeout(resolve, 100))",
      "wait primitive setTimeout",
    ],
    ['globalThis["setTimeout"](() => {}, 1)', "wait primitive setTimeout"],
    [
      'import {setTimeout as delay} from "node:timers/promises";',
      "wait primitive setTimeout",
    ],
    ["Atomics.wait(a, b, c)", "wait primitive Atomics.wait"],
    ["vi.setConfig({ testTimeout: 20_000 })", "global test timeout"],
    ['config["hookTimeout"] = 20000', "global test timeout"],
    ["config.teardownTimeout = 3000", "global test timeout"],
    ['exec("npx vitest --testTimeout=9000")', "global test timeout"],
  ])("rejects %s", (after, violation) => {
    expect(guardDiff([patch(after)], options).join("\n")).toContain(violation);
  });

  it("does not flag existing markers, comments or diagnostic strings", () => {
    const before =
      'it.skip("fixture", () => {});\nconst config = {testTimeout: 100};';
    const after = `${before}\n// replace sleep or setTimeout\nconst text = "test.todo";`;
    expect(guardDiff([patch(after, { before })], options)).toEqual([]);
  });

  it("blocks protected paths case-insensitively without blocking sibling path names", () => {
    const protectedTree = {
      ...options,
      testOnly: false,
      protectedPaths: ["src\\billing\\", "PRIVATE.ts"],
    };
    expect(
      guardDiff(
        [patch("export {}", { path: "Src/Billing/cart.spec.ts" })],
        protectedTree,
      ).join(),
    ).toContain("protected path");
    expect(
      guardDiff(
        [patch("export {}", { path: "private.ts" })],
        protectedTree,
      ).join(),
    ).toContain("protected path");
    expect(
      guardDiff(
        [patch("export {}", { path: "src/billings/cart.ts" })],
        protectedTree,
      ),
    ).toEqual([]);
    expect(
      guardDiff([patch("export {}", { path: "src/logic.ts" })], options).join(),
    ).toContain("test-only");
    expect(
      guardDiff(
        [patch("push:", { path: ".github/workflows/ci.yml" })],
        protectedTree,
      ).join(),
    ).toContain("protected path");
  });

  it("blocks deletion, special file modes, config and command flags", () => {
    expect(guardDiff([], options)).toEqual(["Tirion did not produce a patch"]);
    expect(
      guardDiff([patch("", { status: "D", mode: "" })], options).join(),
    ).toContain("deleting");
    expect(
      guardDiff(
        [patch("file", { status: "A", mode: "120000" })],
        options,
      ).join(),
    ).toContain("non-regular");
    expect(
      guardDiff(
        [patch("test script --testTimeout 100", { path: "package.json" })],
        options,
      ).join(),
    ).toContain("global test timeout");
  });

  it.each([
    ["src/file.spec.ts", true],
    ["__tests__/unit/money.ts", true],
    ["file.test.tsx", true],
    ["src/production.ts", false],
    ["tests/README.md", false],
  ])("recognizes %s", (path, expected) => {
    expect(isTest(path)).toBe(expected);
  });
});
