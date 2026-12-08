import { execFile, execFileSync } from "node:child_process";
import { z } from "zod";
import { CONTAINER_RUNTIME, SANDBOX_IMAGE, SANDBOX_NETWORK } from "../config.js";
import { getRun } from "../phases.js";
import { defineTool } from "./types.js";

/**
 * Phase 2: a bash tool that runs inside a container.
 *
 * One container per run is started on the first command and removed when the
 * bot exits. The run's workspace folder is mounted at /workspace, and nothing
 * else from your computer is visible inside. If no container runtime works,
 * the tool reports an error: it never runs commands on the host.
 */

const DEFAULT_TIMEOUT_S = 60;
const MAX_TIMEOUT_S = 300;
/** First run may pull the image, which can take a while. */
const START_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_CHARS = 15_000;

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program (no shell on the host side) and resolves with its exit code and output. */
function exec(cmd: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err && typeof err.code !== "number") {
        // ENOENT (program missing), or killed by our timeout.
        return reject(err.killed ? new Error(`"${cmd}" timed out after ${timeoutMs / 1000}s`) : err);
      }
      resolve({ code: err ? (err.code as number) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

let runtime: Promise<string> | undefined;
let container: Promise<string> | undefined;
/** Set once a container exists, so the exit handler knows what to remove. */
let started: { runtime: string; name: string } | undefined;

/** Finds a working container runtime: BOT_CONTAINER_RUNTIME, else docker, else podman. */
function findRuntime(): Promise<string> {
  runtime ??= (async () => {
    const candidates = CONTAINER_RUNTIME ? [CONTAINER_RUNTIME] : ["docker", "podman"];
    const problems: string[] = [];
    for (const c of candidates) {
      try {
        const r = await exec(c, ["info"], 30_000);
        if (r.code === 0) return c;
        problems.push(`${c}: ${r.stderr.trim().split("\n")[0] || `exit code ${r.code}`}`);
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        problems.push(`${c}: ${e.code === "ENOENT" ? "not installed" : e.message}`);
      }
    }
    throw new Error(
      "The bash tool needs Docker or Podman, and neither is working " +
        `(${problems.join("; ")}). Install one and start it (for Podman: \`podman machine start\`). ` +
        "Commands are never run on the host instead.",
    );
  })();
  // If it failed, try again next time (the user may have started the runtime since).
  runtime.catch(() => (runtime = undefined));
  return runtime;
}

/** Starts this run's sandbox container if it isn't running yet, and returns its name. */
function ensureContainer(): Promise<string> {
  container ??= (async () => {
    const rt = await findRuntime();
    const run = getRun();
    const name = `bot-sandbox-${run.stateName}`;
    // A container left over from a run that was killed: remove it.
    await exec(rt, ["rm", "-f", name], 60_000);
    const args = [
      "run", "-d", "--rm",
      "--name", name,
      "--label", "bot.sandbox=1",
      "--hostname", "sandbox",
      "-v", `${run.paths.workspace}:/workspace`,
      "-w", "/workspace",
      // Limits, and no extra privileges. These capabilities are enough for apt and pip.
      "--memory", "1g", "--cpus", "1", "--pids-limit", "256",
      "--cap-drop", "ALL", "--cap-add", "CHOWN,DAC_OVERRIDE,FOWNER,SETUID,SETGID",
      "--security-opt", "no-new-privileges",
      ...(SANDBOX_NETWORK ? ["--network", SANDBOX_NETWORK] : []),
      SANDBOX_IMAGE,
      "sleep", "infinity",
    ];
    const r = await exec(rt, args, START_TIMEOUT_MS);
    if (r.code !== 0) throw new Error(`Couldn't start the sandbox container: ${r.stderr.trim() || r.stdout.trim()}`);
    started = { runtime: rt, name };
    return name;
  })();
  container.catch(() => (container = undefined));
  return container;
}

/** Removes the sandbox container. Safe to call from a process "exit" handler. */
export function stopSandbox() {
  if (!started) return;
  try {
    execFileSync(started.runtime, ["rm", "-f", started.name], { stdio: "ignore", timeout: 30_000, windowsHide: true });
  } catch {
    // Already gone, or the runtime stopped: nothing to do.
  }
  started = undefined;
  container = undefined;
}

/** Keeps the start and end of long output. */
function clip(s: string): string {
  if (s.length <= MAX_OUTPUT_CHARS) return s;
  const half = MAX_OUTPUT_CHARS / 2;
  return `${s.slice(0, half)}\n... [${s.length - MAX_OUTPUT_CHARS} characters cut] ...\n${s.slice(-half)}`;
}

async function runInSandbox(command: string, timeoutS: number): Promise<ExecResult> {
  const rt = await findRuntime();
  const name = await ensureContainer();
  // `timeout` inside the container stops the command itself, not just our wait for it.
  const args = ["exec", "-w", "/workspace", name, "timeout", "-k", "5", String(timeoutS), "bash", "-c", command];
  return exec(rt, args, (timeoutS + 30) * 1000);
}

export const bash = defineTool({
  name: "bash",
  feature: "bash",
  // Phase 7: a command can change anything in the workspace, and reach the network.
  tier: "ask",
  preview: ({ command, timeout_seconds }) =>
    `Run in the sandbox container (/workspace)${timeout_seconds ? `, up to ${timeout_seconds}s` : ""}:
$ ${command}`,
  description:
    "Run a bash command in a Linux sandbox container (Debian with Python 3). " +
    "The working directory is /workspace, which is the same folder as the file tools' workspace. " +
    "Nothing else from the user's computer is visible. Each call starts a new shell, so cd and variables " +
    "don't carry over, but installed packages and files do (until the bot restarts). " +
    "Returns the exit code, stdout and stderr.",
  input: z.object({
    command: z.string().describe("The bash command to run, e.g. `python3 script.py` or `ls -la`"),
    timeout_seconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMEOUT_S)
      .optional()
      .describe(`Stop the command after this many seconds. Default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}.`),
  }),
  run: async ({ command, timeout_seconds }) => {
    const timeoutS = timeout_seconds ?? DEFAULT_TIMEOUT_S;
    let r = await runInSandbox(command, timeoutS);
    // The container went away (runtime restarted, or removed by hand): start a new one and retry once.
    if (r.code !== 0 && /no such container|is not running|no container with name/i.test(r.stderr)) {
      container = undefined;
      started = undefined;
      r = await runInSandbox(command, timeoutS);
    }
    const parts = [r.code === 124 ? `exit code: 124 (timed out after ${timeoutS}s)` : `exit code: ${r.code}`];
    if (r.stdout) parts.push(`--- stdout ---\n${clip(r.stdout)}`);
    if (r.stderr) parts.push(`--- stderr ---\n${clip(r.stderr)}`);
    if (!r.stdout && !r.stderr) parts.push("(no output)");
    return parts.join("\n");
  },
});
