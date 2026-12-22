import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createShellSubagentProfile,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
} from "@future-agi/omega-core";
import { atomicWrite } from "./store.js";

// Call under the worker lock. Preserve the key across restarts and let Omega enforce
// its normal encrypted session-store format without requiring filesystem hardlinks.
export function prepareOmegaHome(dir: string, env = process.env): void {
  if (env.OMEGA_HOME || env.OMEGA_STORE_KEY) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = join(dir, "store.key");
  if (!existsSync(key))
    atomicWrite(key, `${randomBytes(32).toString("base64")}\n`);
  env.OMEGA_HOME = dir;
}

export async function runTirion(
  settings: {
    cwd: string;
    stateDir: string;
    command: string;
    timeoutMs: number;
    agentId: string;
    env: Record<string, string>;
    args: string[];
  },
  prompt: string,
): Promise<void> {
  const { cwd, stateDir, command, timeoutMs, agentId, env, args } = settings;
  const store = new FileSubagentSessionStore(
    join(stateDir, "tirion-sessions.json"),
  );
  const sandbox = new LocalSandbox({
    mode: "local",
    root: cwd,
    inheritEnv: false,
    timeoutMs,
  });
  const supervisor = new SubagentSupervisor({ store });
  try {
    const session = await supervisor.start({
      task: "NightFlake delegated a guarded test-repair task.",
      parent: { agentId },
      profile: createShellSubagentProfile({
        id: "tirion",
        name: "Tirion",
        command,
        args: [...args, "--prompt", prompt],
        timeoutMs,
        env,
      }),
      sandbox,
    });
    const result = await supervisor.wait(session.id);
    if (result.status !== "succeeded")
      throw new Error(
        `Tirion session ${session.id} ended ${result.status}. See local session evidence.`,
      );
  } finally {
    supervisor.dispose();
    await sandbox.dispose();
  }
}
