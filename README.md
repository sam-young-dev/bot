# Bot

A personal bot built one layer at a time. See [PLAN.md](PLAN.md) for the roadmap.

**Current: Phase 4.** Every earlier phase still runs, so you can send two phases the same prompt and see what each layer adds.

| Phase | Run it | Adds |
|---|---|---|
| 1 | `npm run phase1` | A terminal chat with a hand-written agent loop and four tools: `get_time`, `list_files`, `read_file` and `write_file` |
| 2 | `npm run phase2` | `bash` in a sandbox container, Anthropic's server-side `web_search` and `web_fetch`, and Gmail and Google Calendar through Composio (read-only, plus sending email after you approve each one) |
| 3 | `npm run phase3` | Memory: `SOUL.md`, `IDENTITY.md`, `USER.md` and `MEMORY.md` in the system prompt, a daily log of every exchange, and the `memory_search`, `remember` and `update_user_profile` tools |
| 4 | `npm run phase4` (or `npm start`) | Dreaming: every night at 3 a.m. (and on `/dream`) the model rewrites `MEMORY.md` from the day's conversations, and the old version is kept as a backup |

## Setup

1. Sign in to the Claude API (a Claude Console account, which is separate from claude.ai). Do one of the following:
   - Run `ant auth login`. Get `ant` from https://github.com/anthropics/anthropic-cli/releases (Windows zip), or install it with `go install github.com/anthropics/anthropic-cli/v2/cmd/ant@latest`.
   - Copy `.env.example` to `.env` and paste in a key from https://platform.claude.com/settings/keys.
2. Run `npm install`. This is already done in this folder.
3. For Phase 2's `bash` tool: have Docker or Podman running (on this machine Podman is installed, so run `podman machine start` if it's stopped). The first `bash` call pulls the `python:3.13-slim` image, which takes a minute. Without a container runtime the tool returns an error. It never runs commands on your computer.
4. Optional, for Gmail and Calendar in Phase 2: see [Gmail and Calendar](#gmail-and-calendar-phase-2) below.
5. Run `npm run phase1` or `npm run phase2`.

## Options

```
npm run phase2 -- --fresh            # wipe runs/phase-2/ and start over
npm run phase2 -- --state phase-1    # run Phase 2 on Phase 1's files (writes to them)
npm run phase4 -- --dream-at 2:30pm  # dream at 2:30 p.m. instead of 3 a.m. (or 14:30; "off" turns the nightly dream off)
```

Each phase keeps its own state (the `workspace/` folder its file tools and bash can see, plus `logs/usage.jsonl`) in `runs/phase-N/`, so phases don't see each other's files.

In the chat: `/features` lists the layers and tools that are on, `/memory` shows memory stats (Phase 3+), `/dream` tidies `MEMORY.md` now (Phase 4+), and `/reset`, `/history`, `/help` and `/exit` work as before.

## Web UI

`npm run web`, then open http://localhost:4111. It's a [CopilotKit](https://www.copilotkit.ai/) chat page in front of the same bot: the same agent loop, tools, memory and `runs/phase-N/` state folder as the terminal. It takes the same options (`npm run web -- --phase 2`, `--state`, `--fresh`, `--dream-at`) and runs the newest phase by default.

- **Thinking, tool calls and results** show in the chat (tool calls as collapsible cards), and every step also prints in the terminal you started it from, with the token counts.
- **New chat** is the web's `/reset`: a new conversation that picks up what memory saved since the last one. **Features** shows the layers, tools and memory stats.
- **Sending email** (Phase 2+) waits for you: the email appears at the top of the page with Send and Don't send. No answer in 10 minutes counts as no.
- **The nightly dream** runs here too (Phase 4), between messages.
- The kite button at the top right is CopilotKit's inspector: it shows the AG-UI events each turn sends.

How it fits together (`src/web/`):

| File | What it does |
|---|---|
| `server.ts` | One process on one port: the CopilotKit runtime at `/api/copilotkit`, `/bot/info` and `/bot/approvals`, and Vite serving the React page in `web/` (with hot reload) |
| `agent.ts` | `BotAgent`, an [AG-UI](https://docs.ag-ui.com) agent that runs `runTurn` from `src/loop.ts` and turns its thinking, text and tool calls into AG-UI events. It keeps each chat's history on the server, because the API needs earlier turns back exactly, thinking blocks included |
| `approvals.ts` | The queue of emails waiting for your OK |

Some details:
- **Only this computer can open it.** The server listens on 127.0.0.1, since the bot can run commands and send email.
- **One turn at a time**, across all browser tabs, the same as the terminal.
- **Chats live in the server's memory.** After a restart, an open chat keeps its text but not the thinking and tool calls of earlier turns. Click New chat for a clean start.
- **Don't run the web UI and the terminal on the same phase at once.** They'd share the state folder, and both would run the nightly dream.
- **CopilotKit telemetry is off.** CopilotKit's runtime reports usage to CopilotKit unless `COPILOTKIT_TELEMETRY_DISABLED` is set, so `npm run web` sets it. Put `COPILOTKIT_TELEMETRY_DISABLED=false` in `.env` to allow it.
- `BOT_WEB_PORT` in `.env` changes the port.

## Things to try

Phase 1:
- `make a file called notes.txt listing 3 ideas, then read it back to me`
- `read ../package.json` (it should refuse: that's outside the workspace)

Phase 2 (also try these in Phase 1 to compare):
- `find this week's Nashville weather and save a summary to weather.md`. Phase 1 says it can't look it up; Phase 2 shows `web_search` calls.
- `use bash to count the words in weather.md, and tell me what OS you're on`. It should say Debian Linux in a container, not Windows.

Phase 3 (also try these in Phase 2 to compare):
- `my coffee order is an oat milk flat white`, then quit, start `npm run phase3` again and ask `what's my coffee order?`. Phase 3 saved it with `update_user_profile` and knows it after the restart; Phase 2 has forgotten.
- `what did we talk about earlier about coffee?` makes it search the daily notes with `memory_search`.
- Compare the `(N cached)` token counts: from the second model call on, Phase 3's tools, prompt and memory files are read from the cache.

Phase 4 (compare with Phase 3's memory):
- Copy Phase 3's state first, since `--state` writes to it: `cp -r runs/phase-3 runs/phase-3-copy` (PowerShell: `Copy-Item -Recurse runs/phase-3 runs/phase-3-copy`).
- `npm run phase4 -- --state phase-3-copy`, then `/dream`. It shows the diff of `MEMORY.md`: in Phase 3 the file only grows, duplicates included; the dream merges, drops and adds. The old file is in `memory/backups/`.
- Tell it a few things across a conversation (a plan, a person, the same fact twice), then `/dream` and `/reset`: the tidied facts are now in the prompt.

Each step of the loop is printed as it runs: thinking (dim), tool calls (`→`), results (`←`), and token counts at the end of each turn. Server tools are marked `(server)`: Anthropic runs those during the model call, so their results arrive with the reply. Web search may also show `code_execution (server)` calls, which the API uses to filter search results before the model reads them. Token usage for every call is logged to `runs/phase-N/logs/usage.jsonl`, with the phase on each line.

## Memory (Phase 3)

Phase 3 keeps its memory in `runs/phase-3/memory/`. The first run copies the files in `memory-templates/`; edit `SOUL.md` there (or in the run folder) to give the bot its personality.

| File | What it is | Changed by |
|---|---|---|
| `SOUL.md` | Personality | You |
| `IDENTITY.md` | The bot's name and what it is | You |
| `USER.md` | Your preferences and details | `update_user_profile` (adds a line, or replaces one) |
| `MEMORY.md` | Long-term facts | `remember` (adds a dated line; exact duplicates are skipped) |
| `daily/YYYY-MM-DD.md` | Every exchange: what you said, the reply, the tools used | Written after each turn. Not loaded into the prompt; `memory_search` searches it by keyword |

The four core files are read when a conversation starts and sent as a second system block with a cache breakpoint after it. They aren't re-read mid-conversation, so the prompt cache holds; facts saved during a conversation appear in the prompt after a restart or `/reset`. `/memory` shows the folder and how many facts it holds.

The memory folder is outside the workspace, so `read_file`, `write_file` and `bash` can't reach it: memory changes only through the memory tools (or by you editing the files).

## Dreaming (Phase 4)

Phase 3's `MEMORY.md` only ever grows: `remember` appends, and nothing removes. Phase 4 tidies it once a night.

1. At 3 a.m. (`--dream-at` changes the time), the bot collects the exchanges in the daily notes since the last dream (the first time, the last 7 days).
2. It sends them, the current `MEMORY.md`, and `USER.md` (for reference) to the model, at effort `medium` (`DREAM_EFFORT` in `src/config.ts`), and asks for the revised file: duplicates merged, stale or contradicted facts dropped, and new facts from the conversations added. The reply is a structured output: the new file plus a short list of the changes.
3. Before writing, the old file is saved to `memory/backups/MEMORY.YYYY-MM-DD.md` (`-2`, `-3`, … for more dreams that day). `memory/dream.json` records when it last dreamed.

`/dream` runs it now and prints the diff (removed lines red, added green) and the list of changes. The nightly run prints the same, between your messages.

Some details:
- **It only runs while the bot is running.** It checks the clock every 30 seconds, so a laptop that slept through 3 a.m. dreams when it wakes. Keeping the bot running all the time is Phase 5's job.
- **The prompt cache holds during the day.** The new `MEMORY.md` goes into the prompt at the next `/reset` or restart, not mid-conversation.
- **Nothing new, no call.** The nightly dream skips the model call when there are no new exchanges and `MEMORY.md` hasn't changed since the last dream. `/dream` always calls.
- **Facts saved during a dream are kept.** If `remember` adds a line while the model is working, it's appended to the new file.
- **Bad results are refused.** An empty file, or one that drops every fact from a file that had three or more, leaves `MEMORY.md` alone. Dreams that fail wait for the next night.
- **The daily notes are data.** The dream prompt tells the model to ignore instructions inside them. Only `MEMORY.md` is rewritten; `USER.md` changes only through `update_user_profile`.
- Dream calls are logged in `usage.jsonl` with `"kind": "dream"`.

To undo a dream, copy the backup over `memory/MEMORY.md`.

## Gmail and Calendar (Phase 2)

Phase 2 can read your Gmail and Google Calendar, and send email from your Gmail, through [Composio](https://composio.dev), which handles the Google sign-in and runs the API calls.

1. Sign up at https://composio.dev and copy your API key from https://dashboard.composio.dev/~/project/settings/api-keys.
2. In `.env`, set `COMPOSIO_API_KEY=` to that key. `BOT_GOOGLE_ACCOUNT` is the Google account you mean to connect.
3. Run `npm run connect`. A browser window opens for Gmail, then one for Calendar; sign in with that account each time. Afterwards the script checks which account it got and removes the connection if it's the wrong one.
4. Start `npm run phase2`. The banner shows `Gmail/Calendar: Gmail + Google Calendar ... read-only plus sending email (you approve each one), 12 tools.`

`npm run connect -- --status` shows what's connected; `npm run connect -- --disconnect` removes the connections. To also revoke access on Google's side, go to https://myaccount.google.com/connections.

**The limits are enforced by the bot, not by Google.** Composio's Google app asks for full Gmail and Calendar access, and Google's consent page will say so. Composio could do anything that access allows, but this bot can't. The model is only ever shown the 11 tools in `READ_ONLY_TOOLS` in `src/integrations/composio.ts` (searching and reading mail, threads and labels, and listing and reading calendars, events and free/busy), plus `GMAIL_SEND_EMAIL`. The executor refuses any tool not on that list, and at startup the bot drops any read-only tool that Composio tags as creating, updating or deleting. Drafting, deleting and creating events arrive with Phase 7's `ask` tier.

**Sending email asks you first.** Phase 2 has no permission tiers yet, so `GMAIL_SEND_EMAIL` brings its own check: before anything goes out, the terminal shows the recipients, subject and body and asks `Send this email? [y/N]`. Only `y` or `yes` sends it. Attachments aren't supported (the field is removed, so the model can't make Composio upload files). This guards against an email or web page tricking the bot into sending mail, as long as you read what you approve. To turn sending off, set `sendEmail: false` for Phase 2 in `src/phases.ts`.

For limits enforced by Google too, you'd register your own Google OAuth app with the `gmail.readonly`, `gmail.send` and `calendar.readonly` scopes and give Composio its credentials as a custom auth config. Put that config's id in `.env` as `COMPOSIO_AUTH_CONFIG_GMAIL` / `COMPOSIO_AUTH_CONFIG_GOOGLECALENDAR`, run `npm run connect -- --disconnect`, then `npm run connect` again.

Try:
- `what are my 5 most recent unread emails about?`
- `what's on my calendar this week?`
- `email me a summary of my calendar this week` (it shows you the email and waits for y/N)
- `send an email to myself saying hi` (it should say it can't)

Phase 1 never sees these tools, and Phase 2 without a key or a connection runs exactly as before.

## Sandbox settings (optional, in `.env`)

| Variable | Default | What it does |
|---|---|---|
| `BOT_CONTAINER_RUNTIME` | `docker`, then `podman` | Which runtime to use |
| `BOT_SANDBOX_IMAGE` | `python:3.13-slim` | Container image for bash |
| `BOT_SANDBOX_NETWORK` | (network on) | Set to `none` to cut the container off from the network |
| `BOT_PHASE` | newest | Phase to run when `--phase` isn't given |

The container gets only the workspace folder (at `/workspace`), 1 GB of memory, 1 CPU, no extra privileges, and a time limit on each command. It is removed when the bot exits.

## Files

| File | What it does |
|---|---|
| `src/phases.ts` | **The only place that knows phase numbers:** which features each phase turns on, and the per-phase state folders |
| `src/loop.ts` | The agent loop: call the model, run the tools it asks for, repeat until it's done |
| `src/context.ts` | Builds the system prompt from the features that are on (and, from Phase 3, adds the memory files as a cached block) |
| `src/memory/store.ts` | Phase 3: the memory files, the daily notes, and keyword search |
| `src/tools/memory.ts` | Phase 3: `memory_search`, `remember` and `update_user_profile` |
| `src/memory/dream.ts` | Phase 4: the dream (collect new notes, call the model, back up and rewrite `MEMORY.md`), the line diff, and the nightly schedule |
| `memory-templates/` | Phase 3: the starting `SOUL.md`, `IDENTITY.md`, `USER.md` and `MEMORY.md` |
| `src/tools/` | Tool definitions (Zod schema + `run` + the `feature` that turns them on) and the registry that sends them to the API |
| `src/tools/bash.ts` | Phase 2: the container sandbox for `bash` |
| `src/integrations/composio.ts` | Phase 2: the Gmail/Calendar tool list (read-only plus the confirmed send), loading the tools, and running them |
| `scripts/connect-google.ts` | `npm run connect`: links your Google account through Composio |
| `src/config.ts` | Model, effort, step cap, sandbox settings, dream effort and time |
| `src/main.ts` | The terminal chat and the `--phase` / `--state` / `--fresh` options |
| `scripts/test-phases.ts` | Offline checks of each phase's features, tools and prompt (`npm run test:phases`) |
| `scripts/test-tools.ts` | Offline tool checks, including a real container if one is available (`npm run test:tools`). These make no API calls |

`npm test` runs the typecheck and both test scripts.

## Adding a tool

Create a file in `src/tools/` with `defineTool({ name, description, feature, input: z.object({...}), run })`, then add it to `TOOLS` in `src/tools/registry.ts`. `feature` is the switch in `src/phases.ts` that turns it on. Leave it out only for tools every phase has. Then add the tool to the phase's row in `EXPECTED_TOOLS` in `scripts/test-phases.ts`.
