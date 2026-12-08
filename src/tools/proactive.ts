import { z } from "zod";
import { sendMessage as deliver } from "../proactive/outbox.js";
import { addTask, cancelTask as removeTask, describeTasks, formatWhen, listTasks as allTasks, parseWhen, REPEATS } from "../proactive/schedule.js";
import { defineTool } from "./types.js";

/** Phase 5 proactivity tools: scheduling work for later, and speaking first when it's time. */

export const scheduleTask = defineTool({
  name: "schedule_task",
  feature: "heartbeat",
  // Phase 7: a task runs later as a wake, where every `ask` tool is refused, so scheduling can't get around the tiers.
  tier: "auto",
  description:
    "Schedule something for you to do later, once or on a repeat: a reminder, a check-in, a summary, anything your tools can do. " +
    "When it's due you're woken with the task and can message the user with send_message. " +
    "Write `task` as an instruction to your future self that makes sense without this conversation, with every detail you'll need " +
    '(e.g. "Remind the user to submit their hours for the week", not "remind them about it"). ' +
    "Give either `in_minutes` (for short delays) or `at` (a local date and time; call get_time first if you're unsure of today's date).",
  input: z.object({
    task: z.string().describe("What to do when it's time, as a self-contained instruction to yourself"),
    at: z.string().optional().describe('Local date and time, e.g. "2026-12-11T16:00"'),
    in_minutes: z.number().int().min(1).max(527_040).optional().describe("Minutes from now, instead of `at`"),
    repeat: z.enum(REPEATS).optional().describe("Repeat at the same time daily, on weekdays, or weekly. Leave out for once"),
  }),
  run: async ({ task, at, in_minutes, repeat }) => {
    const now = new Date();
    const t = addTask({ task, at: parseWhen({ at, in_minutes }, now), repeat }, now);
    return `Scheduled ${t.id} for ${formatWhen(new Date(t.at), now)}${t.repeat ? `, repeating ${t.repeat}` : ""}: ${t.task}`;
  },
});

export const listTasks = defineTool({
  name: "list_tasks",
  feature: "heartbeat",
  tier: "auto",
  description: "List your scheduled tasks, soonest first, with their ids.",
  input: z.object({}),
  run: async () => describeTasks(allTasks()),
});

export const cancelTask = defineTool({
  name: "cancel_task",
  feature: "heartbeat",
  // Phase 7: cancelling one of the user's reminders is theirs to decide.
  tier: "ask",
  preview: ({ id }) => {
    const t = allTasks().find((t) => t.id === id);
    if (!t) throw new Error(`There's no scheduled task ${id}. Check list_tasks.`);
    return `Cancel scheduled task ${t.id} (${formatWhen(new Date(t.at), new Date())}${t.repeat ? `, repeating ${t.repeat}` : ""}):
${t.task}`;
  },
  description: "Cancel a scheduled task (a repeating one stops for good). Get the id from list_tasks.",
  input: z.object({ id: z.string().describe('The task id, e.g. "t3"') }),
  run: async ({ id }) => {
    const t = removeTask(id);
    return `Cancelled ${t.id}: ${t.task}`;
  },
});

export const sendMessageTool = defineTool({
  name: "send_message",
  feature: "heartbeat",
  // Phase 7: it only ever reaches the user, and asking them whether to message them is the same message.
  tier: "auto",
  description:
    "Send the user a message now, when you've been woken for a scheduled task or a heartbeat (a <wake> message). " +
    "It's the only way to reach them during a wake. Don't use it in a normal conversation: just reply.",
  input: z.object({ text: z.string().describe("The message, written for the user to read on its own") }),
  run: async ({ text }) => deliver(text),
});
