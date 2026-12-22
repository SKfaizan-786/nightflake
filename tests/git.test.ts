import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { git, GitLab } from "../src/git.js";
import type { Job } from "../src/model.js";

const folders: string[] = [];
afterEach(() => {
  for (const root of folders.splice(0))
    rmSync(root, { force: true, recursive: true });
});
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "nightflake-git-"));
  folders.push(root);
  const repo = join(root, "repo");
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "user.email", "nightflake@example.invalid"]);
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "fix.test.ts"), 'test("fix me", () => {})\n');
  mkdirSync(join(repo, "src", "billing"), { recursive: true });
  writeFileSync(
    join(repo, "src", "billing", "card.ts"),
    "export const price = 1;\n",
  );
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "fixture"]);
  const base = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const lab = new GitLab(repo, join(root, "worktrees"));
  const job: Job = {
    test: {
      id: "fixture-id",
      file: "fix.test.ts",
      name: "fix me",
      status: "FLAKY",
      passes: 1,
      failures: 1,
      stacks: [],
    },
    branch: "nightflake/fixture",
    phase: "NEW",
    attempt: 1,
    gates: [],
    soaks: [],
  };
  return { repo, base, job, lab };
}
const options = { protectedPaths: ["src/billing"], testOnly: true };

it("pins a detached baseline and soaks only the tree accepted by the Git diff", async () => {
  const { repo, base, job, lab } = await fixture();
  await lab.baseline(base);
  await lab.baseline(base);
  expect(await git(lab.baselineDir(), ["rev-parse", "HEAD"])).toContain(base);
  await lab.branch(job, base);
  await lab.branch(job, base);
  const edit = join(lab.editDir(job), "fix.test.ts");
  expect(await lab.inspect(job, base, options)).toContain(
    "Tirion did not produce a new patch",
  );
  await expect(lab.seal(job, base)).rejects.toThrow("No inspected Git tree");
  const accepted = 'test("fix me", () => { expect(1).toBe(1); })\n';
  writeFileSync(edit, accepted);
  expect(await lab.inspect(job, base, options)).toEqual([]);
  writeFileSync(edit, 'test.skip("fix me", () => {})\n'); // not in the inspected immutable tree
  job.revision = await lab.seal(job, base);
  await lab.verify(job);
  expect(
    readFileSync(join(lab.soakDir(job), "fix.test.ts"), "utf8").trim(),
  ).toBe(accepted.trim());
  expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(base);
  writeFileSync(join(lab.soakDir(job), "rogue.ts"), "const rogue = true;");
  await expect(lab.verify(job)).rejects.toThrow("contains changes");
}, 90_000);

it("inspects untracked and deleted files, and rejects a moved HEAD", async () => {
  const { repo, base, job, lab } = await fixture();
  await lab.branch(job, base);
  const dir = lab.editDir(job);
  writeFileSync(
    join(dir, "src", "billing", "new.ts"),
    "export const ledger = 1;",
  );
  rmSync(join(dir, "fix.test.ts"));
  const violations = await lab.inspect(job, base, options);
  expect(violations.join("\n")).toMatch(/src\/billing\/new.ts: protected/);
  expect(violations.join("\n")).toMatch(/fix.test.ts: deleting/);
  await git(dir, ["commit", "-m", "unexpected Tirion commit"]);
  await expect(lab.inspect(job, base, options)).rejects.toThrow("unexpectedly");
  await git(repo, [
    "remote",
    "add",
    "origin",
    "https://github.com/example/not-this-repo",
  ]);
  await expect(lab.push(job, "origin", "example/this-repo")).rejects.toThrow(
    "must match",
  );
}, 90_000);
