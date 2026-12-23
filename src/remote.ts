import { needPr, needRevision } from "./model.js";
import type { GateResult, Job, PullRequest } from "./model.js";

export interface RemoteConfig {
  repository: string;
  baseBranch: string;
  githubToken: string;
  sonarToken: string;
  sonarUrl: string;
  sonarProject: string;
  pollMs: number;
  gateTimeoutMs: number;
}

interface RemoteDeps {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface GithubPull {
  number: number;
  node_id: string;
  html_url: string;
  state: "open" | "closed";
  draft: boolean;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { ref: string };
}

interface CommitStatus {
  context: string;
  state: string;
  target_url: string | null;
}
interface SonarTask {
  status: string;
  analysisId?: string;
  componentKey?: string;
  pullRequest?: string;
}
interface SonarGate {
  status: string;
  conditions?: { status: string }[];
}
interface SonarIssue {
  key?: string;
  component?: string;
  message?: string;
  rule?: string;
  line?: number;
  textRange?: unknown;
}

const SONAR_CONTEXT = "NightFlake / Sonar task";
const CLOSE_MARKER = "<!-- nightflake:close -->";
const GITHUB = "https://api.github.com";
const GITHUB_PAGE = 100;
const SONAR_PAGE = 500;

class HttpError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`${path} returned HTTP ${status}`);
  }
}

class GateTimeout extends Error {}

function retryable(error: unknown): boolean {
  return (
    (error instanceof HttpError &&
      (error.status === 404 || error.status === 429 || error.status >= 500)) ||
    (error instanceof Error && error.name === "TimeoutError")
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createRemote(config: RemoteConfig, deps: RemoteDeps = {}) {
  const fetcher = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const [owner, repo, extra] = config.repository.split("/");
  const validSegment = (value: string | undefined) =>
    !!value && /^[\w.-]+$/.test(value) && value !== "." && value !== "..";
  if (!validSegment(owner) || !validSegment(repo) || extra !== undefined)
    throw new Error("Expected a GitHub owner/repository");
  if (
    !Number.isFinite(config.pollMs) ||
    config.pollMs <= 0 ||
    !Number.isFinite(config.gateTimeoutMs) ||
    config.gateTimeoutMs <= 0
  ) {
    throw new Error("Expected positive Sonar poll and gate timeouts");
  }
  const repoPath = `/repos/${owner}/${repo}`;
  const sonarBase = new URL(config.sonarUrl);
  if (
    sonarBase.protocol !== "https:" ||
    sonarBase.username ||
    sonarBase.password ||
    sonarBase.search ||
    sonarBase.hash
  ) {
    throw new Error(
      "Expected an HTTPS Sonar base URL without credentials, query, or fragment",
    );
  }
  let sonarPath = sonarBase.pathname;
  while (sonarPath.endsWith("/")) sonarPath = sonarPath.slice(0, -1);
  const cePath = `${sonarPath}/api/ce/task`;

  async function json<T>(
    url: URL,
    token: string,
    headers: Record<string, string>,
    method = "GET",
    body?: unknown,
    remaining?: () => number,
  ): Promise<T> {
    const left = remaining?.();
    if (left !== undefined && left <= 0) throw new GateTimeout();
    const response = await fetcher(url, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(Math.min(Math.ceil(left ?? 30_000), 30_000)),
    });
    if (!response.ok) throw new HttpError(response.status, url.pathname);
    let data: T;
    try {
      data = (await response.json()) as T;
    } catch {
      throw new Error(`${url.pathname} did not return JSON`);
    }
    if (remaining && remaining() <= 0) throw new GateTimeout();
    return data;
  }

  function github<T>(
    path: string,
    options: { method?: string; body?: unknown; remaining?: () => number } = {},
  ): Promise<T> {
    return json<T>(
      new URL(path, GITHUB),
      config.githubToken,
      {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      options.method,
      options.body,
      options.remaining,
    );
  }

  function sonar<T>(
    path: string,
    params: Record<string, string>,
    remaining: () => number,
  ): Promise<T> {
    const url = new URL(sonarBase.origin);
    url.pathname = `${sonarPath}${path}`;
    url.search = new URLSearchParams(params).toString();
    return json<T>(url, config.sonarToken, {}, "GET", undefined, remaining);
  }

  function headRepoMatches(pr: GithubPull): boolean {
    return (
      pr.head.repo?.full_name.toLowerCase() === config.repository.toLowerCase()
    );
  }

  function validateHead(pr: GithubPull, job: Job, revision?: string): void {
    if (
      pr.head.ref !== job.branch ||
      !headRepoMatches(pr) ||
      pr.base.ref !== config.baseBranch
    ) {
      throw new Error(
        `PR #${pr.number} does not target the configured base from ${config.repository}:${job.branch}`,
      );
    }
    if (revision !== undefined && pr.head.sha !== revision)
      throw new Error(
        `PR #${pr.number} does not have the verified head ${revision}`,
      );
  }

  function assertDraft(pr: GithubPull): void {
    if (pr.draft !== true) throw new Error(`PR #${pr.number} is not a draft`);
  }

  async function existingPull(job: Job): Promise<GithubPull | undefined> {
    const candidates: GithubPull[] = [];
    for (let page = 1; ; page++) {
      const params = new URLSearchParams({
        state: "all",
        head: `${owner}:${job.branch}`,
        per_page: String(GITHUB_PAGE),
        page: String(page),
      });
      const pulls = await github<GithubPull[]>(`${repoPath}/pulls?${params}`);
      candidates.push(
        ...pulls.filter(
          (pr) =>
            pr.head.ref === job.branch &&
            (headRepoMatches(pr) ||
              (pr.state === "closed" && pr.head.repo === null)),
        ),
      );
      if (pulls.length < GITHUB_PAGE) break;
    }
    const open = candidates.filter((pr) => pr.state === "open");
    if (open.length > 1)
      throw new Error(
        `More than one open PR for ${config.repository}:${job.branch}`,
      );
    return open[0] ?? candidates[0];
  }

  async function currentPull(job: Job): Promise<GithubPull> {
    const pr = needPr(job);
    const found = await github<GithubPull>(`${repoPath}/pulls/${pr.number}`);
    if (found.node_id !== pr.nodeId || found.number !== pr.number)
      throw new Error(
        `GitHub returned an unexpected identity for PR #${pr.number}`,
      );
    return found;
  }

  async function open(job: Job): Promise<PullRequest> {
    const revision = needRevision(job);
    let pr = await existingPull(job);
    if (!pr) {
      try {
        pr = await github<GithubPull>(`${repoPath}/pulls`, {
          method: "POST",
          body: {
            head: job.branch,
            base: config.baseBranch,
            draft: true,
            title: `NightFlake: stabilize ${job.test.name}`.slice(0, 250),
            body: "NightFlake is checking this proposed flake repair. It stays a draft until verification and the quality gate pass.",
          },
        });
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 422)) throw error;
        // GitHub may have accepted a previous/concurrent creation after our listing.
        pr = await existingPull(job);
        if (!pr) throw error;
      }
    }
    if (pr.state !== "open")
      throw new Error(
        `PR #${pr.number} for ${job.branch} is already closed; it will not be recreated`,
      );
    validateHead(pr, job, revision);
    assertDraft(pr);
    return { number: pr.number, nodeId: pr.node_id, url: pr.html_url };
  }

  async function ready(job: Job): Promise<void> {
    const revision = needRevision(job);
    const pr = await currentPull(job);
    if (pr.state !== "open")
      throw new Error(`PR #${pr.number} is already closed`);
    validateHead(pr, job, revision);
    if (pr.draft === false) return; // A previous mutation may have succeeded before our checkpoint.
    assertDraft(pr);
    const result = await github<{
      data?: {
        markPullRequestReadyForReview?: {
          pullRequest?: { id: string; isDraft: boolean };
        };
      };
      errors?: unknown[];
    }>("/graphql", {
      method: "POST",
      body: {
        query:
          "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id isDraft } } }",
        variables: { id: pr.node_id },
      },
    });
    const updated = result.data?.markPullRequestReadyForReview?.pullRequest;
    if (
      result.errors?.length ||
      updated?.id !== pr.node_id ||
      updated.isDraft !== false
    ) {
      throw new Error(
        `GitHub did not confirm PR #${pr.number} was marked ready`,
      );
    }
  }

  async function close(job: Job): Promise<void> {
    const pr = await currentPull(job);
    if (pr.state === "closed") return;
    // A retry can end locally before its revision is pushed; clean up the tracked draft, not an unpushed SHA.
    validateHead(pr, job);
    assertDraft(pr);
    const path = `${repoPath}/issues/${pr.number}/comments`;
    let commented = false;
    for (let page = 1; ; page++) {
      const comments = await github<{ body: string | null }[]>(
        `${path}?per_page=${GITHUB_PAGE}&page=${page}`,
      );
      commented = comments.some(({ body }) =>
        body?.startsWith(`${CLOSE_MARKER}\n`),
      );
      if (commented || comments.length < GITHUB_PAGE) break;
    }
    if (!commented) {
      const latest = job.gates.at(-1);
      // A persisted reason can include the entire scanner output; don't publish it in a GitHub comment.
      const headline = job.reason?.split(/\r?\n/, 1)[0]?.trim();
      const summary =
        headline && headline.length > 600
          ? `${headline.slice(0, 599)}…`
          : headline;
      const body = [
        CLOSE_MARKER,
        "",
        "NightFlake is closing this draft without marking it ready. It needs human review.",
        ...(summary ? ["", summary] : []),
        "",
        `Last recorded quality gate outcome: ${latest?.status ?? "not recorded"}.`,
      ].join("\n");
      await github(path, { method: "POST", body: { body } });
    }
    const updated = await github<GithubPull>(`${repoPath}/pulls/${pr.number}`, {
      method: "PATCH",
      body: { state: "closed" },
    });
    if (updated.state !== "closed")
      throw new Error(`GitHub did not confirm PR #${pr.number} was closed`);
  }

  function taskId(target: string | null): string {
    let url: URL;
    try {
      url = new URL(target ?? "");
    } catch {
      throw new Error("The Sonar commit status has no valid CE task URL");
    }
    const ids = url.searchParams.getAll("id");
    if (
      url.origin !== sonarBase.origin ||
      url.pathname !== cePath ||
      url.username ||
      url.password ||
      url.hash ||
      ids.length !== 1 ||
      !/^[\w-]+$/.test(ids[0] ?? "")
    ) {
      throw new Error(
        "The Sonar commit status does not point to a CE task at the configured Sonar URL",
      );
    }
    return ids[0]!;
  }

  async function revisionStatus(
    revision: string,
    remaining: () => number,
  ): Promise<CommitStatus | undefined> {
    for (let page = 1; ; page++) {
      // GitHub returns newest statuses first. Never fall back to an older status for this context.
      const statuses = await github<CommitStatus[]>(
        `${repoPath}/commits/${encodeURIComponent(revision)}/statuses?per_page=${GITHUB_PAGE}&page=${page}`,
        { remaining },
      );
      const status = statuses.find((item) => item.context === SONAR_CONTEXT);
      if (status || statuses.length < GITHUB_PAGE) return status;
    }
  }

  async function issueFindings(
    number: number,
    remaining: () => number,
  ): Promise<string> {
    const findings: SonarIssue[] = [];
    let incomplete: string | undefined;
    try {
      for (let page = 1; ; page++) {
        const response = await sonar<{
          issues: SonarIssue[];
          paging?: { total: number };
        }>(
          "/api/issues/search",
          {
            componentKeys: config.sonarProject,
            pullRequest: String(number),
            resolved: "false",
            p: String(page),
            ps: String(SONAR_PAGE),
          },
          remaining,
        );
        if (!Array.isArray(response.issues))
          throw new Error("Sonar did not return a PR issue list");
        findings.push(
          ...response.issues.map(
            ({ key, component, message, rule, line, textRange }) => ({
              key,
              component,
              message,
              rule,
              line,
              textRange,
            }),
          ),
        );
        const total = response.paging?.total;
        if (
          total === undefined
            ? response.issues.length < SONAR_PAGE
            : findings.length >= total
        )
          break;
        if (!response.issues.length)
          throw new Error(
            "Sonar stopped returning issues before the reported total",
          );
      }
    } catch (error) {
      incomplete =
        error instanceof GateTimeout || remaining() <= 0
          ? "gate time budget exhausted"
          : describe(error);
    }
    const scope =
      "Unresolved Sonar issues scoped to this PR (issue search is not tied to an analysis ID)";
    if (incomplete) {
      return `${scope}: ${findings.length ? `partial results; ${incomplete}\n${JSON.stringify(findings, null, 2)}` : `unavailable (${incomplete}).`}`;
    }
    return `${scope}:\n${JSON.stringify(findings, null, 2)}`;
  }

  async function gate(job: Job): Promise<GateResult> {
    const revision = needRevision(job);
    const pr = needPr(job);
    const started = job.gateStartedAt ? Date.parse(job.gateStartedAt) : Number.NaN;
    if (!Number.isFinite(started))
      return {
        status: "UNAVAILABLE",
        findings: "No valid persisted gate start time.",
      };
    const deadline = Math.min(started, now()) + config.gateTimeoutMs;
    const remaining = () => deadline - now();
    let stage = `waiting for the Sonar task status on ${revision}`;
    let analysisId: string | undefined;

    async function poll<T>(step: () => Promise<T | undefined>): Promise<T> {
      while (remaining() > 0) {
        try {
          const result = await step();
          if (result !== undefined) return result;
        } catch (error) {
          if (!retryable(error)) throw error;
        }
        const delay = Math.min(config.pollMs, remaining(), 2_147_483_647);
        if (delay > 0) await sleep(delay);
      }
      throw new GateTimeout();
    }

    try {
      const id = await poll(async () => {
        const status = await revisionStatus(revision, remaining);
        if (!status || status.state === "pending") return undefined;
        if (status.state !== "success")
          throw new Error(`The Sonar task commit status is ${status.state}`);
        return taskId(status.target_url);
      });
      stage = `waiting for Sonar Compute Engine task ${id}`;
      analysisId = await poll(async () => {
        const { task } = await sonar<{ task: SonarTask }>(
          "/api/ce/task",
          { id },
          remaining,
        );
        if (!task?.status)
          throw new Error("Sonar did not return a Compute Engine task");
        if (
          task.componentKey !== undefined &&
          task.componentKey !== config.sonarProject
        )
          throw new Error("The Sonar task belongs to a different project");
        if (
          task.pullRequest !== undefined &&
          String(task.pullRequest) !== String(pr.number)
        )
          throw new Error("The Sonar task belongs to a different pull request");
        if (task.status === "PENDING" || task.status === "IN_PROGRESS")
          return undefined;
        if (task.status !== "SUCCESS")
          throw new Error(
            `Sonar Compute Engine task ${id} ended with ${task.status}`,
          );
        if (!task.analysisId)
          throw new Error(
            `Sonar Compute Engine task ${id} returned no analysis ID`,
          );
        return task.analysisId;
      });
      stage = `waiting for the quality gate for Sonar analysis ${analysisId}`;
      const exactAnalysisId = analysisId;
      const { projectStatus } = await poll(() =>
        sonar<{ projectStatus: SonarGate }>(
          "/api/qualitygates/project_status",
          { analysisId: exactAnalysisId },
          remaining,
        ),
      );
      if (projectStatus?.status === "OK") {
        return {
          status: "PASSED",
          findings: `Sonar quality gate passed for analysis ${analysisId}.`,
          analysisId,
        };
      }
      if (
        projectStatus?.status !== "ERROR" &&
        projectStatus?.status !== "WARN"
      ) {
        throw new Error(
          `Sonar returned no usable gate result for analysis ${analysisId} (${projectStatus?.status ?? "missing status"})`,
        );
      }
      const conditions = projectStatus.conditions?.filter(
        ({ status }) => status !== "OK",
      );
      const gateFindings = `Sonar quality gate ${projectStatus.status} for analysis ${analysisId}.\nExact non-passing gate conditions:\n${conditions?.length ? JSON.stringify(conditions, null, 2) : "No non-passing conditions were returned."}`;
      return {
        status: "FAILED",
        findings: `${gateFindings}\n\n${await issueFindings(pr.number, remaining)}`,
        analysisId,
      };
    } catch (error) {
      const detail =
        error instanceof GateTimeout || remaining() <= 0
          ? `Sonar gate time budget exhausted while ${stage}.`
          : describe(error);
      return {
        status: "UNAVAILABLE",
        findings: detail,
        ...(analysisId === undefined ? {} : { analysisId }),
      };
    }
  }

  return { open, gate, ready, close };
}
