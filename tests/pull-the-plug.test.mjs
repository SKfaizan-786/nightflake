import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { observeExit } from '../dist/shift.js';
import { Disk } from '../dist/store.js';
import { childEnv } from '../dist/vitest.js';

const fixture = new URL('./fixtures/', import.meta.url);
const epoch = 'pull-the-plug';
const allowedName = 'selects the primary label';
const billingName = 'selects the billing rate';
const stopAfter = 14;
const soakRuns = 30;

function setup(root) {
  const repo = join(root, 'repo');
  const env = childEnv({
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    OMEGA_HOME: join(root, 'omega-home'),
    // Reuse a fixture key across workers without needing hardlink privileges.
    OMEGA_STORE_KEY: randomBytes(32).toString('base64'),
  });
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 20_000 }).trim();
  mkdirSync(join(repo, 'tests'), { recursive: true });
  mkdirSync(join(repo, 'billing'));
  // The installed Vitest is resolved externally. A tracked empty marker lets
  // GitLab use each detached worktree without OS symlink/reparse-point privileges.
  mkdirSync(join(repo, 'node_modules'));
  writeFileSync(join(repo, 'node_modules', '.keep'), '');
  writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  writeFileSync(join(root, 'audit.jsonl'), '');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(repo, 'package.json'), '{"type":"module","private":true}\n');
  writeFileSync(join(repo, 'billing', 'rule.mjs'), 'export function selectRate(rates) { return rates[0]; }\n');
  // Vite's default ESM config loader writes a .vite-temp directory in the
  // nearest node_modules. Load this tiny CommonJS config without that artifact.
  writeFileSync(join(repo, 'vitest.config.cjs'), `module.exports = {
    cacheDir: ${JSON.stringify(join(root, 'vite-cache'))},
    resolve: { alias: { vitest: ${JSON.stringify(fileURLToPath(import.meta.resolve('vitest')))} } },
    test: {
      include: ['tests/target.test.mjs'],
      cache: false,
      fsModuleCache: false,
      pool: 'threads',
      maxWorkers: 1,
      fileParallelism: false,
    },
  };\n`);
  copyFileSync(new URL('target.test.mjs', fixture), join(repo, 'tests', 'target.test.mjs'));
  git('init', '--quiet', '--template=');
  git('config', 'user.name', 'Pull-the-plug fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git('add', '-f', 'node_modules/.keep');
  git('commit', '--quiet', '-m', 'Pin the nightly test fixture');
  return { git, env, base: git('rev-parse', 'HEAD') };
}

function launch(root, env, stopAt, timeoutMs) {
  const child = fork(new URL('pull-worker.mjs', fixture), [root, epoch, String(stopAt)], {
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    execArgv: ['--disable-warning=ExperimentalWarning'],
  });
  let output = '';
  let at;
  let timedOut = false;
  function capture(chunk) { output = (output + chunk).slice(-16_000); }
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  child.on('error', error => capture(`\n${error.stack}\n`));
  child.once('exit', () => { at = new Date().toISOString(); });
  const deadline = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, timeoutMs);
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    clearTimeout(deadline);
    resolve({ code, signal, at, timedOut, output });
  }));
  return { child, closed, notice: new Promise(resolve => child.once('message', resolve)) };
}

function expectSuccess(exit) {
  assert.equal(exit.timedOut, false, exit.output);
  assert.deepEqual([exit.code, exit.signal], [0, null], exit.output);
}

const parseAudit = text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const checkpointRuns = (job, count) => Array.from({ length: count }, (_, i) => `${job.test.id}:attempt-1:soak-${i + 1}`);

// This uses a real OS termination, not a thrown error or a mock subprocess.
test('resumes the killed worker at soak 15 without repeating durable work', { timeout: 415_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nf-plug-')));
  const workers = [];
  t.after(async () => {
    for (const { child } of workers) {
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL');
    }
    await Promise.all(workers.map(worker => worker.closed));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const { git, env, base } = setup(root);
  const disk = new Disk(root, epoch);
  const readAudit = () => readFileSync(join(root, 'audit.jsonl'), 'utf8');
  const start = (stopAt, timeoutMs) => {
    const worker = launch(root, env, stopAt, timeoutMs);
    workers.push(worker);
    return worker;
  };

  const first = start(stopAfter, 180_000);
  const notice = await Promise.race([first.notice, first.closed.then(exit => {
    const reasons = disk.load()?.jobs.map(({ test: { name }, phase, reason }) => ({ name, phase, reason }));
    assert.fail(`Worker exited before the Run ${stopAfter} checkpoint (code ${exit.code}, signal ${exit.signal}).\n${exit.output}\n${JSON.stringify(reasons)}\n${readAudit()}`);
  })]);
  const paused = disk.load();
  const active = paused?.jobs.find(job => job.test.name === allowedName);
  assert.equal(active?.phase, 'SOAK');
  assert.deepEqual(notice, { kind: 'soak.checkpoint', run: stopAfter, branch: active.branch });
  assert.deepEqual(active.soaks[0].trials.map(trial => trial.id), checkpointRuns(active, stopAfter));
  assert.ok(active.soaks[0].trials.every(trial => trial.ok && !trial.error));
  assert.equal(paused.completedAt, undefined);
  const priorAudit = readAudit();
  assert.equal(parseAudit(priorAudit).at(-1).event, 'assertion', 'the last subprocess finished at the soak checkpoint');

  assert.equal(first.child.kill('SIGKILL'), true, 'the OS accepted the kill request');
  const crashed = await first.closed;
  assert.equal(crashed.timedOut, false, crashed.output);
  // Windows emulates SIGKILL using TerminateProcess; some runtimes report its
  // status as exit code 1 instead of an observed Unix-style signal.
  if (process.platform === 'win32' && crashed.signal === null) assert.equal(crashed.code, 1, crashed.output);
  else assert.deepEqual([crashed.code, crashed.signal], [null, 'SIGKILL'], crashed.output);
  assert.ok(crashed.at >= paused.checkpointAt);
  assert.deepEqual(disk.load(), paused, 'OS kill left the Run 14 checkpoint intact');
  assert.equal(readAudit(), priorAudit);
  const crashDetail = `Worker ${first.child.pid} exited after SIGKILL, code ${crashed.code}, signal ${crashed.signal}`;
  observeExit(disk, crashDetail, crashed.at);

  expectSuccess(await start(0, 180_000).closed);
  const completed = disk.load();
  assert.ok(completed?.completedAt, 'the resumed shift completed');
  const cured = completed.jobs.find(job => job.test.name === allowedName);
  const refused = completed.jobs.find(job => job.test.name === billingName);
  assert.equal(completed.jobs.length, 2);
  assert.equal(completed.base, base);
  assert.deepEqual(completed.hunt, paused.hunt);
  assert.deepEqual(completed.hunt.map(trial => [trial.id, trial.ok, trial.error]), [
    ['hunt:1', false, undefined], ['hunt:2', true, undefined],
  ]);
  for (const job of [cured, refused]) {
    assert.deepEqual([job?.test.status, job?.test.passes, job?.test.failures], ['FLAKY', 1, 1]);
    assert.ok(job.test.stacks.some(({ stack }) => stack.includes('AssertionError')));
  }
  assert.equal(cured.phase, 'CURED', cured.reason);
  assert.equal(cured.revision, active.revision);
  assert.equal(cured.attempt, 1);
  assert.equal(cured.soaks.length, 1);
  const trials = cured.soaks[0].trials;
  assert.deepEqual(trials.map(trial => trial.id), checkpointRuns(cured, soakRuns));
  assert.deepEqual(trials.slice(0, stopAfter), active.soaks[0].trials);
  for (const trial of trials) {
    assert.equal(trial.ok, true);
    assert.equal(trial.error, undefined);
    assert.deepEqual(trial.tests.filter(test => test.outcome !== 'not-run').map(test => [test.name, test.outcome]), [
      [allowedName, 'pass'],
    ]);
  }
  assert.equal(cured.pr.number, 41);
  assert.deepEqual(cured.gates.map(gate => gate.status), ['PASSED']);
  assert.equal(git('rev-parse', cured.branch), cured.revision);
  assert.equal(git('rev-parse', `${cured.revision}^`), base);
  assert.equal(git('diff', '--name-only', base, cured.revision), 'tests/target.test.mjs');
  assert.equal(refused.phase, 'NEEDS_HUMAN');
  assert.match(refused.reason, /Anti-cheat guard refused the patch:\s+billing\/rule\.mjs: protected path/);
  assert.deepEqual([refused.revision, refused.pr, refused.soaks, refused.gates], [undefined, undefined, [], []]);
  assert.equal(git('rev-parse', refused.branch), base, 'the guarded billing patch was never sealed');
  assert.equal(git('remote'), '', 'no real remote is configured');

  const auditText = readAudit();
  assert.ok(auditText.startsWith(priorAudit), 'resume preserved the append-only audit');
  const audit = parseAudit(auditText);
  const groups = Object.groupBy(audit, row => row.event);
  assert.deepEqual(Object.fromEntries(Object.entries(groups).map(([event, rows]) => [event, rows.length])), {
    resolveBase: 1, baseline: 1, vitest: 2 + soakRuns, assertion: 4 + soakRuns,
    branch: 2, edit: 2, inspect: 2, seal: 1, verify: soakRuns + 1,
    push: 1, 'pr.open': 1, 'sonar.gate': 1, 'pr.ready': 1,
  });
  assert.deepEqual(groups.baseline, [{ event: 'baseline', base }]);
  assert.deepEqual(groups.vitest.map(row => row.id), ['hunt:1', 'hunt:2', ...checkpointRuns(cured, soakRuns)]);
  const firstResumedTrial = parseAudit(auditText.slice(priorAudit.length)).find(row => row.event === 'vitest');
  assert.deepEqual(firstResumedTrial, { event: 'vitest', id: checkpointRuns(cured, stopAfter + 1).at(-1),
    branch: cured.branch, name: allowedName });
  for (const event of ['branch', 'edit', 'inspect']) {
    assert.deepEqual(groups[event].map(row => row.name).sort(), [allowedName, billingName].sort());
  }
  assert.deepEqual(groups.edit.map(row => row.file).sort(), ['billing/rule.mjs', 'tests/target.test.mjs']);
  for (const event of ['seal', 'verify', 'push', 'pr.open', 'sonar.gate', 'pr.ready']) {
    assert.ok(groups[event].every(row => row.branch === cured.branch), `${event}: only the allowed branch`);
  }
  assert.equal(groups.push[0].revision, cured.revision);
  assert.deepEqual(audit.filter(row => ['push', 'pr.open', 'sonar.gate', 'pr.ready'].includes(row.event)).map(row => row.event),
    ['push', 'pr.open', 'sonar.gate', 'pr.ready']);
  for (const name of [allowedName, billingName]) {
    assert.deepEqual(groups.assertion.filter(row => row.worktree === 'baseline' && row.name === name).map(row => row.ordinal), [1, 2]);
  }
  assert.deepEqual(groups.assertion.filter(row => row.worktree !== 'baseline'), trials.map((_, i) => ({
    event: 'assertion', name: allowedName, worktree: `${cured.test.id}-soak-1`, ordinal: i + 1,
  })));

  assert.equal(completed.recoveries.length, 1);
  const [recovery] = completed.recoveries;
  assert.equal(recovery.crashAt, crashed.at);
  assert.equal(recovery.lastCheckpointAt, paused.checkpointAt);
  assert.ok(recovery.resumedAt >= crashed.at && recovery.resumedAt <= completed.completedAt);
  assert.equal(recovery.detail, `${crashDetail}; resuming from soak Run 15`);
  const evidenceFiles = ['runs/morning-report.md', 'report/index.html', 'runs/night-shift.log'];
  const readEvidence = () => evidenceFiles.map(path => readFileSync(join(root, path), 'utf8'));
  const evidence = readEvidence();
  const times = [['Crash at', crashed.at], ['Last checkpoint at', paused.checkpointAt], ['Resumed at', recovery.resumedAt]];
  const [markdown, html, log] = evidence;
  for (const [label, value] of times) {
    assert.ok(markdown.includes(`**${label}:** ${value}`), `Markdown has the exact ${label} value`);
    assert.ok(html.includes(`<dt>${label}:</dt><dd class="wordbreak">${value}</dd>`), `HTML has the exact ${label} value`);
  }
  for (const report of [markdown, html]) {
    assert.ok(report.includes(recovery.detail));
    assert.ok(report.includes('30/30 passed'));
    assert.ok(report.includes('billing/rule.mjs: protected path'));
    assert.ok(report.includes(cured.pr.url));
  }
  const events = parseAudit(log);
  assert.deepEqual(events.filter(row => row.event === 'soak.checkpoint').map(row => [row.run, row.ok]),
    trials.map((_, i) => [i + 1, true]));
  const resumes = events.filter(row => row.event === 'shift.resume');
  assert.equal(resumes.length, 1);
  for (const [key, value] of Object.entries(recovery)) assert.equal(resumes[0][key], value);

  expectSuccess(await start(0, 30_000).closed);
  assert.deepEqual(disk.load(), completed, 'invoking the completed epoch does not change the shift');
  assert.equal(readAudit(), auditText, 'no new test or remote side effects on a completed invocation');
  assert.deepEqual(readEvidence(), evidence);
  t.diagnostic(`${crashDetail} at ${crashed.at}; resumed at ${recovery.resumedAt}, first trial: ${firstResumedTrial.id}`);
});
