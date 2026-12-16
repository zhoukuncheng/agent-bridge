import { spawn } from "node:child_process";
import { bridgeSecretEnv } from "../agents/types.ts";

export interface ExecResult {
  code: number | null;
  /** stdout and stderr together, as they came. */
  output: string;
  /** stdout alone. */
  stdout: string;
  timedOut: boolean;
}

/** Runs a shell command the way cc-connect's exec cron did: `sh -c` in the work dir, stdout+stderr together. */
export function runShell(command: string, cwd: string, timeoutMinutes: number, extraEnv?: NodeJS.ProcessEnv): Promise<ExecResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  for (const name of bridgeSecretEnv) delete env[name];
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let stdout = "";
    const append = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 200_000) output = output.slice(-200_000);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      append(chunk);
      stdout += chunk.toString();
      if (stdout.length > 200_000) stdout = stdout.slice(-200_000);
    });
    child.stderr.on("data", append);
    let timedOut = false;
    const timer = timeoutMinutes > 0 ? setTimeout(() => {
      timedOut = true;
      // detached: the command runs in its own process group, so kill the whole group.
      try {
        process.kill(-child.pid!, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }, timeoutMinutes * 60_000) : undefined;
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, output: `failed to start: ${err.message}`, stdout: "", timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output, stdout, timedOut });
    });
  });
}
