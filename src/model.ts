export const SOAK_RUNS = 30;

export type Classification = "STABLE" | "FLAKY" | "DETERMINISTIC_FAIL";
export interface Observation {
  file: string;
  name: string;
  selector?: string;
  outcome: "pass" | "fail" | "not-run";
  failures: { signature: string; stack: string }[];
}
export interface Trial {
  id: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  tests: Observation[];
  error?: string;
}
export interface TestSummary {
  id: string;
  file: string;
  name: string;
  selector?: string;
  status: Classification;
  passes: number;
  failures: number;
  stacks: Observation["failures"];
}
export interface PullRequest {
  number: number;
  nodeId: string;
  url: string;
}
export interface GateResult {
  status: "PASSED" | "FAILED" | "UNAVAILABLE";
  findings: string;
  analysisId?: string;
}
export type JobPhase =
  | "NEW"
  | "EDITING"
  | "SOAK"
  | "PUBLISH"
  | "GATE"
  | "READY"
  | "CLOSE"
  | "CURED"
  | "NEEDS_HUMAN";
export interface Job {
  test: TestSummary;
  branch: string;
  phase: JobPhase;
  attempt: 1 | 2;
  revision?: string;
  pr?: PullRequest;
  gateStartedAt?: string;
  gates: GateResult[];
  soaks: { attempt: Job["attempt"]; trials: Trial[] }[];
  reason?: string;
}
export interface Recovery {
  crashAt?: string;
  lastCheckpointAt: string;
  resumedAt: string;
  detail: string;
}
export interface Shift {
  version: 1;
  epoch: string;
  identity: string;
  base: string;
  startedAt: string;
  checkpointAt: string;
  completedAt?: string;
  hunt: Trial[];
  tests?: TestSummary[];
  jobs: Job[];
  recoveries: Recovery[];
}
export interface GuardOptions {
  protectedPaths: string[];
  testOnly: boolean;
}
export interface ShiftOptions extends GuardOptions {
  huntRuns: number;
  intervalMs: number;
}
export interface Lab {
  baseline(base: string): Promise<void>;
  branch(job: Job, base: string): Promise<void>;
  vitest(id: string, job?: Job): Promise<Trial>;
  edit(job: Job, prompt: string): Promise<void>;
  inspect(job: Job, base: string, options: GuardOptions): Promise<string[]>;
  seal(job: Job, base: string): Promise<string>;
  verify(job: Job): Promise<void>;
  publish(job: Job): Promise<PullRequest>;
  gate(job: Job): Promise<GateResult>;
  ready(job: Job): Promise<void>;
  close(job: Job): Promise<void>;
}

export function flakeRate(test: TestSummary): string {
  return `${test.failures}/${test.passes + test.failures} (${((100 * test.failures) / (test.passes + test.failures)).toFixed(2)}%)`;
}

export function needPr(job: Job): PullRequest {
  if (!job.pr) throw new Error(`No pull request for ${job.branch}`);
  return job.pr;
}

export function needRevision(job: Job): string {
  if (!job.revision) throw new Error(`No verified revision for ${job.branch}`);
  return job.revision;
}
