import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  type AgentWorkflowCheckpoint,
  type ModelProvider,
} from "@future-agi/omega-core";
import { agent, tool } from "@future-agi/omega-sdk";
import { FileMemoryStore } from "@future-agi/omega-memory";
import { hunt } from "./hunter.js";
import { fix } from "./fixer.js";
import { gatekeep } from "./gatekeeper.js";
import type { Job, Lab, Shift, ShiftOptions } from "./model.js";
import { writeReports } from "./report.js";
import { Disk, isoNow, readJson, writeJson } from "./store.js";

interface ObservedExit {
  at: string;
  detail: string;
}
interface Context {
  disk: Disk;
  identity: string;
  resolveBase: () => Promise<string>;
  lab: Lab;
  options: ShiftOptions;
  onSoak?: (job: Job, run: number) => Promise<void>;
}

export function observeExit(disk: Disk, detail: string, at = isoNow()): void {
  writeJson(join(disk.dir, "worker-exit.json"), { at, detail });
}

export async function runShift({
  disk,
  identity,
  resolveBase,
  lab,
  options,
  onSoak,
}: Context): Promise<Shift> {
  const old = disk.load();
  if (old && old.identity !== identity)
    throw new Error(
      "Shift settings changed; restore the original settings before resuming",
    );
  if (old?.completedAt) return old;
  const shift: Shift = old ?? {
    version: 1,
    epoch: disk.epoch,
    identity,
    base: await resolveBase(),
    startedAt: isoNow(),
    checkpointAt: isoNow(),
    hunt: [],
    jobs: [],
    recoveries: [],
  };
  if (old) {
    const exit = readJson<ObservedExit>(join(disk.dir, "worker-exit.json"));
    const observed =
      exit &&
      exit.at >= old.checkpointAt &&
      !old.recoveries.some(({ crashAt }) => crashAt === exit.at);
    const active = shift.jobs.find(({ phase }) => phase === "SOAK");
    const step = active
      ? `soak Run ${(active.soaks.at(-1)?.trials.length ?? 0) + 1}`
      : "last durable checkpoint";
    const recovery = {
      crashAt: observed ? exit.at : undefined,
      lastCheckpointAt: old.checkpointAt,
      resumedAt: isoNow(),
      detail: `${observed ? `${exit.detail}; ` : ""}resuming from ${step}`,
    };
    shift.recoveries.push(recovery);
    disk.save(shift);
    disk.log("shift.resume", recovery);
  } else {
    disk.save(shift);
    disk.log("shift.start", { base: shift.base });
  }

  const phases = {
    hunter: () => hunt(shift, disk, lab, options),
    fixer: async () => {
      for (const job of shift.jobs)
        await fix(shift, job, disk, lab, options, onSoak);
    },
    gatekeeper: () => gatekeep(shift, disk, lab, options, onSoak),
    handover: async () => {
      const completedAt = isoNow();
      writeReports(disk.root, { ...shift, completedAt });
      shift.completedAt = completedAt;
      disk.save(shift);
      disk.log("shift.complete", { completedAt });
    },
  };

  // Each agent can invoke exactly one role-specific action; model output never interprets
  // stack traces or controls effects. Tirion is the only model-backed decision-maker.
  const provider: ModelProvider = {
    id: "nightflake-deterministic",
    supports: ["text"],
    async generate({ agent: spec, messages, tools }) {
      const action = tools.find(({ name }) => name === `run_${spec.id}`);
      if (!action || messages.some(({ role }) => role === "tool"))
        return { content: "Phase finished" };
      return {
        content: "",
        toolCalls: [{ id: randomUUID(), name: action.name, arguments: {} }],
      };
    },
  };
  let failed: unknown;
  const agents = Object.entries(phases).map(([id, execute]) =>
    agent({
      id,
      name: `${id[0]!.toUpperCase()}${id.slice(1)} Agent`,
      model: provider.id,
      instructions: `Execute the durable ${id} action once.`,
      tools: [
        tool({
          name: `run_${id}`,
          description: `Execute the ${id} phase`,
          inputSchema: {},
          execute: async () => {
            try {
              await execute();
              return { ok: true };
            } catch (error) {
              failed = error;
              throw error;
            }
          },
        }),
      ],
    }),
  );
  const workflow = defineWorkflow({
    id: "nightflake-shift-v1",
    name: "NightFlake shift",
    steps: [
      inputStep(),
      ...agents.map((role) =>
        agentStep(role.spec.id, role, { input: "Run the nightly phase." }),
      ),
      outputStep("final", { inputFrom: "nodes.handover.content" }),
    ],
  }).workflow;
  const tools = new ToolRegistry();
  for (const role of agents)
    for (const definition of role.tools) tools.register(definition);
  const checkpointPath = join(disk.dir, "omega.json");
  const runtime = new OmegaRuntime({
    tools,
    providers: new ProviderRegistry().register(provider),
    memory: new FileMemoryStore(join(disk.dir, "omega-memory.json")),
  });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: agents.map(({ spec }) => spec),
    onCheckpoint: (checkpoint) => {
      if (failed) throw failed;
      writeJson(checkpointPath, checkpoint);
    },
  });
  const checkpoint = readJson<AgentWorkflowCheckpoint>(checkpointPath);
  const input = { input: shift.epoch };
  const result = checkpoint
    ? await runner.resume(workflow, input, { checkpoint })
    : await runner.run(workflow, input);
  if (failed) throw failed;
  if (result.status !== "succeeded" || !shift.completedAt)
    throw new Error(`Omega workflow did not complete: ${result.status}`);
  return shift;
}
