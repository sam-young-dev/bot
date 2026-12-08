# Bot

A personal bot built one layer at a time. See [PLAN.md](PLAN.md) for the roadmap.

**Current: Phase 7.** Every earlier phase still runs, so you can send two phases the same prompt and see what each layer adds.

| Phase | Run it | Adds |
|---|---|---|
| 1 | `npm run phase1` | A terminal chat with a hand-written agent loop and four tools: `get_time`, `list_files`, `read_file` and `write_file` |
| 2 | `npm run phase2` | `bash` in a sandbox container, Anthropic's server-side `web_search` and `web_fetch`, and Gmail and Google Calendar through Composio (read-only, plus sending email after you approve each one) |
| 3 | `npm run phase3` | Memory: `SOUL.md`, `IDENTITY.md`, `USER.md` and `MEMORY.md` in the system prompt, a daily log of every exchange, and the `memory_search`, `remember` and `update_user_profile` tools |
| 4 | `npm run phase4` | Dreaming: every night at 3 a.m. (and on `/dream`) the model rewrites `MEMORY.md` from the day's conversations, and the old version is kept as a backup |
| 5 | `npm run phase5` | Proactivity: the bot speaks first. `schedule_task` for reminders and recurring jobs, a heartbeat that works through a checklist you write in `HEARTBEAT.md`, and `send_message` to reach you |
| 6 | `npm run phase6` | Channels: the same bot on Telegram. One conversation and one memory across the terminal and your phone, and the bot's own messages reach your phone |
| 7 | `npm run phase7` (or `npm start`) | Permissions: every tool is `auto`, `ask` or `blocked`. Writes and sends wait for your OK in the chat you're using; deletes are always refused. Adds Gmail drafts and calendar event tools (ask), and Gmail/Calendar deletes and `delete_file` (blocked) |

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
npm run phase5 -- --heartbeat 1m     # heartbeat every minute instead of every 30 (30s at least; "off" turns it off, tasks still fire)
# Phase 6's Telegram is set in .env (TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID): see Channels below
```

Each phase keeps its own state (the `workspace/` folder its file tools and bash can see, plus `logs/usage.jsonl`) in `runs/phase-N/`, so phases don't see each other's files.

In the chat: `/features` lists the layers and tools that are on, `/memory` shows memory stats (Phase 3+), `/dream` tidies `MEMORY.md` now (Phase 4+), `/tasks` lists scheduled tasks and `/heartbeat` runs a heartbeat now (Phase 5+), and `/reset`, `/history`, `/help` and `/exit` work as before.

## Web UI

`npm run web`, then open http://localhost:4111. It's a [CopilotKit](https://www.copilotkit.ai/) chat page in front of the same bot: the same agent loop, tools, memory and `runs/phase-N/` state folder as the terminal. It takes the same options (`npm run web -- --phase 2`, `--state`, `--fresh`, `--dream-at`) and runs the newest phase by default.

- **Thinking, tool calls and results** show in the chat (tool calls as collapsible cards), and every step also prints in the terminal you started it from, with the token counts.
- **New chat** is the web's `/reset`: a new conversation that picks up what memory saved since the last one. **Features** shows the layers, tools and memory stats.
- **Sending email** (Phase 2+) waits for you: the email appears at the top of the page with Send and Don't send. No answer in 10 minutes counts as no.
- **The nightly dream** runs here too (Phase 4), between messages.
- **Messages the bot sends on its own** (Phase 5) appear above the chat, with a count in the tab title, until you dismiss them. The chat learns about them with your next message.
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

Phase 5 (also try these in Phase 4 to compare):
- `ping me in 2 minutes with a joke`. Phase 4 may promise to, but never does; Phase 5 calls `schedule_task`, and two minutes later the joke appears on its own (with a terminal bell), even if you're in the middle of typing.
- Then reply `haha, explain it`. The chat knows which joke you mean, though the joke was told in a separate wake.
- `remind me every weekday at 9am to check the sprint board`, then `/tasks`, then `cancel that reminder`.
- The heartbeat: open `runs/phase-5/memory/HEARTBEAT.md`, uncomment a check (or write one, like `- If a calendar event starts in the next hour, remind me`), and run `/heartbeat` to try it now, or start with `npm run phase5 -- --heartbeat 1m` and watch it. Most heartbeats should end in a dim `NO_REPLY`.

Phase 6 (set up Telegram first: see [Channels](#channels-phase-6)):
- Start in the terminal: `I'm planning a trip to Chicago next month, help me pick a weekend`. Then, on your phone in Telegram: `ok let's go with the second one, remind me in 2 minutes to book it`. It knows which weekend you mean, and the reminder arrives on your phone. The terminal shows both sides.
- Compare with Phase 5: `ping me in 2 minutes with a joke` only appears if the terminal is in front of you; in Phase 6 it reaches your phone.
- `send me an email with the plan` from Telegram: the email appears in Telegram with **Send** / **Don't send** buttons.

Phase 7 (also try these in Phase 6 to compare):
- `write a file called plan.txt with three ideas, then send me an email with them`. Phase 6 writes the file straight away (and asks only about the email); Phase 7 shows the file's path and contents and asks `Allow write_file? [y/N]` first, then asks about the email. Say `n` to one and watch it stop.
- `delete ../package.json` (or `delete notes.txt`). Both phases refuse, but for different reasons: Phase 6 has no delete tool, so the model just says it can't (and `read ../package.json` is refused by the path check in the tool's code); Phase 7 calls `delete_file`, and the gate refuses it because it's in the `blocked` tier, before any path is looked at.
- `use bash to list the workspace`: in Phase 7 you approve the command first. From Telegram, approvals come as **Allow** / **Deny** buttons.
- `/tiers` lists which tools are in which tier.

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

## Proactivity (Phase 5)

Phases 1 to 4 only speak when spoken to. Phase 5 can start the conversation. Something has to wake it, and two things do:

| What wakes it | Set up by | When |
|---|---|---|
| A **scheduled task** | The bot, with `schedule_task`, when you ask for a reminder or something later or regularly ("every weekday at 9") | At the time, once or `daily` / `weekdays` / `weekly`. Stored in `runs/phase-5/schedule.json` |
| The **heartbeat** | You, by writing checks in `memory/HEARTBEAT.md` | Every 30 minutes (`--heartbeat` changes it), except 22:00–08:00 |

A wake is an agent turn that nobody typed:

1. The scheduler checks every 15 seconds. When something is due (and no chat turn, dream or other wake is running), it starts a **new, one-message conversation**: the same system prompt, tools and memory as the chat (so it's read from the prompt cache), plus a `<wake>` message saying what's due, the time, and for a heartbeat the checklist, your scheduled tasks and what it already sent you in the last 12 hours.
2. The model does the work with its usual tools (calendar, email, web, memory…). **You don't see what it writes**; the terminal shows it dimmed as `(note to self)`.
3. **`send_message` is the only way it reaches you.** A task usually sends one message; a heartbeat usually sends none and ends with `NO_REPLY`.
4. Whatever it sent is attached to your next chat message (`<messages_you_sent_on_your_own>`), so the chat knows what you're replying to. Wakes that ran a task or sent something are logged in the daily notes, so `memory_search` and the dream see them too.

Why a separate conversation instead of the chat: a heartbeat every half hour inside a long chat would resend the whole chat each time, and pile up `NO_REPLY`s in it.

Some details:
- **Heartbeats cost nothing until you write checks.** The `HEARTBEAT.md` template's examples are commented out, and a heartbeat with no checks (no bullet points outside `<!-- -->`) is skipped without calling the model. Each one that runs costs a model call, mostly cache reads.
- **A task fires once, even if the bot was off.** Tasks that came due while the bot wasn't running fire when it starts, and the bot is told how late it is. A repeating task fires once for all the times it missed, then moves to its next time.
- **It only works while the bot is running.** Keep a terminal open, or run it under `pm2` (`npm i -g pm2`, then `pm2 start npm --name bot -- run phase5`), though with pm2 there's no terminal to type in or see messages. Phase 6 fixes that: see [Channels](#channels-phase-6).
- **Typing during a wake** makes your message wait until the wake finishes.
- **No emails during a wake.** `GMAIL_SEND_EMAIL` needs you there to approve it, so a wake's send is refused. To have a scheduled email, ask the bot to remind you and send it together.
- Wake calls are logged in `usage.jsonl` with `"kind": "wake"`. `/tasks` shows the heartbeat and the tasks; `/heartbeat` runs one now.
- The time limits are in `src/config.ts`: `HEARTBEAT_EVERY`, `HEARTBEAT_QUIET_HOURS`, `SCHEDULER_TICK_MS` and `MAX_TASKS`.

## Channels (Phase 6)

Phase 6 can be reached on Telegram as well as in the terminal. It's still **one bot**: one conversation, one memory, one queue of work. A message from Telegram goes into the same conversation as the one you typed in the terminal, so you can start something at your desk and finish it on your phone.

Setup (5 minutes, free):
1. In Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot`, and pick a name and a username. It gives you a token.
2. Put it in `.env`: `TELEGRAM_BOT_TOKEN=123456:ABC...`.
3. Run `npm run phase6`, open your bot in Telegram, press **Start**, and send anything. The bot doesn't answer yet; the terminal prints your user id.
4. Put it in `.env`: `TELEGRAM_OWNER_ID=12345678`, and restart. The banner says `Telegram: @your_bot, answering only user 12345678`.

How it works:
- **Only you.** Anyone can find a Telegram bot by its username, and this one runs commands and reads your email. It answers only `TELEGRAM_OWNER_ID`, only in a one-to-one chat; everyone else gets no reply (the terminal notes them once).
- **Long polling, no server.** The bot asks Telegram for new messages (`getUpdates`), so it works from a laptop with no public address. Messages sent while it was off arrive when it starts (Telegram keeps them for 24 hours), and the bot is told how old they are.
- **The model knows where you are.** Telegram messages reach it as `[via Telegram] ...`, and the system prompt says replies go back where the message came from. That's the only prompt change, and it appears only once Telegram is live, so without a token Phase 6 sends exactly Phase 5's prompt.
- **Replies arrive as they're written.** "Let me check…" is sent before the tools run, and the answer after. Telegram shows "typing…" meanwhile. Thinking, tool calls and token counts stay in the terminal, which shows the whole conversation from both places.
- **Messages it sends on its own** (`send_message` from a reminder or heartbeat) go to the terminal and to Telegram.
- **Emails are approved where you are.** A send asked for from Telegram shows the email there with **Send** / **Don't send** buttons; no tap in 10 minutes is a no. A send asked for in the terminal asks y/N there, as before.
- **One thing at a time.** Turns from the terminal and Telegram, wakes and dreams wait for each other.
- **Commands in Telegram:** `/reset` (starts a new conversation everywhere: there's only one), `/tasks`, `/features`, `/help`. The rest are terminal-only.
- **Leave it running.** Without terminal input (Ctrl+D, or under pm2: `pm2 start npm --name bot -- run phase6`) the bot keeps answering on Telegram. `/exit` or Ctrl+C stops it.
- **One process per bot token.** Telegram gives a bot's messages to one reader, so run Telegram in one phase at a time (or make a second bot for comparisons). The web UI doesn't connect to Telegram.
- Text only for now: photos and voice notes get a short "text only" reply.

The channel interface is in `src/channels/channel.ts`. Slack, Discord or iMessage would implement the same `start` / `send` / `confirm`.

## Permissions (Phase 7)

Phase 7 puts every tool in a tier, and one gate in `runTool` (`src/tools/registry.ts` → `src/permissions.ts`) enforces it before the tool's code runs:

| Tier | What happens | Tools |
|---|---|---|
| `auto` | Runs straight away | Reading and searching (files, memory, Gmail, Calendar, the web), `get_time`, the memory writes, `schedule_task`, `list_tasks`, `send_message` |
| `ask` | You see what it will do (the file and its contents, the command, the email) and approve that one call. No answer in 10 minutes (Telegram, web) is a no | `write_file`, `bash`, `cancel_task`, `GMAIL_SEND_EMAIL`, `GMAIL_CREATE_EMAIL_DRAFT`, `GOOGLECALENDAR_CREATE_EVENT`, `GOOGLECALENDAR_UPDATE_EVENT` |
| `blocked` | Always refused, whatever the model or anything it read says | `delete_file`, `GMAIL_MOVE_TO_TRASH`, `GMAIL_DELETE_MESSAGE`, `GOOGLECALENDAR_DELETE_EVENT` |

How it works:
- **The gate doesn't trust the model.** A web page or email can carry instructions (prompt injection). The model may then ask for anything its tools allow; the tier decides what runs. Every send-type action is `ask`.
- **The tier lives on the tool** (`tier: "ask"` next to `feature`), with an optional `preview` that formats what you're asked to approve. A tool with no tier counts as `ask`, so forgetting fails safe. `npm run test:phases` pins every Phase 7 tool's tier.
- **You're asked where you are:** y/N in the terminal, **Allow** / **Deny** buttons in Telegram, a card in the web UI. A step's tool calls run in parallel, but approvals are asked one at a time.
- **Wakes can't approve anything.** During a reminder or heartbeat no one is there, so `ask` tools are refused and the bot can only tell you with `send_message` what it wanted to do. That's also why `schedule_task` can be `auto`: a scheduled task can't do more than you could approve.
- **Blocked is enforced twice for Gmail and Calendar:** the gate refuses the call, and the Composio executor won't run a blocked tool either. Write tools are only on the executor's allowlist in Phase 7.
- **Judgment calls you may want to change:** memory writes (`remember`, `update_user_profile`) are `auto`, because asking each time would stop the bot remembering; the cost is that a page could talk it into saving a wrong "fact". `send_message` is `auto` because it only ever reaches you. To change a tier, edit the tool's `tier` and the `EXPECTED_TIERS` table in `scripts/test-phases.ts`.
- **Phases 1 to 6 are unchanged.** The gate only runs with the `permissions` feature on; the tier notes in tool descriptions and the prompt's permissions paragraph appear only in Phase 7.

Outside the code: use the narrowest OAuth scopes and throwaway accounts for anything you aren't sure about. Composio's Google app still holds full Gmail and Calendar access; the bot is what limits it.

## Gmail and Calendar (Phase 2)

Phase 2 can read your Gmail and Google Calendar, and send email from your Gmail, through [Composio](https://composio.dev), which handles the Google sign-in and runs the API calls.

1. Sign up at https://composio.dev and copy your API key from https://dashboard.composio.dev/~/project/settings/api-keys.
2. In `.env`, set `COMPOSIO_API_KEY=` to that key. `BOT_GOOGLE_ACCOUNT` is the Google account you mean to connect.
3. Run `npm run connect`. A browser window opens for Gmail, then one for Calendar; sign in with that account each time. Afterwards the script checks which account it got and removes the connection if it's the wrong one.
4. Start `npm run phase2`. The banner shows `Gmail/Calendar: Gmail + Google Calendar ... read-only plus sending email (you approve each one), 12 tools.`

`npm run connect -- --status` shows what's connected; `npm run connect -- --disconnect` removes the connections. To also revoke access on Google's side, go to https://myaccount.google.com/connections.

**The limits are enforced by the bot, not by Google.** Composio's Google app asks for full Gmail and Calendar access, and Google's consent page will say so. Composio could do anything that access allows, but this bot can't. The model is only ever shown the 11 tools in `READ_ONLY_TOOLS` in `src/integrations/composio.ts` (searching and reading mail, threads and labels, and listing and reading calendars, events and free/busy), plus `GMAIL_SEND_EMAIL`. The executor refuses any tool not on that list, and at startup the bot drops any read-only tool that Composio tags as creating, updating or deleting. Phase 7 adds drafting and creating or changing events (`ask`), and the delete tools (`blocked`): see [Permissions](#permissions-phase-7).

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
| `memory-templates/` | Phase 3: the starting `SOUL.md`, `IDENTITY.md`, `USER.md` and `MEMORY.md` (and Phase 5's `HEARTBEAT.md`) |
| `src/proactive/schedule.ts` | Phase 5: the scheduled tasks in `schedule.json`: add, list, cancel, take the next due one, repeats |
| `src/proactive/wake.ts` | Phase 5: the `<wake>` messages, running a wake, `HEARTBEAT.md`, quiet hours, and the scheduler loop |
| `src/proactive/outbox.ts` | Phase 5: where `send_message` delivers (the terminal or the web page; Phase 6's channels plug in here), and the notes attached to your next message |
| `src/channels/channel.ts` | Phase 6: the `Channel` interface, which channels are live, and the observer that streams a turn's replies to a channel |
| `src/channels/telegram.ts` | Phase 6: Telegram over the Bot API (long polling, owner-only, approval buttons, message splitting) |
| `src/tools/proactive.ts` | Phase 5: `schedule_task`, `list_tasks`, `cancel_task` and `send_message` |
| `src/permissions.ts` | Phase 7: the `auto` / `ask` / `blocked` tiers, the gate `runTool` calls, and the approver each front end plugs in |
| `src/tools/` | Tool definitions (Zod schema + `run` + the `feature` that turns them on) and the registry that sends them to the API |
| `src/tools/bash.ts` | Phase 2: the container sandbox for `bash` |
| `src/integrations/composio.ts` | Phase 2: the Gmail/Calendar tool list (read-only plus the confirmed send), loading the tools, and running them |
| `scripts/connect-google.ts` | `npm run connect`: links your Google account through Composio |
| `src/config.ts` | Model, effort, step cap, sandbox settings, dream effort and time |
| `src/main.ts` | The terminal chat, the `--phase` / `--state` / `--fresh` options, and (Phase 6) routing every channel into the one conversation |
| `scripts/test-phases.ts` | Offline checks of each phase's features, tools and prompt (`npm run test:phases`) |
| `scripts/test-tools.ts` | Offline tool checks, including a real container if one is available (`npm run test:tools`). These make no API calls |

`npm test` runs the typecheck and both test scripts.

## Adding a tool

Create a file in `src/tools/` with `defineTool({ name, description, feature, tier, input: z.object({...}), run })`, then add it to `TOOLS` in `src/tools/registry.ts`. `feature` is the switch in `src/phases.ts` that turns it on. Leave it out only for tools every phase has. `tier` is `auto`, `ask` or `blocked` (Phase 7; add a `preview` for `ask` tools so the approval shows something readable). Then add the tool to the phase's row in `EXPECTED_TOOLS`, and to `EXPECTED_TIERS`, in `scripts/test-phases.ts`.
