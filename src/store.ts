import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Shift } from "./model.js";

export const isoNow = () => new Date().toISOString();

export function atomicWrite(file: string, contents: string): void {
  const folder = dirname(file);
  mkdirSync(folder, { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    if (process.platform !== "win32") {
      const dir = openSync(folder, "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

export function writeJson(file: string, value: unknown): void {
  atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

// A local SQLite lock (not a checkpoint store) is released by the OS even after SIGKILL.
export async function withLock<T>(
  file: string,
  action: () => Promise<T>,
): Promise<T> {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    return await action();
  } finally {
    db.close();
  }
}

export class Disk {
  readonly dir: string;
  constructor(
    readonly root: string,
    readonly epoch: string,
  ) {
    this.dir = join(root, "state", epoch);
  }
  load(): Shift | undefined {
    const shift = readJson<Shift>(join(this.dir, "shift.json"));
    if (shift && (shift.version !== 1 || shift.epoch !== this.epoch))
      throw new Error("Invalid shift checkpoint");
    return shift;
  }
  save(shift: Shift): void {
    shift.checkpointAt = isoNow();
    writeJson(join(this.dir, "shift.json"), shift);
  }
  log(event: string, details: Record<string, unknown> = {}): void {
    const folder = join(this.root, "runs");
    mkdirSync(folder, { recursive: true });
    appendFileSync(
      join(folder, "night-shift.log"),
      `${JSON.stringify({ at: isoNow(), epoch: this.epoch, event, ...details })}\n`,
    );
  }
}
