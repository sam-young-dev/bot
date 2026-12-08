import type { TurnObserver } from "../log.js";

/**
 * Phase 6: channels. Every channel talks to the same agent, the same memory
 * and the same conversation, so it feels like one bot wherever you reach it.
 *
 * The terminal is the first channel; it's built into src/main.ts (the
 * readline loop and its commands). Other channels (Telegram, later Slack or
 * iMessage) implement this interface, and main.ts routes them in.
 */

export type ChannelName = "cli" | "telegram";

/** The words on an approval's buttons and its outcome. Defaults are for an email. */
export interface ConfirmLabels {
  /** The yes button: "Send". */
  yes: string;
  /** The no button: "Don't send". */
  no: string;
  /** What a yes does, for the outcome line: "sending". */
  doing: string;
  /** What a no means: "not sent". */
  notDone: string;
}

export const EMAIL_LABELS: ConfirmLabels = { yes: "Send", no: "Don't send", doing: "sending", notDone: "not sent" };
/** Phase 7: approving one tool call. */
export const TOOL_LABELS: ConfirmLabels = { yes: "Allow", no: "Deny", doing: "running it", notDone: "not run" };

/** A message from the user, as a channel received it. */
export interface Incoming {
  text: string;
  /** When the user sent it (may be a while ago, if the bot was off). */
  sentAt: Date;
}

export interface Channel {
  readonly name: ChannelName;
  /** For people: "Telegram". */
  readonly label: string;
  /**
   * Starts listening. Each message from the user goes to `onMessage`.
   * Receiving never waits for a turn to finish (an approval asked during a
   * turn has to be able to come in), so `onMessage` should queue the work.
   */
  start(onMessage: (message: Incoming) => void): void;
  /** Sends the user a message. */
  send(text: string): Promise<void>;
  /**
   * Shows the user something to approve (an email, or in Phase 7 a tool call)
   * and waits for yes or no. No answer is a no.
   */
  confirm(summary: string, labels?: ConfirmLabels): Promise<boolean>;
  /** Shows that the bot is working (Telegram's "typing…"). Optional, best effort. */
  typing?(): void;
  stop(): void;
}

/** The channels the bot can be reached on right now. Set at startup; the system prompt mentions them. */
let live: ChannelName[] = ["cli"];

export function setLiveChannels(names: ChannelName[]) {
  live = [...names];
}

export function liveChannels(): ChannelName[] {
  return [...live];
}

/**
 * Watches a turn for a channel: everything still prints in the terminal (via
 * `terminal`), and the reply text goes to the channel as it's written. Text is
 * sent in pieces at each tool call or step, so "Let me check…" arrives before
 * the tools run, not with the answer. Thinking and tool calls stay in the
 * terminal. Problems are sent too, so you see them on your phone.
 */
export class ChannelObserver implements TurnObserver {
  private buffer = "";
  private chain: Promise<void> = Promise.resolve();
  /** How many pieces were sent (or queued): 0 means the turn produced no reply text. */
  sent = 0;

  constructor(
    private readonly terminal: TurnObserver,
    private readonly send: (text: string) => Promise<void>,
    private readonly onSendError: (err: unknown) => void,
  ) {}

  private flush() {
    const text = this.buffer.trim();
    this.buffer = "";
    if (text) this.queue(text);
  }

  private queue(text: string) {
    this.sent++;
    // In order, one at a time; a failed send doesn't stop the next one.
    this.chain = this.chain.then(() => this.send(text)).catch(this.onSendError);
  }

  step(n: number) {
    this.flush();
    this.terminal.step(n);
  }

  thinking(delta: string) {
    this.terminal.thinking(delta);
  }

  text(delta: string) {
    this.terminal.text(delta);
    this.buffer += delta;
  }

  endLine() {
    this.terminal.endLine();
    this.flush();
  }

  toolCall(name: string, input: unknown, id?: string) {
    this.flush();
    this.terminal.toolCall(name, input, id);
  }

  toolResult(name: string, content: string, isError: boolean, id?: string) {
    this.terminal.toolResult(name, content, isError, id);
  }

  /** Token counts and notes: terminal only. */
  info(msg: string) {
    this.terminal.info(msg);
  }

  error(msg: string) {
    this.flush();
    this.terminal.error(msg);
    this.queue(`⚠️ ${msg}`);
  }

  /** Sends what's left and waits until everything has gone out. */
  async done(): Promise<void> {
    this.flush();
    await this.chain;
  }
}
