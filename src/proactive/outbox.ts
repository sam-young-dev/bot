import type { History } from "../loop.js";

/**
 * Phase 5: the bot's outbox. `send_message` is the only way a wake (a
 * scheduled task or a heartbeat) reaches the user, and it goes through here.
 *
 * The front end decides what delivering means: the terminal prints the
 * message, the web UI keeps it for the page to fetch. Phase 6's channels
 * (Telegram, ...) plug in at the same place.
 *
 * Messages sent during wakes are also kept as "unseen by the chat": they're
 * attached to the user's next message, so the conversation knows what the bot
 * said on its own (wakes run in their own short conversation, not the chat).
 */

export interface SentMessage {
  id: number;
  /** ISO time it was sent. */
  at: string;
  text: string;
  /** What woke the bot: "task t3" or "heartbeat". */
  source: string;
}

type Sink = (message: SentMessage) => void;

let sink: Sink = (m) => console.log(`[${m.source}] ${m.text}`);
let nextId = 1;
/** The wake in progress, if any. send_message only works during one. */
let current: { source: string; sent: SentMessage[] } | undefined;
/** Sent during wakes, not yet shown to the chat's model. */
let unseen: SentMessage[] = [];
/** The last few sent, so a heartbeat can see what it already said. */
const recent: SentMessage[] = [];
const RECENT_MAX = 20;

/** Where messages go. Set once at startup by the terminal or the web server. */
export function setSink(fn: Sink) {
  sink = fn;
}

/** Called by the wake runner around each wake. */
export function beginWake(source: string) {
  current = { source, sent: [] };
}

/** True while a wake runs. Sending email is refused then: the user isn't there to approve it. */
export function inWake(): boolean {
  return current !== undefined;
}

export function endWake(): SentMessage[] {
  const sent = current?.sent ?? [];
  current = undefined;
  return sent;
}

/** The send_message tool. Throws outside a wake: in a conversation the model should just reply. */
export function sendMessage(text: string, now = new Date()): string {
  const body = text.trim();
  if (!body) throw new Error("The message is empty.");
  if (!current) {
    throw new Error("You're in a conversation with the user right now, so just reply. send_message is for scheduled tasks and heartbeats.");
  }
  const message: SentMessage = { id: nextId++, at: now.toISOString(), text: body, source: current.source };
  current.sent.push(message);
  unseen.push(message);
  recent.push(message);
  if (recent.length > RECENT_MAX) recent.shift();
  sink(message);
  return "Sent. The user has it now.";
}

/** Messages sent in the last `withinMs` (default 12 hours), oldest first. */
export function recentMessages(now = new Date(), withinMs = 12 * 3_600_000): SentMessage[] {
  return recent.filter((m) => now.getTime() - Date.parse(m.at) <= withinMs);
}

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/**
 * The user's next chat message, with anything the bot sent on its own since
 * the last one attached in front. With nothing sent it's the plain text,
 * exactly as in Phase 4. `restore` puts the messages back if the turn fails
 * and the user message is dropped.
 */
export function userMessage(text: string): { message: History[number]; restore: () => void } {
  const taken = unseen;
  unseen = [];
  const restore = () => {
    unseen = [...taken, ...unseen];
  };
  if (taken.length === 0) return { message: { role: "user", content: text }, restore };
  const lines = taken.map((m) => `[${time(m.at)}, ${m.source}] ${m.text}`).join("\n");
  return {
    message: {
      role: "user",
      content: [
        {
          type: "text",
          text: `<messages_you_sent_on_your_own>\n${lines}\n</messages_you_sent_on_your_own>\nThese went to the user since they last wrote. Their message follows.`,
        },
        { type: "text", text },
      ],
    },
    restore,
  };
}

/** For the tests. */
export function resetOutbox() {
  current = undefined;
  unseen = [];
  recent.length = 0;
  nextId = 1;
}
