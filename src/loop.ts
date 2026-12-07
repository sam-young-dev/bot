import Anthropic from "@anthropic-ai/sdk";
import { EFFORT, MAX_STEPS, MODEL } from "./config.js";
import { logUsage, Printer } from "./log.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import { apiTools, runTool } from "./tools/registry.js";

export type History = Anthropic.Beta.BetaMessageParam[];

export interface TurnStats {
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/**
 * The agent loop: the part that turns a chatbot into an agent.
 *
 * 1. Send the whole conversation to the model.
 * 2. If it asks for tools (stop_reason "tool_use"), run them, append the
 *    results, and go back to 1.
 * 3. If it's done (stop_reason "end_turn"), stop.
 *
 * `history` is only ever appended to. The API checks that earlier turns
 * (including thinking blocks) come back unchanged, so never edit or
 * reorder past messages.
 */
export async function runTurn(client: Anthropic, history: History, printer: Printer): Promise<TurnStats> {
  const tools = apiTools();
  const stats: TurnStats = { steps: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  let retries = 0;

  while (stats.steps < MAX_STEPS) {
    stats.steps++;
    printer.step(stats.steps);

    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      system: SYSTEM_PROMPT,
      tools,
      messages: history,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: EFFORT },
      // Cache the stable prefix (system + tools + earlier turns) automatically.
      cache_control: { type: "ephemeral" },
      // If a safety classifier declines, retry on a suitable fallback model
      // within the same call instead of just stopping.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });

    stream.on("thinking", (delta) => printer.thinking(delta));
    stream.on("text", (delta) => printer.text(delta));

    let message: Anthropic.Beta.BetaMessage;
    try {
      message = await stream.finalMessage();
      retries = 0;
    } catch (err) {
      // API errors (auth, rate limit, bad request) go up to the caller.
      // A tool input that couldn't be parsed, or a dropped connection, is retried.
      const missingCredentials = err instanceof Error && /authentication method/i.test(err.message);
      if (err instanceof Anthropic.APIError || missingCredentials || retries++ >= 2) throw err;
      printer.error("Stream failed (bad tool input or dropped connection); retrying this step.");
      stats.steps--;
      continue;
    }

    logUsage(message);
    stats.inputTokens += message.usage.input_tokens;
    stats.outputTokens += message.usage.output_tokens;
    stats.cacheReadTokens += message.usage.cache_read_input_tokens ?? 0;

    for (const block of message.content) {
      if (block.type === "fallback") {
        printer.info(`(${block.from.model} declined; ${block.to.model} took over)`);
      }
    }

    // Refused even after fallbacks. Don't append it, and never run its tools.
    if (message.stop_reason === "refusal") {
      printer.error(`The model declined this request${message.stop_details?.category ? ` (${message.stop_details.category})` : ""}.`);
      return stats;
    }

    // A long server-side turn paused; send it back so the server continues it.
    if (message.stop_reason === "pause_turn") {
      history.push({ role: "assistant", content: message.content });
      continue;
    }

    const toolCalls = message.content.filter(
      (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
    );

    // A tool call cut off by max_tokens may look valid but be truncated.
    if (message.stop_reason === "max_tokens" && toolCalls.length > 0) {
      throw new Error("A tool call was cut off by max_tokens; not running it.");
    }

    // Always keep the full content (thinking, text, tool calls, fallback blocks).
    history.push({ role: "assistant", content: message.content });

    if (toolCalls.length === 0) {
      printer.endLine();
      if (message.stop_reason === "max_tokens") printer.info("(reply was cut off at max_tokens)");
      return stats; // end_turn: the agent is done
    }

    // Run every requested tool (in parallel), then send all results back in ONE user message.
    for (const call of toolCalls) printer.toolCall(call.name, call.input);
    const outcomes = await Promise.all(toolCalls.map((call) => runTool(call.name, call.input)));
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = toolCalls.map((call, i) => {
      printer.toolResult(call.name, outcomes[i].content, outcomes[i].isError);
      return {
        type: "tool_result",
        tool_use_id: call.id,
        content: outcomes[i].content,
        is_error: outcomes[i].isError,
      };
    });
    history.push({ role: "user", content: results });
  }

  printer.error(`Stopped after ${MAX_STEPS} steps (MAX_STEPS in src/config.ts).`);
  return stats;
}
