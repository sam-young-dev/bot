import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { getTime } from "./time.js";
import type { BotTool } from "./types.js";
import { listFiles, readFile, writeFile } from "./workspace.js";

/** Every tool the bot has. Add new tools here. */
export const TOOLS: BotTool<any>[] = [getTime, listFiles, readFile, writeFile];

/** The tool definitions sent to the API, generated from the Zod schemas. */
export function apiTools(): Anthropic.Beta.BetaTool[] {
  return TOOLS.map((tool) => {
    const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.input) as Record<string, unknown>;
    return {
      name: tool.name,
      description: tool.description,
      input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
      // Stream large inputs (like file contents) as they're generated. The
      // API then skips validating them, so runTool validates instead.
      eager_input_streaming: true,
    };
  });
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

/** Validates the model's input against the tool's schema, then runs it. Never throws. */
export async function runTool(name: string, input: unknown): Promise<ToolOutcome> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { content: `Unknown tool: ${name}`, isError: true };

  const parsed = tool.input.safeParse(input);
  if (!parsed.success) {
    return { content: `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`, isError: true };
  }

  try {
    return { content: await tool.run(parsed.data), isError: false };
  } catch (err) {
    return { content: err instanceof Error ? err.message : String(err), isError: true };
  }
}
