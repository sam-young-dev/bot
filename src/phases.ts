import fs from "node:fs";
import path from "node:path";

/**
 * The only file that knows what each phase number means.
 *
 * Every other module reads `getRun().features` and never compares phase
 * numbers itself, so you can learn what a phase does by reading this file.
 */

/** The newest phase that's been built. `npm start` runs this one. */
export const LATEST_PHASE = 7;

/** Project root (where you run `npm start`). */
export const ROOT = process.cwd();

/** One state folder per phase lives in here: runs/phase-1/, runs/phase-2/, ... */
export const RUNS_DIR = path.resolve(ROOT, "runs");

export interface Features {
  /** Phase 2: a `bash` tool that runs inside a container, never on the host. */
  bash: boolean;
  /** Phase 2: Anthropic's server-side web_search and web_fetch tools. */
  web: boolean;
  /** Phase 2: read-only Gmail and Google Calendar through Composio (once connected). */
  apis: boolean;
  /** Phase 2: send email through Gmail (once connected). You approve every send in the terminal. */
  sendEmail: boolean;
  /** Phase 3: SOUL/IDENTITY/USER/MEMORY files and the memory tools. */
  memory: boolean;
  /** Phase 4: the nightly MEMORY.md rewrite and /dream. */
  dreaming: boolean;
  /** Phase 5: proactivity: the heartbeat, scheduled tasks, and send_message. */
  heartbeat: boolean;
  /** Phase 6: which channels the bot can listen on (Telegram only once its token is set). */
  channels: string[];
  /**
   * Phase 7: auto / ask / blocked tool tiers (src/permissions.ts), the Gmail and
   * Calendar write tools that need them, and delete_file (blocked).
   */
  permissions: boolean;
}

/** Each phase is the one before it plus one layer. */
const PHASES: Record<number, Features> = {};
PHASES[1] = {
  bash: false,
  web: false,
  apis: false,
  sendEmail: false,
  memory: false,
  dreaming: false,
  heartbeat: false,
  channels: ["cli"],
  permissions: false,
};
PHASES[2] = { ...PHASES[1], bash: true, web: true, apis: true, sendEmail: true };
PHASES[3] = { ...PHASES[2], memory: true };
PHASES[4] = { ...PHASES[3], dreaming: true };
PHASES[5] = { ...PHASES[4], heartbeat: true };
PHASES[6] = { ...PHASES[5], channels: ["cli", "telegram"] };
PHASES[7] = { ...PHASES[6], permissions: true };

export function featuresFor(phase: number): Features {
  const features = PHASES[phase];
  if (!features) throw new Error(`Unknown phase ${phase}. Built so far: 1 to ${LATEST_PHASE}.`);
  return structuredClone(features);
}

/** Turns the feature switches into the banner / `/features` line. */
export function describeFeatures(f: Features): string {
  const mark = (on: boolean) => (on ? "✓" : "✗");
  return [
    `bash ${mark(f.bash)}`,
    `web ${mark(f.web)}`,
    `apis ${mark(f.apis)}`,
    `send email ${mark(f.sendEmail)}`,
    `memory ${mark(f.memory)}`,
    `dreaming ${mark(f.dreaming)}`,
    `heartbeat ${mark(f.heartbeat)}`,
    `channels: ${f.channels.join(", ")}`,
    `permissions ${mark(f.permissions)}`,
  ].join(" · ");
}

export interface RunPaths {
  /** The state folder, e.g. runs/phase-2/ */
  state: string;
  /** The only folder the file tools can touch; mounted at /workspace in the bash container. */
  workspace: string;
  logs: string;
  /** Token usage, one JSON line per model call. */
  usageLog: string;
  /** Phase 3: SOUL/IDENTITY/USER/MEMORY.md. Outside the workspace, so only the memory tools reach it. */
  memory: string;
  /** Phase 3: one raw log per day, memory/daily/YYYY-MM-DD.md. */
  daily: string;
  /** Phase 5: the scheduled tasks. */
  schedule: string;
  /** Phase 5: the heartbeat checklist you write. In memory/, so the file tools and bash can't change it. */
  heartbeat: string;
}

/** Everything about the bot that's fixed when it starts. */
export interface Run {
  phase: number;
  features: Features;
  /** Name of the state folder, e.g. "phase-2". Differs from the phase with --state. */
  stateName: string;
  paths: RunPaths;
}

export function pathsFor(stateDir: string): RunPaths {
  const logs = path.join(stateDir, "logs");
  const memory = path.join(stateDir, "memory");
  return {
    state: stateDir,
    workspace: path.join(stateDir, "workspace"),
    logs,
    usageLog: path.join(logs, "usage.jsonl"),
    memory,
    daily: path.join(memory, "daily"),
    schedule: path.join(stateDir, "schedule.json"),
    heartbeat: path.join(memory, "HEARTBEAT.md"),
  };
}

export interface RunOptions {
  /** Borrow another state folder under runs/, e.g. "phase-3". Defaults to "phase-N". */
  state?: string;
  /** Use this folder as the state folder instead (the tests use a temp folder). */
  stateDir?: string;
}

export function createRun(phase: number, opts: RunOptions = {}): Run {
  const features = featuresFor(phase);
  const stateName = opts.state ?? `phase-${phase}`;
  if (!/^[\w.-]+$/.test(stateName) || stateName === "." || stateName === "..") {
    throw new Error(`Invalid --state "${stateName}". Use a folder name under runs/, like phase-3.`);
  }
  const stateDir = opts.stateDir ?? path.join(RUNS_DIR, stateName);
  return { phase, features, stateName, paths: pathsFor(path.resolve(stateDir)) };
}

let current: Run | undefined;

/** Makes `run` the active run and creates its folders. Call once at startup. */
export function setRun(run: Run): Run {
  fs.mkdirSync(run.paths.workspace, { recursive: true });
  fs.mkdirSync(run.paths.logs, { recursive: true });
  current = run;
  return run;
}

export function getRun(): Run {
  if (!current) throw new Error("No run configured. Call setRun(createRun(...)) at startup.");
  return current;
}
