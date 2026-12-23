# NightFlake

NightFlake is a crash-safe overnight Vitest flake hunter on Future AGI’s Omega framework. It does not call an LLM to classify tests, apply policy, or decide whether a quality gate passed. The four Omega agents have one deterministic action each; only the delegated Tirion repair uses a coding model.

## Hackathon Submission & Verified Evidence

- **Demo Video (2:07):** https://youtu.be/5yPcAIIV0LA
- **Live Dark Morning Report:** https://skfaizan-786.github.io/nightflake/report/
- **SonarQube Cloud (Quality Gate PASSED · 0 Open Issues · A/A/A · 90.1% Coverage):** https://sonarcloud.io/project/overview?id=SKfaizan-786_nightflake
- **Real Overnight Auto-Promoted PR #2:** https://github.com/SKfaizan-786/nightflake-target/pull/2
- **Target Fixture Repository:** https://github.com/SKfaizan-786/nightflake-target
- **Overnight Run Log & Markdown Report:** `runs/night-shift.log` and `runs/morning-report.md`

[![Watch the NightFlake Demo Video (2:07)](assets/nightflake-demo-thumbnail.png)](https://youtu.be/5yPcAIIV0LA)

| Highlight | Verified Result (`2026-12-22` overnight shift) |
| --- | --- |
| Untouched overnight hunting | `6h 41m 38s` (`80` Vitest runs, `2026-12-22T15:52:00Z` → `22:33:27Z`) |
| Total shift & soak runs | `110` runs (`80` hunter + `30` soak), `10h 57m 56s` wall span, `2` crash recoveries logged |
| Fixed & auto-promoted PR #2 | `WebhookClient` (`tests/webhookClient.test.ts`), `14/80 (17.50%) → 30/30 passed`, `+4 -3` diff, SonarQube Quality Gate `PASSED` |
| Honest "Needs Human" escalations | `TtlCache` (`13/80 = 16.25%`, refused when Tirion produced no new patch) and `Ledger` (`80/80 = 100%`, deterministic billing bug outside automated repair scope) |
| NightFlake `main` quality | `97/97` Vitest tests passing, `90.1%` coverage, `0.0%` duplication, `0` open SonarQube issues (`5 → 0` Reliability issues fixed with Tirion) |

## Run the keyless recovery test

Use Node.js 22.18+ on the Node 22 release line, or Node 24 LTS, with npm and Git on `PATH`.

```sh
npm ci
npm run test:pull-the-plug
npm run test:coverage
```

The pull-the-plug test uses a temporary Git repository, a deterministic flaky Vitest suite, a local stand-in for the Tirion CLI, and offline GitHub/Sonar effects. It kills a worker with a real OS signal **after soak Run 14 is committed to disk**, restarts the worker, and checks that Run 15 is next, the same repair reaches 30/30, and no completed side effect is repeated. Neither GitHub nor Sonar credentials are required. CI runs the same test.

## Run a live shift

1. Prepare a **dedicated clone of a trusted target GitHub repository**. Install its dependencies, including Vitest. Configure Git signing/identity as applicable and a noninteractive Git credential helper for pushes. The clone’s configured remote must match the GitHub repository in `.env`. NightFlake fetches the configured base branch and pins its commit for the shift; stage new dependencies between shifts, not within one.
2. Make `tirion` available on `PATH` (or set `NIGHTFLAKE_TIRION` to its executable). Configure Tirion’s headless model and workspace approvals for that dedicated clone. The worker calls `tirion --prompt` in a separate worktree; it cannot answer interactive prompts. Only explicitly allowlisted provider variables are forwarded from NightFlake. GitHub and Sonar credentials are not forwarded to Tirion or Vitest. Use a restricted service account: a local worktree and the diff guard are not a security boundary against a hostile repository or worker.
3. Copy `.env.example` to `.env`. Set target path, repository, GitHub token, Sonar project key and Sonar token. The GitHub token needs pull-request write and commit-status read; Git push needs repository contents write. Use a PAT or GitHub App credential for automated push/PR events; the workflow `GITHUB_TOKEN` does not start new workflows for most events. The Sonar runtime token needs Browse on the target project.
4. Set up CI-based analysis in SonarQube Cloud (disable automatic analysis for this project). In the target repository, install/configure the Sonar job from [the included workflow](.github/workflows/ci.yml), adapting build, coverage and scan arguments to the target. Set GitHub repository variables `SONAR_PROJECT_KEY` and `SONAR_ORGANIZATION`, optional `SONAR_HOST_URL`, and secret `SONAR_TOKEN`. Sonar must support PR analysis for that project. The job must analyze **drafts and every updated head** and publish the `NightFlake / Sonar task` status on the exact scanned SHA using the scanner’s Compute Engine task URL. The bundled workflow runs analysis/quality-gate checks on `main` when configured, and does not expose Sonar tokens to forks.

```sh
npm run build
npm start -- shift              # Start/resume today's manual UTC shift
npm start -- shift 2026-02-09   # Or use a specific epoch
npm start -- tick               # Run the most recently due UTC night, or resume an older unfinished one
```

Schedule `tick` every few minutes using cron, a systemd timer, or Task Scheduler. For example, from cron on a machine where `node` and `npm` are already on its `PATH`:

```cron
*/10 * * * * cd /absolute/path/to/nightflake && npm start -- tick
```

An epoch is the UTC date of its scheduled start (`NIGHTFLAKE_UTC_HOUR`, default `01:00`). Repeated ticks do not repeat a completed epoch. Hunter defaults to eight runs five minutes apart. Missed old nights are not backfilled, but the oldest unfinished shift is resumed first. Keep `NIGHTFLAKE_HOME` on a local persistent disk outside the target repo, and use a different home for each target. SQLite is used only for crash-released scheduling and worker locks; checkpoints and telemetry are JSON.

## How the shift works

| Agent      | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hunter     | Runs the complete suite at the pinned base, with retries disabled. Each test observation records pass, fail, or not-run; exact stacks and failure signatures are persisted after each completed invocation. Only observed outcomes enter the denominator. Mixed outcomes are `FLAKY`, observed failures only are `DETERMINISTIC_FAIL`, and observed passes only are `STABLE`. `STABLE` is not proof of zero flakiness. Ambiguous duplicate file/name identities fail closed.                                                                                                                                         |
| Fixer      | Creates one deterministic branch per flake and passes its file/name, exact stacks and observed failure rate to Tirion. It inspects the indexed Git tree against the pinned base **before** any soak. Skip/focus/todo, waits, global timeout changes, deletions, special file modes and protected files are blocked. `src/billing/` is always protected; test-only mode defaults to on. A refusal is `NEEDS_HUMAN`, not a fake cure. The accepted immutable tree is tested in a separate detached worktree. Each soak must observe the exact test passing, 30 consecutive invocations, with retries disabled.         |
| Gatekeeper | Pushes without force or merge, reconciles a single draft PR, and resolves its exact revision’s Compute Engine task and Sonar analysis ID. A pass marks it ready for manual review. On a first failed gate, Tirion receives the recorded gate conditions and available PR issues once. That revision needs a new guard check and its own 30/30 soak. A second failed gate, an unavailable gate, or a refused retry closes the draft with a deduplicated explanation and records `NEEDS_HUMAN`. Sonar’s issue listing is PR-scoped, not revision-scoped; the report labels this separately from exact gate conditions. |
| Handover   | Atomically writes `runs/morning-report.md` and `report/index.html` (open locally, no assets or server required) with timings, runs, before/after evidence, PRs, Sonar results, unresolved cases, and crash/resume history.                                                                                                                                                                                                                                                                                                                                                                                           |

### Recovery and audit

- `state/<epoch>/shift.json` holds all run results and the job state; `omega.json` holds Omega’s completed-stage checkpoints. The local Tirion session store captures worker evidence. Timestamped JSON lines go to `runs/night-shift.log`.
- Writes use a flushed temporary file followed by rename. A run is counted once it is checkpointed. An **in-flight, uncheckpointed** Vitest invocation may be repeated; the guarantee is no repeated completed runs. A power loss can only be dated exactly when a surviving supervisor observed the worker’s exit. Otherwise the report gives the last checkpoint and exact resume time and labels crash time unknown.
- If a worker dies during a Tirion edit (before the guard seals a revision), NightFlake escalates the partially edited worktree instead of launching Tirion a second time. An interrupted soak resumes at the next checkpointed index without redoing the edit. Incomplete remote writes are reconciled by stable branch, PR identity, and an idempotent close marker. Do not edit a managed branch or PR while the shift owns it.
- The anti-cheat policy is intentionally conservative. It catches explicit suppression, common wait and global-timeout constructs, and forbidden Git paths before testing. It does not prove that an arbitrary patch preserves every assertion. Review all ready PRs; NightFlake never merges them. Store state, logs and reports privately: they can contain exact failure output and source locations.

The implementation follows Omega’s [39 — crash-safe workflow](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/39-crash-safe-workflow/index.mjs), [41 — nightly scheduled agent](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/41-nightly-scheduled-agent/index.mjs), and [52 — supervise CLI subagents](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/52-supervise-cli-subagents/index.mjs) patterns. Its npm dependencies use only the public `@future-agi` Omega package names.

## AI tools used

- **Tirion by Sonar** (`gpt-6.2-sol` and `gemini-3.5-flash-lite`) — built NightFlake and `nightflake-target`, fixed the 5 SonarQube Cloud Reliability issues, and runs headless (`tirion --prompt`) inside Omega's Fixer agent.
- **Google Gemini** — hackathon architecture brainstorming, documentation, and demo video scripting.
- **Antigravity + Remotion** — demo video assembly and README documentation edits.
