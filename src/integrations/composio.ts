import { Composio } from "@composio/core";
import { COMPOSIO_USER_ID, GOOGLE_ACCOUNT } from "../config.js";
import { type Features, getRun } from "../phases.js";
import type { JsonTool } from "../tools/types.js";

/**
 * Phase 2, step 4: Gmail and Google Calendar through Composio.
 *
 * Composio holds the Google login and runs the API calls. Its own Google app
 * asks Google for FULL Gmail and Calendar access (it can't be narrowed without
 * your own Google OAuth app), so the limits are enforced here instead:
 *   1. the model is only ever offered the tools in READ_ONLY_TOOLS, plus
 *      GMAIL_SEND_EMAIL when the `sendEmail` feature is on,
 *   2. any read-only tool that Composio tags as creating, updating or deleting is dropped, and
 *   3. every email is shown in the terminal and sent only if you type "y".
 * Phase 7 adds the write tools in WRITE_TOOLS, each with a permission tier:
 * drafting and creating or changing events are `ask` (you approve each call),
 * deleting is `blocked` (refused by the gate, and not on the executor's
 * allowlist either). In Phase 7 the gate asks about sending email too, so the
 * tool's own confirmation step is skipped.
 */

export const TOOLKITS = ["gmail", "googlecalendar"] as const;
export type Toolkit = (typeof TOOLKITS)[number];

export const TOOLKIT_LABELS: Record<Toolkit, string> = { gmail: "Gmail", googlecalendar: "Google Calendar" };

/** The only Composio tools the bot can see or run. All read-only. */
export const READ_ONLY_TOOLS: Record<Toolkit, string[]> = {
  gmail: [
    "GMAIL_FETCH_EMAILS", // search/list messages (Gmail search syntax)
    "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
    "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
    "GMAIL_LIST_THREADS",
    "GMAIL_LIST_LABELS",
    "GMAIL_GET_PROFILE",
  ],
  googlecalendar: [
    "GOOGLECALENDAR_LIST_CALENDARS",
    "GOOGLECALENDAR_EVENTS_LIST",
    "GOOGLECALENDAR_FIND_EVENT",
    "GOOGLECALENDAR_EVENTS_GET",
    "GOOGLECALENDAR_FREE_BUSY_QUERY",
  ],
};

/**
 * Phase 7: tools that change things, with their permission tier. Only loaded
 * with the `permissions` feature. A slug Composio doesn't return is skipped
 * with a note at startup.
 */
export const WRITE_TOOLS: Record<Toolkit, { slug: string; tier: "ask" | "blocked" }[]> = {
  gmail: [
    { slug: "GMAIL_CREATE_EMAIL_DRAFT", tier: "ask" },
    { slug: "GMAIL_MOVE_TO_TRASH", tier: "blocked" },
    { slug: "GMAIL_DELETE_MESSAGE", tier: "blocked" },
  ],
  googlecalendar: [
    { slug: "GOOGLECALENDAR_CREATE_EVENT", tier: "ask" },
    { slug: "GOOGLECALENDAR_UPDATE_EVENT", tier: "ask" },
    { slug: "GOOGLECALENDAR_DELETE_EVENT", tier: "blocked" },
  ],
};

/** The one tool that sends. Offered only with the `sendEmail` feature, and every call is confirmed. */
export const SEND_EMAIL_TOOL = "GMAIL_SEND_EMAIL";

/**
 * The GMAIL_SEND_EMAIL inputs the bot passes on. Notably left out:
 * `attachment` (Composio's SDK can upload files for it) and `user_id`.
 */
export const SEND_EMAIL_FIELDS = [
  "recipient_email",
  "extra_recipients",
  "cc",
  "bcc",
  "subject",
  "body",
  "is_html",
  "include_signature",
  "from_email",
] as const;

/**
 * Every Composio tool the executor will run in this phase. The write tools
 * only from Phase 7, and never the blocked ones, so even a bug in the gate
 * couldn't run them.
 */
export function allowedTools(features: Features = getRun().features): string[] {
  const writes = features.permissions ? Object.values(WRITE_TOOLS).flat().filter((t) => t.tier === "ask").map((t) => t.slug) : [];
  return [...Object.values(READ_ONLY_TOOLS).flat(), SEND_EMAIL_TOOL, ...writes];
}

/** Shows the user an email and returns true only if they approve sending it. */
export type ConfirmSend = (summary: string) => Promise<boolean>;

/** Composio tags tools with MCP-style hints; any of these means the tool changes something. */
const WRITE_HINTS = ["createHint", "updateHint", "destructiveHint"];

const MAX_RESULT_CHARS = 40_000;
const EXECUTE_TIMEOUT_MS = 60_000;

export function composioConfigured(): boolean {
  return Boolean(process.env.COMPOSIO_API_KEY);
}

export function createComposio(): Composio {
  // No anonymous usage analytics; never read or write local files during tool calls.
  return new Composio({ apiKey: process.env.COMPOSIO_API_KEY, allowTracking: false });
}

/** Which toolkits have an ACTIVE connected account for the bot's user id. */
export async function activeToolkits(composio: Composio): Promise<Toolkit[]> {
  const res = await composio.connectedAccounts.list({
    userIds: [COMPOSIO_USER_ID],
    toolkitSlugs: [...TOOLKITS],
    statuses: ["ACTIVE"],
  });
  const slugs = new Set(res.items.map((a) => a.toolkit.slug.toLowerCase()));
  return TOOLKITS.filter((t) => slugs.has(t));
}

function clip(s: string): string {
  return s.length <= MAX_RESULT_CHARS ? s : `${s.slice(0, MAX_RESULT_CHARS)}\n... [cut: ${s.length - MAX_RESULT_CHARS} more characters. Ask for fewer results or a narrower search.]`;
}

/** Runs one allowlisted tool and returns its data as JSON text. Throws on failure. */
export async function executeTool(composio: Composio, slug: string, version: string, args: unknown): Promise<string> {
  if (!allowedTools().includes(slug)) throw new Error(`${slug} is not on the bot's allowlist.`);
  const result = await composio.tools.execute(
    slug,
    { userId: COMPOSIO_USER_ID, version, arguments: (args ?? {}) as Record<string, unknown> },
    { signal: AbortSignal.timeout(EXECUTE_TIMEOUT_MS) },
  );
  if (!result.successful) throw new Error(result.error ?? `${slug} failed`);
  return clip(JSON.stringify(result.data));
}

/** The email as the user will see it before approving. */
export function describeEmail(input: Record<string, unknown>): string {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : []);
  const to = [...list(input.recipient_email), ...list(input.extra_recipients)];
  const lines = [`To:      ${to.join(", ") || "(none)"}`];
  if (list(input.cc).length) lines.push(`Cc:      ${list(input.cc).join(", ")}`);
  if (list(input.bcc).length) lines.push(`Bcc:     ${list(input.bcc).join(", ")}`);
  if (input.from_email) lines.push(`From:    ${String(input.from_email)}`);
  lines.push(`Subject: ${input.subject ? String(input.subject) : "(none)"}`);
  if (input.is_html) lines.push("(HTML body)");
  if (input.include_signature === false) lines.push("(no Gmail signature)");
  lines.push("", input.body ? String(input.body) : "(empty body)");
  return lines.join("\n");
}

/**
 * Checks a GMAIL_SEND_EMAIL input, asks the user, and sends only on a yes.
 * `send` does the actual call (Composio in the bot, a fake in the tests).
 */
export async function confirmAndSend(
  input: unknown,
  confirm: ConfirmSend,
  send: (args: Record<string, unknown>) => Promise<string>,
): Promise<string> {
  const args = checkEmail(input);
  if (!(await confirm(describeEmail(args)))) {
    return "The user declined. The email was NOT sent. Don't try again unless they ask.";
  }
  return send(args);
}

/** Rejects fields we don't pass on (attachments) and emails with no one to send to. */
export function checkEmail(input: unknown): Record<string, unknown> {
  const args = (input ?? {}) as Record<string, unknown>;
  const extra = Object.keys(args).filter((k) => !(SEND_EMAIL_FIELDS as readonly string[]).includes(k));
  if (extra.length > 0) {
    throw new Error(`Unsupported field(s): ${extra.join(", ")}. Allowed: ${SEND_EMAIL_FIELDS.join(", ")}. Attachments aren't supported.`);
  }
  if (!args.recipient_email && !list(args.cc).length && !list(args.bcc).length) {
    throw new Error("Give at least one recipient (recipient_email, cc or bcc).");
  }
  return args;
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v ? [v] : [];
}

export interface LoadOptions {
  /** Also offer GMAIL_SEND_EMAIL (the `sendEmail` feature). Needs `confirm`, or `permissions`. */
  sendEmail?: boolean;
  confirm?: ConfirmSend;
  /**
   * Phase 7: also load WRITE_TOOLS, and leave approving emails to the
   * permission gate (GMAIL_SEND_EMAIL becomes an `ask` tool; `confirm` is unused).
   */
  permissions?: boolean;
}

export interface GoogleToolsResult {
  tools: JsonTool[];
  /** Toolkits whose tools were loaded. */
  connected: Toolkit[];
  /** Lines to print at startup: what's on, what's skipped and why. */
  notes: string[];
}

/**
 * Loads the read-only Gmail/Calendar tools for the toolkits you've connected
 * (`npm run connect`). Never throws: problems become notes and the bot runs
 * without these tools.
 */
export async function loadGoogleTools(opts: LoadOptions = {}): Promise<GoogleToolsResult> {
  const empty = (note: string): GoogleToolsResult => ({ tools: [], connected: [], notes: [note] });
  if (!composioConfigured()) return empty("Gmail/Calendar: off (no COMPOSIO_API_KEY in .env; see README).");

  try {
    const composio = createComposio();
    const connected = await activeToolkits(composio);
    if (connected.length === 0) return empty("Gmail/Calendar: off (nothing connected yet; run `npm run connect`).");

    const wanted = connected.flatMap((t) => READ_ONLY_TOOLS[t]);
    const schemas = await composio.tools.getRawComposioTools({ tools: wanted });
    const notes: string[] = [];
    const tools: JsonTool[] = [];

    for (const slug of wanted) {
      const schema = schemas.find((s) => s.slug === slug);
      if (!schema) {
        notes.push(`  skipped ${slug}: Composio didn't return it (renamed or retired?)`);
        continue;
      }
      const writeTags = (schema.tags ?? []).filter((t) => WRITE_HINTS.includes(t));
      if (writeTags.length > 0) {
        notes.push(`  skipped ${slug}: tagged ${writeTags.join(", ")}, so it isn't read-only`);
        continue;
      }
      if (!schema.version || schema.version === "latest") {
        notes.push(`  skipped ${slug}: no pinned version (set COMPOSIO_TOOLKIT_VERSION_${slug.split("_")[0]})`);
        continue;
      }
      const version = schema.version;
      tools.push({
        name: slug,
        description: `${schema.description ?? schema.name} (Read-only. Runs on the user's connected account.)`,
        feature: "apis",
        tier: "auto",
        inputSchema: { type: "object", ...(schema.inputParameters ?? {}) },
        run: (input) => executeTool(composio, slug, version, input),
      });
    }

    let sending = false;
    if (opts.sendEmail && (opts.permissions || opts.confirm) && connected.includes("gmail")) {
      const send = await sendEmailTool(composio, opts.permissions ? undefined : opts.confirm);
      if (typeof send === "string") notes.push(send);
      else {
        tools.push(send);
        sending = true;
      }
    }

    let writes = 0;
    if (opts.permissions) {
      const loaded = await writeTools(composio, connected);
      notes.push(...loaded.notes);
      tools.push(...loaded.tools);
      writes = loaded.tools.length;
    }

    const labels = connected.map((t) => TOOLKIT_LABELS[t]).join(" + ");
    const account = GOOGLE_ACCOUNT ? ` as ${GOOGLE_ACCOUNT}` : "";
    const mode = opts.permissions
      ? `read (auto)${sending ? ", sending email (ask)" : ""}${writes > 0 ? `, ${writes} write tool(s) (ask or blocked)` : ""}`
      : sending
        ? "read-only plus sending email (you approve each one)"
        : "read-only";
    notes.unshift(`Gmail/Calendar: ${labels}${account}, ${mode}, ${tools.length} tools.`);
    return { tools, connected, notes };
  } catch (err) {
    return empty(`Gmail/Calendar: off (couldn't reach Composio: ${err instanceof Error ? err.message : String(err)}).`);
  }
}

/**
 * Builds the GMAIL_SEND_EMAIL tool, or returns a note saying why it's skipped.
 * With `confirm`, the tool asks before each send itself (Phases 2 to 6).
 * Without it (Phase 7), it's an `ask` tool and the permission gate asks.
 */
async function sendEmailTool(composio: Composio, confirm: ConfirmSend | undefined): Promise<JsonTool | string> {
  const [schema] = await composio.tools.getRawComposioTools({ tools: [SEND_EMAIL_TOOL] });
  if (!schema) return `  skipped ${SEND_EMAIL_TOOL}: Composio didn't return it (renamed or retired?)`;
  const version = schema.version;
  if (!version || version === "latest") return `  skipped ${SEND_EMAIL_TOOL}: no pinned version`;

  // Offer the model only the fields we pass on.
  const params = (schema.inputParameters ?? {}) as { properties?: Record<string, unknown> };
  const properties = Object.fromEntries(
    Object.entries(params.properties ?? {}).filter(([k]) => (SEND_EMAIL_FIELDS as readonly string[]).includes(k)),
  );
  const send = (args: Record<string, unknown>) => executeTool(composio, SEND_EMAIL_TOOL, version, args);
  return {
    name: SEND_EMAIL_TOOL,
    description:
      `${schema.description ?? schema.name} Before it goes out, the user sees the email${confirm ? " in the terminal" : ""} and must approve it; ` +
      "if they decline, nothing is sent. Attachments aren't supported. Runs on the user's connected account.",
    feature: "sendEmail",
    tier: "ask",
    // Phase 7: the gate shows this. Bad input is rejected before the user is asked.
    preview: (input) => describeEmail(checkEmail(input)),
    inputSchema: { type: "object", properties, additionalProperties: false },
    run: confirm ? (input) => confirmAndSend(input, confirm, send) : (input) => send(checkEmail(input)),
  };
}

/** Phase 7: the write tools for the connected toolkits, each with its tier. */
async function writeTools(composio: Composio, connected: Toolkit[]): Promise<{ tools: JsonTool[]; notes: string[] }> {
  const wanted = connected.flatMap((t) => WRITE_TOOLS[t]);
  if (wanted.length === 0) return { tools: [], notes: [] };
  const schemas = await composio.tools.getRawComposioTools({ tools: wanted.map((w) => w.slug) });
  const tools: JsonTool[] = [];
  const notes: string[] = [];
  for (const { slug, tier } of wanted) {
    const schema = schemas.find((s) => s.slug === slug);
    if (!schema) {
      notes.push(`  skipped ${slug}: Composio didn't return it (renamed or retired?)`);
      continue;
    }
    const version = schema.version;
    if (!version || version === "latest") {
      notes.push(`  skipped ${slug}: no pinned version`);
      continue;
    }
    tools.push({
      name: slug,
      description: `${schema.description ?? schema.name} (Runs on the user's connected account.)`,
      feature: "permissions",
      tier,
      inputSchema: { type: "object", ...(schema.inputParameters ?? {}) },
      // A blocked tool never gets here (the gate refuses it), and the executor refuses it too.
      run: (input) => executeTool(composio, slug, version, input),
    });
  }
  return { tools, notes };
}
