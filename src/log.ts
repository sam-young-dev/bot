import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { getRun } from "./phases.js";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

/**
 * Prints what the agent loop is doing so you can watch it work:
 * thinking (dim), reply text (normal), tool calls and results (cyan/yellow).
 */
export class Printer {
  private mode: "none" | "thinking" | "text" = "none";

  private switchTo(mode: "thinking" | "text") {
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
}

function preview(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ");
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

/** Appends one model call's token usage to runs/<state>/logs/usage.jsonl. */
export function logUsage(message: Anthropic.Beta.BetaMessage) {
  const run = getRun();
  const usageLog = run.paths.usageLog;
  fs.mkdirSync(path.dirname(usageLog), { recursive: true });
  const line = {
    ts: new Date().toISOString(),
    phase: run.phase,
    state: run.stateName,
    model: message.model,
    stop_reason: message.stop_reason,
    usage: message.usage,
  };
  fs.appendFileSync(usageLog, JSON.stringify(line) + "\n");
}
