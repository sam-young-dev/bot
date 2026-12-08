import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { WEB_MAX_USES } from "../config.js";
import { checkPermission, type Tier, tierNote, tierOf } from "../permissions.js";
import { type Features, getRun } from "../phases.js";
import { bash } from "./bash.js";
import { memorySearch, remember, updateUserProfile } from "./memory.js";
import { cancelTask, listTasks, scheduleTask, sendMessageTool } from "./proactive.js";
import { getTime } from "./time.js";
import type { BotTool, JsonTool } from "./types.js";
import { deleteFile, listFiles, readFile, writeFile } from "./workspace.js";

/**
 * Every tool the bot has, in every phase. Add new tools here and give them a
 * `feature`; the registry only offers a tool when its feature is on.
 * Keep the order fixed: the tool list is part of the cached prompt prefix.
 */
export const TOOLS: BotTool<any>[] = [
  getTime, listFiles, readFile, writeFile, bash,
  memorySearch, remember, updateUserProfile,
  scheduleTask, listTasks, cancelTask, sendMessageTool,
  deleteFile,
];

/**
 * Tools loaded at startup from an outside service (Phase 2: Composio's
 * Gmail/Calendar tools). Set once, before the first model call, so the tool
 * list stays the same for the whole run.
 */
let externalTools: JsonTool[] = [];
let externalApps: string[] = [];

/** `apps` names what the tools reach (e.g. "Gmail"), for the system prompt. */
export function setExternalTools(tools: JsonTool[], apps: string[] = []) {
  externalTools = [...tools];
  externalApps = [...apps];
}

export function connectedApps(): string[] {
  return [...externalApps];
}

type AnyTool = BotTool<any> | JsonTool;

/** The tools this run can use (their own code runs here, in this process). */
export function enabledTools(features: Features = getRun().features): AnyTool[] {
  const all: AnyTool[] = [...TOOLS, ...externalTools];
  return all.filter((tool) => !tool.feature || features[tool.feature]);
}

/**
 * Tools Anthropic runs on its servers. The results come back inside the
 * model's own response, so the loop never runs these.
 */
function serverTools(features: Features): Anthropic.Beta.BetaToolUnion[] {
  if (!features.web) return [];
  return [
    { type: "web_search_20260318", name: "web_search", max_uses: WEB_MAX_USES },
    { type: "web_fetch_20260318", name: "web_fetch", max_uses: WEB_MAX_USES },
  ];
}

/** The tool definitions sent to the API: ours (from the Zod schemas), then outside ones, then the server tools. */
export function apiTools(features: Features = getRun().features): Anthropic.Beta.BetaToolUnion[] {
  const ours = enabledTools(features).map((tool): Anthropic.Beta.BetaTool => {
    // Phase 7: each description says its tier, so the model knows what will be asked or refused.
    const description = features.permissions ? tool.description + tierNote(tierOf(tool)) : tool.description;
    if ("inputSchema" in tool) {
      // Small inputs, and the API checks them against the schema: no eager streaming.
      return { name: tool.name, description, input_schema: tool.inputSchema };
    }
    const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.input) as Record<string, unknown>;
    return {
      name: tool.name,
      description,
      input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
      // Stream large inputs (like file contents) as they're generated. The
      // API then skips validating them, so runTool validates instead.
      eager_input_streaming: true,
    };
  });
  return [...ours, ...serverTools(features)];
}

/** Names of every tool the model is offered in this phase, ours and server-side. */
export function toolNames(features: Features = getRun().features): string[] {
  return apiTools(features).map((t) => ("name" in t ? t.name : t.type));
}

/** Phase 7: the tools offered in this phase, grouped by tier (server-side web tools are read-only: auto). */
export function toolsByTier(features: Features = getRun().features): Record<Tier, string[]> {
  const byTier: Record<Tier, string[]> = { auto: [], ask: [], blocked: [] };
  for (const tool of enabledTools(features)) byTier[tierOf(tool)].push(tool.name);
  for (const t of serverTools(features)) byTier.auto.push("name" in t ? t.name : t.type);
  return byTier;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

/**
 * Validates the model's input against the tool's schema, checks its
 * permission tier (Phase 7), then runs it. Never throws.
 */
export async function runTool(name: string, input: unknown, features: Features = getRun().features): Promise<ToolOutcome> {
  // Only tools that are on in this phase can run, even if the model names another.
  const tool = enabledTools(features).find((t) => t.name === name);
  if (!tool) return { content: `Unknown tool: ${name}`, isError: true };

  try {
    let args = input;
    if (!("inputSchema" in tool)) {
      const parsed = tool.input.safeParse(input);
      if (!parsed.success) {
        return { content: `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`, isError: true };
      }
      args = parsed.data;
    }

    // Phase 7: the gate. Blocked tools never run; ask tools wait for the user's yes.
    if (features.permissions) {
      const verdict = await checkPermission(tool, args);
      if (!verdict.allowed) return { content: verdict.content, isError: verdict.isError };
    }

    return { content: await tool.run(args as never), isError: false };
  } catch (err) {
    return { content: err instanceof Error ? err.message : String(err), isError: true };
  }
}
