import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classify } from "../src/hunter.js";
import type {
  GateResult,
  Job,
  Lab,
  Observation,
  ShiftOptions,
  Trial,
} from "../src/model.js";
import { observeExit, runShift } from "../src/shift.js";
import { Disk, isoNow, withLock } from "../src/store.js";

const roots: string[] = [];
function diskForTest() {
  const root = mkdtempSync(join(tmpdir(), "nightflake-test-"));
  roots.push(root);
  return new Disk(root, "2026-02-09");
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});

const test = (name: string, outcome: Observation["outcome"]): Observation => ({
  name,
  file: "tests/checkout.test.ts",
  outcome,
  failures:
    outcome === "fail"
      ? [{ signature: "a", stack: "Exact stack\n  at checkout.ts:5:2" }]
      : [],
});
function trial(id: string, tests: Observation[]): Trial {
  return {
    id,
    startedAt: isoNow(),
    finishedAt: isoNow(),
    ok: tests.every((t) => t.outcome !== "fail"),
    tests,
  };
}
const options: ShiftOptions = {
  testOnly: true,
  protectedPaths: ["src/billing"],
  huntRuns: 2,
  intervalMs: 0,
};
const failedGate: GateResult = {
  status: "FAILED",
  findings: "new_coverage 45.1 < 80; src/item.ts:2 ts:S123 first detail",
};
function fixture(gates: GateResult[] = [{ status: "PASSED", findings: "OK" }]) {
  const lab = {
    baseline: vi.fn<Lab["baseline"]>(async () => {}),
    branch: vi.fn<Lab["branch"]>(async () => {}),
    vitest: vi.fn<Lab["vitest"]>(async (id, job) =>
      trial(
        id,
        job
          ? [test(job.test.name, "pass")]
          : [
              test("intermittent", id === "hunt:1" ? "fail" : "pass"),
              test("always fails", "fail"),
              test("healthy", "pass"),
              test("skipped", "not-run"),
            ],
      ),
    ),
    edit: vi.fn<Lab["edit"]>(async () => {}),
    inspect: vi.fn<Lab["inspect"]>(async () => []),
    seal: vi.fn<Lab["seal"]>(async (job) => `revision-${job.attempt}`),
    verify: vi.fn<Lab["verify"]>(async () => {}),
    publish: vi.fn<Lab["publish"]>(async () => ({
      number: 7,
      nodeId: "ghi",
      url: "https://github.com/example/repo/pull/7",
    })),
    gate: vi.fn<Lab["gate"]>(async (job) => gates[job.attempt - 1]!),
    ready: vi.fn<Lab["ready"]>(async () => {}),
    close: vi.fn<Lab["close"]>(async () => {}),
  };
  return {
    disk: diskForTest(),
    identity: "config-v1",
    resolveBase: vi.fn(async () => "base"),
    lab,
    options,
  };
}

describe("night shift workflow", () => {
  it("runs all four agents, retries exactly one quality failure and soaks the new revision", async () => {
    const context = fixture([
      failedGate,
      { status: "PASSED", findings: "Gate OK" },
    ]);
    const shift = await runShift(context);
    const [job] = shift.jobs;
    expect(job).toMatchObject({
      phase: "CURED",
      attempt: 2,
      revision: "revision-2",
    });
    expect(job?.soaks.map(({ trials }) => trials.length)).toEqual([30, 30]);
    expect(context.lab.edit).toHaveBeenCalledTimes(2);
    expect(context.lab.edit.mock.calls[1]?.[1]).toContain(failedGate.findings);
    expect(context.lab.ready).toHaveBeenCalledTimes(1);
    expect(context.lab.close).not.toHaveBeenCalled();
    expect(shift.tests?.map(({ status }) => status)).toEqual([
      "FLAKY",
      "DETERMINISTIC_FAIL",
      "STABLE",
    ]);
    expect(
      readFileSync(
        join(context.disk.root, "runs", "morning-report.md"),
        "utf8",
      ),
    ).toContain("30/30");
    expect(await runShift(context)).toEqual(shift);
    expect(context.lab.publish).toHaveBeenCalledTimes(2);
    await expect(runShift({ ...context, identity: "changed" })).rejects.toThrow(
      "settings changed",
    );
  });

  it.each([
    ["failed twice", [failedGate, failedGate], 2],
    [
      "unavailable",
      [{ status: "UNAVAILABLE", findings: "No trusted scan receipt" }],
      1,
    ],
  ] as const)(
    "closes an honest draft when the gate is %s",
    async (_, gates, attempts) => {
      const context = fixture([...gates]);
      const shift = await runShift(context);
      expect(shift.jobs[0]).toMatchObject({
        phase: "NEEDS_HUMAN",
        attempt: attempts,
        reason: expect.stringContaining(gates.at(-1)!.findings),
      });
      expect(context.lab.close).toHaveBeenCalledTimes(1);
      expect(context.lab.ready).not.toHaveBeenCalled();
    },
  );

  it("does not soak an unsafe patch and logs the original rate and trace", async () => {
    const context = fixture();
    context.lab.inspect.mockResolvedValue(["src/billing/ledger.ts: protected"]);
    expect((await runShift(context)).jobs[0]).toMatchObject({
      phase: "NEEDS_HUMAN",
      reason: expect.stringContaining("src/billing"),
    });
    expect(context.lab.vitest).toHaveBeenCalledTimes(2);
    expect(context.lab.publish).not.toHaveBeenCalled();
    const log = readFileSync(
      join(context.disk.root, "runs", "night-shift.log"),
      "utf8",
    );
    expect(log).toContain("1/2 (50.00%)");
    expect(log).toContain("Exact stack");
  });

  it("retains progress after an interrupted soak and does not invoke Tirion again", async () => {
    const context = fixture();
    await expect(
      runShift({
        ...context,
        onSoak: async (_job: Job, run) => {
          if (run === 14) throw new Error("interrupt");
        },
      }),
    ).rejects.toThrow("interrupt");
    const at = isoNow();
    observeExit(context.disk, "worker stopped", at);
    const shift = await runShift(context);
    expect(shift.recoveries[0]).toMatchObject({
      crashAt: at,
      detail: expect.stringContaining("Run 15"),
    });
    const ids = context.lab.vitest.mock.calls.map(([id]) => id);
    expect(ids).toHaveLength(32);
    expect(new Set(ids).size).toBe(ids.length);
    expect(context.lab.edit).toHaveBeenCalledTimes(1);
    expect(context.lab.publish).toHaveBeenCalledTimes(1);
  });

  it("does not count a skipped or filtered-out test as a pass", async () => {
    const context = fixture();
    const normal = context.lab.vitest.getMockImplementation()!;
    context.lab.vitest.mockImplementation(async (id, job) =>
      job ? trial(id, [test(job.test.name, "not-run")]) : normal(id),
    );
    const { jobs } = await runShift(context);
    expect(jobs[0]?.reason).toContain("Soak stopped at 1/30");
    expect(context.lab.publish).not.toHaveBeenCalled();
  });

  it("fails closed if the sealed worktree changes or Tirion errors", async () => {
    const changed = fixture();
    changed.lab.verify.mockRejectedValue(new Error("sha mismatch"));
    expect((await runShift(changed)).jobs[0]?.reason).toContain(
      "Soak revision is unsafe",
    );
    const aborted = fixture();
    aborted.lab.edit.mockRejectedValue("stopped");
    expect((await runShift(aborted)).jobs[0]?.reason).toContain(
      "could not be verified: stopped",
    );
  });

  it("will not attribute a duplicate test name to one test", () => {
    expect(() =>
      classify([trial("1", [test("same", "fail"), test("same", "pass")])]),
    ).toThrow("Ambiguous");
  });

  it("holds the worker write lock until the holder exits", async () => {
    const { dir } = diskForTest();
    const lock = join(dir, "worker.sqlite");
    await withLock(lock, async () => {
      await expect(withLock(lock, async () => {})).rejects.toThrow(
        /locked|busy/i,
      );
    });
    await expect(withLock(lock, async () => "released")).resolves.toBe(
      "released",
    );
  });
});
