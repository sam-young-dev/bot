/**
 * One-time setup: connect your Google account to Composio for the Phase 2
 * Gmail and Calendar tools.
 *
 *   npm run connect                  connect whatever isn't connected yet
 *   npm run connect -- --status      show what's connected
 *   npm run connect -- --disconnect  remove the bot's Gmail and Calendar connections
 *
 * Each connection opens Google's sign-in page in your browser. Afterwards it
 * checks that the account you signed in with is BOT_GOOGLE_ACCOUNT from .env,
 * and removes the connection if it isn't.
 */
import "../src/env.js";
import { execFile } from "node:child_process";
import { parseArgs } from "node:util";
import type { Composio } from "@composio/core";
import { COMPOSIO_USER_ID, GOOGLE_ACCOUNT } from "../src/config.js";
import {
  composioConfigured,
  createComposio,
  executeTool,
  READ_ONLY_TOOLS,
  TOOLKIT_LABELS,
  TOOLKITS,
  type Toolkit,
} from "../src/integrations/composio.js";

const WAIT_MS = 5 * 60_000;

/** Which account a toolkit's connection reads, checked with a read-only call. */
const IDENTITY_CHECK: Record<Toolkit, string> = {
  gmail: "GMAIL_GET_PROFILE",
  googlecalendar: "GOOGLECALENDAR_LIST_CALENDARS",
};

function openInBrowser(url: string) {
  if (process.platform !== "win32") return;
  // url.dll opens the default browser and, unlike `cmd /c start`, doesn't choke on "&" in the URL.
  execFile("rundll32", ["url.dll,FileProtocolHandler", url], () => {});
}

async function connections(composio: Composio) {
  const res = await composio.connectedAccounts.list({ userIds: [COMPOSIO_USER_ID], toolkitSlugs: [...TOOLKITS] });
  return res.items.map((a) => ({ id: a.id, toolkit: a.toolkit.slug.toLowerCase() as Toolkit, status: a.status }));
}

/** True if the connection reads GOOGLE_ACCOUNT (or there's nothing to compare against). */
async function checkAccount(composio: Composio, toolkit: Toolkit): Promise<boolean> {
  const slug = IDENTITY_CHECK[toolkit];
  const [schema] = await composio.tools.getRawComposioTools({ tools: [slug] });
  if (!schema?.version) {
    console.log(`  (couldn't check which account ${TOOLKIT_LABELS[toolkit]} reads: ${slug} isn't available)`);
    return true;
  }
  const data = await executeTool(composio, slug, schema.version, {});
  if (!GOOGLE_ACCOUNT) {
    console.log("  (set BOT_GOOGLE_ACCOUNT in .env to have this checked against the account you meant)");
    return true;
  }
  return data.toLowerCase().includes(GOOGLE_ACCOUNT.toLowerCase());
}

/**
 * The auth config to connect through: COMPOSIO_AUTH_CONFIG_GMAIL (etc.) from
 * .env if set (for example, one using your own read-only Google app), else
 * Composio's managed one, created the first time it's needed.
 */
async function authConfigFor(composio: Composio, toolkit: Toolkit): Promise<string> {
  const fromEnv = process.env[`COMPOSIO_AUTH_CONFIG_${toolkit.toUpperCase()}`];
  if (fromEnv) return fromEnv;

  const { items } = await composio.authConfigs.list({ toolkit, isComposioManaged: true });
  const enabled = items.find((c) => c.status === "ENABLED");
  if (enabled) return enabled.id;

  const created = await composio.authConfigs.create(toolkit, { type: "use_composio_managed_auth" });
  return created.id;
}

async function connect(composio: Composio, toolkit: Toolkit) {
  const label = TOOLKIT_LABELS[toolkit];
  // connectedAccounts.link is the flow Composio accepts for managed Google apps
  // (toolkits.authorize now gets a 400 for them).
  const authConfigId = await authConfigFor(composio, toolkit);
  const request = await composio.connectedAccounts.link(COMPOSIO_USER_ID, authConfigId);
  if (!request.redirectUrl) throw new Error(`Composio didn't return a sign-in link for ${label}.`);

  console.log(`\n${label}: sign in${GOOGLE_ACCOUNT ? ` as ${GOOGLE_ACCOUNT}` : ""} in the browser window that opens.`);
  console.log(`If no window opens, go to:\n  ${request.redirectUrl}`);
  console.log(
    "Google will say Composio is asking for full access. The bot only reads, plus sends email after you approve each one (see README).",
  );
  openInBrowser(request.redirectUrl);

  const account = await request.waitForConnection(WAIT_MS);
  console.log(`${label}: connected (${account.status}).`);

  if (!(await checkAccount(composio, toolkit))) {
    await composio.connectedAccounts.delete(account.id);
    throw new Error(
      `${label} was connected to a different Google account than ${GOOGLE_ACCOUNT}, so the connection was removed. ` +
        "Run `npm run connect` again and pick the right account on Google's page.",
    );
  }
  if (GOOGLE_ACCOUNT) console.log(`${label}: confirmed it reads ${GOOGLE_ACCOUNT}.`);
}

async function main() {
  const { values } = parseArgs({
    options: { status: { type: "boolean", default: false }, disconnect: { type: "boolean", default: false } },
  });

  if (!composioConfigured()) {
    console.log(
      "No COMPOSIO_API_KEY yet. Sign up at https://composio.dev, copy your key from\n" +
        "https://dashboard.composio.dev/~/project/settings/api-keys, and add this line to .env:\n" +
        "  COMPOSIO_API_KEY=...",
    );
    process.exitCode = 1;
    return;
  }

  const composio = createComposio();
  const existing = await connections(composio);

  if (values.status) {
    if (existing.length === 0) console.log("Nothing connected.");
    for (const c of existing) console.log(`${TOOLKIT_LABELS[c.toolkit] ?? c.toolkit}: ${c.status} (${c.id})`);
    return;
  }

  if (values.disconnect) {
    for (const c of existing) {
      await composio.connectedAccounts.delete(c.id);
      console.log(`Removed ${TOOLKIT_LABELS[c.toolkit] ?? c.toolkit} (${c.id}).`);
    }
    if (existing.length === 0) console.log("Nothing to remove.");
    console.log("To also revoke Composio's access on Google's side: https://myaccount.google.com/connections");
    return;
  }

  for (const toolkit of TOOLKITS) {
    if (existing.some((c) => c.toolkit === toolkit && c.status === "ACTIVE")) {
      console.log(`${TOOLKIT_LABELS[toolkit]}: already connected.`);
      continue;
    }
    await connect(composio, toolkit);
  }

  const tools = TOOLKITS.flatMap((t) => READ_ONLY_TOOLS[t]);
  console.log(`\nDone. Start the bot with \`npm run phase2\`; it can now use ${tools.length} read-only tools, and send email after you approve each one.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
