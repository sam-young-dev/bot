/** Which Claude model runs the bot. */
export const MODEL = "claude-opus-5-5";

/**
 * How hard the model thinks. "low" keeps chat fast and cheap; raise it to
 * "medium" or "high" when you give the bot harder multi-step jobs.
 */
export const EFFORT: "low" | "medium" | "high" | "xhigh" | "max" = "low";

/** Safety cap: the most model calls one user message can trigger. */
export const MAX_STEPS = 20;

// Paths (workspace, logs) are per phase now: see `RunPaths` in src/phases.ts.

/** Phase 2 sandbox: the container image the bash tool runs in. */
export const SANDBOX_IMAGE = process.env.BOT_SANDBOX_IMAGE ?? "python:3.13-slim";

/**
 * Phase 2 sandbox: "docker" or "podman". Unset means use whichever is found
 * first. The bash tool refuses to run if neither works; it never falls back
 * to running commands on your computer.
 */
export const CONTAINER_RUNTIME = process.env.BOT_CONTAINER_RUNTIME;

/** Phase 2 sandbox: set to "none" to cut the container off from the network. */
export const SANDBOX_NETWORK = process.env.BOT_SANDBOX_NETWORK;

/**
 * Phase 2 APIs: the id Composio files your connected accounts under. Any
 * stable string works; it isn't your email, so nothing personal is sent.
 */
export const COMPOSIO_USER_ID = process.env.COMPOSIO_USER_ID ?? "bot-owner";

/**
 * Phase 2 APIs: the Google account you mean to connect. Only used locally,
 * to check that `npm run connect` linked the right account.
 */
export const GOOGLE_ACCOUNT = process.env.BOT_GOOGLE_ACCOUNT;

/** Phase 2 web tools: the most searches and fetches per model call. */
export const WEB_MAX_USES = 5;

/**
 * Phase 4 dreaming: how hard the model thinks when it rewrites MEMORY.md.
 * Higher than chat: it runs once a night, and a careless merge loses facts.
 */
export const DREAM_EFFORT: "low" | "medium" | "high" | "xhigh" | "max" = "medium";

/** Phase 4 dreaming: when the nightly dream runs (local time, 24-hour). Override with --dream-at. */
export const DREAM_AT = "03:00";

/**
 * Phase 5 heartbeat: how often the bot wakes to go through HEARTBEAT.md.
 * Override with --heartbeat (e.g. 1m to watch it work, or "off").
 */
export const HEARTBEAT_EVERY = "30m";

/**
 * Phase 5 heartbeat: no heartbeats between these local times (they cost a
 * model call each, and nobody wants a 3 a.m. nudge). Scheduled tasks still
 * fire. Set to undefined to heartbeat around the clock.
 */
export const HEARTBEAT_QUIET_HOURS: [from: string, to: string] | undefined = ["22:00", "08:00"];

/** Phase 5: how often the scheduler checks for due tasks and heartbeats. */
export const SCHEDULER_TICK_MS = 15_000;

/** Phase 5: the most tasks that can be scheduled at once. */
export const MAX_TASKS = 50;

/** Phase 6 Telegram: the bot token from @BotFather. A secret: keep it in .env. Unset turns Telegram off. */
export const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN?.trim() || undefined;

/**
 * Phase 6 Telegram: your numeric Telegram user id. The bot answers only you.
 * Leave it unset at first: message the bot and it prints your id.
 */
export const TELEGRAM_OWNER_ID = process.env.TELEGRAM_OWNER_ID?.trim() || undefined;

/** Phase 6 Telegram: an email waiting for your tap in Telegram is not sent after this long. */
export const TELEGRAM_APPROVAL_TIMEOUT_MS = 10 * 60_000;
