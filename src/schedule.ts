import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Disk } from "./store.js";

export function dueEpoch(now: Date, hour: number): string {
  const due = new Date(now);
  due.setUTCHours(hour, 0, 0, 0);
  if (due > now) due.setUTCDate(due.getUTCDate() - 1);
  return due.toISOString().slice(0, 10);
}

export function validEpoch(epoch: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(epoch)) return false;
  const at = new Date(`${epoch}T00:00:00Z`);
  return !Number.isNaN(at.valueOf()) && at.toISOString().slice(0, 10) === epoch;
}

export function pendingEpoch(root: string): string | undefined {
  const dir = join(root, "state");
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir, { withFileTypes: true })
    .filter((item) => item.isDirectory() && validEpoch(item.name))
    .map(({ name }) => name)
    .sort()
    .find((epoch) => {
      const saved = new Disk(root, epoch).load();
      return saved && !saved.completedAt;
    });
}
