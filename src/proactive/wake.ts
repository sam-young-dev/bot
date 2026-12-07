import fs from "node:fs";
import path from "node:path";
import { HEARTBEAT_QUIET_HOURS, SCHEDULER_TICK_MS } from "../config.js";
import type { TurnObserver } from "../log.js";
import type { History, TurnStats } from "../loop.js";
import { parseClock } from "../memory/dream.js";
import { appendDaily, TEMPLATES_DIR } from "../memory/store.js";
import { getRun, type Run } from "../phases.js";
import { beginWake, endWake, recentMessages, type SentMessage } from "./outbox.js";
import { describeTasks, type DueTask, formatWhen, listTasks, takeDueTask } from "./schedule.js";

/**
 * Phase 5: proactivity. The bot speaks first.
 *
 * A "wake" is an agent turn that no one typed. Two things cause one:
 *   - a scheduled task coming due (schedule_task put it in schedule.json)
 *   - the heartbeat, every 30 minutes by default, if HEARTBEAT.md has checks
 *
 * Each wake is its own short conversation: the system prompt and memory (the
 * same cached prefix as the chat), then one message describing the wake. It
 * doesn't run inside the chat's history, so a heartbeat every half hour
 * doesn't resend a long conversation. The user sees nothing a wake writes
 * except what it passes to send_message.
 */

export type Wake = { kind: "task"; due: DueTask } | { kind: "heartbeat"; checks: string[] };

/** "task t3" or "heartbeat": shown with each message the wake sends. */
export function wakeSource(wake: Wake): string {
  return wake.kind === "task" ? `task ${wake.due.task.id}` : "heartbeat";
}

// ── HEARTBEAT.md ────────────────────────────────────────────────────────────

/** Copies in the HEARTBEAT.md template the first time. Never overwrites. */
export function initHeartbeatFile(run: Run = getRun(), templatesDir = TEMPLATES_DIR) {
  if (fs.existsSync(run.paths.heartbeat)) return;
  fs.mkdirSync(path.dirname(run.paths.heartbeat), { recursive: true });
  const template = path.join(templatesDir, "HEARTBEAT.md");
  fs.writeFileSync(run.paths.heartbeat, fs.existsSync(template) ? fs.readFileSync(template, "utf8") : "# Heartbeat\n\n");
}

/**
 * The checks in HEARTBEAT.md: its bullet points, not counting any inside
 * <!-- comments -->. No checks means the heartbeat is skipped without a
 * model call, so it costs nothing until you write some.
 */
export function heartbeatChecks(run: Run = getRun()): string[] {
  let text: string;
  try {
    text = fs.readFileSync(run.paths.heartbeat, "utf8");
  } catch {
    return [];
  }
  return text
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[-*] \S/.test(l))
    .map((l) => l.replace(/^[-*] /, ""));
}

export function inQuietHours(now: Date, quiet: [string, string] | undefined): boolean {
  if (!quiet) return false;
  const from = parseClock(quiet[0]);
  const to = parseClock(quiet[1]);
  const m = now.getHours() * 60 + now.getMinutes();
  const a = from.hour * 60 + from.minute;
  const b = to.hour * 60 + to.minute;
  return a <= b ? m >= a && m < b : m >= a || m < b; // 22:00–08:00 wraps past midnight
}

// ── The wake message ────────────────────────────────────────────────────────

/**
 * The message a wake starts with. The time goes here, not in the system
 * prompt, so the cached prefix stays the same from one wake to the next.
 */
export function wakePrompt(wake: Wake, now = new Date(), run: Run = getRun()): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const time = `Time now: ${now.toLocaleString("en-US", { dateStyle: "full", timeStyle: "short" })} (${zone})`;
  const preface = "This comes from your scheduler, not the user, and the user won't see what you write here.";

  if (wake.kind === "task") {
    const { task, dueAt, nextAt } = wake.due;
    const lateMin = Math.round((now.getTime() - dueAt.getTime()) / 60_000);
    const lines = [
      `<wake reason="scheduled task" id="${task.id}">`,
      time,
      `Due: ${formatWhen(dueAt, now)}`,
      lateMin > 5
        ? `It's firing ${lateMin < 90 ? `${lateMin} min` : `${Math.round(lateMin / 60)} h`} late, because the bot wasn't running then. Take that into account.`
        : "",
      task.repeat ? `Repeats ${task.repeat}; next time: ${formatWhen(nextAt!, now)}.` : "",
      `Scheduled: ${formatWhen(new Date(task.created), now)}`,
      `Task: ${task.task}`,
      "</wake>",
      `${preface} Do the task now. send_message is the only way to reach the user, so put everything they need in it (usually one message). ` +
        "When you're done, end with a one-line note for your log.",
    ];
    return lines.filter(Boolean).join("\n");
  }

  const sent = recentMessages(now);
  const sentLines = sent.map((m) => `[${new Date(m.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}, ${m.source}] ${m.text}`);
  return [
    '<wake reason="heartbeat">',
    time,
    `<checklist source="HEARTBEAT.md">\n${wake.checks.map((c) => `- ${c}`).join("\n")}\n</checklist>`,
    `<scheduled_tasks>\n${describeTasks(listTasks(run), now)}\n</scheduled_tasks>`,
    `<already_sent hours="12">\n${sentLines.length > 0 ? sentLines.join("\n") : "Nothing yet."}\n</already_sent>`,
    "</wake>",
    `${preface} Go through the checklist, using your tools to look things up. ` +
      "Message the user (send_message) only if something needs their attention now and you haven't already told them (see already_sent). " +
      "Most heartbeats need nothing: then don't call send_message, and reply with just NO_REPLY.",
  ].join("\n");
}

// ── Running a wake ──────────────────────────────────────────────────────────

/** Runs one agent turn over `history` (the real one is runTurn; the tests pass a fake). */
export type TurnRunner = (history: History, observer: TurnObserver) => Promise<TurnStats>;

export interface WakeResult {
  sent: SentMessage[];
  stats: TurnStats;
  /** The wake's last text: its note for the log, or NO_REPLY. The user doesn't see it. */
  note: string;
}

/**
 * Runs a wake: a fresh one-message conversation, with send_message switched
 * on for its duration. Logs it to the daily notes unless it was a heartbeat
 * that had nothing to say.
 */
export async function runWake(wake: Wake, turn: TurnRunner, observer: TurnObserver, now = new Date()): Promise<WakeResult> {
  const history: History = [{ role: "user", content: wakePrompt(wake, now) }];
  beginWake(wakeSource(wake));
  let stats: TurnStats;
  let sent: SentMessage[];
  try {
    stats = await turn(history, observer);
  } finally {
    sent = endWake();
  }
  const note = lastText(history);

  if (getRun().features.memory && (wake.kind === "task" || sent.length > 0)) {
    const what = wake.kind === "task" ? wake.due.task.task : "went through HEARTBEAT.md";
    const reply = sent.length > 0 ? sent.map((m) => m.text).join("\n") : `(sent nothing: ${note || "no note"})`;
    await appendDaily(`[${wakeSource(wake)}, not typed by the user] ${what}`, history.slice(1), now, reply);
  }
  return { sent, stats, note };
}

function lastText(history: History): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
    if (text) return text;
  }
  return "";
}

// ── The scheduler ───────────────────────────────────────────────────────────

export interface ProactivityOptions {
  /** Milliseconds between heartbeats; undefined turns the heartbeat off (tasks still fire). */
  heartbeatMs?: number;
  quietHours?: [string, string] | undefined;
  /** True while a chat turn (or a dream) is running: wakes wait for it. */
  isBusy: () => boolean;
  /** Runs the wake. The front end decides how to show it. */
  wake: (wake: Wake) => Promise<void>;
  onError?: (err: unknown) => void;
  run?: Run;
  /** Don't start the timer (the tests call tick themselves). */
  manual?: boolean;
}

/**
 * Polls every 15 seconds while the bot runs. Each tick does at most one
 * wake: the earliest due task first, otherwise the heartbeat if it's time.
 * Nothing fires mid-turn; it waits for the next tick.
 */
export function startProactivity(opts: ProactivityOptions) {
  const run = opts.run ?? getRun();
  const quiet = "quietHours" in opts ? opts.quietHours : HEARTBEAT_QUIET_HOURS;
  let nextBeat = opts.heartbeatMs ? new Date(Date.now() + opts.heartbeatMs) : undefined;
  let running = false;

  /** Returns what it did, for the tests. */
  const tick = async (now = new Date()): Promise<"task" | "heartbeat" | "skipped" | "idle" | "busy"> => {
    if (running || opts.isBusy()) return "busy";
    running = true;
    try {
      const due = takeDueTask(now, run);
      if (due) {
        await opts.wake({ kind: "task", due });
        return "task";
      }
      if (!nextBeat || !opts.heartbeatMs || now < nextBeat) return "idle";
      nextBeat = new Date(now.getTime() + opts.heartbeatMs);
      const checks = heartbeatChecks(run);
      // No checks, or the middle of the night: skip without a model call.
      if (checks.length === 0 || inQuietHours(now, quiet)) return "skipped";
      await opts.wake({ kind: "heartbeat", checks });
      return "heartbeat";
    } catch (err) {
      opts.onError?.(err);
      return "idle";
    } finally {
      running = false;
    }
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  if (!opts.manual) {
    timer = setInterval(() => void tick(), SCHEDULER_TICK_MS);
    timer.unref();
  }
  return { tick, nextHeartbeat: () => nextBeat, stop: () => clearInterval(timer) };
}

/** "heartbeat every 30m (quiet 22:00–08:00) · 2 checks · 1 task, next t1 ..." for the banner, /tasks and the web header. */
export function proactivitySummary(heartbeatMs: number | undefined, run: Run = getRun(), now = new Date()): string {
  const checks = heartbeatChecks(run).length;
  const beat = heartbeatMs
    ? `heartbeat every ${formatInterval(heartbeatMs)}${HEARTBEAT_QUIET_HOURS ? ` (quiet ${HEARTBEAT_QUIET_HOURS.join("–")})` : ""} · ` +
      (checks > 0 ? `${checks} check(s) in HEARTBEAT.md` : "HEARTBEAT.md has no checks, so heartbeats are skipped")
    : "heartbeat off";
  const tasks = listTasks(run);
  const next = tasks[0] ? `, next ${tasks[0].id} ${formatWhen(new Date(tasks[0].at), now)}` : "";
  return `${beat} · ${tasks.length} scheduled task(s)${next}`;
}

function formatInterval(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}
