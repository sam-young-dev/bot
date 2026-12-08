import { z } from "zod";
import { remember as saveFact, searchDaily, updateUserProfile as saveUserFact } from "../memory/store.js";
import { defineTool } from "./types.js";

/** Phase 3 memory tools. The files they change live outside the workspace, so the file tools and bash can't touch them. */

export const memorySearch = defineTool({
  name: "memory_search",
  feature: "memory",
  tier: "auto",
  description:
    "Search the daily notes: the log of every past conversation with the user (what they said, what you replied, which tools you used). " +
    "Keyword search: give the distinctive words you'd expect in the conversation, not a question. " +
    "Use it when the user refers to something from an earlier conversation that isn't in your memory files.",
  input: z.object({
    query: z.string().describe('Words to look for, e.g. "dentist appointment"'),
    limit: z.number().int().min(1).max(20).optional().describe("Most results to return (default 5)"),
  }),
  run: async ({ query, limit }) => searchDaily(query, limit ?? 5),
});

export const remember = defineTool({
  name: "remember",
  feature: "memory",
  // Phase 7: only the bot's own notes, which you can read and the dream rewrites. Asking every time would stop it remembering.
  tier: "auto",
  description:
    "Save a long-term fact to MEMORY.md, so you'll know it in future conversations. One short, self-contained fact per call " +
    '(e.g. "The user\'s sister Ana lives in Chicago"). Facts about the user\'s own preferences go in update_user_profile instead.',
  input: z.object({
    fact: z.string().describe("The fact, as one sentence that makes sense without this conversation"),
  }),
  run: async ({ fact }) => saveFact(fact),
});

export const updateUserProfile = defineTool({
  name: "update_user_profile",
  feature: "memory",
  tier: "auto",
  description:
    "Add a preference or personal detail about the user to USER.md (e.g. \"Coffee order: oat milk flat white\"). " +
    "If it changes something already there, pass `replaces` with text from the old line, and that line is replaced instead of a new one being added.",
  input: z.object({
    fact: z.string().describe("The detail, as a short bullet point"),
    replaces: z.string().optional().describe("Text from the existing USER.md line this replaces, if any"),
  }),
  run: async ({ fact, replaces }) => saveUserFact(fact, replaces),
});
