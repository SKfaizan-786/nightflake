import { join } from "node:path";
import { flakeRate, SOAK_RUNS } from "./model.js";
import type { Job, Shift, TestSummary, Trial } from "./model.js";
import { atomicWrite } from "./store.js";

function duration(shift: Shift): string {
  const elapsed =
    Date.parse(shift.completedAt ?? shift.checkpointAt) -
    Date.parse(shift.startedAt);
  if (!Number.isFinite(elapsed) || elapsed < 0) return "Unknown";
  const seconds = Math.floor(elapsed / 1000);
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
}

function rate(test: TestSummary): string {
  return test.passes + test.failures > 0 ? flakeRate(test) : "0/0 (unknown)";
}

function incomplete(trial: Trial): boolean {
  return (
    Boolean(trial.error) ||
    !trial.tests.length ||
    trial.tests.some((test) => test.outcome === "not-run") ||
    (!trial.ok && !trial.tests.some((test) => test.outcome === "fail"))
  );
}

function soakSummary(job: Job, round: Job["soaks"][number]): string {
  let passed = 0;
  let unsuccessful = 0;
  let missing = 0;
  for (const trial of round.trials) {
    const targets = trial.tests.filter(
      (test) => test.file === job.test.file && test.name === job.test.name,
    );
    if (
      trial.error ||
      targets.length !== 1 ||
      targets[0]?.outcome === "not-run"
    )
      missing++;
    else if (trial.ok && targets[0]?.outcome === "pass") passed++;
    else unsuccessful++;
  }
  const notes = [
    `${passed}/${SOAK_RUNS} passed`,
    `${round.trials.length} recorded`,
    unsuccessful ? `${unsuccessful} unsuccessful` : "",
    missing ? `${missing} incomplete (missing a usable target result)` : "",
    round.trials.length < SOAK_RUNS
      ? `fewer than ${SOAK_RUNS} trials recorded`
      : "",
  ];
  return `Attempt ${round.attempt}: ${notes.filter(Boolean).join("; ")}.`;
}

function describe(shift: Shift) {
  const tests = shift.tests ?? [];
  const soakCount = shift.jobs.reduce(
    (sum, job) =>
      sum + job.soaks.reduce((count, round) => count + round.trials.length, 0),
    0,
  );
  const incompleteHunts = shift.hunt.filter(incomplete).length;
  const jobIds = new Set(shift.jobs.map((job) => job.test.id));
  return {
    tests,
    fixed: shift.jobs.filter((job) => job.phase === "CURED"),
    unresolved: [
      ...shift.jobs
        .filter((job) => job.phase === "NEEDS_HUMAN")
        .map((job) => ({
          test: job.test,
          reason: job.reason ?? "No reason recorded.",
          job,
        })),
      ...tests
        .filter(
          (test) =>
            test.status === "DETERMINISTIC_FAIL" && !jobIds.has(test.id),
        )
        .map((test) => ({
          test,
          reason:
            "Automatic repair refused: deterministic failure. Production and billing fixes are outside the automated repair scope.",
          job: undefined,
        })),
    ],
    pending: shift.jobs.filter(
      (job) => job.phase !== "CURED" && job.phase !== "NEEDS_HUMAN",
    ),
    metrics: [
      ["Total runs", String(shift.hunt.length + soakCount)],
      ["Hunter runs", String(shift.hunt.length)],
      ["Soak runs (all attempts)", String(soakCount)],
      ["Duration", duration(shift)],
    ] as const,
    times: [
      ["Started at", shift.startedAt],
      [
        shift.completedAt ? "Completed at" : "Last checkpoint at",
        shift.completedAt ?? shift.checkpointAt,
      ],
    ] as const,
    huntWarning: incompleteHunts
      ? `${incompleteHunts} incomplete hunter trial(s) (command error, no observations, or not-run tests). Flake rates use only observed passes and failures.`
      : undefined,
  };
}

function gateLines(job: Job): string[] {
  return job.gates.length
    ? job.gates.map((gate, index) => {
        const number = job.gates.length > 1 ? ` ${index + 1}` : "";
        return `Sonar gate${number}: ${gate.status}${gate.findings ? ` — ${gate.findings}` : ""}${gate.analysisId ? ` (analysis ${gate.analysisId})` : ""}`;
      })
    : ["Sonar gate: Not recorded"];
}

function recoveryTimes(recovery: Shift["recoveries"][number]) {
  return [
    ["Crash at", recovery.crashAt ?? "Unknown (not observed)"],
    ["Last checkpoint at", recovery.lastCheckpointAt],
    ["Resumed at", recovery.resumedAt],
  ] as const;
}

function prHref(raw: string): string | undefined {
  if (!/^https?:\/\//i.test(raw) || /[\s\\]/.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (url.username || url.password || /[\u0000-\u001f\u007f]/.test(raw))
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function html(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function md(value: string): string {
  return html(value)
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_\[\]~|!]/g, "\\$&");
}

function fenced(stack: string): string {
  let length = 3;
  for (const match of stack.matchAll(/`+/g))
    length = Math.max(length, match[0].length + 1);
  const fence = "`".repeat(length);
  return `${fence}text\n${stack}${stack.endsWith("\n") ? "" : "\n"}${fence}`;
}

function mdPr(job: Job): string {
  if (!job.pr) return "PR not recorded";
  const url = prHref(job.pr.url);
  const number = md(String(job.pr.number));
  const destination = url?.replaceAll("&", "&amp;").replace(/[()]/g, "\\$&");
  return destination
    ? `[#${number}](${destination})`
    : `#${number} (invalid URL omitted)`;
}

function testTitle(test: TestSummary): string {
  return `${test.name} — ${test.file}`;
}

function classification(test: TestSummary, shift: Shift): string {
  return `${test.status} · ${test.passes} passed, ${test.failures} failed · ${rate(test)}${
    test.passes + test.failures < shift.hunt.length
      ? ` · observed in ${test.passes + test.failures}/${shift.hunt.length} hunter runs`
      : ""
  }`;
}

export function renderMarkdown(shift: Shift): string {
  const data = describe(shift);
  const lines = [
    "# NightFlake Morning Report",
    "",
    `Shift **${md(shift.epoch)}** · ${shift.completedAt ? "Complete" : "In progress"} · Base: ${md(shift.base)}`,
    "",
    ...[...data.metrics, ...data.times].map(
      ([label, value]) => `- **${label}:** ${md(value)}`,
    ),
    "",
    "Run totals include all recorded trials, including unsuccessful attempts. An interrupted, uncheckpointed run is not counted.",
    ...(data.huntWarning ? ["", `> ${data.huntWarning}`] : []),
    "",
    "## Fixed pull requests",
    "",
  ];
  if (!data.fixed.length) lines.push("No fixes recorded.", "");
  for (const job of data.fixed) {
    lines.push(
      `### ${md(testTitle(job.test))}`,
      "",
      `- Pull request: ${mdPr(job)}`,
      `- Before flake rate: ${rate(job.test)}`,
      ...job.soaks.map(
        (round) => `- After soak — ${md(soakSummary(job, round))}`,
      ),
      ...(job.soaks.length ? [] : ["- No soak results recorded."]),
      ...gateLines(job).map((line) => `- ${md(line)}`),
      "",
    );
  }
  lines.push("## Needs human", "");
  if (!data.unresolved.length) lines.push("No unresolved fixes recorded.", "");
  for (const { test, reason, job } of data.unresolved) {
    lines.push(
      `### ${md(testTitle(test))}`,
      "",
      `- Hunter flake rate: ${rate(test)}`,
      `- Reason: ${md(reason)}`,
      ...(job
        ? job.soaks.map((round) => `- ${md(soakSummary(job, round))}`)
        : []),
      ...(job?.gates.length
        ? gateLines(job).map((line) => `- ${md(line)}`)
        : []),
      "",
      "**Original hunter stacks**",
      "",
    );
    if (!test.stacks.length) lines.push("No original stack was captured.", "");
    for (const { stack } of test.stacks) lines.push(fenced(stack), "");
  }
  if (data.pending.length) {
    lines.push("## Work in progress", "");
    for (const job of data.pending) {
      lines.push(
        `### ${md(testTitle(job.test))}`,
        "",
        `- Phase: ${md(job.phase)}`,
        ...(job.reason ? [`- Reason: ${md(job.reason)}`] : []),
        ...job.soaks.map((round) => `- ${md(soakSummary(job, round))}`),
        ...(job.gates.length
          ? gateLines(job).map((line) => `- ${md(line)}`)
          : []),
        "",
      );
    }
  }
  lines.push("## Hunter classifications", "");
  if (!data.tests.length)
    lines.push(
      shift.tests
        ? "No tests classified."
        : "Classifications not yet recorded.",
      "",
    );
  for (const test of data.tests)
    lines.push(`- ${md(testTitle(test))}: ${md(classification(test, shift))}`);
  if (data.tests.length) lines.push("");
  lines.push("## Crash and recovery", "");
  if (!shift.recoveries.length) lines.push("No recoveries recorded.", "");
  for (const [index, recovery] of shift.recoveries.entries()) {
    lines.push(
      `### Recovery ${index + 1}`,
      "",
      ...recoveryTimes(recovery).map(
        ([label, value]) => `- **${label}:** ${md(value)}`,
      ),
      `- **Detail:** ${md(recovery.detail)}`,
      "",
    );
  }
  return lines.join("\n");
}

const style = `
:root{color-scheme:dark;--ink:#f1f5ff;--muted:#acb8d2;--border:#2b3b55;--panel:#131f33;--mint:#7fe5cc;--amber:#ffcf84}
*{box-sizing:border-box}
body{margin:0;background:#0c1525 radial-gradient(ellipse at 15% 0%,#243655,transparent 36rem);color:var(--ink);font:1rem/1.6 system-ui,sans-serif}
main{max-width:70rem;padding:clamp(1rem,4vw,3rem);margin:auto}
header{padding:1rem 0 2rem}
h1,h2,h3,p,dl{margin:0}
h1{font-size:clamp(2.3rem,7vw,4.5rem);line-height:1.05;letter-spacing:-.045em;margin:.45rem 0 .85rem}
h2{margin-bottom:.85rem;font-size:1.5rem;letter-spacing:-.02em}
h3{font-size:1.04rem;line-height:1.4}
.eyebrow{color:var(--mint);font-size:.78rem;font-weight:700;letter-spacing:.16em;text-transform:uppercase}
.meta,.empty,dt,small{color:var(--muted)}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));gap:.75rem;margin:.5rem 0 1rem}
.metrics div,.card{min-width:0;background:var(--panel);border:1px solid var(--border);border-radius:.85rem;padding:1rem 1.15rem}
.metrics dd{margin:0;font-size:1.55rem;font-weight:700;font-variant-numeric:tabular-nums}
.times{display:flex;flex-wrap:wrap;gap:.4rem 1.5rem}
.times div{display:flex;flex-wrap:wrap;gap:0 .45rem}
dd{margin:0;font-variant-numeric:tabular-nums}
section{margin-top:2.25rem}
.card+.card{margin-top:.65rem}
.card p,.card details,.card dl{margin-top:.55rem}
.fixed{border-inline-start:.22rem solid var(--mint)}
.needs-human,.warning{border-inline-start:.22rem solid var(--amber)}
.warning{margin-top:.85rem;padding:.6rem .8rem;background:#2c2530;color:var(--amber)}
.text{white-space:pre-wrap;overflow-wrap:anywhere}
.wordbreak{overflow-wrap:anywhere}
a{color:var(--mint);text-underline-offset:.18em}
a:focus-visible,summary:focus-visible{outline:2px solid var(--mint);outline-offset:.2em}
summary{cursor:pointer;font-weight:600}
pre{margin:.65rem 0 0;padding:.75rem;max-width:100%;overflow-x:auto;tab-size:2;background:#0a1322;border-radius:.45rem;font-size:.86rem;color:#dde7fd}
ul{margin:.6rem 0 0;padding-inline-start:1.25rem}
.classifications{list-style:none;margin:0;padding:0}
.classifications li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.2rem .85rem;padding:.55rem 0;border-bottom:1px solid var(--border)}
@media (max-width:34rem){.card{padding:.85rem}.times{display:grid}.classifications li{display:block}.classifications small{display:block}}
`;

function hList(lines: string[]): string {
  return lines.length
    ? `<ul>${lines.map((line) => `<li class="text">${html(line)}</li>`).join("")}</ul>`
    : "";
}

function hTimes(times: readonly (readonly [string, string])[]): string {
  return `<dl class="times">${times
    .map(
      ([label, value]) =>
        `<div><dt>${html(label)}:</dt><dd class="wordbreak">${html(value)}</dd></div>`,
    )
    .join("")}</dl>`;
}

function hPr(job: Job): string {
  if (!job.pr) return "PR not recorded";
  const url = prHref(job.pr.url);
  const number = html(String(job.pr.number));
  return url
    ? `<a href="${html(url)}">#${number}</a>`
    : `#${number} (invalid URL omitted)`;
}

export function renderHtml(shift: Shift): string {
  const data = describe(shift);
  const fixed = data.fixed
    .map(
      (job) => `<article class="card fixed">
<h3 class="wordbreak">${html(testTitle(job.test))}</h3>
<p>Pull request: ${hPr(job)} · Before flake rate: <strong>${html(rate(job.test))}</strong></p>
${hList([
  ...(job.soaks.length
    ? job.soaks.map((round) => `After soak — ${soakSummary(job, round)}`)
    : ["No soak results recorded."]),
  ...gateLines(job),
])}
</article>`,
    )
    .join("\n");
  const unresolved = data.unresolved
    .map(
      ({ test, reason, job }) => `<article class="card needs-human">
<h3 class="wordbreak">${html(testTitle(test))}</h3>
<p>Hunter flake rate: <strong>${html(rate(test))}</strong></p>
<p class="text"><strong>Reason:</strong> ${html(reason)}</p>
${job ? hList([...job.soaks.map((round) => soakSummary(job, round)), ...(job.gates.length ? gateLines(job) : [])]) : ""}
${
  test.stacks.length
    ? `<details open><summary>Original hunter stacks (${test.stacks.length})</summary>
${test.stacks.map(({ stack }) => `<pre><code>${html(stack).replaceAll("\r", "&#13;")}</code></pre>`).join("\n")}</details>`
    : '<p class="empty">No original stack was captured.</p>'
}
</article>`,
    )
    .join("\n");
  const pending = data.pending
    .map(
      (job) => `<article class="card">
<h3 class="wordbreak">${html(testTitle(job.test))}</h3><p>Phase: ${html(job.phase)}</p>
${job.reason ? `<p class="text"><strong>Reason:</strong> ${html(job.reason)}</p>` : ""}
${hList([...job.soaks.map((round) => soakSummary(job, round)), ...(job.gates.length ? gateLines(job) : [])])}
</article>`,
    )
    .join("\n");
  const classifications = data.tests.length
    ? `<ul class="classifications">
${data.tests.map((test) => `<li class="wordbreak"><span>${html(testTitle(test))}</span><small>${html(classification(test, shift))}</small></li>`).join("\n")}
</ul>`
    : `<p class="empty">${shift.tests ? "No tests classified." : "Classifications not yet recorded."}</p>`;
  const recoveries = shift.recoveries
    .map(
      (recovery, index) => `<article class="card">
<h3>Recovery ${index + 1}</h3>${hTimes(recoveryTimes(recovery))}<p class="text">${html(recovery.detail)}</p>
</article>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>NightFlake Morning Report</title><style>${style}</style>
</head><body><main>
<header><p class="eyebrow">Night shift · Handover</p><h1>NightFlake Morning Report</h1>
<p class="meta wordbreak">Shift ${html(shift.epoch)} · ${shift.completedAt ? "Complete" : "In progress"} · Base: ${html(shift.base)}</p></header>
<dl class="metrics">${data.metrics.map(([label, value]) => `<div><dt>${html(label)}</dt><dd>${html(value)}</dd></div>`).join("")}</dl>
${hTimes(data.times)}
<p class="meta">Run totals include all recorded trials, including unsuccessful attempts. An interrupted, uncheckpointed run is not counted.</p>
${data.huntWarning ? `<p class="warning">${html(data.huntWarning)}</p>` : ""}
<section><h2>Fixed pull requests</h2>${fixed || '<p class="empty">No fixes recorded.</p>'}</section>
<section><h2>Needs human</h2>${unresolved || '<p class="empty">No unresolved fixes recorded.</p>'}</section>
${pending ? `<section><h2>Work in progress</h2>${pending}</section>` : ""}
<section><h2>Hunter classifications</h2>${classifications}</section>
<section><h2>Crash and recovery</h2>${recoveries || '<p class="empty">No recoveries recorded.</p>'}</section>
</main></body></html>
`;
}

export function writeReports(root: string, shift: Shift): void {
  const folder = join(root, "report");
  atomicWrite(join(root, "runs", "morning-report.md"), renderMarkdown(shift));
  atomicWrite(join(folder, "index.html"), renderHtml(shift));
}
