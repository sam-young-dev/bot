import { z } from "zod";
import { defineTool } from "./types.js";

export const getTime = defineTool({
  name: "get_time",
  tier: "auto",
  description: "Get the current local date, time and time zone.",
  input: z.object({}),
  run: async () => {
    const now = new Date();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return `${now.toLocaleString("en-US", { dateStyle: "full", timeStyle: "long" })} (${zone})`;
  },
});
