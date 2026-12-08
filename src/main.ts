// Must be the first import: it loads .env before config.ts reads process.env.
import "./env.js";
import path from "node:path";
import readline from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import {
  DREAM_AT,
  EFFORT,
  HEARTBEAT_EVERY,
  MODEL,
  TELEGRAM_APPROVAL_TIMEOUT_MS,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_OWNER_ID,
} from "./config.js";
import { Printer, printIncoming, printSent, type TurnObserver, WakePrinter } from "./log.js";
import { type History, runTurn } from "./loop.js";
import { describeFeatures, LATEST_PHASE, ROOT, type Run } from "./phases.js";
import { describeError, startRun } from "./startup.js";
import { stopSandbox } from "./tools/bash.js";
import { loadGoogleTools, TOOLKIT_LABELS } from "./integrations/composio.js";
import { setExternalTools, toolNames, toolsByTier } from "./tools/registry.js";
import { setApprover } from "./permissions.js";
import { appendDaily, initMemory, loadMemory, memorySummary } from "./memory/store.js";
import { claudeDreamer, dream, type DreamResult, lineDiff, parseClock, readDreamState, scheduleDaily } from "./memory/dream.js";
import { inWake, setSink, userMessage } from "./proactive/outbox.js";
import { describeTasks, listTasks } from "./proactive/schedule.js";
import { heartbeatChecks, initHeartbeatFile, proactivitySummary, runWake, startProactivity, type Wake } from "./proactive/wake.js";
import {
  type Channel,
  ChannelObserver,
  type ConfirmLabels,
  EMAIL_LABELS,
  type Incoming,
  setLiveChannels,
  TOOL_LABELS,
} from "./channels/channel.js";
import { TelegramChannel } from "./channels/telegram.js";

const USAGE = `Usage: npm run phaseN [-- options]   (or: tsx src/main.ts [options])
  --phase N         which phase to run (default: BOT_PHASE, else ${LATEST_PHASE})
  --state NAME      use another state folder under runs/, e.g. --state phase-1
  --fresh           delete this phase's state folder (runs/phase-N/) and start over
  --dream-at TIME   when the nightly dream runs: 15:20, 3:20pm, or "off" (Phase 4+, default ${DREAM_AT})
  --heartbeat EVERY how often the heartbeat runs: 1m, 30m, 2h, or "off" (Phase 5+, default ${HEARTBEAT_EVERY})
Environment (Phase 6+): TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_ID turn on Telegram (see README).`;

const HELP = `Commands:
  /reset      start a new conversation
  /history    show how many messages are in the conversation
  /features   show which layers are on in this phase, and the tools
  /memory     show memory folder stats (Phase 3+)
  /dream      tidy MEMORY.md now and show what changed (Phase 4+)
  /tasks      show scheduled tasks and the heartbeat (Phase 5+)
  /heartbeat  run a heartbeat now (Phase 5+)
  /tiers      show each tool's permission tier (Phase 7+)
  /help       show this list
  /exit       quit (or press Ctrl+C)`;

const TELEGRAM_HELP = `I'm the same bot as in your terminal: same memory, same conversation. Just type.
/reset starts a new conversation (in the terminal too)
/tasks shows scheduled tasks and the heartbeat
/features shows what I can do
/tiers shows which tools ask you first (Phase 7)
/help shows this`;

function featureSummary(run: Run): string {
  return `Layers: ${describeFeatures(run.features)}\nTools: ${toolNames(run.features).join(", ")}`;
}

/** Phase 7: which tools run straight away, which ask, which are refused. */
function tierSummary(run: Run): string {
  const t = toolsByTier(run.features);
  const show = (names: string[]) => (names.length > 0 ? names.join(", ") : "(none)");
  return `Permission tiers:\n  auto:    ${show(t.auto)}\n  ask:     ${show(t.ask)}\n  blocked: ${show(t.blocked)}`;
}

interface Asking {
  /** The terminal's divider: "email to send". */
  heading: string;
  /** Shown above the summary in a channel ("Allow bash?"). The email is shown on its own. */
  title?: string;
  /** The terminal's question: "Send this email? [y/N] ". */
  question: string;
  labels: ConfirmLabels;
}

const EMAIL_ASK: Asking = { heading: "email to send", question: "Send this email? [y/N] ", labels: EMAIL_LABELS };

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

async function main() {
  let run: Run;
  let dreamClock: string | undefined;
  let heartbeatMs: number | undefined;
  try {
    ({ run, dreamClock, heartbeatMs } = startRun(USAGE));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    process.exit(1);
  }

  // Remove the bash sandbox container (if one was started) however we exit.
  process.on("exit", stopSandbox);

  const client = new Anthropic();
  const printer = new Printer();
  /** The one conversation. Phase 6: the terminal and Telegram both add to it. */
  let history: History = [];

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => {
    console.log("\nBye.");
    process.exit(0);
  });

  // Ctrl+D, or the end of piped input, closes stdin: finish quietly.
  let closed = false;
  rl.on("close", () => (closed = true));
  /** After something printed between your messages, show the prompt again. */
  const reprompt = () => {
    if (!closed) rl.prompt(true);
  };

  /** Phase 6: the channel the running chat turn came from; undefined is the terminal. */
  let turnChannel: Channel | undefined;

  /**
   * Shows the user something to approve and waits for yes or no: in the
   * channel the request came from (Phase 6), else in the terminal, where
   * anything but "y"/"yes" is a no.
   */
  const askUser = async (summary: string, how: Asking): Promise<boolean> => {
    const outcome = (yes: boolean) => printer.info(`${capitalize(yes ? how.labels.doing : how.labels.notDone)}.`);
    // Phase 6: ask where the request came from, since that's where you are.
    if (turnChannel) {
      const label = turnChannel.label;
      console.log(`\n──── ${how.heading} (approve it in ${label}) ────\n${summary}\n───────────────────────`);
      try {
        const yes = await turnChannel.confirm(how.title ? `${how.title}\n\n${summary}` : summary, how.labels);
        outcome(yes);
        return yes;
      } catch (err) {
        printer.error(`Couldn't ask in ${label}, so it's ${how.labels.notDone}: ${describeError(err)}`);
        return false;
      }
    }
    console.log(`\n──── ${how.heading} ────\n${summary}\n───────────────────────`);
    if (closed) return false;
    try {
      const answer = (await rl.question(how.question)).trim().toLowerCase();
      const yes = answer === "y" || answer === "yes";
      outcome(yes);
      return yes;
    } catch {
      return false;
    }
  };

  /** Phases 2 to 6: shows an email the bot wants to send and waits for y/N. */
  const confirmSend = async (summary: string): Promise<boolean> => {
    printer.endLine();
    if (inWake()) {
      printer.info("(The bot tried to send an email on its own during a wake. Not sent: emails need you there to approve them.)");
      return false;
    }
    return askUser(summary, EMAIL_ASK);
  };

  // Phase 7: every `ask` tool call comes here (src/permissions.ts). The gate
  // has already refused it if a wake is running; check again anyway.
  if (run.features.permissions) {
    setApprover(async ({ tool, summary }) => {
      printer.endLine();
      if (inWake()) return false;
      const email = tool === "GMAIL_SEND_EMAIL";
      return askUser(
        summary,
        email
          ? EMAIL_ASK
          : { heading: `${tool} wants your OK`, title: `Allow ${tool}?`, question: `Allow ${tool}? [y/N] `, labels: TOOL_LABELS },
      );
    });
  }

  // Phase 2 APIs: load the Gmail/Calendar tools you've connected (read-only,
  // plus sending email with your approval). Done once here so the tool list
  // stays the same for the whole run.
  let apiNotes: string[] = [];
  if (run.features.apis) {
    const google = await loadGoogleTools({
      sendEmail: run.features.sendEmail,
      confirm: confirmSend,
      permissions: run.features.permissions,
    });
    setExternalTools(google.tools, google.connected.map((t) => TOOLKIT_LABELS[t]));
    apiNotes = google.notes;
  }

  // Phase 3: copy in the memory templates the first time, then load the files.
  if (run.features.memory) {
    initMemory(run);
    loadMemory();
  }

  // Phase 6: Telegram, if it's set up. It's live (in the prompt, getting
  // messages) only with an owner: without one it just prints who writes.
  const channelNotes: string[] = [];
  let telegram: TelegramChannel | undefined;
  if (run.features.channels.includes("telegram")) {
    const owner = TELEGRAM_OWNER_ID === undefined ? undefined : Number(TELEGRAM_OWNER_ID);
    if (!TELEGRAM_BOT_TOKEN) {
      channelNotes.push("Telegram: off. Put TELEGRAM_BOT_TOKEN in .env to turn it on (see README).");
    } else if (owner !== undefined && !Number.isSafeInteger(owner)) {
      channelNotes.push(`Telegram: off. TELEGRAM_OWNER_ID must be your numeric Telegram user id (got "${TELEGRAM_OWNER_ID}").`);
    } else {
      const tg = new TelegramChannel({
        token: TELEGRAM_BOT_TOKEN,
        ownerId: owner,
        approvalTimeoutMs: TELEGRAM_APPROVAL_TIMEOUT_MS,
        log: (msg) => {
          printer.info(`\n${msg}`);
          reprompt();
        },
      });
      try {
        const name = await tg.connect();
        telegram = tg;
        channelNotes.push(
          owner !== undefined
            ? `Telegram: @${name}, answering only user ${owner}`
            : `Telegram: @${name}, but TELEGRAM_OWNER_ID isn't set, so it answers no one. Message @${name} and your id prints here.`,
        );
      } catch (err) {
        channelNotes.push(`Telegram: off. ${describeError(err)}`);
      }
    }
  }
  const liveTelegram = telegram?.ownerId !== undefined ? telegram : undefined;
  setLiveChannels(liveTelegram ? ["cli", "telegram"] : ["cli"]);

  // One thing at a time: a chat turn (from any channel), a dream or a wake.
  // Background jobs (the nightly dream, the scheduler) skip a check while
  // something runs; messages wait their turn.
  let pending = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T,>(fn: () => Promise<T>): Promise<T> => {
    pending++;
    const job = queue.then(fn);
    queue = job
      .then(
        () => {},
        () => {},
      )
      .finally(() => pending--);
    return job;
  };
  const busy = () => pending > 0;
  const idle = async () => {
    while (pending > 0) await queue;
  };

  const dreaming = run.features.memory && run.features.dreaming;
  const dreamer = claudeDreamer(client);

  /** Phase 4: runs one dream and prints what changed. */
  const runDream = (why: "nightly" | "manual") =>
    exclusive(async () => {
      printer.info(why === "nightly" ? "\n(dreaming: the nightly MEMORY.md tidy-up)" : "Dreaming…");
      try {
        showDream(await dream(dreamer, { force: why === "manual" }), printer);
      } catch (err) {
        printer.error(`Dream failed: ${describeError(err)}`);
      }
    });

  // Phase 4: the nightly dream, checked every 30 seconds while the bot runs.
  let nightly: ReturnType<typeof scheduleDaily> | undefined;
  if (dreaming && dreamClock) {
    nightly = scheduleDaily(parseClock(dreamClock), async () => {
      if (busy()) return false; // try again in 30 seconds
      await runDream("nightly");
      reprompt();
      return true;
    });
  }

  // Phase 5: proactivity. Messages the bot sends on its own print here;
  // the wake itself prints dimmed, like a note to self.
  const wakePrinter = new WakePrinter();
  const doWake = (wake: Wake, fromCommand = false): Promise<void> =>
    exclusive(async () => {
      printer.info(
        wake.kind === "task"
          ? `\n(woken by scheduled task ${wake.due.task.id}: ${wake.due.task.task})`
          : `\n(heartbeat: going through ${wake.checks.length} check(s) in HEARTBEAT.md)`,
      );
      try {
        const r = await runWake(wake, (h, o) => runTurn(client, h, o, "wake"), wakePrinter);
        wakePrinter.endLine();
        printer.info(
          `[wake: ${r.sent.length} message(s) sent · ${r.stats.steps} step(s) · ${r.stats.inputTokens} in (${r.stats.cacheReadTokens} cached) · ${r.stats.outputTokens} out]`,
        );
      } catch (err) {
        printer.error(`Wake failed: ${describeError(err)}`);
      }
      if (!fromCommand) reprompt();
    });

  let proactivity: ReturnType<typeof startProactivity> | undefined;
  if (run.features.heartbeat) {
    initHeartbeatFile(run);
    setSink((m) => {
      wakePrinter.endLine();
      printSent(m);
      // Phase 6: and to your phone.
      liveTelegram?.send(m.text).catch((err) => printer.error(`Couldn't send it to Telegram: ${describeError(err)}`));
    });
    proactivity = startProactivity({
      heartbeatMs,
      isBusy: busy,
      wake: (w) => doWake(w),
      onError: (err) => printer.error(`Scheduler: ${describeError(err)}`),
    });
  }

  /**
   * One chat turn on the shared conversation. `text` is what the model and
   * the daily notes see (tagged with its channel); `observer` shows the turn.
   */
  const chatTurn = async (text: string, channel: Channel | undefined, observer: TurnObserver) => {
    const conversation = history;
    const turnStart = conversation.length;
    // Phase 5: anything the bot sent on its own since your last message rides along in front of it.
    const { message: userMsg, restore } = userMessage(text);
    conversation.push(userMsg);
    process.stdout.write("bot › ");

    turnChannel = channel;
    try {
      const stats = await runTurn(client, conversation, observer);
      const web = stats.webSearches + stats.webFetches > 0 ? ` · ${stats.webSearches} search(es), ${stats.webFetches} fetch(es)` : "";
      observer.info(
        `[${stats.steps} step(s) · ${stats.inputTokens} in (${stats.cacheReadTokens} cached) · ${stats.outputTokens} out${web}]`,
      );
      // Phase 3: log the exchange to today's daily note.
      if (run.features.memory) {
        await appendDaily(text, conversation.slice(turnStart + 1)).catch((err) =>
          observer.error(`Couldn't write the daily note: ${err instanceof Error ? err.message : err}`),
        );
      }
    } catch (err) {
      observer.error(describeError(err));
      // If the turn failed before the bot replied at all, drop the unanswered
      // message so you can just retype it. (Removing the last message is safe;
      // editing earlier ones is not.)
      if (conversation.at(-1) === userMsg) {
        conversation.pop();
        restore();
      }
    } finally {
      turnChannel = undefined;
    }
  };

  /** Phase 6: a message from Telegram. Printed here too, so the terminal shows the whole conversation. */
  const fromTelegram = (tg: TelegramChannel) => (m: Incoming) => {
    const text = m.text.trim();
    if (!text) return;
    if (text.startsWith("/")) return void telegramCommand(tg, text);
    void exclusive(async () => {
      printIncoming("Telegram", text);
      const mins = Math.round((Date.now() - m.sentAt.getTime()) / 60_000);
      const age = mins < 2 ? "" : mins < 90 ? `, sent ${mins} min ago` : `, sent ${Math.round(mins / 60)} h ago`;
      const observer = new ChannelObserver(printer, (t) => tg.send(t), (err) =>
        printer.error(`Couldn't send to Telegram: ${describeError(err)}`),
      );
      tg.typing();
      const typing = setInterval(() => tg.typing(), 4_000);
      try {
        await chatTurn(`[via Telegram${age}] ${text}`, tg, observer);
      } finally {
        clearInterval(typing);
      }
      await observer.done();
      if (observer.sent === 0) await tg.send("(no reply)").catch(() => {});
      console.log();
      reprompt();
    });
  };

  const telegramCommand = (tg: TelegramChannel, raw: string) =>
    exclusive(async () => {
      const cmd = raw.split(/\s+/)[0].replace(/@\w+$/, "").toLowerCase();
      let reply: string;
      if (cmd === "/start" || cmd === "/help") reply = TELEGRAM_HELP;
      else if (cmd === "/reset") {
        history = [];
        if (run.features.memory) loadMemory();
        printer.info("\n(Telegram: /reset. Started a new conversation.)");
        reprompt();
        reply = "Started a new conversation.";
      } else if (cmd === "/tasks") {
        reply = proactivity ? `${proactivitySummary(heartbeatMs)}\n${describeTasks(listTasks())}` : "Proactivity is off in this phase.";
      } else if (cmd === "/features") {
        reply = `Phase ${run.phase}\n${featureSummary(run)}`;
      } else if (cmd === "/tiers") {
        reply = run.features.permissions ? tierSummary(run) : "Permission tiers are off in this phase.";
      } else {
        reply = `${cmd} only works in the terminal. Here: /reset, /tasks, /features, /tiers, /help.`;
      }
      await tg.send(reply).catch((err) => printer.error(`Couldn't send to Telegram: ${describeError(err)}`));
    });

  console.log(`Bot (phase ${run.phase}) · ${MODEL} · effort ${EFFORT}`);
  console.log(featureSummary(run));
  for (const note of apiNotes) console.log(note);
  if (run.features.permissions) console.log(tierSummary(run));
  if (run.features.memory) console.log(`Memory: ${path.relative(ROOT, run.paths.memory)} · ${memorySummary(run)}`);
  if (dreaming) console.log(`Dreaming: ${dreamSummary(run, nightly?.next())}`);
  if (proactivity) console.log(`Proactivity: ${proactivitySummary(heartbeatMs)}`);
  for (const note of channelNotes) console.log(note);
  console.log(`State: ${path.relative(ROOT, run.paths.state)}${run.stateName !== `phase-${run.phase}` ? " (borrowed)" : ""}`);
  console.log(`Type a message, or /help.\n`);

  if (telegram) telegram.start(fromTelegram(telegram));

  while (!closed) {
    let input: string;
    try {
      input = (await rl.question("you › ")).trim();
    } catch (err) {
      if (closed) break;
      throw err;
    }
    if (!input) continue;

    // A wake or a message from another channel is running: let it finish first.
    if (busy()) {
      printer.info("(waiting for the bot to finish what it's doing…)");
      await idle();
    }

    if (input === "/exit") break;
    if (input === "/help") {
      console.log(HELP);
      continue;
    }
    if (input === "/reset") {
      history = [];
      // A new conversation picks up what was saved during the last one.
      if (run.features.memory) loadMemory();
      console.log("Started a new conversation.");
      continue;
    }
    if (input === "/features") {
      console.log(`Phase ${run.phase}
${featureSummary(run)}`);
      continue;
    }
    if (input === "/memory") {
      console.log(
        run.features.memory
          ? `${path.relative(ROOT, run.paths.memory)} · ${memorySummary(run)}
${dreaming ? `Dreaming: ${dreamSummary(run, nightly?.next())}\n` : ""}The files were loaded when this conversation started; /reset reloads them.`
          : "Memory is off in this phase.",
      );
      continue;
    }
    if (input === "/dream") {
      if (dreaming) await runDream("manual");
      else console.log(run.features.memory ? "Dreaming is off in this phase (it starts in Phase 4)." : "Memory is off in this phase.");
      continue;
    }
    if (input === "/tasks") {
      if (!proactivity) console.log("Proactivity is off in this phase (it starts in Phase 5).");
      else console.log(`${proactivitySummary(heartbeatMs)}\n${describeTasks(listTasks())}`);
      continue;
    }
    if (input === "/heartbeat") {
      if (!proactivity) {
        console.log("Proactivity is off in this phase (it starts in Phase 5).");
        continue;
      }
      const checks = heartbeatChecks(run);
      if (checks.length === 0) {
        console.log(`HEARTBEAT.md has no checks yet. Add bullet points to ${path.relative(ROOT, run.paths.heartbeat)} (see the examples in it).`);
      } else {
        await doWake({ kind: "heartbeat", checks }, true);
        console.log();
      }
      continue;
    }
    if (input === "/tiers") {
      console.log(run.features.permissions ? tierSummary(run) : "Permission tiers are off in this phase (they start in Phase 7).");
      continue;
    }
    if (input === "/history") {
      console.log(`${history.length} messages in this conversation.`);
      continue;
    }

    await exclusive(() => chatTurn(input, undefined, printer));
    console.log();
  }

  const inputEnded = closed; // Ctrl+D or no stdin, rather than /exit
  rl.close();
  // Phase 6: with no terminal input (Ctrl+D, or running under pm2), keep answering on Telegram.
  if (inputEnded && liveTelegram) {
    console.log("No terminal input; still listening on Telegram. Press Ctrl+C to stop.");
    process.on("SIGINT", () => process.exit(0));
    return;
  }
  telegram?.stop();
}

/** Phase 4: prints a dream's result: what it read, the diff, and where the old file went. */
function showDream(r: DreamResult, printer: Printer) {
  const read = `${r.entries} exchange(s) since the last dream${r.omitted > 0 ? ` (${r.omitted} older one(s) left out)` : ""}`;
  if (!r.ran) return printer.info(`Nothing new to dream about (${read}, MEMORY.md unchanged).`);
  if (!r.changed) return printer.info(`Read ${read}. MEMORY.md needed no changes.`);
  printer.info(`Read ${read}. MEMORY.md changes:`);
  printer.diff(lineDiff(r.before, r.after));
  if (r.changes.length > 0) printer.info(r.changes.map((c) => `  · ${c}`).join("\n"));
  if (r.keptConcurrent.length > 0) printer.info(`Kept ${r.keptConcurrent.length} fact(s) saved while dreaming.`);
  if (r.backup) printer.info(`Old version: ${path.relative(ROOT, r.backup)}`);
  printer.info("The new MEMORY.md goes into the prompt at the next /reset or restart.");
}

/** Phase 4: "last dream 2026-12-07 03:00 · next 2026-12-08 03:00" for the banner and /memory. */
function dreamSummary(run: Run, next: Date | undefined): string {
  const fmt = (d: Date) => d.toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
  const last = readDreamState(run);
  return [
    last ? `last dream ${fmt(new Date(last.lastDream))}` : "never dreamed",
    next ? `next ${fmt(next)}` : "nightly dream off (/dream still works)",
  ].join(" · ");
}

main();
