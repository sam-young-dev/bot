import path from "node:path";

/** Which Claude model runs the bot. */
export const MODEL = "claude-opus-5-5";

/**
 * How hard the model thinks. "low" keeps chat fast and cheap; raise it to
 * "medium" or "high" when you give the bot harder multi-step jobs.
 */
export const EFFORT: "low" | "medium" | "high" | "xhigh" | "max" = "low";

/** Safety cap: the most model calls one user message can trigger. */
export const MAX_STEPS = 20;

/** Project root (where you run `npm start`). */
export const ROOT = process.cwd();

/** The only folder the bot's file tools can touch. */
export const WORKSPACE = path.resolve(ROOT, "workspace");

/** Where token usage is logged, one JSON line per model call. */
export const USAGE_LOG = path.resolve(ROOT, "logs", "usage.jsonl");
