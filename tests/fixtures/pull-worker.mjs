import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileSubagentSessionStore } from '@future-agi/omega-core';
import { GitLab, git } from '../../dist/git.js';
import { Disk, withLock } from '../../dist/store.js';
import { runShift } from '../../dist/shift.js';
import { runTirion } from '../../dist/tirion.js';
import { childEnv, runVitest } from '../../dist/vitest.js';

const [, , root, epoch, stopAt] = process.argv;
const repo = join(root, 'repo');
const auditPath = join(root, 'audit.jsonl');
const disk = new Disk(root, epoch);
const gitLab = new GitLab(repo, join(root, 'worktrees'));
const vitestEntry = fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json')));
const tirionEntry = fileURLToPath(new URL('./fake-tirion.mjs', import.meta.url));
const pr = { number: 41, nodeId: 'fixture-PR-41', url: 'https://example.invalid/nightflake/pull/41' };

function record(event, fields = {}) {
  appendFileSync(auditPath, `${JSON.stringify({ event, ...fields })}\n`, { flush: true });
}

function jobFields(job) {
  return { name: job.test.name, branch: job.branch };
}

// The only remote seams below are fake. Fail visibly if a future workflow tries
// to use fetch instead; the temporary Git repository has no remote either.
globalThis.fetch = async () => {
  record('unexpected.network');
  throw new Error('Network access is forbidden in the pull-the-plug fixture');
};

const lab = {
  async baseline(base) {
    record('baseline', { base });
    await gitLab.baseline(base);
  },
  async branch(job, base) {
    record('branch', jobFields(job));
    await gitLab.branch(job, base);
  },
  async vitest(id, job) {
    record('vitest', { id, ...(job ? jobFields(job) : {}) });
    return runVitest(job ? gitLab.soakDir(job) : gitLab.baselineDir(), vitestEntry, 20_000, id, job);
  },
  async edit(job, prompt) {
    try {
      await runTirion({
        cwd: gitLab.editDir(job),
        stateDir: disk.dir,
        command: process.execPath,
        args: [tirionEntry],
        timeoutMs: 20_000,
        agentId: 'nightflake-pull-the-plug',
        env: childEnv({ PULL_PLUG_AUDIT: auditPath }),
      }, prompt);
    } catch (error) {
      console.error(error);
      const sessions = new FileSubagentSessionStore(join(disk.dir, 'tirion-sessions.json'));
      const history = await sessions.list().catch(() => []);
      console.error(history.map(session => ({ status: session.status, error: session.error,
        stderr: session.result?.evidence.stderrPreview })));
      throw error;
    }
  },
  async inspect(job, base, options) {
    record('inspect', jobFields(job));
    return gitLab.inspect(job, base, options);
  },
  async seal(job, base) {
    record('seal', jobFields(job));
    return gitLab.seal(job, base);
  },
  async verify(job) {
    record('verify', jobFields(job));
    try {
      await gitLab.verify(job);
    } catch (error) {
      const dir = gitLab.soakDir(job);
      console.error(error, await git(dir, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching']).catch(() => ''));
      throw error;
    }
  },
  async publish(job) {
    record('push', { ...jobFields(job), revision: job.revision });
    record('pr.open', { ...jobFields(job), number: pr.number });
    return pr;
  },
  async gate(job) {
    record('sonar.gate', { ...jobFields(job), number: job.pr.number });
    return { status: 'PASSED', findings: 'Fixture gate passed', analysisId: 'fixture-analysis' };
  },
  async ready(job) {
    record('pr.ready', { ...jobFields(job), number: job.pr.number });
  },
  async close(job) {
    record('pr.close', { ...jobFields(job), number: job.pr.number });
  },
};

await withLock(join(disk.dir, 'worker.lock'), () => runShift({
  disk,
  identity: 'pull-the-plug-fixture-v1',
  async resolveBase() {
    record('resolveBase');
    return (await git(repo, ['rev-parse', 'HEAD'])).trim();
  },
  lab,
  options: { huntRuns: 2, intervalMs: 0, testOnly: true, protectedPaths: ['billing'] },
  async onSoak(job, run) {
    if (run !== Number(stopAt)) return;
    // At this point the real Vitest child has exited and runShift has saved the
    // trial. Keep just the IPC channel alive; do not let the worker finish voluntarily.
    process.channel.ref();
    await new Promise((_, reject) => {
      process.send({ kind: 'soak.checkpoint', run, branch: job.branch }, error => {
        if (error) reject(error);
      });
    });
  },
}));
