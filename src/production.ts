import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Config } from "./config.js";
import { assertGitHubRemote, git, GitLab } from "./git.js";
import type { Lab } from "./model.js";
import { createRemote } from "./remote.js";
import type { Disk } from "./store.js";
import { runTirion } from "./tirion.js";
import { runVitest } from "./vitest.js";

export function production(
  config: Config,
  disk: Disk,
): { lab: Lab; resolveBase: () => Promise<string> } {
  const { repo, vitest, remote, remoteConfig } = config;
  if (!existsSync(vitest))
    throw new Error(
      `Vitest not installed at ${vitest}; install the target's dependencies first`,
    );
  const nesting = relative(repo, config.root);
  if (
    !isAbsolute(nesting) &&
    nesting !== ".." &&
    !nesting.startsWith(`..${sep}`)
  ) {
    throw new Error("NightFlake home must be outside the target repo");
  }
  const gitLab = new GitLab(repo, join(disk.dir, "worktrees"));
  const service = createRemote(remoteConfig);
  return {
    resolveBase: async () => {
      const url = (await git(repo, ["remote", "get-url", remote])).trim();
      assertGitHubRemote(url, remoteConfig.repository);
      await git(repo, [
        "check-ref-format",
        `refs/heads/${remoteConfig.baseBranch}`,
      ]);
      await git(repo, [
        "fetch",
        "--no-tags",
        "--",
        remote,
        `refs/heads/${remoteConfig.baseBranch}`,
      ]);
      return (await git(repo, ["rev-parse", "FETCH_HEAD^{commit}"])).trim();
    },
    lab: {
      baseline: (base) => gitLab.baseline(base),
      branch: (job, base) => gitLab.branch(job, base),
      vitest: (id, job) =>
        runVitest(
          job ? gitLab.soakDir(job) : gitLab.baselineDir(),
          vitest,
          config.testTimeoutMs,
          id,
          job,
        ),
      edit: (job, prompt) =>
        runTirion(
          {
            cwd: gitLab.editDir(job),
            stateDir: disk.dir,
            command: config.tirion,
            args: [],
            env: config.envForTirion,
            timeoutMs: config.editTimeoutMs,
            agentId: job.attempt === 1 ? "fixer" : "gatekeeper",
          },
          prompt,
        ),
      inspect: (job, base, options) => gitLab.inspect(job, base, options),
      seal: (job, base) => gitLab.seal(job, base),
      verify: (job) => gitLab.verify(job),
      publish: async (job) => {
        await gitLab.push(job, remote, remoteConfig.repository);
        return service.open(job);
      },
      gate: (job) => service.gate(job),
      ready: (job) => service.ready(job),
      close: (job) => service.close(job),
    },
  };
}
