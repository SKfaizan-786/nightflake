import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { digest } from "./hunter.js";
import type { Job, Observation, Trial } from "./model.js";
import { errorText } from "./fixer.js";
import { isoNow, readJson } from "./store.js";

const exec = promisify(execFile);
interface JsonAssertion {
  fullName: string;
  status: string;
  ancestorTitles?: string[];
  title?: string;
  failureMessages?: string[];
}
interface JsonFile {
  name: string;
  status: string;
  message?: string;
  assertionResults: JsonAssertion[];
}
interface JsonReport {
  success: boolean;
  testResults: JsonFile[];
  unhandledErrors?: unknown[];
}

export function decodeVitest(
  value: unknown,
  cwd: string,
): Pick<Trial, "tests" | "error"> {
  const report = value as JsonReport | undefined;
  if (
    typeof report?.success !== "boolean" ||
    !Array.isArray(report.testResults)
  ) {
    throw new Error("Vitest did not produce a usable JSON report");
  }
  const tests: Observation[] = [];
  const errors: string[] = [];
  for (const suite of report.testResults) {
    if (
      typeof suite.name !== "string" ||
      !Array.isArray(suite.assertionResults)
    )
      throw new Error("Invalid Vitest suite");
    const file = relative(cwd, resolve(cwd, suite.name)).replaceAll("\\", "/");
    if (!file || isAbsolute(file) || file.startsWith("../"))
      throw new Error("Vitest reported a file outside the worktree");
    if (
      suite.status === "failed" &&
      !suite.assertionResults.some(({ status }) => status === "failed")
    ) {
      errors.push(
        `${file}: ${suite.message || "suite failed outside an assertion"}`,
      );
    }
    for (const assertion of suite.assertionResults) {
      if (!assertion.fullName || typeof assertion.status !== "string")
        throw new Error("Invalid Vitest assertion");
      const outcome =
        assertion.status === "passed"
          ? "pass"
          : assertion.status === "failed"
            ? "fail"
            : "not-run";
      const failures = (assertion.failureMessages ?? []).map((stack) => ({
        stack,
        signature: digest(
          stack.replaceAll(cwd, "<worktree>").replaceAll("\\", "/"),
        ),
      }));
      const selector =
        assertion.title && Array.isArray(assertion.ancestorTitles)
          ? [...assertion.ancestorTitles, assertion.title].join(" > ")
          : undefined;
      tests.push({
        file,
        name: assertion.fullName,
        selector,
        outcome,
        failures,
      });
    }
  }
  if (report.unhandledErrors?.length)
    errors.push(JSON.stringify(report.unhandledErrors));
  if (!tests.some(({ outcome }) => outcome !== "not-run"))
    errors.push("No test executed");
  return { tests, ...(errors.length ? { error: errors.join("\n") } : {}) };
}

export function childEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const allowed =
    /^(?:PATH|HOME|USERPROFILE|SYSTEMROOT|SYSTEMDRIVE|COMSPEC|PATHEXT|WINDIR|LANG|LC_ALL|TMP|TEMP|TMPDIR)$/i;
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => allowed.test(key)),
    ),
    ...overrides,
  };
}

export async function runVitest(
  cwd: string,
  entry: string,
  timeout: number,
  id: string,
  job?: Job,
): Promise<Trial> {
  const startedAt = isoNow();
  const scratch = mkdtempSync(join(tmpdir(), "nightflake-vitest-"));
  const reportPath = join(scratch, "result.json");
  const args = [
    entry,
    "run",
    "--reporter=json",
    `--outputFile=${reportPath}`,
    "--retry=0",
    "--bail=0",
    "--no-passWithNoTests",
  ];
  if (job) {
    const escaped = [
      ...new Set([job.test.name, job.test.selector ?? job.test.name]),
    ]
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    args.push(
      "--testNamePattern",
      `^(?:${escaped})$`,
      "--",
      `./${job.test.file}`,
    );
  }
  let commandError: unknown;
  let stderr = "";
  try {
    try {
      ({ stderr } = await exec(process.execPath, args, {
        cwd,
        env: childEnv({
          CI: "true",
          LOCALAPPDATA: scratch,
          XDG_DATA_HOME: scratch,
          HOME: scratch,
          USERPROFILE: scratch,
        }),
        timeout,
        maxBuffer: 4 * 1024 * 1024,
      }));
    } catch (error) {
      commandError = error;
      stderr = (error as { stderr?: string }).stderr ?? "";
    }
    const payload = readJson<JsonReport>(reportPath);
    const decoded = decodeVitest(payload, cwd);
    if (commandError && (commandError as { code?: number }).code !== 1)
      decoded.error = [decoded.error, errorText(commandError)]
        .filter(Boolean)
        .join("\n");
    if (stderr.includes("Unhandled Error"))
      decoded.error = [decoded.error, stderr].filter(Boolean).join("\n");
    if (!decoded.error && Boolean(commandError) === payload?.success)
      decoded.error = "Vitest exit status and JSON report disagree";
    return {
      id,
      startedAt,
      finishedAt: isoNow(),
      ok: payload?.success === true && !commandError && !decoded.error,
      ...decoded,
    };
  } catch (error) {
    return {
      id,
      startedAt,
      finishedAt: isoNow(),
      ok: false,
      tests: [],
      error: [errorText(error), stderr].filter(Boolean).join("\n"),
    };
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}
