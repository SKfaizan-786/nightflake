import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  Job,
  Observation,
  Shift,
  TestSummary,
  Trial,
} from "../src/model.js";
import { renderHtml, renderMarkdown, writeReports } from "../src/report.js";

const startedAt = "2026-04-20T01:10:04.123Z";
const completedAt = "2026-04-20T03:14:14.123Z";
const checkpointAt = "2026-04-20T02:10:13.123Z";
const crashAt = "2026-04-20T01:22:10.791Z";
const resumedAt = "2026-04-20T01:22:39.133Z";
const prUrl = "https://github.com/example/payment-demo/pull/42";
const original =
  'Error: expected value <ready> & got "waiting"\n    at first (tests/demo.test.ts:72:4)\n    at second (tests/demo.test.ts:89:3)';
const additional =
  "Error: diagnostic with embedded fence\r\n````\r\n    at alternate (tests/demo.test.ts:19:6)\r\n";
const deterministicStack =
  "Error: incorrect billing total\n    at calculateInvoice (src/billing.ts:7:12)";

function testSummary(
  id: string,
  status: TestSummary["status"],
  passes: number,
  failures: number,
  ...stacks: string[]
): TestSummary {
  return {
    id,
    file: `tests/${id}.test.ts`,
    name: id,
    status,
    passes,
    failures,
    stacks: stacks.map((stack, index) => ({
      stack,
      signature: String(index + 1),
    })),
  };
}

function observed(
  test: TestSummary,
  outcome: Observation["outcome"],
): Observation {
  return {
    file: test.file,
    name: test.name,
    outcome,
    failures: outcome === "fail" ? test.stacks : [],
  };
}

function trial(id: string, tests: Observation[], error?: string): Trial {
  return {
    id,
    startedAt,
    finishedAt: startedAt,
    tests,
    ok: !error && tests.every((t) => t.outcome === "pass"),
    error,
  };
}

function fixture(): Shift {
  const cured = testSummary(
    "reconnects",
    "FLAKY",
    3,
    1,
    "old connection stack",
  );
  const review = testSummary(
    "keeps selection",
    "FLAKY",
    2,
    2,
    original,
    additional,
  );
  const guarded = testSummary("displays charges", "FLAKY", 3, 1);
  const billing = testSummary(
    "rejects wrong invoice",
    "DETERMINISTIC_FAIL",
    0,
    4,
    deterministicStack,
  );
  const stable = testSummary("renders status", "STABLE", 4, 0);
  const failedRound = Array.from({ length: 30 }, (_, i) =>
    trial(`old-${i}`, [observed(cured, "pass")]),
  );
  const successfulRound = Array.from({ length: 30 }, (_, i) =>
    trial(`new-${i}`, [observed(cured, "pass")]),
  );
  const jobs: Job[] = [
    {
      test: cured,
      phase: "CURED",
      attempt: 2,
      branch: "cured",
      pr: { number: 42, nodeId: "pr-42", url: prUrl },
      gates: [
        { status: "FAILED", findings: "New branch coverage below threshold" },
        {
          status: "PASSED",
          findings: "Gate conditions satisfied",
          analysisId: "analysis-2",
        },
      ],
      soaks: [
        { attempt: 1, trials: failedRound },
        { attempt: 2, trials: successfulRound },
      ],
    },
    {
      test: review,
      phase: "NEEDS_HUMAN",
      attempt: 1,
      branch: "review",
      gates: [],
      reason: "Soak stopped at 2/30: expected test did not pass cleanly.",
      soaks: [
        {
          attempt: 1,
          trials: [
            trial("review-pass", [observed(review, "pass")]),
            trial("review-fail", [observed(review, "fail")]),
          ],
        },
      ],
    },
    {
      test: guarded,
      phase: "NEEDS_HUMAN",
      attempt: 1,
      branch: "guarded",
      gates: [],
      soaks: [],
      reason: "Anti-cheat guard refused a protected production/billing edit.",
    },
  ];
  return {
    version: 1,
    epoch: "demo",
    identity: "example/demo",
    base: "main",
    startedAt,
    checkpointAt,
    completedAt,
    hunt: [0, 1, 2, 3]
      .map((i) =>
        trial(`hunt-${i}`, [
          observed(cured, i === 0 ? "fail" : "pass"),
          observed(review, i < 2 ? "fail" : "pass"),
          observed(guarded, i === 2 ? "fail" : "pass"),
          observed(billing, "fail"),
          observed(stable, "pass"),
        ]),
      )
      .concat(
        trial("hunter-no-results", [], "Vitest exited before writing results"),
      ),
    tests: [cured, review, guarded, billing, stable],
    jobs,
    recoveries: [
      {
        crashAt,
        lastCheckpointAt: "2026-04-20T01:22:10.213Z",
        resumedAt,
        detail: "Supervisor observed process exit.",
      },
      {
        lastCheckpointAt: checkpointAt,
        resumedAt: "2026-04-20T02:17:00.976Z",
        detail: "No supervisor observation available.",
      },
    ],
  };
}

function htmlText(source: string): string {
  const entities: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&#13;": "\r",
  };
  return source.replace(
    /&(?:amp|lt|gt|quot|#39|#13);/g,
    (match) => entities[match] ?? match,
  );
}

const formats = [
  { format: "Markdown", render: renderMarkdown },
  { format: "HTML", render: renderHtml },
];

describe.each(formats)("$format handover", ({ render }) => {
  it("counts all recorded attempts and reports verified before and after evidence", () => {
    const output = render(fixture());
    for (const [label, value] of [
      ["Total runs", "67"],
      ["Hunter runs", "5"],
      ["Soak runs (all attempts)", "62"],
      ["Duration", "2h 4m 10s"],
    ] as const) {
      expect(output).toMatch(
        new RegExp(`${label.replace(/[()]/g, "\\$&")}[^\\n\\d]*${value}`),
      );
    }
    expect(output).toContain(startedAt);
    expect(output).toContain(completedAt);
    expect(output).toContain(prUrl);
    expect(output).toContain("Before flake rate:");
    expect(output).toContain("1/4 (25.00%)");
    expect(output).toContain("Attempt 1: 30/30 passed; 30 recorded.");
    expect(output).toContain("Attempt 2: 30/30 passed; 30 recorded.");
    expect(output).toContain(
      "Sonar gate 1: FAILED — New branch coverage below threshold",
    );
    expect(output).toContain(
      "Sonar gate 2: PASSED — Gate conditions satisfied (analysis analysis-2)",
    );
  });

  it("reports reasons and classifications without conflating failed and incomplete trials", () => {
    const output = render(fixture());
    expect(output).toContain("Needs human");
    expect(output).toContain(
      "Anti-cheat guard refused a protected production/billing edit.",
    );
    expect(output).toContain("2/4 (50.00%)");
    expect(output).toContain(
      "Soak stopped at 2/30: expected test did not pass cleanly.",
    );
    expect(output).toContain(
      "Attempt 1: 1/30 passed; 2 recorded; 1 unsuccessful; fewer than 30 trials recorded.",
    );
    expect(output).toContain(
      "Automatic repair refused: deterministic failure.",
    );
    expect(output).toContain("rejects wrong invoice");
    expect(output).toContain("No original stack was captured.");
    expect(output).toContain("4/4 (100.00%)");
    expect(output).toContain("FLAKY · 3 passed, 1 failed");
    expect(output).toContain("STABLE · 4 passed, 0 failed");
    expect(output).toContain("1 incomplete hunter trial(s)");
    expect(output).toContain("observed in 4/5 hunter runs");
  });

  it("preserves exact supervised times and does not substitute a checkpoint for an unknown crash time", () => {
    const output = render(fixture());
    expect(output).toContain(crashAt);
    expect(output).toContain(resumedAt);
    expect(output).toMatch(/Crash at[^\n]*Unknown \(not observed\)/);
    expect(output).toMatch(
      new RegExp(`Last checkpoint at[^\\n]*${checkpointAt}`),
    );
    expect(output).toContain("2026-04-20T02:17:00.976Z");
  });

  it("does not invent fixed, classified, or recovered data for an empty in-progress shift", () => {
    const shift = fixture();
    const output = render({
      ...shift,
      completedAt: undefined,
      jobs: [],
      hunt: [],
      tests: undefined,
      recoveries: [],
    });
    expect(output).toContain("In progress");
    expect(output).toContain("1h 0m 9s");
    expect(output).toContain("No fixes recorded.");
    expect(output).toContain("No unresolved fixes recorded.");
    expect(output).toContain("Classifications not yet recorded.");
    expect(output).toContain("No recoveries recorded.");
  });

  it("does not count ambiguous, missing, or skipped targets as passed soaks", () => {
    const shift = fixture();
    const test = shift.jobs[0]!.test;
    const pass = observed(test, "pass");
    shift.jobs = [
      {
        test,
        branch: "ongoing-soak",
        phase: "SOAK",
        attempt: 1,
        gates: [],
        soaks: [
          {
            attempt: 1,
            trials: [
              trial("passing", [pass]),
              trial("ambiguous", [pass, pass]),
              trial("missing", []),
              trial("skipped", [observed(test, "not-run")]),
              trial("command-error", [pass], "command error"),
            ],
          },
        ],
      },
    ];
    const output = render({ ...shift, completedAt: undefined });
    expect(output).toContain("Work in progress");
    expect(output).toContain("Phase: SOAK");
    expect(output).toContain(
      "1/30 passed; 5 recorded; 4 incomplete (missing a usable target result); fewer than 30 trials recorded.",
    );
  });
});

it("preserves each full original stack in a Markdown code fence and in visible HTML code text", () => {
  const shift = fixture();
  const markdown = renderMarkdown(shift);
  expect(markdown).toContain(`\`\`\`text\n${original}\n\`\`\``);
  expect(markdown).toContain(`\`\`\`\`\`text\n${additional}\`\`\`\`\``);
  expect(markdown).toContain(`\`\`\`text\n${deterministicStack}\n\`\`\``);
  const blocks = [
    ...renderHtml(shift).matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g),
  ].map((match) => htmlText(match[1]!));
  expect(blocks).toEqual([original, additional, deterministicStack]);
});

it("produces self-contained responsive HTML and treats dynamic text as text", () => {
  const shift = fixture();
  const hostile =
    '<script>injected</script><img src=x onerror=alert(1)> & "markup"';
  shift.epoch = hostile;
  shift.base = hostile;
  shift.jobs[0]!.test.name = hostile;
  shift.jobs[0]!.gates[0]!.findings = hostile;
  shift.jobs[1]!.reason = hostile;
  shift.jobs[1]!.test.stacks.push({
    signature: "hostile",
    stack: `\n${hostile}\n`,
  });
  shift.recoveries[0]!.detail = hostile;
  const output = renderHtml(shift);
  expect(output).toContain('<meta name="viewport"');
  expect(output).toContain("<style>");
  expect(output).toContain("@media");
  expect(output).not.toMatch(/<script\b|<img\b|<link\b/i);
  expect(output).toContain("\n&lt;script&gt;injected&lt;/script&gt;");
  expect(output).toContain("&amp; &quot;markup&quot;");
  const markdown = renderMarkdown(shift);
  expect(markdown).toContain("Shift **&lt;script&gt;");
  expect(markdown).toContain(`\`\`\`text\n\n${hostile}\n\`\`\``);
});

it.each([
  "javascript:alert(1)",
  "data:text/html,unsafe",
  "//example.org/pull/42",
  "https://user:secret@example.org/pull/42",
  "https://exa\tmple.org/pull/42",
  "https://[not-an-ip]/",
])("omits an unsafe or invalid PR URL: %s", (url) => {
  const shift = fixture();
  shift.jobs[0]!.pr!.url = url;
  for (const { render } of formats)
    expect(render(shift)).toContain("#42 (invalid URL omitted)");
  expect(renderHtml(shift)).not.toContain("href=");
  expect(renderMarkdown(shift)).not.toContain("[#42](");
});

it("renders valid PR URL contents safely in HTML attributes and Markdown link destinations", () => {
  const shift = fixture();
  shift.jobs[0]!.pr!.url = `${prUrl}?label=(release)&note="quoted"`;
  expect(renderHtml(shift)).toContain(
    `href="${prUrl}?label=(release)&amp;note=%22quoted%22"`,
  );
  expect(renderMarkdown(shift)).toContain(
    `[#42](${prUrl}?label=\\(release\\)&amp;note=%22quoted%22)`,
  );
});

it("writes and replaces both report files, leaving no temporary output", () => {
  const root = mkdtempSync(join(tmpdir(), "nightflake-report-"));
  try {
    const shift = fixture();
    const folder = join(root, "report");
    const markdown = join(root, "runs", "morning-report.md");
    writeReports(root, shift);
    expect(readFileSync(markdown, "utf8")).toBe(renderMarkdown(shift));
    expect(readFileSync(join(folder, "index.html"), "utf8")).toBe(
      renderHtml(shift),
    );
    const next = {
      ...shift,
      epoch: "next",
      completedAt: undefined,
      jobs: [],
      recoveries: [],
    };
    writeReports(root, next);
    expect(readFileSync(markdown, "utf8")).toBe(renderMarkdown(next));
    expect(readFileSync(join(folder, "index.html"), "utf8")).toBe(
      renderHtml(next),
    );
    expect(readdirSync(folder)).toEqual(["index.html"]);
    expect(readdirSync(join(root, "runs"))).toEqual(["morning-report.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
