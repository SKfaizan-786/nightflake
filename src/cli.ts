import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig } from "./config.js";
import { errorText } from "./fixer.js";
import { production } from "./production.js";
import { writeReports } from "./report.js";
import { dueEpoch, pendingEpoch, validEpoch } from "./schedule.js";
import { observeExit, runShift } from "./shift.js";
import { Disk, withLock } from "./store.js";
import { prepareOmegaHome } from "./tirion.js";

async function workerExit(
  epoch: string,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const child = spawn(
    process.execPath,
    [...process.execArgv, fileURLToPath(import.meta.url), "worker", epoch],
    { stdio: "inherit" },
  );
  const stop = () => child.kill("SIGTERM");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

const DEFAULT_DEPENDENCIES = {
  env: process.env,
  cwd: process.cwd(),
  workerExit,
  production,
};

export async function main(
  [command = "tick", arg, ...extra]: string[],
  dependencies = DEFAULT_DEPENDENCIES,
): Promise<void> {
  if (command === "--help" || command === "help") {
    console.log("NightFlake: npm start -- tick | shift [YYYY-MM-DD]");
    return;
  }
  if (
    extra.length ||
    !["tick", "shift", "worker"].includes(command) ||
    (arg && !validEpoch(arg)) ||
    (command === "tick" && arg) ||
    (command === "worker" && !arg)
  )
    throw new Error("Invalid command. Use npm start -- help");
  const config = readConfig(dependencies.env, dependencies.cwd);
  const { root, options, identity } = config;
  if (command === "worker") {
    const disk = new Disk(root, arg!);
    await withLock(join(root, "state", "worker.lock.sqlite"), async () => {
      if (disk.load()?.completedAt) return;
      prepareOmegaHome(join(root, "state", "omega-home"));
      await runShift({
        disk,
        options,
        identity,
        ...dependencies.production(config, disk),
      });
    });
    return;
  }
  await withLock(join(root, "state", "schedule.lock.sqlite"), async () => {
    const due =
      command === "tick"
        ? dueEpoch(new Date(), config.hour)
        : new Date().toISOString().slice(0, 10);
    const epoch = pendingEpoch(root) ?? arg ?? due;
    const disk = new Disk(root, epoch);
    if (disk.load()?.completedAt) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      const exit = await dependencies.workerExit(epoch);
      if (exit.code === 0) return;
      observeExit(
        disk,
        exit.signal
          ? `Worker killed (${exit.signal})`
          : `Worker exited with code ${exit.code}`,
      );
      disk.log("worker.exit", exit);
      if (exit.signal === "SIGINT" || exit.signal === "SIGTERM" || !disk.load())
        break;
    }
    const partial = disk.load();
    if (partial) writeReports(root, partial);
    throw new Error(
      `Shift ${epoch} is incomplete; see runs/night-shift.log and resume with npm start -- tick`,
    );
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`NightFlake: ${errorText(error)}`);
    process.exitCode = 1;
  });
}
