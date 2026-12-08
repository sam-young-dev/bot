import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { getRun } from "./phases.js";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;

/**
 * Where the agent loop reports what it's doing. The terminal uses Printer; the
 * web UI (src/web/agent.ts) turns the same calls into AG-UI events.
 * `id` is the tool call's id, so a result can be matched to its call.
 */
export interface TurnObserver {
  step(n: number): void;
  thinking(delta: string): void;
  text(delta: string): void;
  /** Ends any partial line (terminal) or open message (web). */
  endLine(): void;
  toolCall(name: string, input: unknown, id?: string): void;
  toolResult(name: string, content: string, isError: boolean, id?: string): void;
  info(msg: string): void;
  error(msg: string): void;
}

/**
 * Prints what the agent loop is doing so you can watch it work:
 * thinking (dim), reply text (normal), tool calls and results (cyan/yellow).
 */
export class Printer implements TurnObserver {
  protected mode: "none" | "thinking" | "text" = "none";

  protected switchTo(mode: "thinking" | "text") {
    if (this.mode !== mode && this.mode !== "none") process.stdout.write("\n");
    if (this.mode !== mode && mode === "thinking") process.stdout.write(dim("(thinking) "));
    this.mode = mode;
  }

  thinking(delta: string) {
    this.switchTo("thinking");
    process.stdout.write(dim(delta));
  }

  text(delta: string) {
    this.switchTo("text");
    process.stdout.write(delta);
  }

  /** Ends any partial line. */
  endLine() {
    if (this.mode !== "none") process.stdout.write("\n");
    this.mode = "none";
  }

  step(n: number) {
    this.endLine();
    console.log(dim(`── step ${n} ──`));
  }

  toolCall(name: string, input: unknown) {
    this.endLine();
    console.log(cyan(`→ ${name}`) + dim(` ${preview(JSON.stringify(input), 200)}`));
  }

  toolResult(name: string, content: string, isError: boolean) {
    const label = isError ? red(`✗ ${name}`) : yellow(`← ${name}`);
    console.log(label + dim(` ${preview(content, 200)}`));
  }

  info(msg: string) {
    this.endLine();
    console.log(dim(msg));
  }

  error(msg: string) {
    this.endLine();
    console.log(red(msg));
  }

  /** Prints a line diff: removed lines red, added green, and runs of unchanged lines folded to one line of context each side. */
  diff(lines: { op: " " | "-" | "+"; line: string }[]) {
    this.endLine();
    const changed = (i: number) => lines[i] !== undefined && lines[i].op !== " ";
    const near = (i: number) => changed(i - 1) || changed(i + 1);
    let folded = 0;
    const flush = () => {
      if (folded > 0) console.log(dim(`  … ${folded} unchanged line(s)`));
      folded = 0;
    };
    lines.forEach((l, i) => {
      if (l.op === " " && !near(i)) return void folded++;
      flush();
      if (l.op === "-") console.log(red(`- ${l.line}`));
      else if (l.op === "+") console.log(green(`+ ${l.line}`));
      else console.log(dim(`  ${l.line}`));
    });
    flush();
  }
}

/**
 * Phase 5: prints a wake (a scheduled task or heartbeat) the same way, except
 * that its text is dimmed and marked: the user never sees it. Only what it
 * passes to send_message reaches them (see printSent).
 */
export class WakePrinter extends Printer {
  override text(delta: string) {
    if (this.mode !== "text") {
      this.switchTo("text");
      process.stdout.write(dim("(note to self) "));
    }
    process.stdout.write(dim(delta));
  }
}

/** Phase 5: a message the bot sent on its own, with a terminal bell so it gets noticed. */
export function printSent(m: { text: string; source: string; at: string }) {
  const time = new Date(m.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const magenta = (s: string) => `\x1b[1;35m${s}\x1b[0m`;
  console.log(`\x07\n${magenta("bot ›")} ${m.text}\n${dim(`       (on its own: ${m.source}, ${time})`)}`);
}

/** Phase 6: a message that came in on another channel, shown in the terminal so the log stays complete. */
export function printIncoming(label: string, text: string) {
  const blue = (s: string) => `\x1b[1;34m${s}\x1b[0m`;
  console.log(`\n${blue(`you (${label}) ›`)} ${text}`);
}

function preview(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ");
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

/**
 * Appends one model call's token usage to runs/<state>/logs/usage.jsonl.
 * `kind` marks calls that aren't chat (Phase 4: "dream"); chat lines have none.
 */
export function logUsage(message: Anthropic.Beta.BetaMessage, kind?: string) {
  const run = getRun();
  const usageLog = run.paths.usageLog;
  fs.mkdirSync(path.dirname(usageLog), { recursive: true });
  const line = {
    ts: new Date().toISOString(),
    phase: run.phase,
    state: run.stateName,
    ...(kind ? { kind } : {}),
    model: message.model,
    stop_reason: message.stop_reason,
    usage: message.usage,
  };
  fs.appendFileSync(usageLog, JSON.stringify(line) + "\n");
}
