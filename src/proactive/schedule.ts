import fs from "node:fs";
import path from "node:path";
import { MAX_TASKS } from "../config.js";
import { getRun, type Run } from "../phases.js";

/**
 * Phase 5: scheduled tasks, kept in runs/<state>/schedule.json.
 *
 * A task is an instruction the bot wrote to its future self ("Remind the user
 * to submit their hours") and a local time to do it. The scheduler polls this
 * file; when a task is due it wakes the agent with the task as input.
 *
 * Reads and writes are synchronous: the file is small, and it means two
 * schedule_task calls in the same step can't lose each other's changes.
 */

export const REPEATS = ["daily", "weekdays", "weekly"] as const;
export type Repeat = (typeof REPEATS)[number];

export interface Task {
  /** Short and stable, for the model: "t1", "t2", ... */
  id: string;
  /** What to do, as an instruction to the bot's future self. */
  task: string;
  /** When it's next due (ISO, UTC). */
  at: string;
  repeat?: Repeat;
  created: string;
}

interface ScheduleFile {
  nextId: number;
  tasks: Task[];
}

function file(run: Run) {
  return run.paths.schedule;
}

function read(run: Run): ScheduleFile {
  try {
    const data = JSON.parse(fs.readFileSync(file(run), "utf8")) as ScheduleFile;
    return { nextId: data.nextId ?? 1, tasks: Array.isArray(data.tasks) ? data.tasks : [] };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { nextId: 1, tasks: [] };
    throw new Error(`Couldn't read ${file(run)}: ${err instanceof Error ? err.message : err}`);
  }
}

function write(run: Run, data: ScheduleFile) {
  fs.mkdirSync(path.dirname(file(run)), { recursive: true });
  data.tasks.sort((a, b) => a.at.localeCompare(b.at));
  // Write then rename, so a crash mid-write can't leave half a file.
  const tmp = `${file(run)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file(run));
}

/** Every scheduled task, soonest first. */
export function listTasks(run: Run = getRun()): Task[] {
  return read(run).tasks.sort((a, b) => a.at.localeCompare(b.at));
}

export function addTask(
  input: { task: string; at: Date; repeat?: Repeat },
  now = new Date(),
  run: Run = getRun(),
): Task {
  const text = input.task.replace(/\s+/g, " ").trim();
  if (!text) throw new Error("The task is empty.");
  if (Number.isNaN(input.at.getTime())) throw new Error("That isn't a valid time.");
  // A minute of grace, for "now" or a time that passed while the model was thinking.
  if (input.at.getTime() < now.getTime() - 60_000) {
    throw new Error(`${formatWhen(input.at, now)} is in the past. It's now ${formatWhen(now, now)}.`);
  }
  if (input.at.getTime() > now.getTime() + 366 * 86_400_000) throw new Error("That's more than a year away. Pick a sooner time.");

  const data = read(run);
  if (data.tasks.length >= MAX_TASKS) throw new Error(`There are already ${MAX_TASKS} scheduled tasks. Cancel some first.`);
  let at = input.at;
  // "Every weekday at 9" starting on a Saturday starts on Monday.
  if (input.repeat === "weekdays" && isWeekend(at)) at = nextOccurrence(at, "weekdays", at);
  const task: Task = {
    id: `t${data.nextId++}`,
    task: text,
    at: at.toISOString(),
    ...(input.repeat ? { repeat: input.repeat } : {}),
    created: now.toISOString(),
  };
  data.tasks.push(task);
  write(run, data);
  return task;
}

export function cancelTask(id: string, run: Run = getRun()): Task {
  const data = read(run);
  const i = data.tasks.findIndex((t) => t.id === id.trim());
  if (i < 0) throw new Error(`No scheduled task "${id}". list_tasks shows the ids.`);
  const [removed] = data.tasks.splice(i, 1);
  write(run, data);
  return removed;
}

/** A task that's come due, as it was when it fired. */
export interface DueTask {
  task: Task;
  /** When it was due (it may fire late if the bot wasn't running). */
  dueAt: Date;
  /** For a repeating task, when it's due next. */
  nextAt?: Date;
}

/**
 * Takes the earliest task that's due: a one-off task is removed, a repeating
 * one moves to its next time. This happens before the agent runs, so a task
 * fires at most once even if the bot crashes while handling it.
 */
export function takeDueTask(now = new Date(), run: Run = getRun()): DueTask | undefined {
  const data = read(run);
  const due = data.tasks.filter((t) => new Date(t.at) <= now).sort((a, b) => a.at.localeCompare(b.at))[0];
  if (!due) return undefined;
  const dueAt = new Date(due.at);
  let nextAt: Date | undefined;
  if (due.repeat) {
    nextAt = nextOccurrence(dueAt, due.repeat, now);
    due.at = nextAt.toISOString();
  } else {
    data.tasks = data.tasks.filter((t) => t !== due);
  }
  write(run, data);
  return { task: { ...due, at: dueAt.toISOString() }, dueAt, nextAt };
}

/**
 * The first time after `after` that a task repeating from `from` is due.
 * Steps by calendar days in local time, so 9:00 stays 9:00 across a DST change.
 * Times missed while the bot was off are skipped, not fired one after another.
 */
export function nextOccurrence(from: Date, repeat: Repeat, after: Date): Date {
  const next = new Date(from);
  const step = repeat === "weekly" ? 7 : 1;
  do {
    next.setDate(next.getDate() + step);
  } while (next <= after || (repeat === "weekdays" && isWeekend(next)));
  return next;
}

function isWeekend(d: Date) {
  return d.getDay() === 0 || d.getDay() === 6;
}

/**
 * Reads the model's time: a local date-time like "2026-12-11T16:00" (an
 * offset or Z is allowed but not needed), or minutes from now.
 */
export function parseWhen(input: { at?: string; in_minutes?: number }, now = new Date()): Date {
  const hasAt = input.at !== undefined && input.at.trim() !== "";
  if (hasAt === (input.in_minutes !== undefined)) throw new Error("Give exactly one of `at` or `in_minutes`.");
  if (!hasAt) return new Date(now.getTime() + input.in_minutes! * 60_000);
  const s = input.at!.trim().replace(" ", "T");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.test(s)) {
    throw new Error(`Expected a local date and time like 2026-12-11T16:00, got "${input.at}".`);
  }
  // Without an offset, JavaScript reads a date-time as local time, which is what we want.
  return new Date(s);
}

/** "Fri, Dec 11, 4:00 PM (in 3 days)", for the model and the terminal. */
export function formatWhen(d: Date, now = new Date()): string {
  const when = d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const mins = Math.round((d.getTime() - now.getTime()) / 60_000);
  const abs = Math.abs(mins);
  const span = abs < 1 ? "" : abs < 90 ? `${abs} min` : abs < 48 * 60 ? `${Math.round(abs / 60)} h` : `${Math.round(abs / 1440)} days`;
  if (!span) return `${when} (now)`;
  return `${when} (${mins > 0 ? `in ${span}` : `${span} ago`})`;
}

/** One line per task, for list_tasks, the heartbeat and /tasks. */
export function describeTasks(tasks: Task[], now = new Date()): string {
  if (tasks.length === 0) return "No scheduled tasks.";
  return tasks
    .map((t) => `${t.id} · ${formatWhen(new Date(t.at), now)}${t.repeat ? ` · repeats ${t.repeat}` : ""} · ${t.task}`)
    .join("\n");
}
