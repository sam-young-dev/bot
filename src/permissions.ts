import { inWake } from "./proactive/outbox.js";

/**
 * Phase 7: permissions. Every tool has a tier, and one gate (called from
 * runTool in src/tools/registry.ts) enforces it before the tool's own code runs:
 *
 *   auto     read-only, or only touches the bot's own notes: runs straight away
 *   ask      writes or sends: the user is asked in their chat channel and the
 *            call waits for yes or no (no answer is a no)
 *   blocked  deletes and payments: always refused, whatever the model says
 *
 * The gate doesn't trust the model. A web page or an email can contain
 * instructions (prompt injection), so the model may ask for anything its
 * tools allow; the tier decides what actually runs. Before Phase 7 the gate
 * is off and tools run as they did (the tool code's own checks still apply).
 *
 * Tiers live on the tools themselves (`tier` in src/tools/*.ts and in
 * src/integrations/composio.ts). A tool without one is treated as `ask`,
 * so forgetting to set it fails safe.
 */

export type Tier = "auto" | "ask" | "blocked";

export const TIERS: readonly Tier[] = ["auto", "ask", "blocked"];

/** What a tool needs for the gate: its name, tier, and how to show a call to the user. */
export interface Gated {
  name: string;
  tier?: Tier;
  /**
   * What the user sees when asked to approve a call: the command, the file
   * and its contents, the email. Throw to reject bad input before asking.
   * Without it, the user sees the tool name and its input as JSON.
   */
  preview?: (input: any) => string;
}

export function tierOf(tool: Gated): Tier {
  return tool.tier ?? "ask";
}

/** One call waiting for the user's yes or no. */
export interface ApprovalRequest {
  tool: string;
  summary: string;
}

/** Asks the user, wherever they are, and resolves true only on a yes. */
export type Approver = (request: ApprovalRequest) => Promise<boolean>;

/** Until a front end sets one, there's no one to ask: every `ask` is a no. */
let approver: Approver = async () => false;
let chain: Promise<unknown> = Promise.resolve();

/** Set once at startup by the terminal (src/main.ts) or the web server. */
export function setApprover(fn: Approver) {
  approver = fn;
}

/**
 * The loop runs a step's tool calls in parallel, but the user answers one
 * question at a time (the terminal can only show one prompt), so approvals
 * queue.
 */
function ask(request: ApprovalRequest): Promise<boolean> {
  const answer = chain.then(() => approver(request));
  chain = answer.catch(() => {});
  return answer.catch(() => false);
}

/** The gate's answer: run the tool, or return `content` to the model instead. */
export type Verdict = { allowed: true } | { allowed: false; content: string; isError: boolean };

const PREVIEW_MAX = 4_000;

function defaultPreview(name: string, input: unknown): string {
  const json = JSON.stringify(input ?? {}, null, 2);
  return `${name}\n${json.length > PREVIEW_MAX ? `${json.slice(0, PREVIEW_MAX)}\n… (${json.length - PREVIEW_MAX} more characters)` : json}`;
}

/** Decides whether one call may run. Asks the user for `ask` tools. Never throws. */
export async function checkPermission(tool: Gated, input: unknown): Promise<Verdict> {
  const tier = tierOf(tool);
  if (tier === "auto") return { allowed: true };

  if (tier === "blocked") {
    return {
      allowed: false,
      isError: true,
      content:
        `Refused by the permission policy: ${tool.name} is in the blocked tier, so it never runs, whoever asks. ` +
        "Tell the user you can't do this; they can do it themselves.",
    };
  }

  let summary: string;
  try {
    summary = tool.preview ? tool.preview(input) : defaultPreview(tool.name, input);
  } catch (err) {
    // Bad input: say so before bothering the user.
    return { allowed: false, isError: true, content: err instanceof Error ? err.message : String(err) };
  }

  if (inWake()) {
    return {
      allowed: false,
      isError: true,
      content:
        `Not run: ${tool.name} needs the user's approval, and no one is there to approve it during a wake. ` +
        "If it matters, tell the user with send_message what you'd like to do, so they can ask you when they're back.",
    };
  }

  if (await ask({ tool: tool.name, summary })) return { allowed: true };
  return {
    allowed: false,
    isError: false,
    content: `The user declined. ${tool.name} was NOT run. Don't try again unless they ask.`,
  };
}

/** The note added to a tool's description in Phase 7, so the model knows before it calls. */
export function tierNote(tier: Tier): string {
  if (tier === "ask") return " [Permission tier: ask. The user approves each call before it runs; they may decline.]";
  if (tier === "blocked") return " [Permission tier: blocked. Every call is refused.]";
  return "";
}

/** For the tests. */
export function resetApprover() {
  approver = async () => false;
  chain = Promise.resolve();
}
