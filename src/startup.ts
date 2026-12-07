import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { parseOptions } from "./args.js";
import { DREAM_AT, HEARTBEAT_EVERY } from "./config.js";
import { parseClock } from "./memory/dream.js";
import { createRun, LATEST_PHASE, ROOT, type Run, setRun } from "./phases.js";

/** Shared by the terminal (src/main.ts) and the web UI (src/web/server.ts). */

export interface Started {
  run: Run;
  /** Phase 4: when the nightly dream runs ("HH:MM"), or undefined for --dream-at off. */
  dreamClock: string | undefined;
  /** Phase 5: milliseconds between heartbeats, or undefined for --heartbeat off. */
  heartbeatMs: number | undefined;
}

/**
 * Reads --phase / --state / --fresh / --dream-at / --heartbeat and sets up
 * this phase's state folder. Prints `usage` and exits on --help.
 */
export function startRun(usage: string, argv = process.argv.slice(2)): Started {
  const values = parseOptions(argv);
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }

  const raw = values.phase ?? process.env.BOT_PHASE ?? String(LATEST_PHASE);
  const phase = Number(raw);
  if (!Number.isInteger(phase) || phase < 1 || phase > LATEST_PHASE) {
    throw new Error(`--phase must be a whole number from 1 to ${LATEST_PHASE} (got "${raw}").`);
  }
  const run = createRun(phase, { state: values.state });
  const dreamAt = values["dream-at"] ?? DREAM_AT;
  if (dreamAt !== "off") parseClock(dreamAt); // fail early on a bad time
  const heartbeat = values.heartbeat ?? HEARTBEAT_EVERY;
  const heartbeatMs = heartbeat === "off" ? undefined : parseInterval(heartbeat);

  if (values.fresh) {
    // Only ever wipe the phase's own folder, never one borrowed with --state.
    if (values.state) throw new Error("--fresh can't be combined with --state (it would wipe the borrowed folder).");
    fs.rmSync(run.paths.state, { recursive: true, force: true });
    console.log(`Wiped ${path.relative(ROOT, run.paths.state)}.`);
  }
  return { run: setRun(run), dreamClock: dreamAt === "off" ? undefined : dreamAt, heartbeatMs };
}

/** "90s", "1m", "30m" or "2h" in milliseconds. At least 30 seconds, so a typo can't run up the bill. */
export function parseInterval(s: string): number {
  const m = /^(\d+)\s*([smh])$/i.exec(s.trim());
  if (!m) throw new Error(`Expected an interval like 1m, 30m or 2h (or "off"), got "${s}".`);
  const unit = { s: 1000, m: 60_000, h: 3_600_000 }[m[2].toLowerCase() as "s" | "m" | "h"];
  const ms = Number(m[1]) * unit;
  if (ms < 30_000) throw new Error(`The heartbeat can't run more often than every 30s (got "${s}").`);
  return ms;
}

export function describeError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) {
    return "Authentication failed. Run `ant auth login`, or put ANTHROPIC_API_KEY in .env.";
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return `Permission denied: ${err.message}`;
  }
  if (err instanceof Anthropic.RateLimitError) {
    return "Rate limited. Wait a moment and try again.";
  }
  if (err instanceof Anthropic.BadRequestError) {
    return `Bad request: ${err.message}`;
  }
  if (err instanceof Anthropic.APIError) {
    return `API error ${err.status ?? ""}: ${err.message}`;
  }
  if (err instanceof Error && /authentication method/i.test(err.message)) {
    return "No Anthropic credentials found. Run `ant auth login`, or copy .env.example to .env and add your key.";
  }
  return err instanceof Error ? err.message : String(err);
}
