import { describe, expect, it, vi } from "vitest";
import type { Job } from "../src/model.js";
import { createRemote } from "../src/remote.js";

const epoch = Date.parse("2026-01-01T00:00:00Z");
const revision = "a".repeat(40);
const earlier = "b".repeat(40);
const branch = "nightflake/example/one";
const pr = {
  number: 7,
  nodeId: "PR_7",
  url: "https://github.com/example/nightflake/pull/7",
};
const config = {
  repository: "example/nightflake",
  baseBranch: "main",
  githubToken: "github-test",
  sonarToken: "sonar-test",
  sonarUrl: "https://sonar.example",
  sonarProject: "test_project",
  pollMs: 20,
  gateTimeoutMs: 100,
};
const repo = "/repos/example/nightflake";
const pull = {
  number: pr.number,
  node_id: pr.nodeId,
  html_url: pr.url,
  state: "open",
  draft: true,
  head: {
    sha: revision,
    ref: branch,
    repo: { full_name: "example/nightflake" },
  },
  base: { ref: "main" },
};
const sonarStatus = {
  context: "NightFlake / Sonar task",
  state: "success",
  target_url: "https://sonar.example/api/ce/task?id=ce_current",
};
const ceDone = {
  task: {
    status: "SUCCESS",
    analysisId: "analysis_current",
    componentKey: config.sonarProject,
    pullRequest: "7",
  },
};
const failedCondition = {
  status: "ERROR",
  metricKey: "new_coverage",
  comparator: "LT",
  errorThreshold: "85",
  actualValue: "72.3",
};

function job(overrides: Partial<Job> = {}): Job {
  return {
    test: {
      id: "t",
      file: "tests/a.test.ts",
      name: "a flaky test",
      status: "FLAKY",
      passes: 20,
      failures: 10,
      stacks: [],
    },
    branch,
    revision,
    pr,
    phase: "GATE",
    attempt: 1,
    gateStartedAt: new Date(epoch).toISOString(),
    gates: [],
    soaks: [],
    ...overrides,
  };
}

function harness(newConfig = {}, start = epoch) {
  const request = vi.fn<typeof fetch>();
  let time = start;
  const sleep = vi.fn(async (ms: number) => {
    time += ms;
  });
  const remote = createRemote(
    { ...config, ...newConfig },
    { fetch: request, now: () => time, sleep },
  );
  function respond(
    path: string,
    data: unknown,
    opts: {
      http?: number;
      method?: string;
      check?: (url: URL, init: RequestInit) => void;
    } = {},
  ) {
    request.mockImplementationOnce(async (input, init = {}) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe(path);
      expect(init.method).toBe(opts.method ?? "GET");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe(
        url.host === "api.github.com"
          ? "Bearer github-test"
          : "Bearer sonar-test",
      );
      opts.check?.(url, init);
      return new Response(JSON.stringify(data), { status: opts.http ?? 200 });
    });
  }
  return { request, sleep, remote, respond };
}

const statusPath = `${repo}/commits/${revision}/statuses`;

describe("GitHub PR lifecycle", () => {
  it("reconciles by same-repository head across all states and returns the exact draft without creating another", async () => {
    const { remote, respond, request } = harness();
    respond(`${repo}/pulls`, [pull], {
      check(url) {
        expect(url.searchParams.get("state")).toBe("all");
        expect(url.searchParams.get("head")).toBe(`example:${branch}`);
      },
    });
    await expect(remote.open(job({ pr: undefined }))).resolves.toEqual(pr);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("makes a new draft only if the head was not found", async () => {
    const { remote, respond } = harness();
    respond(`${repo}/pulls`, []);
    respond(`${repo}/pulls`, pull, {
      method: "POST",
      http: 201,
      check(_url, init) {
        expect(JSON.parse(String(init.body))).toMatchObject({
          head: branch,
          base: "main",
          draft: true,
        });
      },
    });
    await expect(remote.open(job())).resolves.toEqual(pr);
  });

  it("reconciles again if GitHub rejects creation during a race", async () => {
    const { remote, respond } = harness();
    respond(`${repo}/pulls`, []);
    respond(`${repo}/pulls`, {}, { method: "POST", http: 422 });
    respond(`${repo}/pulls`, [pull]);
    await expect(remote.open(job())).resolves.toEqual(pr);
  });

  it.each([
    [
      { ...pull, state: "closed", head: { ...pull.head, repo: null } },
      /already closed/,
    ],
    [{ ...pull, head: { ...pull.head, sha: earlier } }, /verified head/],
    [{ ...pull, draft: false }, /not a draft/],
    [{ ...pull, base: { ref: "unrelated" } }, /configured base/],
  ])(
    "does not use or duplicate an ineligible matching PR",
    async (found, error) => {
      const { remote, respond, request } = harness();
      respond(`${repo}/pulls`, [found]);
      await expect(remote.open(job())).rejects.toThrow(error);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("uses GraphQL to mark the exact draft ready and treats a completed mutation as idempotent", async () => {
    const { remote, respond, request } = harness();
    respond(`${repo}/pulls/7`, pull);
    respond(
      "/graphql",
      {
        data: {
          markPullRequestReadyForReview: {
            pullRequest: { id: pr.nodeId, isDraft: false },
          },
        },
      },
      {
        method: "POST",
        check(_url, init) {
          const body = JSON.parse(String(init.body));
          expect(body.query).toMatch(/markPullRequestReadyForReview/);
          expect(body.variables).toEqual({ id: pr.nodeId });
        },
      },
    );
    await remote.ready(job());
    respond(`${repo}/pulls/7`, { ...pull, draft: false });
    await remote.ready(job());
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("never marks a changed head ready and detects GraphQL errors within HTTP 200", async () => {
    const { remote, respond } = harness();
    respond(`${repo}/pulls/7`, {
      ...pull,
      head: { ...pull.head, sha: earlier },
    });
    await expect(remote.ready(job())).rejects.toThrow(/verified head/);
    respond(`${repo}/pulls/7`, pull);
    respond(
      "/graphql",
      { errors: [{ message: "Permission denied" }] },
      { method: "POST" },
    );
    await expect(remote.ready(job())).rejects.toThrow(/did not confirm/);
  });

  it("comments honestly and once even if close fails after the comment, then recognizes a closed PR", async () => {
    const { remote, respond, request } = harness();
    const closeJob = job({
      phase: "CLOSE",
      attempt: 2,
      reason: "Retry failed local verification before publishing.",
    });
    const trackedDraft = { ...pull, head: { ...pull.head, sha: earlier } };
    let saved = "";
    respond(`${repo}/pulls/7`, trackedDraft);
    respond(`${repo}/issues/7/comments`, []);
    respond(
      `${repo}/issues/7/comments`,
      {},
      {
        method: "POST",
        http: 201,
        check(_url, init) {
          saved = JSON.parse(String(init.body)).body;
          expect(saved).toContain(closeJob.reason);
          expect(saved).toContain("not recorded");
        },
      },
    );
    respond(`${repo}/pulls/7`, {}, { method: "PATCH", http: 503 });
    await expect(remote.close(closeJob)).rejects.toThrow(/503/);
    respond(`${repo}/pulls/7`, trackedDraft);
    respond(`${repo}/issues/7/comments`, [{ body: saved }]);
    respond(
      `${repo}/pulls/7`,
      { ...trackedDraft, state: "closed" },
      {
        method: "PATCH",
        check(_url, init) {
          expect(JSON.parse(String(init.body))).toEqual({ state: "closed" });
        },
      },
    );
    await remote.close(closeJob);
    respond(`${repo}/pulls/7`, { ...trackedDraft, state: "closed" });
    await remote.close(closeJob);
    expect(
      request.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
  });
});

describe("Sonar quality gate by exact commit and analysis", () => {
  it("polls only the attempt revision and follows its CE task to an analysis-ID-scoped gate", async () => {
    const { remote, respond, sleep, request } = harness();
    respond(statusPath, [{ ...sonarStatus, context: "SonarCloud" }]);
    respond(statusPath, [{ ...sonarStatus, state: "pending" }, sonarStatus]);
    respond(statusPath, [
      sonarStatus,
      {
        ...sonarStatus,
        target_url: "https://sonar.example/api/ce/task?id=ce_old",
      },
    ]);
    respond(
      "/api/ce/task",
      { task: { status: "PENDING" } },
      {
        check(url, init) {
          expect(url.searchParams.get("id")).toBe("ce_current");
          expect(init.signal).toBeInstanceOf(AbortSignal);
        },
      },
    );
    respond("/api/ce/task", { task: { status: "IN_PROGRESS" } });
    respond("/api/ce/task", ceDone);
    respond(
      "/api/qualitygates/project_status",
      { projectStatus: { status: "OK" } },
      {
        check(url) {
          expect([...url.searchParams]).toEqual([
            ["analysisId", "analysis_current"],
          ]);
        },
      },
    );
    const attempt1 = {
      status: "FAILED" as const,
      findings: "old analysis",
      analysisId: "analysis_old",
    };
    await expect(
      remote.gate(job({ attempt: 2, gates: [attempt1] })),
    ).resolves.toMatchObject({
      status: "PASSED",
      analysisId: "analysis_current",
    });
    expect(sleep).toHaveBeenCalledTimes(4);
    expect(request).toHaveBeenCalledTimes(7);
  });

  it("reports every non-passing condition exactly and paginates findings scoped to the PR", async () => {
    const { remote, respond } = harness();
    respond(statusPath, [sonarStatus]);
    respond("/api/ce/task", ceDone);
    const otherCondition = {
      status: "ERROR",
      metricKey: "new_duplicated_lines_density",
      comparator: "GT",
      errorThreshold: "3.5",
      actualValue: "4.7",
    };
    respond("/api/qualitygates/project_status", {
      projectStatus: {
        status: "ERROR",
        conditions: [
          failedCondition,
          { status: "OK", metricKey: "already_green" },
          otherCondition,
        ],
      },
    });
    const issues = [
      {
        key: "one",
        component: "test_project:tests/a.test.ts",
        rule: "typescript:S1234",
        line: 36,
        message: "Keep this full Sonar message.",
      },
      {
        key: "two",
        rule: "typescript:S5678",
        message: "Another exact message.",
        textRange: { startLine: 13, endLine: 16 },
      },
    ];
    for (const [index, issue] of issues.entries()) {
      respond(
        "/api/issues/search",
        { paging: { total: 2 }, issues: [issue] },
        {
          check(url) {
            expect(url.searchParams.get("p")).toBe(String(index + 1));
            expect(url.searchParams.get("componentKeys")).toBe(
              config.sonarProject,
            );
            expect(url.searchParams.get("pullRequest")).toBe("7");
          },
        },
      );
    }
    const result = await remote.gate(job());
    expect(result).toMatchObject({
      status: "FAILED",
      analysisId: "analysis_current",
    });
    const [conditionsText, issuesText] = result.findings.split("\n\n");
    expect(
      JSON.parse(conditionsText!.slice(conditionsText!.indexOf("["))),
    ).toEqual([failedCondition, otherCondition]);
    expect(JSON.parse(issuesText!.slice(issuesText!.indexOf("[")))).toEqual(
      issues,
    );
  });

  it("keeps the exact failed gate if PR issues cannot be read", async () => {
    const { remote, respond } = harness();
    respond(statusPath, [sonarStatus]);
    respond("/api/ce/task", ceDone);
    respond("/api/qualitygates/project_status", {
      projectStatus: { status: "ERROR", conditions: [failedCondition] },
    });
    respond("/api/issues/search", {}, { http: 403 });
    const result = await remote.gate(job());
    expect(result).toMatchObject({
      status: "FAILED",
      analysisId: "analysis_current",
    });
    expect(result.findings).toContain("72.3");
    expect(result.findings).toMatch(
      /issues scoped to this PR.*unavailable.*403/,
    );
  });

  it.each([
    "https://unrelated.example/api/ce/task?id=ce_current",
    "https://sonar.example.evil.test/api/ce/task?id=ce_current",
    "https://sonar.example/other/path?id=ce_current",
    "https://user@sonar.example/api/ce/task?id=ce_current",
    "https://sonar.example/api/ce/task?id=first&id=second",
    "https://sonar.example/api/ce/task?id=%2E%2E%2Fsecret",
  ])(
    "rejects malformed or foreign CE URLs without falling back to an older status: %s",
    async (target_url) => {
      const { remote, respond, request } = harness();
      respond(statusPath, [{ ...sonarStatus, target_url }, sonarStatus]);
      await expect(remote.gate(job())).resolves.toMatchObject({
        status: "UNAVAILABLE",
        findings: expect.stringMatching(/configured Sonar URL/),
      });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [{ status: "FAILED" }, /ended with FAILED/],
    [{ status: "SUCCESS" }, /no analysis ID/],
    [{ ...ceDone.task, componentKey: "other_project" }, /different project/],
    [{ ...ceDone.task, pullRequest: "8" }, /different pull request/],
  ])(
    "does not trust a failed, mismatched, or incomplete CE task",
    async (task, error) => {
      const { remote, respond, request } = harness();
      respond(statusPath, [sonarStatus]);
      respond("/api/ce/task", { task });
      await expect(remote.gate(job())).resolves.toMatchObject({
        status: "UNAVAILABLE",
        findings: expect.stringMatching(error),
      });
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("uses the persisted start time and caps the final poll wait at the deadline", async () => {
    const { remote, respond, sleep, request } = harness({}, epoch + 65);
    respond(statusPath, []);
    respond(statusPath, []);
    await expect(remote.gate(job())).resolves.toMatchObject({
      status: "UNAVAILABLE",
      findings: expect.stringMatching(/time budget exhausted/),
    });
    expect(sleep.mock.calls).toEqual([[20], [15]]);
    expect(request).toHaveBeenCalledTimes(2);
    await expect(remote.gate(job())).resolves.toMatchObject({
      status: "UNAVAILABLE",
    });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
