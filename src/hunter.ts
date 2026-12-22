import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  Job,
  Lab,
  Shift,
  ShiftOptions,
  TestSummary,
  Trial,
} from "./model.js";
import type { Disk } from "./store.js";

export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export function classify(trials: Trial[]): TestSummary[] {
  const tests = new Map<string, TestSummary>();
  for (const trial of trials) {
    const seen = new Set<string>();
    for (const observed of trial.tests) {
      if (observed.outcome === "not-run") continue;
      const id = digest(JSON.stringify([observed.file, observed.name])).slice(
        0,
        24,
      );
      if (seen.has(id))
        throw new Error(
          `Ambiguous Vitest test name: ${observed.file}: ${observed.name}`,
        );
      seen.add(id);
      const test = tests.get(id) ?? {
        id,
        file: observed.file,
        name: observed.name,
        selector: observed.selector,
        status: "STABLE",
        passes: 0,
        failures: 0,
        stacks: [],
      };
      if (observed.outcome === "pass") test.passes++;
      else test.failures++;
      for (const failure of observed.failures) {
        if (!test.stacks.some((signature) => signature.stack === failure.stack))
          test.stacks.push(failure);
      }
      tests.set(id, test);
    }
  }
  for (const test of tests.values()) {
    if (test.failures)
      test.status = test.passes ? "FLAKY" : "DETERMINISTIC_FAIL";
  }
  return [...tests.values()];
}

export async function hunt(
  shift: Shift,
  disk: Disk,
  lab: Lab,
  options: ShiftOptions,
): Promise<void> {
  if (shift.tests) return;
  await lab.baseline(shift.base);
  while (shift.hunt.length < options.huntRuns) {
    const prior = shift.hunt.at(-1);
    if (prior) {
      const wait =
        Date.parse(prior.finishedAt) + options.intervalMs - Date.now();
      if (wait > 0) await delay(wait);
    }
    const id = `hunt:${shift.hunt.length + 1}`;
    shift.hunt.push(await lab.vitest(id));
    disk.save(shift);
    disk.log("hunt.checkpoint", { id, ok: shift.hunt.at(-1)?.ok });
  }
  shift.tests = classify(shift.hunt);
  shift.jobs = shift.tests
    .filter((test) => test.status === "FLAKY")
    .map(
      (test): Job => ({
        test,
        branch: `nightflake/${shift.epoch}/${test.id}`,
        phase: "NEW",
        attempt: 1,
        gates: [],
        soaks: [],
      }),
    );
  disk.save(shift);
}
