import { resolve } from "node:path";
import { digest } from "./hunter.js";
import type { ShiftOptions } from "./model.js";

export function readConfig(env: NodeJS.ProcessEnv, cwd: string) {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`Set ${key} in .env`);
    return value;
  };
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const value = env[key] === undefined ? fallback : Number(env[key]);
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new Error(`${key} must be an integer in ${min}..${max}`);
    return value;
  };
  const list = (input: string) =>
    input
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  const repo = resolve(cwd, required("NIGHTFLAKE_TARGET"));
  const root = resolve(cwd, env.NIGHTFLAKE_HOME || ".");
  const repository = required("NIGHTFLAKE_GITHUB_REPO");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository))
    throw new Error("NIGHTFLAKE_GITHUB_REPO must be owner/name");
  const baseBranch = env.NIGHTFLAKE_BASE_BRANCH || "main";
  const remote = env.NIGHTFLAKE_REMOTE || "origin";
  if (
    !/^[a-z0-9][\w./-]*$/i.test(baseBranch) ||
    !/^[a-z0-9][\w.-]*$/i.test(remote)
  )
    throw new Error("Invalid Git base branch or remote");
  const testOnly = env.NIGHTFLAKE_TEST_ONLY ?? "true";
  if (testOnly !== "true" && testOnly !== "false")
    throw new Error("NIGHTFLAKE_TEST_ONLY must be true or false");
  const protectedPaths = [
    ...new Set(["src/billing", ...list(env.NIGHTFLAKE_PROTECTED_PATHS ?? "")]),
  ];
  if (
    protectedPaths.some(
      (path) =>
        !/^[\w.-]+(?:\/[\w.-]+)*\/?$/.test(path) ||
        path.split("/").some((p) => p === "." || p === ".."),
    )
  ) {
    throw new Error(
      "NIGHTFLAKE_PROTECTED_PATHS must contain repo-relative paths with forward slashes",
    );
  }
  const options: ShiftOptions = {
    huntRuns: integer("NIGHTFLAKE_HUNT_RUNS", 8, 2, 1000),
    intervalMs: integer("NIGHTFLAKE_HUNT_INTERVAL_MS", 300_000, 0, 86_400_000),
    protectedPaths,
    testOnly: testOnly === "true",
  };
  const envForTirion: Record<string, string> = {};
  for (const key of list(env.NIGHTFLAKE_TIRION_ENV ?? "")) {
    if (
      !/^[A-Z_][A-Z_0-9]*$/.test(key) ||
      /^(?:NIGHTFLAKE_|GITHUB_|SONAR_|GH_|GIT_|NODE_OPTIONS$|PATH$)/i.test(key)
    ) {
      throw new Error(`Not allowed in NIGHTFLAKE_TIRION_ENV: ${key}`);
    }
    if (env[key] !== undefined) envForTirion[key] = env[key];
  }
  const sonar = new URL(env.NIGHTFLAKE_SONAR_URL || "https://sonarcloud.io");
  if (
    sonar.protocol !== "https:" ||
    sonar.username ||
    sonar.password ||
    sonar.pathname !== "/" ||
    sonar.search ||
    sonar.hash
  ) {
    throw new Error("NIGHTFLAKE_SONAR_URL must be a bare HTTPS origin");
  }
  const sonarProject = required("NIGHTFLAKE_SONAR_PROJECT");
  const vitest = resolve(
    repo,
    env.NIGHTFLAKE_VITEST || "node_modules/vitest/vitest.mjs",
  );
  const tirion = env.NIGHTFLAKE_TIRION || "tirion";
  const testTimeoutMs = integer(
    "NIGHTFLAKE_VITEST_PROCESS_TIMEOUT_MS",
    300_000,
    1000,
    86_400_000,
  );
  const editTimeoutMs = integer(
    "NIGHTFLAKE_TIRION_TIMEOUT_MS",
    900_000,
    1000,
    86_400_000,
  );
  const pollMs = integer("NIGHTFLAKE_SONAR_INTERVAL_MS", 15_000, 100, 300_000);
  const gateTimeoutMs = integer(
    "NIGHTFLAKE_SONAR_TIMEOUT_MS",
    1_800_000,
    pollMs,
    86_400_000,
  );
  const identity = digest(
    JSON.stringify({
      repo,
      repository,
      baseBranch,
      remote,
      options,
      sonar: sonar.origin,
      sonarProject,
      vitest,
      tirion,
      testTimeoutMs,
      editTimeoutMs,
      gateTimeoutMs,
      tirionKeys: Object.keys(envForTirion).sort((a, b) => a.localeCompare(b)),
    }),
  );
  return {
    root,
    repo,
    identity,
    options,
    vitest,
    tirion,
    envForTirion,
    testTimeoutMs,
    editTimeoutMs,
    remote,
    hour: integer("NIGHTFLAKE_UTC_HOUR", 1, 0, 23),
    remoteConfig: {
      repository,
      baseBranch,
      githubToken: required("NIGHTFLAKE_GITHUB_TOKEN"),
      sonarToken: required("NIGHTFLAKE_SONAR_TOKEN"),
      sonarUrl: sonar.origin,
      sonarProject,
      pollMs,
      gateTimeoutMs,
    },
  };
}
export type Config = ReturnType<typeof readConfig>;
