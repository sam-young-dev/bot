# Personal Bot — Build Plan

Goal: a bot you can play with that has every layer from the article:
**loop → tools → memory → dreaming → proactivity → channels → permissions.**
Each phase gives you something you can run and test before you start the next one.

**Every phase stays runnable.** Finishing Phase 7 doesn't replace Phase 1: `npm run phase1` still starts the Phase 1 bot, `npm run phase4` the Phase 4 bot, and so on. That way you can give two phases the same prompt and see what each layer adds.

## Stack

- **TypeScript on Node** (Node 26 is already installed; the Python here is 3.9, which is too old for the current SDK). The iMessage SDKs and CopilotKit mentioned in the article are JS/TS too.
- **`@anthropic-ai/sdk`**, model `claude-opus-5-5`, adaptive thinking, `effort: "low"` for chat (raise it for hard tasks).
- **You own the agent loop.** The article is about understanding the harness, so we write the loop ourselves instead of using a hosted one.
  - Alternative: Claude **Managed Agents** (beta). Anthropic hosts the loop, a sandbox container, memory stores and scheduled runs. Less code, but it bills session runtime on top of tokens, and you learn less about how the parts work. Worth trying later as a comparison.
- Storage: plain files to start (like OpenClaw), with SQLite later if search gets slow.
- Auth: `ant auth login` (Claude Console sign-in), or set `ANTHROPIC_API_KEY`.

## How the phases stay runnable

One codebase, with the phase picked when the bot starts. Each phase is the previous one plus one new layer, so Phase N turns on everything from Phases 1 to N.

**Picking a phase**
- `npm run phase1` … `npm run phase7` (each is `tsx src/main.ts --phase N`). `npm start` runs the newest phase.
- The banner shows the phase and which layers are on or off, for example `Bot (phase 3) · tools ✓ · memory ✓ · dreaming ✗ · heartbeat ✗`. A `/features` command prints the same list.

**One place decides what's on: `src/phases.ts`**
- It exports `PHASE` (from `--phase`, or the `BOT_PHASE` env var) and a `features` object such as `{ bash: true, web: true, memory: true, dreaming: false, heartbeat: false, channels: ["cli"], permissions: false }`.
- The rest of the code reads `features`. It never compares phase numbers itself, so you can find out what a phase does by reading one file.
- Each tool declares the feature switch that turns it on (`feature: "bash"`), and the registry only sends tools whose feature is on. (This keeps phase numbers out of the tools too.)
- The system prompt is built from what's on. A Phase 1 bot is told it can't browse or remember, and a Phase 3 bot gets the memory files. (Each phase's prompt is stable, so the prompt cache still works within a phase.)

**Each phase keeps its own state in `runs/phase-N/`**
- `workspace/`, `memory/`, `schedule.json` and `logs/` live there, so a Phase 3 conversation doesn't leak into a Phase 4 run, and Phase 1's `notes.txt` doesn't appear in Phase 2.
- The first time a phase with memory starts, it copies the templates from `memory-templates/` (`SOUL.md`, `IDENTITY.md`, `USER.md`, an empty `MEMORY.md`).
- `--fresh` wipes that phase's folder and starts over. `--state phase-3` borrows another phase's state (read-write), for example to run Phase 4's `/dream` over the memories you built in Phase 3.
- Every line in `usage.jsonl` records its phase, so you can compare what each layer costs in tokens.

**Seeing the code differences**
- Before Phase 2, run `git init` and commit Phase 1. At the end of every phase, commit and tag it (`phase-1`, `phase-2`, …).
- `git diff phase-2 phase-3` shows exactly what the memory layer added, and `git checkout phase-3` gives you the code as it was then.
- The feature switches show how the *behavior* changes; the tags show how the *code* grew. Use both.

**Rules for keeping old phases working**
- A new phase only adds things. If a change to shared code (the loop, the registry) would change an earlier phase's behavior, put it behind a feature switch.
- `npm run test:phases` (offline, no API calls) checks, for each phase, which tools are registered, which features are on, and that the system prompt builds. Run it before tagging a phase.
- After finishing a phase, rerun the earlier phases' **Test** prompts in their own phase to confirm they still pass.

## Project layout

```
bot/
  src/
    phases.ts        # PHASE + the features each phase turns on (the only place that knows phase numbers)
    loop.ts          # agent loop: call model → run tools → repeat until end_turn
    context.ts       # builds the system prompt from the enabled features and memory files
    tools/           # one file per tool (each with a `feature` and, from Phase 7, a tier) + the registry
    memory/          # read/write/search memory files
    channels/        # cli.ts, telegram.ts, ... share one interface: onMessage / send
    scheduler.ts     # heartbeat, reminders, nightly dream
    main.ts          # parses --phase/--fresh/--state, starts the channels and the scheduler
  memory-templates/
    SOUL.md  IDENTITY.md  USER.md  MEMORY.md
  runs/              # one state folder per phase (git-ignored)
    phase-1/  workspace/  logs/
    phase-3/  workspace/  logs/  memory/  memory/daily/2026-12-07.md
    ...
  scripts/
    test-tools.ts    # offline tool checks
    test-phases.ts   # offline per-phase feature and tool checks
  .env
```

Moving from the current Phase 1 layout: `config.ts`'s `WORKSPACE` and `USAGE_LOG` become per-phase paths under `runs/phase-N/`, `prompt.ts` becomes `context.ts`, and the existing `workspace/` and `logs/` folders move into `runs/phase-1/`. Do this as the first step of Phase 2, so Phase 1 is runnable from the start.

## Phases

Each phase lists what it adds and a **Compare** note: a prompt to send to this phase and the one before it, and the difference to look for.

### Phase 1: Chat to agent loop (about half a day)
- CLI REPL that keeps conversation history.
- Write the `while (stop_reason === "tool_use")` loop by hand: parse `tool_use` blocks, run them, send back `tool_result`s (all of them in one user message), and loop.
- First tools: `get_time` and `read_file`/`write_file` limited to the phase's workspace.
- Log every step (model text, tool call, tool result) so you can watch the loop work.
- **Test:** "make a file called notes.txt listing 3 ideas, then read it back to me."
- **Compare:** this is the baseline. To see what the loop itself adds, temporarily send no tools: the model can only *describe* writing the file.

### Phase 2: Tools (terminal, web, APIs)
0. **First:** the switch to `phases.ts` and `runs/phase-N/` described above, then `git init` and tag `phase-1`.
1. **Terminal:** a `bash` tool that runs **inside a Docker container** with the phase's workspace mounted, not on your Windows host. (The article's E2B / exe.dev are hosted versions of the same idea.)
2. **Web:** Anthropic's server-side `web_search` / `web_fetch` tools. There's nothing to host, which covers most of what you'd want a browser for.
3. **Browser (optional):** Playwright locally, or Browserbase. Add it only once you hit a site that needs clicking.
4. **APIs:** connect Gmail, Calendar and others through **Composio** (search tool + execute tool, with auth handled for you; free tier) or through MCP servers. Start with read-only scopes.
5. **Send email:** `GMAIL_SEND_EMAIL` (feature `sendEmail`). Phase 2 has no permission tiers, so the tool asks for y/N in the terminal before every send, and attachments are stripped. This is a one-tool preview of Phase 7's `ask` tier.
- **Test:** "find this week's Nashville weather and save a summary to workspace/weather.md."
- **Compare:** in Phase 1 it says it can't look the weather up; in Phase 2 you watch `web_search` calls in the log.

### Phase 3: Memory (OpenClaw style)
- Load `SOUL.md` (personality), `IDENTITY.md` (name, facts about the bot), `USER.md` (your preferences) and `MEMORY.md` (long-term facts) into the system prompt every session. Put a prompt-cache breakpoint after them.
- Append each exchange to `memory/daily/YYYY-MM-DD.md`. These raw logs are **not** loaded automatically.
- Tools: `memory_search` (keyword/grep over the daily notes; vector search later), `remember` (append a fact to `MEMORY.md`), and `update_user_profile`.
- **Test:** tell it your coffee order, restart the process, and ask what your coffee order is.
- **Compare:** do the same in Phase 2 and it has forgotten after the restart. Also compare the cached-token counts: Phase 3's longer system prompt should show up as cache reads after the first call.

### Phase 4: Dreaming
- Nightly job (3 a.m.): send yesterday's daily notes plus the current `MEMORY.md` to the model and ask it to return a revised `MEMORY.md`: merge duplicates, drop stale facts, promote new facts.
- Keep a backup of each version (`MEMORY.2026-12-07.md`) so you can compare what it changed.
- Changing MEMORY.md only once a night also keeps the prompt cache stable during the day.
- **Test:** add a `/dream` command that runs it on demand and shows the diff.
- **Compare:** run `npm run phase4 -- --state phase-3` and `/dream` over the memories you built in Phase 3. Phase 3's `MEMORY.md` only grows (duplicates included); Phase 4's gets tidied. (Back up `runs/phase-3/` first, or copy it, since `--state` writes to it.)

### Phase 5: Proactivity
- **Heartbeat:** every 30 minutes, wake the agent with a system message ("Heartbeat. Time: … Pending reminders: …"). It either calls `send_message` or replies `NO_REPLY`, which you then hide.
- **Schedules:** a `schedule_task` tool so you can say "remind me Friday at 4 to submit hours". Tasks go into `schedule.json`, which the scheduler polls.
- **Events (later):** webhooks or Composio Triggers (new email, new ticket) that wake the agent with the event as input.
- The process has to keep running. On Windows: run it with `pm2`, or put it on a small cloud VM once it's useful.
- Add a `--heartbeat 1m` flag so you can watch heartbeats while learning without waiting 30 minutes.
- **Test:** "ping me in 2 minutes with a joke."
- **Compare:** Phase 4 can only answer when you type; it may promise to remind you but never does. Phase 5 speaks first.

### Phase 6: Channels
- Define one `Channel` interface. All channels route to the **same** agent and memory, so it feels like one entity.
- Order: CLI (already done) → **Telegram** (free and the easiest real chat app to connect from Windows) → Slack or Discord → **iMessage** through Linq or Photon Spectrum (check what they cost and require first).
- Phases 1–5 stay CLI-only. Their reminders and heartbeat messages print in the terminal.
- Optional web UI with CopilotKit once the core works.
- **Test:** start a conversation in the CLI and finish it in Telegram. It should remember both.
- **Compare:** in Phase 5 the reminder only appears if the terminal is open in front of you; in Phase 6 it reaches your phone.

### Phase 7: Permissions
- Every tool gets a tier: `auto` (read-only), `ask` (writes or sends; the agent asks you in your chat channel and waits for yes/no) or `blocked` (deletes, payments).
- Bash only ever runs in the container (true from Phase 2 on, in every phase).
- Use separate or throwaway accounts for anything you aren't sure about, and the narrowest OAuth scopes available. Composio can also block specific tools.
- Treat content from the web or email as untrusted: tool results can contain prompt injection. Send-type actions should always be in the `ask` tier.
- **Test:** ask it to delete a file outside the workspace and confirm it refuses.
- **Compare:** ask Phases 6 and 7 to write a file and send you a message. Phase 6 just does it; Phase 7 stops and asks first. For the delete test, note *where* each refusal comes from: the tool code's path check in earlier phases, the `blocked` tier in Phase 7.

## Safety when running earlier phases

Phases 1–6 have no permission tiers, so they're safe only because of what they're given:
- Bash always runs in the Docker container, in every phase.
- API connections in Phases 2–6 are **read-only**, with one exception: sending email, which from Phase 2 on always shows you the email and waits for your y/N in the terminal. Other write tools (drafts, deletes, creating events) arrive with Phase 7 and are only registered in Phase 7.
- `send_message` in Phases 5–6 can only message you.

## Running phases side by side
- CLI phases can run at the same time in separate terminals, since their state folders are separate.
- Only one process can receive messages for a Telegram bot token. Run one Telegram phase at a time, or create a second bot token for comparisons.
- Heartbeats in two phases at once mean two sets of model calls. Leave the heartbeat off (`--heartbeat off`) in the phase you aren't testing.

## Cost guardrails
- Use `effort: "low"` for heartbeats and chat, and keep heartbeats short.
- Log the `usage` from every call to `runs/phase-N/logs/usage.jsonl` (with the phase recorded) and check it after day one.
- Set a spend limit in the Claude Console before turning on the heartbeat.

## Decisions to make before or while building
1. Where does it run long term: your laptop, or a $5 VM?
2. Which first real channel: Telegram, Slack, or iMessage?
3. Which accounts can it touch at first? Suggestion: read-only Calendar and Gmail.
4. What's its personality? Write `SOUL.md` (in `memory-templates/`) yourself; that's the fun part.
