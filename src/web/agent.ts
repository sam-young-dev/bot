import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { AbstractAgent } from "@ag-ui/client";
import { type BaseEvent, EventType, type Message, type RunAgentInput } from "@ag-ui/core";
import { Observable, type Subscriber } from "rxjs";
import { Printer, type TurnObserver } from "../log.js";
import { type History, runTurn } from "../loop.js";
import { appendDaily, loadMemory } from "../memory/store.js";
import { getRun } from "../phases.js";
import { userMessage } from "../proactive/outbox.js";
import { describeError } from "../startup.js";

/**
 * The bot's own agent loop (src/loop.ts), spoken over AG-UI, the event
 * protocol CopilotKit's chat UI listens to.
 *
 * CopilotKit sends the whole conversation on every run, but the loop needs
 * its own history: the API wants earlier assistant turns back unchanged,
 * thinking blocks and their signatures included, and AG-UI messages don't
 * carry those. So the server keeps one History per thread and only takes
 * the newest user message from each run. This mirrors the terminal, where
 * `history` lives in main.ts.
 */

/** One conversation per CopilotKit thread. Module-level: the runtime may clone the agent per request. */
const threads = new Map<string, History>();

/**
 * One turn at a time across all threads, wakes included (Phase 5). The memory
 * files and the bash sandbox are shared, and the terminal never runs two
 * turns at once either.
 */
let queue: Promise<unknown> = Promise.resolve();
let pending = 0;

/** True while a turn or wake is running or waiting (the nightly dream and the scheduler wait for this). */
export function turnInProgress(): boolean {
  return pending > 0;
}

/** Runs `fn` after every turn already queued. */
export function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  pending++;
  const job = queue.then(fn);
  queue = job
    .then(
      () => {},
      () => {},
    )
    .finally(() => pending--);
  return job;
}

export class BotAgent extends AbstractAgent {
  constructor(private readonly client: Anthropic) {
    super({ description: "Personal bot: the same agent loop, tools and memory as the terminal." });
  }

  // The runtime may clone the agent per request; keep the client.
  override clone(): BotAgent {
    const copy = new BotAgent(this.client);
    copy.agentId = this.agentId;
    return copy;
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let open = true;
      const emit = (event: BaseEvent) => {
        if (open) subscriber.next(event);
      };
      emit({ type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId } as BaseEvent);

      void runExclusive(() => this.runOne(input, emit, subscriber)).catch((err) => {
        emit({ type: EventType.RUN_ERROR, message: describeError(err) } as BaseEvent);
        subscriber.complete();
      });

      // Closing the page or pressing stop only stops the events: a turn that
      // has started runs to the end, so its tool results stay in the history.
      return () => {
        open = false;
      };
    });
  }

  private async runOne(input: RunAgentInput, emit: (e: BaseEvent) => void, subscriber: Subscriber<BaseEvent>) {
    const { features } = getRun();
    const text = latestUserText(input.messages);
    if (!text) {
      emit({ type: EventType.RUN_ERROR, message: "No user message to answer." } as BaseEvent);
      return subscriber.complete();
    }

    let history = threads.get(input.threadId);
    if (!history) {
      // A new chat is the web's /reset: pick up what memory saved since the last one.
      if (features.memory) loadMemory();
      // After a server restart, keep the gist of an open chat (text only; the
      // thinking and tool calls of those turns are gone with the old process).
      history = seedHistory(input.messages);
      threads.set(input.threadId, history);
    }

    const observer = new AgUiObserver(emit);
    const turnStart = history.length;
    // Phase 5: anything the bot sent on its own since the last message rides along in front of it.
    const { message: userMsg, restore } = userMessage(text);
    history.push(userMsg);
    try {
      const stats = await runTurn(this.client, history, observer);
      observer.endLine();
      observer.info(
        `[${stats.steps} step(s) · ${stats.inputTokens} in (${stats.cacheReadTokens} cached) · ${stats.outputTokens} out]`,
      );
      if (features.memory) {
        await appendDaily(text, history.slice(turnStart + 1)).catch((err) =>
          observer.error(`Couldn't write the daily note: ${err instanceof Error ? err.message : err}`),
        );
      }
      emit({ type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId } as BaseEvent);
    } catch (err) {
      observer.endLine();
      // Same rule as the terminal: drop an unanswered message so a retry starts clean.
      if (history.at(-1) === userMsg) {
        history.pop();
        restore();
      }
      const message = describeError(err);
      new Printer().error(message);
      emit({ type: EventType.RUN_ERROR, message } as BaseEvent);
    }
    subscriber.complete();
  }
}

/**
 * Turns the loop's progress calls into AG-UI events: thinking becomes a
 * reasoning message, text an assistant message, and every tool call (the
 * bot's own and the server-side web tools) a tool call with its result.
 * Everything is also printed in the server's terminal, as in the CLI.
 */
class AgUiObserver implements TurnObserver {
  private readonly printer = new Printer();
  private open: { kind: "reasoning" | "text"; id: string } | undefined;

  constructor(private readonly emit: (e: BaseEvent) => void) {}

  private close() {
    if (!this.open) return;
    const { kind, id } = this.open;
    if (kind === "text") this.emit({ type: EventType.TEXT_MESSAGE_END, messageId: id } as BaseEvent);
    else {
      this.emit({ type: EventType.REASONING_MESSAGE_END, messageId: id } as BaseEvent);
      this.emit({ type: EventType.REASONING_END, messageId: id } as BaseEvent);
    }
    this.open = undefined;
  }

  private ensure(kind: "reasoning" | "text"): string {
    if (this.open?.kind === kind) return this.open.id;
    this.close();
    const id = randomUUID();
    if (kind === "text") this.emit({ type: EventType.TEXT_MESSAGE_START, messageId: id, role: "assistant" } as BaseEvent);
    else {
      this.emit({ type: EventType.REASONING_START, messageId: id } as BaseEvent);
      this.emit({ type: EventType.REASONING_MESSAGE_START, messageId: id, role: "reasoning" } as BaseEvent);
    }
    this.open = { kind, id };
    return id;
  }

  step(n: number) {
    this.printer.step(n);
  }

  thinking(delta: string) {
    this.printer.thinking(delta);
    if (!delta) return;
    const id = this.ensure("reasoning");
    this.emit({ type: EventType.REASONING_MESSAGE_CONTENT, messageId: id, delta } as BaseEvent);
  }

  text(delta: string) {
    this.printer.text(delta);
    if (!delta) return;
    const id = this.ensure("text");
    this.emit({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: id, delta } as BaseEvent);
  }

  endLine() {
    this.printer.endLine();
    this.close();
  }

  toolCall(name: string, input: unknown, id = randomUUID()) {
    this.printer.toolCall(name, input);
    this.close();
    this.emit({ type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: name } as BaseEvent);
    this.emit({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: JSON.stringify(input ?? {}) } as BaseEvent);
    this.emit({ type: EventType.TOOL_CALL_END, toolCallId: id } as BaseEvent);
  }

  toolResult(name: string, content: string, isError: boolean, id?: string) {
    this.printer.toolResult(name, content, isError);
    if (!id) return;
    this.close();
    this.emit({
      type: EventType.TOOL_CALL_RESULT,
      messageId: randomUUID(),
      toolCallId: id,
      role: "tool",
      content: isError ? `Error: ${content}` : content,
    } as BaseEvent);
  }

  /** Token counts and notes: terminal only, so the chat stays readable. */
  info(msg: string) {
    this.printer.info(msg);
  }

  /** Problems go to the chat too, so you see them without the terminal. */
  error(msg: string) {
    this.printer.error(msg);
    this.close();
    const id = this.ensure("text");
    this.emit({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: id, delta: `⚠️ ${msg}` } as BaseEvent);
    this.close();
  }
}

/** The text of the newest user message (text parts only; attachments are off in the UI). */
function latestUserText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") return contentText(m.content).trim();
  }
  return "";
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && "text" in p && typeof p.text === "string" ? p.text : ""))
      .join("");
  }
  return "";
}

/**
 * Builds a text-only history from the messages before the newest user one,
 * merging neighbours with the same role (the API wants user and assistant
 * to alternate, starting with user).
 */
function seedHistory(messages: Message[]): History {
  const lastUser = messages.findLastIndex((m) => m.role === "user");
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const m of messages.slice(0, Math.max(lastUser, 0))) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = contentText(m.content).trim();
    if (!text) continue;
    const last = out.at(-1);
    if (last?.role === m.role) last.content += `\n\n${text}`;
    else out.push({ role: m.role, content: text });
  }
  while (out[0]?.role === "assistant") out.shift();
  // It must end with the assistant, since the new user message comes next.
  if (out.at(-1)?.role === "user") out.pop();
  return out;
}
