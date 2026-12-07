# Bot

A personal bot built one layer at a time. See [PLAN.md](PLAN.md) for the roadmap.

**Current: Phase 1.** A terminal chat with a hand-written agent loop and four tools: `get_time`, `list_files`, `read_file` and `write_file`. The file tools are limited to `workspace/`.

## Setup

1. Sign in to the Claude API (a Claude Console account, which is separate from claude.ai). Do one of the following:
   - Run `ant auth login`. Get `ant` from https://github.com/anthropics/anthropic-cli/releases (Windows zip), or install it with `go install github.com/anthropics/anthropic-cli/v2/cmd/ant@latest`.
   - Copy `.env.example` to `.env` and paste in a key from https://platform.claude.com/settings/keys.
2. Run `npm install`. This is already done in this folder.
3. Run `npm start`.

## Things to try

- `what time is it?`
- `make a file called notes.txt listing 3 ideas, then read it back to me`
- `read ../package.json` (it should refuse: that's outside the workspace)

Each step of the loop is printed as it runs: thinking (dim), tool calls (`→`), results (`←`), and token counts at the end of each turn. Token usage for every call is also logged to `logs/usage.jsonl`.

## Files

| File | What it does |
|---|---|
| `src/loop.ts` | The agent loop: call the model, run the tools it asks for, repeat until it's done |
| `src/tools/` | Tool definitions (Zod schema + `run`) and the registry that sends them to the API |
| `src/prompt.ts` | System prompt. Phase 3 replaces it with the memory files |
| `src/config.ts` | Model, effort, step cap, paths |
| `src/main.ts` | The terminal chat (`/reset`, `/history`, `/exit`) |
| `scripts/test-tools.ts` | Offline tool checks (`npm run test:tools`). These make no API calls |

## Adding a tool

Create a file in `src/tools/` with `defineTool({ name, description, input: z.object({...}), run })`, then add it to `TOOLS` in `src/tools/registry.ts`.
