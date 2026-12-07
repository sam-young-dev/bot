import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { getRun, ROOT, type Run } from "../phases.js";

/**
 * Phase 3 memory, OpenClaw style: plain Markdown files in runs/<state>/memory/.
 *
 *   SOUL.md      personality (you write it)
 *   IDENTITY.md  the bot's name and facts about itself
 *   USER.md      the user's preferences       (update_user_profile)
 *   MEMORY.md    long-term facts               (remember)
 *   daily/YYYY-MM-DD.md  raw log of every exchange; never loaded automatically,
 *                        only reachable through memory_search
 *
 * The four core files are read once when a conversation starts and go into
 * the system prompt. They aren't re-read after each change, so the prompt
 * (and its cache) stays the same for the whole conversation.
 */

/** Loaded into the system prompt, in this order. */
export const CORE_FILES = ["SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"] as const;
export type CoreFile = (typeof CORE_FILES)[number];

export const TEMPLATES_DIR = path.join(ROOT, "memory-templates");

/** Creates the memory folder and copies in any template file that's missing. Never overwrites. */
export function initMemory(run: Run = getRun(), templatesDir = TEMPLATES_DIR) {
  fs.mkdirSync(run.paths.daily, { recursive: true });
  for (const name of CORE_FILES) {
    const target = path.join(run.paths.memory, name);
    if (fs.existsSync(target)) continue;
    const template = path.join(templatesDir, name);
    fs.writeFileSync(target, fs.existsSync(template) ? fs.readFileSync(template, "utf8") : `# ${name.replace(".md", "")}\n\n`);
  }
}

export function corePath(name: CoreFile): string {
  return path.join(getRun().paths.memory, name);
}

/** The memory text as it was when the conversation started (see loadMemory). */
let snapshot: string | undefined;

/** Reads the core files into the snapshot. Call at startup and on /reset. */
export function loadMemory(): string {
  const files = CORE_FILES.map((name) => {
    const p = corePath(name);
    const body = fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : "";
    return `<file name="${name}">\n${body}\n</file>`;
  });
  snapshot = [
    "# Your memory",
    "These are your memory files, loaded when this conversation started. Facts you save during the conversation are written to the files straight away, but won't appear here until the next conversation.",
    ...files,
  ].join("\n\n");
  return snapshot;
}

export function memorySnapshot(): string {
  return snapshot ?? loadMemory();
}

/** Local date as YYYY-MM-DD (not UTC: a 10 p.m. chat belongs to today). */
export function localDate(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localTime(d: Date): string {
  return d.toTimeString().slice(0, 8);
}

/**
 * Serializes writes to one file, so two tool calls in the same step (the
 * model can call tools in parallel) can't lose each other's changes.
 */
const locks = new Map<string, Promise<unknown>>();
export function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(file) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(file, next.catch(() => {}));
  return next;
}

/** One line, no stray whitespace: facts are stored as single bullet points. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Adds a fact to MEMORY.md. An exact duplicate (ignoring case) isn't added again. */
export async function remember(fact: string, now = new Date()): Promise<string> {
  const text = oneLine(fact).replace(/^[-*]\s*/, "");
  if (!text) throw new Error("The fact is empty.");
  const file = corePath("MEMORY.md");
  return withLock(file, async () => {
    const current = await readOrEmpty(file);
    const bullets = current.split("\n").map((l) => l.replace(/^[-*]\s*/, "").replace(/\s*\(saved \d{4}-\d{2}-\d{2}\)$/, "").trim().toLowerCase());
    if (bullets.includes(text.toLowerCase())) return `Already in MEMORY.md: ${text}`;
    await fsp.appendFile(file, `${current.endsWith("\n") || !current ? "" : "\n"}- ${text} (saved ${localDate(now)})\n`, "utf8");
    return `Saved to MEMORY.md: ${text}`;
  });
}

/**
 * Adds a bullet to USER.md, or with `replaces`, swaps out the one line that
 * contains that text (for a preference that changed).
 */
export async function updateUserProfile(fact: string, replaces?: string): Promise<string> {
  const text = oneLine(fact).replace(/^[-*]\s*/, "");
  if (!text) throw new Error("The fact is empty.");
  const file = corePath("USER.md");
  return withLock(file, async () => {
    const current = await readOrEmpty(file);
    const lines = current.split("\n");
    if (replaces?.trim()) {
      const needle = oneLine(replaces).toLowerCase();
      const hits = lines.flatMap((l, i) => (l.toLowerCase().includes(needle) && !l.startsWith("#") ? [i] : []));
      if (hits.length === 0) throw new Error(`No line in USER.md contains "${replaces}". Nothing changed.`);
      if (hits.length > 1) throw new Error(`${hits.length} lines in USER.md contain "${replaces}". Quote more of the line. Nothing changed.`);
      const old = lines[hits[0]];
      lines[hits[0]] = `- ${text}`;
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      return `Updated USER.md: "${oneLine(old)}" is now "- ${text}"`;
    }
    if (lines.some((l) => l.replace(/^[-*]\s*/, "").trim().toLowerCase() === text.toLowerCase())) {
      return `Already in USER.md: ${text}`;
    }
    await fsp.appendFile(file, `${current.endsWith("\n") || !current ? "" : "\n"}- ${text}\n`, "utf8");
    return `Added to USER.md: ${text}`;
  });
}

export async function readOrEmpty(file: string): Promise<string> {
  try {
    return await fsp.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** An exchange's heading in a daily file: "## 14:32:05". */
const ENTRY_HEADING = /^## (\d{2}:\d{2}:\d{2})$/m;

/**
 * Appends one exchange to memory/daily/YYYY-MM-DD.md: what you said, the
 * bot's final reply, and which tools it used along the way.
 * `turn` is the messages this exchange added to the history (assistant
 * messages and tool results; the user message itself is `userText`).
 * `replyOverride` replaces the reply (Phase 5 wakes log what send_message
 * sent, since the user never sees a wake's own text).
 */
export async function appendDaily(userText: string, turn: Anthropic.Beta.BetaMessageParam[], now = new Date(), replyOverride?: string) {
  const tools: string[] = [];
  let reply = "";
  for (const m of turn) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
    if (text) reply = text; // the last assistant text is the reply
    for (const b of m.content) {
      if (b.type === "tool_use" || b.type === "server_tool_use") tools.push(b.name);
    }
  }
  if (replyOverride !== undefined) reply = replyOverride;
  const lines = [`## ${localTime(now)}`, `you: ${userText.trim()}`, `bot: ${reply || "(no reply)"}`];
  if (tools.length > 0) lines.push(`(tools: ${[...new Set(tools)].join(", ")})`);
  const file = path.join(getRun().paths.daily, `${localDate(now)}.md`);
  await withLock(file, async () => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const header = fs.existsSync(file) ? "" : `# ${localDate(now)}\n\n`;
    await fsp.appendFile(file, `${header}${lines.join("\n")}\n\n`, "utf8");
  });
}

/** One exchange from the daily notes. */
export interface DailyEntry {
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM:SS, local time */
  time: string;
  /** The exchange without its heading: "you: ...", "bot: ...", "(tools: ...)" */
  text: string;
}

/** Every exchange in the daily notes, oldest first, and how many days have notes. */
export async function readDailyEntries(dir = getRun().paths.daily): Promise<{ entries: DailyEntry[]; days: number }> {
  const files = (await fsp.readdir(dir).catch(() => [] as string[])).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
  const entries: DailyEntry[] = [];
  for (const f of files) {
    const date = f.slice(0, 10);
    const content = await fsp.readFile(path.join(dir, f), "utf8");
    // split() with a capture group gives [before, time1, body1, time2, body2, ...]
    const parts = content.split(new RegExp(ENTRY_HEADING.source, "m"));
    for (let i = 1; i < parts.length; i += 2) entries.push({ date, time: parts[i], text: parts[i + 1].trim() });
  }
  return { entries, days: files.length };
}

const MAX_ENTRY_CHARS = 1500;

/**
 * Keyword search over the daily notes. Each exchange is scored by how many
 * of the query's words it contains; the best come back first (newest first
 * on a tie). Plain grep for now; vector search can come later.
 */
export async function searchDaily(query: string, limit = 5): Promise<string> {
  const terms = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2))];
  if (terms.length === 0) throw new Error("Give at least one word to search for.");

  const { entries, days } = await readDailyEntries();
  const hits: (DailyEntry & { score: number })[] = [];
  for (const e of entries) {
    const lower = e.text.toLowerCase();
    const score = terms.filter((t) => lower.includes(t)).length;
    if (score > 0) hits.push({ ...e, score });
  }
  if (hits.length === 0) {
    return days === 0 ? "No daily notes yet." : `Nothing in the daily notes (${days} day(s)) matches: ${terms.join(", ")}`;
  }
  hits.sort((a, b) => b.score - a.score || `${b.date}${b.time}`.localeCompare(`${a.date}${a.time}`));
  const shown = hits.slice(0, limit).map((h) => {
    const text = h.text.length > MAX_ENTRY_CHARS ? h.text.slice(0, MAX_ENTRY_CHARS) + "…" : h.text;
    return `[${h.date} ${h.time}] (${h.score}/${terms.length} words)\n${text}`;
  });
  const more = hits.length > limit ? `\n\n(${hits.length - limit} more match(es); search with more specific words to narrow it down)` : "";
  return shown.join("\n\n") + more;
}

/** A one-line summary for the banner, e.g. "3 facts in MEMORY.md · daily notes for 2 day(s)". */
export function memorySummary(run: Run = getRun()): string {
  const facts = (name: CoreFile) => {
    const p = path.join(run.paths.memory, name);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").filter((l) => /^[-*] /.test(l)).length : 0;
  };
  const days = fs.existsSync(run.paths.daily) ? fs.readdirSync(run.paths.daily).filter((f) => f.endsWith(".md")).length : 0;
  return `${facts("MEMORY.md")} fact(s) in MEMORY.md · ${facts("USER.md")} in USER.md · daily notes for ${days} day(s)`;
}
