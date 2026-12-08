import { type Channel, type ConfirmLabels, EMAIL_LABELS, type Incoming } from "./channel.js";

/**
 * Phase 6: Telegram, through the Bot API (https://core.telegram.org/bots/api)
 * with plain fetch: no SDK, no webhook, no public URL. The bot long-polls
 * getUpdates, so it works from a laptop behind a router.
 *
 * It's private: it only answers TELEGRAM_OWNER_ID, in a one-to-one chat.
 * Anyone can find a Telegram bot by its username, and this one can run
 * commands, read your email and remember things about you. Until the owner
 * is set, it answers nothing and prints the id of whoever writes to it, so
 * you can find yours.
 */

/** Telegram's limit is 4096 characters per message; leave room. */
const MAX_LENGTH = 4000;
/** How long getUpdates waits for something to arrive before returning empty. */
const POLL_SECONDS = 30;
const RETRY_MS = 5_000;

export interface TelegramOptions {
  token: string;
  /** Your numeric Telegram user id. Unset: answer nobody, print who writes. */
  ownerId?: number;
  /** Notes for the terminal (who wrote, connection problems). */
  log: (msg: string) => void;
  /** No answer to an approval in this long is a no. */
  approvalTimeoutMs: number;
  /** For the tests. */
  fetch?: typeof fetch;
  pollSeconds?: number;
}

// The parts of the Bot API's types this file uses.
interface User {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}
interface Message {
  message_id: number;
  from?: User;
  chat: { id: number; type: string };
  /** Unix seconds. */
  date: number;
  text?: string;
}
interface CallbackQuery {
  id: string;
  from: User;
  message?: Message;
  data?: string;
}
export interface Update {
  update_id: number;
  message?: Message;
  callback_query?: CallbackQuery;
}

/** An error the Bot API returned (`ok: false`), with its code. */
export class TelegramError extends Error {
  constructor(
    readonly code: number,
    description: string,
  ) {
    super(`Telegram error ${code}: ${description}`);
  }
}

interface PendingApproval {
  resolve: (yes: boolean) => void;
  labels: ConfirmLabels;
  /** The message with the buttons, to edit once answered. */
  messageId?: number;
  text: string;
}

export class TelegramChannel implements Channel {
  readonly name = "telegram" as const;
  readonly label = "Telegram";
  /** The bot's @username, once connect() has run. */
  username?: string;

  private readonly fetch: typeof fetch;
  private offset = 0;
  private stopped = false;
  private readonly abort = new AbortController();
  private readonly approvals = new Map<string, PendingApproval>();
  private nextApproval = 1;
  /** People already told about (or logged) once, so a stranger can't fill the terminal. */
  private readonly noted = new Set<number>();

  constructor(private readonly opts: TelegramOptions) {
    this.fetch = opts.fetch ?? fetch;
  }

  get ownerId(): number | undefined {
    return this.opts.ownerId;
  }

  /** Checks the token and learns the bot's username. Throws if the token is wrong. */
  async connect(): Promise<string> {
    const me = (await this.call("getMe", {})) as User;
    this.username = me.username ?? String(me.id);
    return this.username;
  }

  start(onMessage: (message: Incoming) => void) {
    void this.poll(onMessage);
  }

  stop() {
    this.stopped = true;
    this.abort.abort();
    for (const a of this.approvals.values()) a.resolve(false);
    this.approvals.clear();
  }

  /** Sends text to the owner, split into pieces Telegram accepts. Plain text: no markdown parsing to break. */
  async send(text: string): Promise<void> {
    const chatId = this.requireOwner();
    for (const piece of splitMessage(text)) {
      await this.call("sendMessage", { chat_id: chatId, text: piece, link_preview_options: { is_disabled: true } });
    }
  }

  typing() {
    if (this.opts.ownerId === undefined) return;
    this.call("sendChatAction", { chat_id: this.opts.ownerId, action: "typing" }).catch(() => {});
  }

  /**
   * Sends `summary` with yes / no buttons (Send / Don't send unless `labels`
   * says otherwise) and waits for a tap. Only the owner's tap counts. No
   * answer in time is a no.
   */
  async confirm(summary: string, labels: ConfirmLabels = EMAIL_LABELS): Promise<boolean> {
    const chatId = this.requireOwner();
    const id = String(this.nextApproval++);
    const text = truncate(summary, MAX_LENGTH - 100);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = new Promise<boolean>((resolve) => {
      this.approvals.set(id, { resolve, text, labels });
      timer = setTimeout(() => this.settle(id, false, `No answer in time: ${labels.notDone}.`), this.opts.approvalTimeoutMs);
    });
    try {
      const sent = (await this.call("sendMessage", {
        chat_id: chatId,
        text,
        reply_markup: {
          inline_keyboard: [
            [
              { text: labels.yes, callback_data: `yes:${id}` },
              { text: labels.no, callback_data: `no:${id}` },
            ],
          ],
        },
      })) as Message;
      const pending = this.approvals.get(id);
      if (pending) pending.messageId = sent.message_id;
    } catch (err) {
      clearTimeout(timer);
      this.approvals.delete(id);
      throw err;
    }
    return answer.finally(() => clearTimeout(timer));
  }

  /** Handles one update. Public for the tests; the poll loop calls it. */
  async handleUpdate(update: Update, onMessage: (message: Incoming) => void): Promise<void> {
    if (update.callback_query) return this.handleButton(update.callback_query);
    const m = update.message;
    if (!m || m.chat.type !== "private" || !m.from || m.from.is_bot) return; // groups and channels: never

    const owner = this.opts.ownerId;
    const who = describeUser(m.from);
    if (owner === undefined) {
      if (this.noted.has(m.from.id)) return;
      this.noted.add(m.from.id);
      this.opts.log(
        `Telegram: message from ${who}. If that's you, add TELEGRAM_OWNER_ID=${m.from.id} to .env and restart. Until then the bot answers no one.`,
      );
      await this.call("sendMessage", {
        chat_id: m.chat.id,
        text: `This bot isn't set up yet. If it's yours, add TELEGRAM_OWNER_ID=${m.from.id} to its .env and restart it.`,
      });
      return;
    }
    if (m.from.id !== owner) {
      // Strangers get no answer at all, and are logged once.
      if (!this.noted.has(m.from.id)) {
        this.noted.add(m.from.id);
        this.opts.log(`Telegram: ignored a message from ${who} (not TELEGRAM_OWNER_ID).`);
      }
      return;
    }
    if (m.text === undefined) {
      await this.send("I can only read text messages for now.");
      return;
    }
    onMessage({ text: m.text, sentAt: new Date(m.date * 1000) });
  }

  private async handleButton(q: CallbackQuery) {
    const match = /^(yes|no):(\d+)$/.exec(q.data ?? "");
    if (q.from.id !== this.opts.ownerId || !match) {
      await this.call("answerCallbackQuery", { callback_query_id: q.id }).catch(() => {});
      return;
    }
    const yes = match[1] === "yes";
    const labels = this.approvals.get(match[2])?.labels;
    await this.call("answerCallbackQuery", {
      callback_query_id: q.id,
      text: labels ? capitalize(yes ? labels.doing : labels.notDone) : "That's no longer waiting for an answer.",
    }).catch(() => {});
    if (labels) this.settle(match[2], yes, yes ? `Approved: ${labels.doing}.` : `Declined: ${labels.notDone}.`);
  }

  /** Answers an approval once, and replaces its buttons with the outcome. */
  private settle(id: string, yes: boolean, outcome: string) {
    const pending = this.approvals.get(id);
    if (!pending) return;
    this.approvals.delete(id);
    pending.resolve(yes);
    if (pending.messageId !== undefined && this.opts.ownerId !== undefined) {
      this.call("editMessageText", {
        chat_id: this.opts.ownerId,
        message_id: pending.messageId,
        text: `${pending.text}\n\n${outcome}`,
      }).catch(() => {});
    }
  }

  private async poll(onMessage: (message: Incoming) => void) {
    let failing = false;
    while (!this.stopped) {
      try {
        const updates = (await this.call(
          "getUpdates",
          { offset: this.offset, timeout: this.opts.pollSeconds ?? POLL_SECONDS, allowed_updates: ["message", "callback_query"] },
          this.abort.signal,
        )) as Update[];
        if (failing) this.opts.log("Telegram: connected again.");
        failing = false;
        for (const u of updates) {
          // Move past it first, so an update that fails isn't fetched forever.
          this.offset = u.update_id + 1;
          await this.handleUpdate(u, onMessage).catch((err) => this.opts.log(`Telegram: ${this.describe(err)}`));
        }
      } catch (err) {
        if (this.stopped) return;
        if (err instanceof TelegramError && (err.code === 401 || err.code === 404)) {
          this.opts.log("Telegram: the bot token was rejected. Check TELEGRAM_BOT_TOKEN in .env. Telegram is off until you restart.");
          return;
        }
        if (err instanceof TelegramError && err.code === 409) {
          this.opts.log(
            "Telegram: another process is reading this bot's messages (another phase running Telegram, or a webhook). Only one can. Telegram is off until you restart.",
          );
          return;
        }
        if (!failing) this.opts.log(`Telegram: can't reach Telegram (${this.describe(err)}). Retrying every ${RETRY_MS / 1000}s.`);
        failing = true;
        await sleep(RETRY_MS, this.abort.signal);
      }
    }
  }

  private requireOwner(): number {
    if (this.opts.ownerId === undefined) throw new Error("TELEGRAM_OWNER_ID isn't set, so there's no one to send to.");
    return this.opts.ownerId;
  }

  private async call(method: string, params: object, signal?: AbortSignal): Promise<unknown> {
    let data: { ok: boolean; result?: unknown; error_code?: number; description?: string };
    try {
      const res = await this.fetch(`https://api.telegram.org/bot${this.opts.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal,
      });
      data = (await res.json()) as typeof data;
    } catch (err) {
      // Never let the token (it's in the URL) reach the terminal or the model.
      throw new Error(this.describe(err));
    }
    if (!data.ok) {
      if (method === "sendMessage" && data.error_code === 403) {
        throw new TelegramError(403, "the bot can't message you until you open it in Telegram and press Start.");
      }
      throw new TelegramError(data.error_code ?? 0, data.description ?? "unknown error");
    }
    return data.result;
  }

  private describe(err: unknown): string {
    const msg = err instanceof Error ? err.message + (err.cause instanceof Error ? ` (${err.cause.message})` : "") : String(err);
    return msg.replaceAll(this.opts.token, "<token>");
  }
}

/** Splits text into pieces of at most `max` characters, at line breaks where it can. */
export function splitMessage(text: string, max = MAX_LENGTH): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    pieces.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (cut here; the rest is in the terminal)`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function describeUser(u: User): string {
  const name = [u.first_name, u.username && `@${u.username}`].filter(Boolean).join(" ");
  return `${name || "someone"} (id ${u.id})`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });
}
