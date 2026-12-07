// Must be the first import: it loads .env before config.ts reads process.env.
import "./env.js";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { EFFORT, MODEL } from "./config.js";
import { Printer } from "./log.js";
import { type History, runTurn } from "./loop.js";
import { createRun, describeFeatures, LATEST_PHASE, ROOT, type Run, setRun } from "./phases.js";
import { stopSandbox } from "./tools/bash.js";
import { loadGoogleTools, TOOLKIT_LABELS } from "./integrations/composio.js";
import { setExternalTools, toolNames } from "./tools/registry.js";
import { appendDaily, initMemory, loadMemory, memorySummary } from "./memory/store.js";

const USAGE = `Usage: npm run phaseN [-- options]   (or: tsx src/main.ts [options])
  --phase N       which phase to run (default: BOT_PHASE, else ${LATEST_PHASE})
  --state NAME    use another state folder under runs/, e.g. --state phase-1
  --fresh         delete this phase's state folder (runs/phase-N/) and start over`;

const HELP = `Commands:
  /reset     start a new conversation
  /history   show how many messages are in the conversation
  /features  show which layers are on in this phase, and the tools
  /memory    show memory folder stats (Phase 3+)
  /help      show this list
  /exit      quit (or press Ctrl+C)`;

/** Reads --phase / --state / --fresh and sets up this phase's state folder. */
function startRun(): Run {
  const { values } = parseArgs({
    options: {
      phase: { type: "string" },
      state: { type: "string" },
      fresh: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const raw = values.phase ?? process.env.BOT_PHASE ?? String(LATEST_PHASE);
  const phase = Number(raw);
  if (!Number.isInteger(phase) || phase < 1 || phase > LATEST_PHASE) {
    throw new Error(`--phase must be a whole number from 1 to ${LATEST_PHASE} (got "${raw}").`);
  }
  const run = createRun(phase, { state: values.state });

  if (values.fresh) {
    // Only ever wipe the phase's own folder, never one borrowed with --state.
    if (values.state) throw new Error("--fresh can't be combined with --state (it would wipe the borrowed folder).");
    fs.rmSync(run.paths.state, { recursive: true, force: true });
    console.log(`Wiped ${path.relative(ROOT, run.paths.state)}.`);
  }
  return setRun(run);
}

function featureSummary(run: Run): string {
  return `Layers: ${describeFeatures(run.features)}\nTools: ${toolNames(run.features).join(", ")}`;
}

async function main() {
  let run: Run;
  try {
    run = startRun();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    process.exit(1);
  }

  // Remove the bash sandbox container (if one was started) however we exit.
  process.on("exit", stopSandbox);

  const client = new Anthropic();
  const printer = new Printer();
  let history: History = [];

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => {
    console.log("\nBye.");
    process.exit(0);
  });

  // Ctrl+D, or the end of piped input, closes stdin: finish quietly.
  let closed = false;
  rl.on("close", () => (closed = true));

  /** Shows an email the bot wants to send and waits for y/N. Anything but "y"/"yes" is a no. */
  const confirmSend = async (summary: string): Promise<boolean> => {
    printer.endLine();
    console.log(`\n──── email to send ────\n${summary}\n───────────────────────`);
    if (closed) return false;
    try {
      const answer = (await rl.question("Send this email? [y/N] ")).trim().toLowerCase();
      const yes = answer === "y" || answer === "yes";
      printer.info(yes ? "Sending." : "Not sent.");
      return yes;
    } catch {
      return false;
    }
  };

  // Phase 2 APIs: load the Gmail/Calendar tools you've connected (read-only,
  // plus sending email with your approval). Done once here so the tool list
  // stays the same for the whole run.
  let apiNotes: string[] = [];
  if (run.features.apis) {
    const google = await loadGoogleTools({ sendEmail: run.features.sendEmail, confirm: confirmSend });
    setExternalTools(google.tools, google.connected.map((t) => TOOLKIT_LABELS[t]));
    apiNotes = google.notes;
  }

  // Phase 3: copy in the memory templates the first time, then load the files.
  if (run.features.memory) {
    initMemory(run);
    loadMemory();
  }

  console.log(`Bot (phase ${run.phase}) · ${MODEL} · effort ${EFFORT}`);
  console.log(featureSummary(run));
  for (const note of apiNotes) console.log(note);
  if (run.features.memory) console.log(`Memory: ${path.relative(ROOT, run.paths.memory)} · ${memorySummary(run)}`);
  console.log(`State: ${path.relative(ROOT, run.paths.state)}${run.stateName !== `phase-${run.phase}` ? " (borrowed)" : ""}`);
  console.log(`Type a message, or /help.\n`);

  while (!closed) {
    let input: string;
    try {
      input = (await rl.question("you › ")).trim();
    } catch (err) {
      if (closed) break;
      throw err;
    }
    if (!input) continue;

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
The files were loaded when this conversation started; /reset reloads them.`
          : "Memory is off in this phase.",
      );
      continue;
    }
    if (input === "/history") {
      console.log(`${history.length} messages in this conversation.`);
      continue;
    }

    const turnStart = history.length;
    history.push({ role: "user", content: input });
    process.stdout.write("bot › ");

    try {
      const stats = await runTurn(client, history, printer);
      const web = stats.webSearches + stats.webFetches > 0 ? ` · ${stats.webSearches} search(es), ${stats.webFetches} fetch(es)` : "";
      printer.info(
        `[${stats.steps} step(s) · ${stats.inputTokens} in (${stats.cacheReadTokens} cached) · ${stats.outputTokens} out${web}]`,
      );
      // Phase 3: log the exchange to today's daily note.
      if (run.features.memory) {
        await appendDaily(input, history.slice(turnStart + 1)).catch((err) =>
          printer.error(`Couldn't write the daily note: ${err instanceof Error ? err.message : err}`),
        );
      }
    } catch (err) {
      printer.error(describeError(err));
      // If the turn failed before the bot replied at all, drop the unanswered
      // message so you can just retype it. (Removing the last message is safe;
      // editing earlier ones is not.)
      if (history.at(-1)?.role === "user" && history.at(-1)?.content === input) history.pop();
    }
    console.log();
  }

  rl.close();
}

function describeError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) {
    return "Authentication failed. Run `ant auth login`, or put ANTHROPIC_API_KEY in .env.";
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return `Permission denied: ${err.message}`;
  }
  if (err instanceof Anthropic.RateLimitError) {
    return "Rate limited. Wait a moment and try again.";
  }
  if (err instanceof Anthropic.BadRequestError) {
    return `Bad request: ${err.message}`;
  }
  if (err instanceof Anthropic.APIError) {
    return `API error ${err.status ?? ""}: ${err.message}`;
  }
  if (err instanceof Error && /authentication method/i.test(err.message)) {
    return "No Anthropic credentials found. Run `ant auth login`, or copy .env.example to .env and add your key.";
  }
  return err instanceof Error ? err.message : String(err);
}

main();
