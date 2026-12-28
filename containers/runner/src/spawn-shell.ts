/**
 * Production `SpawnFn` for the runner container: spawn a shell process in its
 * own process group (`detached: true`), stream merged stdout+stderr, enforce a
 * hard timeout, and terminate the entire process group on both exit and timeout
 * so background descendants can never persist across steps or jobs.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { CommandResult, SpawnFn, SpawnOptions } from "./step-executor.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killProcessGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0) {
    try {
      // Negative PID targets the entire process group led by the detached child.
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall through to direct child kill when the group already exited or
      // the platform does not support negative-PID signaling.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Process already exited.
  }
}

function attachStream(
  stream: ChildProcess["stdout"],
  onOutput: (chunk: string) => void,
): Promise<void> {
  if (!stream) return Promise.resolve();
  return new Promise((resolve) => {
    const decoder = new TextDecoder();
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      const tail = decoder.decode();
      if (tail) onOutput(tail);
      resolve();
    };
    stream.on("data", (chunk: Uint8Array) => {
      if (chunk.byteLength > 0) {
        onOutput(decoder.decode(chunk, { stream: true }));
      }
    });
    stream.on("end", finish);
    stream.on("error", finish);
  });
}

export const spawnShell: SpawnFn = async (options: SpawnOptions): Promise<CommandResult> => {
  const [command, ...args] = options.argv;
  if (!command) {
    throw new Error("spawnShell requires a non-empty argv");
  }

  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessGroup(child);
  }, options.timeoutMs);

  const drained = Promise.all([
    attachStream(child.stdout, options.onOutput),
    attachStream(child.stderr, options.onOutput),
  ]);

  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
  });

  try {
    const exitCode = await exited;
    // Terminate any background processes still alive in the step's process
    // group so orphaned children cannot outlive the step or inspect later jobs.
    killProcessGroup(child);
    await Promise.race([drained, delay(250)]);
    return { exitCode: timedOut ? null : exitCode, timedOut };
  } finally {
    clearTimeout(timer);
    killProcessGroup(child);
  }
};
