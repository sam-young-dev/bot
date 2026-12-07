import { parseArgs } from "node:util";

export interface Options {
  phase?: string;
  state?: string;
  fresh: boolean;
  "dream-at"?: string;
  heartbeat?: string;
  help: boolean;
}

/**
 * What each option's value looks like. npm leaves bare values in command-line
 * order but doesn't say which flag each belonged to, so they're matched by shape.
 * Most specific first; state takes whatever is left.
 */
const STRING_OPTIONS = [
  ["dream-at", /^(\d{1,2}:\d{2}\s*([ap]m)?|off)$/i],
  ["heartbeat", /^(\d+\s*[smh]|off)$/i],
  ["phase", /^\d+$/],
  ["state", /./],
] as const;
const BOOLEAN_OPTIONS = ["fresh", "help"] as const;

/**
 * Reads the bot's command-line options.
 *
 * The right way to pass them through npm is after a `--`:
 *   npm run phase4 -- --dream-at 03:20
 * Without the `--`, npm keeps the options for itself and hands them over as
 * environment variables instead: `--dream-at=03:20` becomes
 * npm_config_dream_at=03:20, and `--dream-at 03:20` becomes
 * npm_config_dream_at=true with "03:20" left over as a bare argument. Both
 * forms are recovered here, so the option works either way.
 */
export function parseOptions(args: string[], env: NodeJS.ProcessEnv = process.env): Options {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      phase: { type: "string" },
      state: { type: "string" },
      fresh: { type: "boolean", default: false },
      "dream-at": { type: "string" },
      heartbeat: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const opts: Options = { ...values };

  // Only look at npm's variables when npm started us (npm_lifecycle_event is the script name).
  if (env.npm_lifecycle_event) {
    const npmValue = (name: string) => env[`npm_config_${name.replace(/-/g, "_")}`];
    const leftover = [...positionals];
    for (const [name, shape] of STRING_OPTIONS) {
      const v = npmValue(name);
      if (opts[name] !== undefined || v === undefined) continue;
      if (v !== "true") {
        opts[name] = v;
        continue;
      }
      const i = leftover.findIndex((p) => shape.test(p));
      if (i < 0) throw new Error(`--${name} needs a value. Options go after a --, e.g. npm run phase4 -- --${name} ...`);
      opts[name] = leftover.splice(i, 1)[0];
    }
    for (const name of BOOLEAN_OPTIONS) {
      if (npmValue(name) === "true") opts[name] = true;
    }
    positionals.splice(0, positionals.length, ...leftover);
  }

  if (positionals.length > 0) {
    throw new Error(`Unexpected argument "${positionals[0]}". Options go after a --, e.g. npm run phase4 -- --dream-at 03:20`);
  }
  return opts;
}
