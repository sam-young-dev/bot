import { randomUUID } from "node:crypto";

/**
 * Approvals for the web UI: the browser's stand-in for the terminal's
 * "Send this email? [y/N]".
 *
 * When the bot wants to send an email, `requestApproval` parks the send and
 * returns a promise. The page polls GET /bot/approvals, shows the email, and
 * POSTs the answer, which settles the promise. No answer within the timeout
 * counts as a no, the same as the terminal treating anything but "y" as no.
 */

export interface Approval {
  id: string;
  summary: string;
  createdAt: string;
  /** When an unanswered request counts as a no. */
  expiresAt: string;
}

const TIMEOUT_MS = 10 * 60_000;

const pending = new Map<string, Approval & { settle: (yes: boolean) => void }>();

export function requestApproval(summary: string): Promise<boolean> {
  return new Promise((resolve) => {
    const id = randomUUID();
    const timer = setTimeout(() => settle(false), TIMEOUT_MS);
    const settle = (yes: boolean) => {
      clearTimeout(timer);
      pending.delete(id);
      resolve(yes);
    };
    const now = Date.now();
    pending.set(id, {
      id,
      summary,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + TIMEOUT_MS).toISOString(),
      settle,
    });
  });
}

export function listApprovals(): Approval[] {
  return [...pending.values()].map(({ id, summary, createdAt, expiresAt }) => ({ id, summary, createdAt, expiresAt }));
}

/** Answers a pending approval. Returns false if there's no such id (already answered or timed out). */
export function decideApproval(id: string, yes: boolean): boolean {
  const entry = pending.get(id);
  if (!entry) return false;
  entry.settle(yes);
  return true;
}
