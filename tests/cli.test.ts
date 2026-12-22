import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { production } from "../src/production.js";
import { readConfig } from "../src/config.js";
import { Disk, isoNow } from "../src/store.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const cwd = mkdtempSync(join(tmpdir(), "nightflake-cli-"));
  dirs.push(cwd);
  const env = {
    NIGHTFLAKE_TARGET: ".",
    NIGHTFLAKE_GITHUB_REPO: "octo/target",
    NIGHTFLAKE_GITHUB_TOKEN: "key",
    NIGHTFLAKE_SONAR_TOKEN: "sonar",
    NIGHTFLAKE_SONAR_PROJECT: "p",
  };
  const workerExit =
    vi.fn<
      (
        epoch: string,
      ) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>
    >();
  return { cwd, env, workerExit, production: vi.fn<typeof production>() };
}

it("validates commands and prints help without credentials", async () => {
  const settings = setup();
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  await main(["--help"], { ...settings, env: {} });
  expect(stdout).toHaveBeenCalledWith(expect.stringContaining("tick"));
  for (const args of [
    ["typo"],
    ["shift", "2026-02-31"],
    ["worker"],
    ["tick", "2026-02-01"],
    ["shift", "2026-02-01", "extra"],
  ]) {
    await expect(main(args, settings)).rejects.toThrow("Invalid command");
  }
});

it("starts a named epoch once and resumes an unfinished epoch before the next night", async () => {
  const settings = setup();
  settings.workerExit.mockResolvedValue({ code: 0, signal: null });
  await main(["shift", "2026-02-09"], settings);
  expect(settings.workerExit).toHaveBeenCalledWith("2026-02-09");
  const disk = new Disk(settings.cwd, "2026-02-09");
  const at = isoNow();
  const shift = {
    version: 1 as const,
    epoch: disk.epoch,
    startedAt: at,
    checkpointAt: at,
    identity: "x",
    base: "s",
    hunt: [],
    jobs: [],
    recoveries: [],
  };
  disk.save(shift);
  settings.workerExit.mockResolvedValueOnce({ code: null, signal: "SIGKILL" });
  await main(["tick"], settings);
  expect(settings.workerExit.mock.calls).toEqual([
    ["2026-02-09"],
    ["2026-02-09"],
    ["2026-02-09"],
  ]);
  expect(readFileSync(join(disk.dir, "worker-exit.json"), "utf8")).toContain(
    "SIGKILL",
  );
  disk.save({ ...shift, completedAt: at });
  await main(["shift", disk.epoch], settings);
  await main(["worker", disk.epoch], settings);
  expect(settings.workerExit).toHaveBeenCalledTimes(3);
  expect(settings.production).not.toHaveBeenCalled();
});

it("writes an explicitly partial morning report for an interrupted shift it cannot retry", async () => {
  const settings = setup();
  const disk = new Disk(settings.cwd, "2026-02-09");
  const at = isoNow();
  disk.save({
    version: 1,
    epoch: disk.epoch,
    startedAt: at,
    checkpointAt: at,
    identity: "x",
    base: "s",
    hunt: [],
    jobs: [],
    recoveries: [],
  });
  settings.workerExit.mockResolvedValue({ code: null, signal: "SIGTERM" });
  await expect(main(["shift", disk.epoch], settings)).rejects.toThrow(
    "incomplete",
  );
  expect(settings.workerExit).toHaveBeenCalledTimes(1);
  expect(
    readFileSync(join(settings.cwd, "report", "index.html"), "utf8"),
  ).toContain("In progress");
});

it("preflights missing target tooling and overlapping workspaces", () => {
  const settings = setup();
  const config = readConfig(settings.env, settings.cwd);
  expect(() =>
    production(config, new Disk(settings.cwd, "2026-01-01")),
  ).toThrow("Vitest not installed");
  expect(() =>
    production(
      { ...config, vitest: process.execPath },
      new Disk(settings.cwd, "2026-01-01"),
    ),
  ).toThrow("outside the target repo");
});
