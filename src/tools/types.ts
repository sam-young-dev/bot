import type { z } from "zod";
import type { Tier } from "../permissions.js";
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
  /**
   * Phase 7: auto, ask or blocked (see src/permissions.ts). Ignored before
   * Phase 7. Left out, the tool counts as `ask`.
   */
  tier?: Tier;
  /** Phase 7: what the user sees when asked to approve a call (an `ask` tool). Defaults to the input as JSON. */
  preview?: (input: z.infer<S>) => string;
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
  /** Phase 7: see BotTool. */
  tier?: Tier;
  preview?: (input: unknown) => string;
  run: (input: unknown) => Promise<string>;
}

/** Helper that keeps the input type of `run` tied to the schema. */
export function defineTool<S extends z.ZodObject>(tool: BotTool<S>): BotTool<S> {
  return tool;
}
