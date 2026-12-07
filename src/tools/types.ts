import type { z } from "zod";

/**
 * A tool the bot can call. The Zod schema does double duty: it is turned into
 * the JSON Schema the model sees, and it validates what the model sends back
 * before `run` is called.
 */
export interface BotTool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  input: S;
  /** Returns the text the model will see as the tool result. Throw to report an error. */
  run: (input: z.infer<S>) => Promise<string>;
}

/** Helper that keeps the input type of `run` tied to the schema. */
export function defineTool<S extends z.ZodObject>(tool: BotTool<S>): BotTool<S> {
  return tool;
}
