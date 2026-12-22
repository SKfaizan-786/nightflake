import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { readConfig } from "../src/config.js";
import { assertGitHubRemote } from "../src/git.js";
import { dueEpoch, pendingEpoch, validEpoch } from "../src/schedule.js";
import { Disk, isoNow, readJson, writeJson } from "../src/store.js";
import { childEnv, decodeVitest } from "../src/vitest.js";

const env = {
  NIGHTFLAKE_TARGET: "../target",
  NIGHTFLAKE_GITHUB_REPO: "abc/project",
  NIGHTFLAKE_GITHUB_TOKEN: "github",
  NIGHTFLAKE_SONAR_TOKEN: "sonar",
  NIGHTFLAKE_SONAR_PROJECT: "p",
};

it("loads configuration with safe defaults and binds non-secret settings to the checkpoint", () => {
  const config = readConfig(env, process.cwd());
  expect(config.repo).toBe(resolve("../target"));
  expect(config.options).toMatchObject({
    testOnly: true,
    protectedPaths: ["src/billing"],
    huntRuns: 8,
  });
  expect(
    readConfig({ ...env, NIGHTFLAKE_GITHUB_TOKEN: "rotated" }, process.cwd())
      .identity,
  ).toBe(config.identity);
  const extended = readConfig(
    {
      ...env,
      NIGHTFLAKE_TEST_ONLY: "false",
      NIGHTFLAKE_PROTECTED_PATHS: "src/private/, src/billing",
      NIGHTFLAKE_TIRION_ENV: "PROVIDER_KEY",
      PROVIDER_KEY: "editor",
    },
    process.cwd(),
  );
  expect(extended.options.protectedPaths).toEqual([
    "src/billing",
    "src/private/",
  ]);
  expect(extended.identity).not.toBe(config.identity);
  expect(extended.envForTirion).toEqual({ PROVIDER_KEY: "editor" });
  expect(childEnv({ EXPLICIT: "yes" })).toMatchObject({ EXPLICIT: "yes" });
});

it.each([
  ["NIGHTFLAKE_GITHUB_REPO", "abc"],
  ["NIGHTFLAKE_GITHUB_TOKEN", ""],
  ["NIGHTFLAKE_BASE_BRANCH", "-e"],
  ["NIGHTFLAKE_TEST_ONLY", "maybe"],
  ["NIGHTFLAKE_PROTECTED_PATHS", "/etc"],
  ["NIGHTFLAKE_PROTECTED_PATHS", "src/../billing"],
  ["NIGHTFLAKE_HUNT_RUNS", "1"],
  ["NIGHTFLAKE_UTC_HOUR", "25"],
  ["NIGHTFLAKE_SONAR_URL", "http://x/"],
  ["NIGHTFLAKE_SONAR_URL", "https://x/path"],
  ["NIGHTFLAKE_TIRION_ENV", "SONAR_TOKEN"],
])("rejects invalid config %s=%s", (key, value) => {
  expect(() => readConfig({ ...env, [key]: value }, process.cwd())).toThrow();
});

it("only accepts GitHub remotes for the configured repository", () => {
  for (const remote of [
    "git@github.com:abc/project.git",
    "ssh://git@github.com/abc/project",
    "https://github.com/ABC/project",
  ]) {
    expect(() => assertGitHubRemote(remote, "abc/project")).not.toThrow();
  }
  for (const url of [
    "https://github.com.evil/abc/project",
    "git@github.com:abc/other",
    "https://user@github.com/abc/project",
  ]) {
    expect(() => assertGitHubRemote(url, "abc/project")).toThrow();
  }
});

it("calculates due UTC nights and resumes the oldest unfinished one", () => {
  expect(dueEpoch(new Date("2026-03-01T00:30Z"), 1)).toBe("2026-02-28");
  expect(dueEpoch(new Date("2026-03-01T01:00Z"), 1)).toBe("2026-03-01");
  expect(validEpoch("2024-02-29")).toBe(true);
  expect(validEpoch("2026-02-29")).toBe(false);
  expect(validEpoch("../2026-03-01")).toBe(false);
  const root = mkdtempSync(join(tmpdir(), "nightflake-config-"));
  try {
    expect(pendingEpoch(root)).toBeUndefined();
    for (const [epoch, done] of [
      ["2026-03-01", true],
      ["2026-03-02", false],
      ["2026-03-03", false],
    ] as const) {
      const at = isoNow();
      new Disk(root, epoch).save({
        version: 1,
        epoch,
        startedAt: at,
        checkpointAt: at,
        identity: "x",
        base: "y",
        hunt: [],
        jobs: [],
        recoveries: [],
        ...(done ? { completedAt: at } : {}),
      });
    }
    mkdirSync(join(root, "state", "not-a-date"));
    expect(pendingEpoch(root)).toBe("2026-03-02");
    const bad = new Disk(root, "2026-03-01");
    writeJson(join(bad.dir, "shift.json"), { version: 2 });
    expect(() => bad.load()).toThrow("Invalid shift checkpoint");
    expect(readJson(join(root, "missing.json"))).toBeUndefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("parses mixed Vitest assertions and preserves full traces", () => {
  const cwd = process.cwd();
  const stack = `actual mismatch\n  at ${join(cwd, "math.test.ts")}:1:2`;
  const report = decodeVitest(
    {
      success: false,
      testResults: [
        {
          name: "math.test.ts",
          status: "failed",
          assertionResults: [
            { fullName: "sum", status: "failed", failureMessages: [stack] },
            { fullName: "multiply", status: "passed" },
            { fullName: "suspended", status: "skipped" },
          ],
        },
        {
          name: "broken.test.ts",
          status: "failed",
          message: "Parse error",
          assertionResults: [],
        },
      ],
      unhandledErrors: [{ message: "Uncaught" }],
    },
    cwd,
  );
  expect(report.tests[0]?.failures[0]).toMatchObject({
    signature: expect.stringMatching(/^[a-f\d]{64}$/),
    stack,
  });
  expect(report.tests.map(({ outcome }) => outcome)).toEqual([
    "fail",
    "pass",
    "not-run",
  ]);
  expect(report.error).toContain("Parse error");
  expect(report.error).toContain("Uncaught");
  expect(decodeVitest({ success: true, testResults: [] }, cwd).error).toContain(
    "No test executed",
  );
  expect(() => decodeVitest(undefined, cwd)).toThrow("usable JSON");
  expect(() =>
    decodeVitest(
      {
        success: true,
        testResults: [{ name: "../a.ts", assertionResults: [] }],
      },
      cwd,
    ),
  ).toThrow("outside");
  expect(() =>
    decodeVitest({ success: true, testResults: [{ name: 1 }] }, cwd),
  ).toThrow("Invalid Vitest suite");
  expect(() =>
    decodeVitest(
      {
        success: true,
        testResults: [{ name: "a.ts", assertionResults: [{}] }],
      },
      cwd,
    ),
  ).toThrow("Invalid Vitest assertion");
});
