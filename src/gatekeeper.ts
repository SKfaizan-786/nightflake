import { errorText, escalate, fix } from "./fixer.js";
import type { Job, Lab, Shift, ShiftOptions } from "./model.js";
import { isoNow, type Disk } from "./store.js";

export async function gatekeep(
  shift: Shift,
  disk: Disk,
  lab: Lab,
  options: ShiftOptions,
  onSoak?: (job: Job, run: number) => Promise<void>,
): Promise<void> {
  for (const job of shift.jobs) {
    while (job.phase !== "CURED" && job.phase !== "NEEDS_HUMAN") {
      if (
        job.phase === "NEW" ||
        job.phase === "EDITING" ||
        job.phase === "SOAK"
      ) {
        await fix(shift, job, disk, lab, options, onSoak);
      } else {
        await gateStep(job, shift, disk, lab);
      }
    }
  }
}

async function gateStep(
  job: Job,
  shift: Shift,
  disk: Disk,
  lab: Lab,
): Promise<void> {
  switch (job.phase) {
    case "PUBLISH": {
      // Exceptions leave PUBLISH durable. The next worker reconciles the same branch/PR,
      // since an HTTP write may have reached the server even if its response was lost.
      await lab.verify(job);
      job.pr = await lab.publish(job);
      job.gateStartedAt = isoNow();
      job.phase = "GATE";
      break;
    }
    case "GATE": {
      const gate = await lab.gate(job);
      job.gates.push(gate);
      if (gate.status === "PASSED") job.phase = "READY";
      else if (gate.status === "FAILED" && job.attempt === 1) {
        job.attempt = 2;
        job.phase = "NEW";
      } else {
        escalate(
          shift,
          job,
          disk,
          `SonarQube Cloud ${gate.status}:\n${gate.findings}`,
        );
        return;
      }
      break;
    }
    case "READY":
      await lab.ready(job);
      job.phase = "CURED";
      break;
    case "CLOSE":
      try {
        await lab.close(job);
      } catch (error) {
        disk.log("pr.close_pending", {
          branch: job.branch,
          error: errorText(error),
        });
        throw error;
      }
      job.phase = "NEEDS_HUMAN";
      break;
    default:
      throw new Error(`Unexpected Gatekeeper phase: ${job.phase}`);
  }
  disk.save(shift);
  disk.log("gate.checkpoint", {
    branch: job.branch,
    phase: job.phase,
    pr: job.pr?.number,
    status: job.gates.at(-1)?.status,
  });
}
