import { useCallback, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { CopilotChat, CopilotKitProvider, useDefaultRenderTool } from "@copilotkit/react-core/v2";

/** The agent name registered in src/web/server.ts. */
const AGENT = "bot";

interface BotInfo {
  phase: number;
  model: string;
  effort: string;
  state: string;
  layers: string;
  tools: string[];
  memory?: string;
  proactivity?: string;
  notes: string[];
}

/** Phase 5: a message the bot sent on its own (src/proactive/outbox.ts). */
interface SentMessage {
  id: number;
  at: string;
  text: string;
  source: string;
}

interface Approval {
  id: string;
  summary: string;
  /** Phase 7: a tool call rather than an email. Left out, it's an email. */
  text?: { title: string; yes: string; no: string; approved: string; nothingDone: string };
  createdAt: string;
  expiresAt: string;
}

export function App() {
  // A new thread id is a new conversation: the web's /reset.
  const [threadId, setThreadId] = useState(() => crypto.randomUUID());
  useSystemDarkMode();

  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" agentId={AGENT}>
      <div className="shell">
        <Header onNewChat={() => setThreadId(crypto.randomUUID())} />
        <SentMessages />
        <Approvals />
        <main className="chat">
          <Chat key={threadId} threadId={threadId} />
        </main>
      </div>
    </CopilotKitProvider>
  );
}

function Chat({ threadId }: { threadId: string }) {
  // Show every tool call (bash, read_file, web_search…) with CopilotKit's default card.
  useDefaultRenderTool();
  return (
    <CopilotChat
      agentId={AGENT}
      threadId={threadId}
      labels={{
        chatInputPlaceholder: "Message the bot",
        // The empty chat's only copy: say what the bot is for, not just hello.
        welcomeMessageText: "Ask a question or hand the bot a task. Emails it drafts wait here for your OK before they send.",
      }}
    />
  );
}

/**
 * CopilotKit's chat goes dark under a `.dark` class; keep that in step with the system setting.
 * index.html sets it before first paint; this follows later changes.
 */
function useSystemDarkMode() {
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => document.documentElement.classList.toggle("dark", query.matches);
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);
}

function Header({ onNewChat }: { onNewChat: () => void }) {
  // undefined while loading, "error" if /bot/info couldn't be reached.
  const [info, setInfo] = useState<BotInfo | "error">();
  const [open, setOpen] = useState(false);
  const panelId = useId();

  useEffect(() => {
    fetch("/bot/info")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(setInfo)
      .catch(() => setInfo("error"));
  }, []);

  const loaded = info !== undefined && info !== "error" ? info : undefined;

  return (
    <header className="header">
      <div className="header-row">
        <div className="title">
          <strong>Bot</strong>
          {/* Always rendered, so the row doesn't change when the details arrive. */}
          <span className="meta">
            {loaded
              ? `phase ${loaded.phase} · ${loaded.model} · effort ${loaded.effort}`
              : info === "error"
                ? "Couldn’t load bot details"
                : "\u00a0"}
          </span>
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn ghost"
            aria-expanded={open && !!loaded}
            aria-controls={panelId}
            disabled={!loaded}
            onClick={() => setOpen((o) => !o)}
          >
            Features
          </button>
          <button type="button" className="btn" onClick={onNewChat}>
            New chat
          </button>
        </div>
      </div>
      <div id={panelId} hidden={!(open && loaded)}>
        {open && loaded && (
          <>
            <dl className="features">
              <dt>Layers</dt>
              <dd>{loaded.layers}</dd>
              <dt>Tools</dt>
              <dd>{loaded.tools.join(", ")}</dd>
              {loaded.memory && (
                <>
                  <dt>Memory</dt>
                  <dd>{loaded.memory}</dd>
                </>
              )}
              {loaded.proactivity && (
                <>
                  <dt>Proactivity</dt>
                  <dd>{loaded.proactivity}</dd>
                </>
              )}
              <dt>State</dt>
              <dd>runs/{loaded.state}</dd>
            </dl>
            {loaded.notes.length > 0 && (
              <ul className="notes">
                {loaded.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </header>
  );
}

/** Dismissed messages, remembered across reloads. Keyed by time and id: ids restart with the server. */
const DISMISSED_KEY = "bot.dismissedMessages";
const messageKey = (m: SentMessage) => `${m.at}#${m.id}`;

function loadDismissed(): Set<string> {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return new Set(Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * Phase 5: what the bot sent on its own (a reminder, a heartbeat finding).
 * The server keeps them; this polls and shows the ones not yet dismissed.
 * The chat itself learns about them with your next message.
 */
function SentMessages() {
  const [messages, setMessages] = useState<SentMessage[]>([]);
  const [dismissed, setDismissed] = useState(loadDismissed);

  useEffect(() => {
    let stopped = false;
    const refresh = async () => {
      try {
        const r = await fetch("/bot/messages");
        if (r.ok && !stopped) setMessages(await r.json());
      } catch {
        // server restarting: try again next tick
      }
    };
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 3000);
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const visible = messages.filter((m) => !dismissed.has(messageKey(m))).slice(-5);

  // A count in the tab title, so a message is noticed from another tab.
  useEffect(() => {
    document.title = visible.length > 0 ? `(${visible.length}) Bot` : "Bot";
  }, [visible.length]);

  const dismiss = (m: SentMessage) => {
    const next = new Set(dismissed).add(messageKey(m));
    // Only remember keys the server still has, so storage doesn't grow forever.
    const live = new Set(messages.map(messageKey));
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...next].filter((k) => live.has(k))));
    setDismissed(next);
  };

  return (
    <section className="sent" aria-live="polite" aria-label="Messages the bot sent on its own">
      {visible.map((m) => (
        <div key={messageKey(m)} className="sent-message" role="group" aria-label={`From the bot, ${formatTime(m.at)}`}>
          <p className="sent-text">{m.text}</p>
          <p className="sent-source">
            On its own · {m.source} · {formatTime(m.at)}
          </p>
          <button type="button" className="btn ghost" onClick={() => dismiss(m)}>
            Dismiss
          </button>
        </div>
      ))}
    </section>
  );
}

type CardStatus = "pending" | "sending" | "error" | "approved" | "declined" | "expired";

interface Card {
  approval: Approval;
  status: CardStatus;
}

/** Statuses that still need an answer: these show the email and the Send / Don't send buttons. */
const isOpen = (s: CardStatus) => s === "pending" || s === "sending" || s === "error";

/** How long an "approved" or "declined" note stays before it clears itself. Expired notes stay until dismissed. */
const NOTE_MS = 6000;

const formatTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const timeoutMinutes = (a: Approval) =>
  Math.round((Date.parse(a.expiresAt) - Date.parse(a.createdAt)) / 60_000);

/**
 * Emails waiting for your OK. The server holds the send until you answer
 * here (or the request expires, which counts as a no).
 */
function Approvals() {
  const [cards, setCards] = useState<Card[]>([]);
  // Ids answered here: a poll that started before the answer must not bring the card back.
  const decided = useRef(new Set<string>());
  // Polls can land out of order; only apply one newer than the last applied.
  const pollSeq = useRef(0);
  const appliedSeq = useRef(0);
  const sectionRef = useRef<HTMLElement>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  /**
   * Apply a change to the cards. A change can unmount the button that has
   * keyboard focus (an answered card, an expired one, a dismissed note); then
   * move focus on: to the next email still waiting, else back to the chat input.
   */
  const commit = (change: (prev: Card[]) => Card[]) => {
    const active = document.activeElement;
    const hadFocus = !!active && !!sectionRef.current?.contains(active);
    flushSync(() => setCards(change));
    if (!hadFocus || active.isConnected) return;
    const nextAction = sectionRef.current?.querySelector<HTMLElement>("[data-first-action]");
    const target = nextAction ?? document.querySelector<HTMLElement>(".chat textarea");
    target?.focus();
  };

  const refresh = useCallback(async () => {
    const seq = ++pollSeq.current;
    let list: Approval[];
    try {
      const r = await fetch("/bot/approvals");
      if (!r.ok) return;
      list = await r.json();
    } catch {
      return; // server restarting: try again next tick
    }
    if (seq < appliedSeq.current) return;
    appliedSeq.current = seq;

    commit((prev) => {
      const onServer = new Set(list.map((a) => a.id));
      let changed = false;
      const next = prev.map((c) => {
        // Gone from the server without an answer from us: it timed out.
        if ((c.status === "pending" || c.status === "error") && !onServer.has(c.approval.id) && !decided.current.has(c.approval.id)) {
          changed = true;
          return { ...c, status: "expired" as const };
        }
        return c;
      });
      for (const a of list) {
        if (!decided.current.has(a.id) && !next.some((c) => c.approval.id === a.id)) {
          next.push({ approval: a, status: "pending" });
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  useEffect(() => {
    void refresh();
    // No polling while the tab is hidden; catch up as soon as it's visible again.
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 1000);
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    const pendingTimers = timers.current;
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      pendingTimers.forEach(clearTimeout);
    };
  }, [refresh]);

  const setStatus = (id: string, status: CardStatus) =>
    commit((prev) => prev.map((c) => (c.approval.id === id ? { ...c, status } : c)));

  const dismiss = (id: string) => commit((prev) => prev.filter((c) => c.approval.id !== id));

  const dismissLater = (id: string) => {
    const t = setTimeout(() => {
      timers.current.delete(t);
      dismiss(id);
    }, NOTE_MS);
    timers.current.add(t);
  };

  const decide = async (card: Card, approve: boolean) => {
    const id = card.approval.id;
    if (decided.current.has(id)) return; // already answering this one
    decided.current.add(id);
    // Stay on the card (buttons are aria-disabled, not removed) until the server answers.
    setCards((prev) => prev.map((c) => (c.approval.id === id ? { ...c, status: "sending" } : c)));

    let outcome: CardStatus;
    try {
      const r = await fetch(`/bot/approvals/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approve }),
      });
      if (r.ok) outcome = approve ? "approved" : "declined";
      else if (r.status === 404) outcome = "expired";
      else throw new Error(String(r.status));
    } catch {
      // Nothing was decided: let the card be answered again.
      decided.current.delete(id);
      outcome = "error";
    }
    setStatus(id, outcome);
    if (outcome === "approved" || outcome === "declined") dismissLater(id);
  };

  // Always mounted, even empty: screen readers only announce changes inside a live region that already exists.
  return (
    <section ref={sectionRef} className="approvals" aria-live="polite" aria-label="Waiting for your OK">
      {cards.map((card) => {
        const a = card.approval;
        const titleId = `approval-${a.id}`;
        if (!isOpen(card.status)) {
          return (
            <div key={a.id} className="approval approval-note" role="group" aria-labelledby={titleId}>
              <p id={titleId} className="approval-outcome">
                {card.status === "approved" && (a.text?.approved ?? "Approved. The bot is sending the email.")}
                {card.status === "declined" && (a.text ? `Denied: ${a.text.nothingDone}.` : "Not sent.")}
                {card.status === "expired" &&
                  `Expired: no answer within ${timeoutMinutes(a)} minutes, so ${a.text?.nothingDone ?? "nothing was sent"}.`}
              </p>
              <p className="approval-context">{a.summary.split("\n")[0]}</p>
              <button type="button" className="btn ghost" onClick={() => dismiss(a.id)}>
                Dismiss
              </button>
            </div>
          );
        }

        const busy = card.status === "sending";
        return (
          <div key={a.id} className="approval" role="group" aria-labelledby={titleId} aria-busy={busy}>
            <div className="approval-head">
              <p id={titleId} className="approval-title">
                {a.text?.title ?? "The bot wants to send this email"}
              </p>
              <span className="approval-expires">Expires {formatTime(a.expiresAt)}</span>
            </div>
            <pre tabIndex={0} aria-label={a.text ? "What it will do" : "Email preview"}>
              {a.summary}
            </pre>
            <div className="approval-actions">
              <p className="approval-status">
                {busy && "Sending your answer…"}
                {card.status === "error" && "Couldn’t reach the bot, so nothing was decided. Try again."}
              </p>
              <button
                type="button"
                className="btn ghost"
                data-first-action
                aria-disabled={busy}
                onClick={() => decide(card, false)}
              >
                {a.text?.no ?? "Don’t send"}
              </button>
              <button type="button" className="btn" aria-disabled={busy} onClick={() => decide(card, true)}>
                {a.text?.yes ?? "Send"}
              </button>
            </div>
          </div>
        );
      })}
    </section>
  );
}
