import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { guardDiff, type DiffFile } from "./guard.js";
import { needRevision, type GuardOptions, type Job } from "./model.js";

const exec = promisify(execFile);
export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec(
    "git",
    ["-c", "core.hooksPath=.nightflake-disabled-hooks", ...args],
    {
      cwd,
      timeout: 90_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );
  return stdout;
}

export function assertGitHubRemote(url: string, repository: string): void {
  const remote =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)\/?$/i.exec(
      url,
    )?.[1];
  if (
    remote?.replace(/\.git$/i, "").toLowerCase() !== repository.toLowerCase()
  ) {
    throw new Error(
      "Git push remote must match NIGHTFLAKE_GITHUB_REPO on github.com",
    );
  }
}

export class GitLab {
  private readonly trees = new Map<string, string>();
  constructor(
    readonly repo: string,
    readonly workspace: string,
  ) {
    mkdirSync(workspace, { recursive: true });
  }
  baselineDir(): string {
    return join(this.workspace, "baseline");
  }
  editDir(job: Job): string {
    return join(this.workspace, `${job.test.id}-edit`);
  }
  soakDir(job: Job): string {
    return join(this.workspace, `${job.test.id}-soak-${job.attempt}`);
  }

  private async detached(dir: string, revision: string): Promise<void> {
    if (!existsSync(dir))
      await git(this.repo, ["worktree", "add", "--detach", dir, revision]);
    if (revision !== (await git(dir, ["rev-parse", "HEAD"])).trim())
      throw new Error("Detached worktree revision changed");
    const modules = join(dir, "node_modules");
    if (!existsSync(modules)) {
      const source = join(this.repo, "node_modules");
      if (process.platform === "win32") {
        // Windows may deny junction creation. Publish a complete copy or none.
        const staging = `${dir}-dependencies.tmp`;
        rmSync(staging, { recursive: true, force: true });
        cpSync(source, staging, { recursive: true, dereference: true });
        renameSync(staging, modules);
      } else {
        symlinkSync(source, modules, "dir");
      }
    }
    // Ignore only the dependency directory; every other untracked path is contamination.
    const dirty = await git(dir, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignored=matching",
    ]);
    if (
      dirty
        .split("\0")
        .some((item) => item && !/^(?:!!|\?\?) node_modules\/?$/.test(item))
    ) {
      throw new Error(
        "Test worktree contains changes outside its pinned revision",
      );
    }
  }

  baseline(base: string): Promise<void> {
    return this.detached(this.baselineDir(), base);
  }
  verify(job: Job): Promise<void> {
    return this.detached(this.soakDir(job), needRevision(job));
  }

  async branch(job: Job, base: string): Promise<void> {
    const dir = this.editDir(job);
    if (!existsSync(dir))
      await git(this.repo, ["worktree", "add", "-b", job.branch, dir, base]);
    await this.validateEdit(job, base);
  }
  private async validateEdit(job: Job, base: string): Promise<string> {
    const dir = this.editDir(job);
    const head = (await git(dir, ["rev-parse", "HEAD"])).trim();
    const branch = (await git(dir, ["symbolic-ref", "HEAD"])).trim();
    if (
      head !== (job.revision ?? base) ||
      branch !== `refs/heads/${job.branch}`
    ) {
      throw new Error("Tirion worktree branch or commit changed unexpectedly");
    }
    return head;
  }

  async inspect(
    job: Job,
    base: string,
    options: GuardOptions,
  ): Promise<string[]> {
    const dir = this.editDir(job);
    const parent = await this.validateEdit(job, base);
    await git(dir, ["add", "-A", "--", "."]);
    const tree = (await git(dir, ["write-tree"])).trim();
    const names = (
      await git(dir, [
        "diff",
        "--name-status",
        "--no-renames",
        "-z",
        base,
        tree,
        "--",
      ])
    ).split("\0");
    const files: DiffFile[] = [];
    for (let i = 0; i + 1 < names.length; i += 2) {
      const status = names[i]!;
      const path = names[i + 1]!;
      const mode = (
        await git(dir, ["ls-tree", tree, "--", `:(literal)${path}`])
      ).slice(0, 6);
      const before =
        status === "A" ? "" : await git(dir, ["show", `${base}:${path}`]);
      const after =
        status === "D" || !mode.startsWith("100")
          ? ""
          : await git(dir, ["show", `${tree}:${path}`]);
      files.push({ path, status, mode, before, after });
    }
    const beforeTree = (
      await git(dir, ["rev-parse", `${parent}^{tree}`])
    ).trim();
    const reasons =
      tree === beforeTree
        ? ["Tirion did not produce a new patch"]
        : guardDiff(files, options);
    if (!reasons.length) this.trees.set(job.branch, tree);
    return reasons;
  }

  async seal(job: Job, base: string): Promise<string> {
    const tree = this.trees.get(job.branch);
    if (!tree) throw new Error("No inspected Git tree to seal");
    const dir = this.editDir(job);
    const parent = await this.validateEdit(job, base);
    const revision = (
      await git(dir, [
        "commit-tree",
        tree,
        "-p",
        parent,
        "-m",
        `Fix flaky Vitest test ${job.test.id}`,
      ])
    ).trim();
    await git(dir, [
      "update-ref",
      `refs/heads/${job.branch}`,
      revision,
      parent,
    ]);
    this.trees.delete(job.branch);
    return revision;
  }

  async push(job: Job, remote: string, repository: string): Promise<void> {
    const urls = (
      await git(this.repo, ["remote", "get-url", "--push", "--all", remote])
    )
      .trim()
      .split(/\r?\n/);
    if (urls.length !== 1) throw new Error("Expected one Git push URL");
    assertGitHubRemote(urls[0]!, repository);
    await git(this.repo, [
      "push",
      "--",
      remote,
      `${needRevision(job)}:refs/heads/${job.branch}`,
    ]);
  }
}
