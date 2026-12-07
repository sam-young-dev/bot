import readline from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import { EFFORT, MODEL, WORKSPACE } from "./config.js";
import { Printer } from "./log.js";
import { type History, runTurn } from "./loop.js";

// Load ANTHROPIC_API_KEY from .env if there is one. Not needed after `ant auth login`.
try {
  process.loadEnvFile();
} catch {
  // no .env file: fine
}

const HELP = `Commands:
  /reset    start a new conversation
  /history  show how many messages are in the conversation
  /help     show this list
  /exit     quit (or press Ctrl+C)`;

async function main() {
  const client = new Anthropic();
  const printer = new Printer();
  let history: History = [];

  console.log(`Bot (phase 1) · ${MODEL} · effort ${EFFORT}`);
  console.log(`Workspace: ${WORKSPACE}`);
  console.log(`Type a message, or /help.\n`);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => {
    console.log("\nBye.");
    process.exit(0);
  });

  while (true) {
    const input = (await rl.question("you › ")).trim();
    if (!input) continue;

    if (input === "/exit") break;
    if (input === "/help") {
      console.log(HELP);
      continue;
    }
    if (input === "/reset") {
      history = [];
      console.log("Started a new conversation.");
      continue;
    }
    if (input === "/history") {
      console.log(`${history.length} messages in this conversation.`);
      continue;
    }

    history.push({ role: "user", content: input });
    process.stdout.write("bot › ");

    try {
      const stats = await runTurn(client, history, printer);
      printer.info(
        `[${stats.steps} step(s) · ${stats.inputTokens} in (${stats.cacheReadTokens} cached) · ${stats.outputTokens} out]`,
      );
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
