import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { FileSubagentSessionStore } from "@future-agi/omega-core";
import { expect, it, vi } from "vitest";
import type { Job } from "../src/model.js";
import { prepareOmegaHome, runTirion } from "../src/tirion.js";
import { runVitest } from "../src/vitest.js";

it("runs actual Vitest, preserves a nested failure stack, and soaks one exact nested test", async () => {
  const root = mkdtempSync(join(tmpdir(), "nightflake-adapter-"));
  try {
    const entry = resolve("node_modules/vitest/vitest.mjs");
    const api = pathToFileURL(
      resolve("node_modules/vitest/dist/index.js"),
    ).href;
    const file = "nest.test.mjs";
    writeFileSync(
      join(root, file),
      `import { describe, expect, test } from ${JSON.stringify(api)};
      describe('suite', () => {
        test('passes [exact]', () => expect(1).toBe(1));
        test('fails', () => { throw new Error('precise failure'); });
      });`,
    );
    const all = await runVitest(root, entry, 20_000, "hunt:1");
    expect(all.ok).toBe(false);
    expect(all.error).toBeUndefined();
    const success = all.tests.find((entry) => entry.outcome === "pass")!;
    expect(success.file).toBe(file);
    expect(
      all.tests.find((entry) => entry.outcome === "fail")?.failures[0]?.stack,
    ).toContain("precise failure");
    const job: Job = {
      test: {
        ...success,
        id: "f",
        status: "FLAKY",
        passes: 1,
        failures: 1,
        stacks: [],
      },
      branch: "fixture",
      phase: "SOAK",
      attempt: 1,
      soaks: [],
      gates: [],
    };
    const selected = await runVitest(root, entry, 20_000, "soak:1", job);
    expect(selected).toMatchObject({
      ok: true,
      tests: expect.arrayContaining([
        expect.objectContaining({ name: success.name, outcome: "pass" }),
      ]),
    });
    expect(
      selected.tests.find((entry) => entry.name.includes("fails"))?.outcome,
    ).toBe("not-run");
    const noReport = await runVitest(
      root,
      join(root, "nonexistent.mjs"),
      5_000,
      "hunt:2",
    );
    expect(noReport).toMatchObject({
      ok: false,
      tests: [],
      error: expect.stringContaining("usable JSON report"),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("supervises a real keyless Tirion stand-in and records successful and failed sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "nightflake-cli-adapter-"));
  vi.stubEnv("OMEGA_HOME", undefined);
  vi.stubEnv("OMEGA_STORE_KEY", undefined);
  try {
    prepareOmegaHome(join(root, "omega-home"));
    const cwd = join(root, "work");
    const stateDir = join(root, "state");
    mkdirSync(cwd);
    mkdirSync(stateDir);
    const script = join(cwd, "fake-tirion.mjs");
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs';
      const [flag, prompt] = process.argv.slice(2);
      if (flag !== '--prompt' || prompt === 'refuse') process.exit(2);
      writeFileSync('prompt.txt', prompt);`,
    );
    const settings = {
      cwd,
      stateDir,
      command: process.execPath,
      timeoutMs: 12_000,
      agentId: "fixer",
      env: {},
      args: [script],
    };
    await runTirion(settings, "stack trace\nsecond line");
    expect(readFileSync(join(cwd, "prompt.txt"), "utf8")).toBe(
      "stack trace\nsecond line",
    );
    await expect(runTirion(settings, "refuse")).rejects.toThrow("failed");
    const sessions = await new FileSubagentSessionStore(
      join(stateDir, "tirion-sessions.json"),
    ).list();
    expect(sessions.map(({ status }) => status).sort()).toEqual([
      "failed",
      "succeeded",
    ]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
