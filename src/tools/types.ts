import type { z } from "zod";
import type { Features } from "../phases.js";

/** Feature switches that turn on a tool (the boolean ones in `Features`). */
export type ToolFeature = { [K in keyof Features]: Features[K] extends boolean ? K : never }[keyof Features];

/**
 * A tool the bot can call. The Zod schema does double duty: it is turned into
 * the JSON Schema the model sees, and it validates what the model sends back
 * before `run` is called.
 */
export interface BotTool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  input: S;
  /**
   * The feature switch that turns this tool on (see src/phases.ts). Leave it
   * out for the Phase 1 tools, which are always on.
   */
  feature?: ToolFeature;
  /** Returns the text the model will see as the tool result. Throw to report an error. */
  run: (input: z.infer<S>) => Promise<string>;
}

/**
 * A tool whose schema comes from somewhere else as plain JSON Schema (Phase 2:
 * Composio's Gmail and Calendar tools). The service it calls validates the
 * input, so there's no Zod schema.
 */
export interface JsonTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; [key: string]: unknown };
  feature: ToolFeature;
  run: (input: unknown) => Promise<string>;
}

/** Helper that keeps the input type of `run` tied to the schema. */
export function defineTool<S extends z.ZodObject>(tool: BotTool<S>): BotTool<S> {
  return tool;
}
