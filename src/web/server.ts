// Must be the first import: it loads .env (and the web's defaults) before anything reads process.env.
import "./env.js";
import http from "node:http";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import express from "express";
import react from "@vitejs/plugin-react";
import { createServer as createVite } from "vite";
import { CopilotRuntime, InMemoryAgentRunner } from "@copilotkit/runtime/v2";
import { createCopilotExpressHandler } from "@copilotkit/runtime/v2/express";
import { DREAM_AT, EFFORT, HEARTBEAT_EVERY, MODEL } from "../config.js";
import { Printer, printSent, WakePrinter } from "../log.js";
import { runTurn } from "../loop.js";
import { claudeDreamer, dream, parseClock, scheduleDaily } from "../memory/dream.js";
import { initMemory, loadMemory, memorySummary } from "../memory/store.js";
import { loadGoogleTools, TOOLKIT_LABELS } from "../integrations/composio.js";
import { describeFeatures, LATEST_PHASE, ROOT } from "../phases.js";
import { describeError, startRun } from "../startup.js";
import { stopSandbox } from "../tools/bash.js";
import { setExternalTools, toolNames, toolsByTier } from "../tools/registry.js";
import { setApprover } from "../permissions.js";
import { inWake, type SentMessage, setSink } from "../proactive/outbox.js";
import { initHeartbeatFile, proactivitySummary, runWake, startProactivity } from "../proactive/wake.js";
import { BotAgent, runExclusive, turnInProgress } from "./agent.js";
import { decideApproval, listApprovals, requestApproval } from "./approvals.js";

/**
 * The web UI: a CopilotKit chat page in front of the same bot the terminal
 * runs. Same phases, tools, memory and state folder; only the front end
 * differs. One process, one port:
 *
 *   /api/copilotkit   CopilotKit runtime, with the bot registered as agent "bot"
 *   /bot/info         phase, model and tools, for the page header
 *   /bot/approvals    emails waiting for your OK (the terminal's y/N)
 *   /bot/messages     messages the bot sent on its own (Phase 5)
 *   everything else   the React page in web/, served by Vite (hot reload)
 */

const USAGE = `Usage: npm run web [-- options]
  --phase N         which phase to run (default: BOT_PHASE, else ${LATEST_PHASE})
  --state NAME      use another state folder under runs/, e.g. --state phase-1
  --fresh           delete this phase's state folder (runs/phase-N/) and start over
  --dream-at TIME   when the nightly dream runs: 15:20, 3:20pm, or "off" (Phase 4+, default ${DREAM_AT})
  --heartbeat EVERY how often the heartbeat runs: 1m, 30m, 2h, or "off" (Phase 5+, default ${HEARTBEAT_EVERY})
Environment: BOT_WEB_PORT (default 4111). The page only listens on 127.0.0.1.`;

const PORT = Number(process.env.BOT_WEB_PORT ?? 4111);
/** Only this computer can reach the page: the bot can run commands and send email. */
const HOST = "127.0.0.1";

async function main() {
  let started;
  try {
    started = startRun(USAGE);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    process.exit(1);
  }
  const { run, dreamClock, heartbeatMs } = started;
  process.on("exit", stopSandbox);

  const client = new Anthropic();
  const printer = new Printer();

  // Phase 2 APIs. Sending email waits for your OK in the page instead of the terminal.
  let apiNotes: string[] = [];
  if (run.features.apis) {
    const google = await loadGoogleTools({
      sendEmail: run.features.sendEmail,
      permissions: run.features.permissions,
      confirm: async (summary) => {
        if (inWake()) {
          printer.info("(The bot tried to send an email on its own during a wake. Not sent: emails need you there to approve them.)");
          return false;
        }
        printer.info(`\n──── email to send (approve it in the browser) ────\n${summary}`);
        const yes = await requestApproval(summary);
        printer.info(yes ? "Sending." : "Not sent.");
        return yes;
      },
    });
    setExternalTools(google.tools, google.connected.map((t) => TOOLKIT_LABELS[t]));
    apiNotes = google.notes;
  }

  // Phase 7: tool calls in the `ask` tier wait for your OK in the page, like emails.
  if (run.features.permissions) {
    setApprover(async ({ tool, summary }) => {
      if (inWake()) return false;
      const email = tool === "GMAIL_SEND_EMAIL";
      printer.info(`
──── ${email ? "email to send" : `${tool} wants your OK`} (approve it in the browser) ────
${summary}`);
      const yes = await requestApproval(
        summary,
        email
          ? undefined
          : {
              title: `The bot wants to run ${tool}`,
              yes: "Allow",
              no: "Deny",
              approved: `Approved. The bot is running ${tool}.`,
              nothingDone: "nothing was run",
            },
      );
      printer.info(yes ? (email ? "Sending." : "Running it.") : email ? "Not sent." : "Not run.");
      return yes;
    });
  }

  // Phase 3 memory.
  if (run.features.memory) {
    initMemory(run);
    loadMemory();
  }

  // Phase 4: the nightly dream, waiting while a turn runs.
  if (run.features.memory && run.features.dreaming && dreamClock) {
    const dreamer = claudeDreamer(client);
    scheduleDaily(parseClock(dreamClock), async () => {
      if (turnInProgress()) return false; // busy: try again in 30 seconds
      printer.info("\n(dreaming: the nightly MEMORY.md tidy-up)");
      try {
        const r = await dream(dreamer);
        printer.info(r.changed ? `MEMORY.md updated: ${r.changes.join("; ")}` : "MEMORY.md needed no changes.");
      } catch (err) {
        printer.error(`Dream failed: ${describeError(err)}`);
      }
      return true;
    });
  }

  // Phase 5: proactivity. Messages the bot sends on its own are kept for the
  // page to fetch, and printed here. Wakes queue with chat turns, one at a time.
  const sentMessages: SentMessage[] = [];
  if (run.features.heartbeat) {
    initHeartbeatFile(run);
    const wakePrinter = new WakePrinter();
    setSink((m) => {
      sentMessages.push(m);
      if (sentMessages.length > 100) sentMessages.shift();
      wakePrinter.endLine();
      printSent(m);
    });
    startProactivity({
      heartbeatMs,
      isBusy: turnInProgress,
      wake: (wake) =>
        runExclusive(async () => {
          printer.info(
            wake.kind === "task" ? `\n(woken by scheduled task ${wake.due.task.id}: ${wake.due.task.task})` : "\n(heartbeat)",
          );
          try {
            const r = await runWake(wake, (h, o) => runTurn(client, h, o, "wake"), wakePrinter);
            wakePrinter.endLine();
            printer.info(`[wake: ${r.sent.length} message(s) sent · ${r.stats.steps} step(s)]`);
          } catch (err) {
            printer.error(`Wake failed: ${describeError(err)}`);
          }
        }),
      onError: (err) => printer.error(`Scheduler: ${describeError(err)}`),
    });
  }

  const runtime = new CopilotRuntime({
    agents: { bot: new BotAgent(client) },
    runner: new InMemoryAgentRunner(),
    // One person, on localhost: every request is the bot's owner.
    identifyUser: () => ({ id: "owner", name: "Owner" }),
  });

  const app = express();
  // Same origin as the page, so no CORS.
  app.use(createCopilotExpressHandler({ runtime, basePath: "/api/copilotkit", cors: false }));

  app.get("/bot/info", (_req, res) => {
    res.json({
      phase: run.phase,
      model: MODEL,
      effort: EFFORT,
      state: run.stateName,
      layers: describeFeatures(run.features),
      tools: toolNames(run.features),
      tiers: run.features.permissions ? toolsByTier(run.features) : undefined,
      memory: run.features.memory ? memorySummary(run) : undefined,
      proactivity: run.features.heartbeat ? proactivitySummary(heartbeatMs) : undefined,
      notes: apiNotes,
    });
  });
  app.get("/bot/approvals", (_req, res) => res.json(listApprovals()));
  app.get("/bot/messages", (_req, res) => res.json(sentMessages));
  app.post("/bot/approvals/:id", express.json(), (req, res) => {
    const ok = decideApproval(req.params.id, req.body?.approve === true);
    res.status(ok ? 200 : 404).json({ ok });
  });

  const server = http.createServer(app);
  const vite = await createVite({
    root: path.join(ROOT, "web"),
    configFile: false,
    plugins: [react()],
    appType: "spa",
    // Hot reload shares this server's port instead of opening its own.
    server: { middlewareMode: true, hmr: { server } },
    logLevel: "warn",
  });
  app.use(vite.middlewares);

  const shutdown = () => void vite.close().finally(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  server.on("error", (err: NodeJS.ErrnoException) => {
    console.error(
      err.code === "EADDRINUSE"
        ? `Port ${PORT} is already in use (another \`npm run web\`?). Stop it, or set BOT_WEB_PORT.`
        : `Server error: ${err.message}`,
    );
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`Bot (phase ${run.phase}) · ${MODEL} · effort ${EFFORT} · state ${path.relative(ROOT, run.paths.state)}`);
    console.log(`Tools: ${toolNames(run.features).join(", ")}`);
    for (const note of apiNotes) console.log(note);
    // Phase 6: Telegram belongs to the terminal bot (only one process can read a bot's messages).
    if (run.features.channels.includes("telegram")) console.log(`Telegram isn't connected here; it runs with the terminal bot (npm run phase${run.phase}).`);
    console.log(`\nOpen http://localhost:${PORT} (Ctrl+C to stop). Each step also prints here.\n`);
  });
}

main();
