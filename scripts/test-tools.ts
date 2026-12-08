/**
 * Offline checks for the tools: no API calls, no cost.
 * Run with: npm run test:tools
 *
 * Uses a temporary state folder, so it never touches runs/. The bash check
 * runs a real container if Docker or Podman is working, and is skipped
 * (with a note) if not.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRun, setRun } from "../src/phases.js";
import { stopSandbox } from "../src/tools/bash.js";
import { appendDaily, initMemory, loadMemory, localDate } from "../src/memory/store.js";
import { dream, type Dreamer, type DreamInput, dreamPrompt, lineDiff, nextAt, parseClock } from "../src/memory/dream.js";
import { apiTools, runTool } from "../src/tools/registry.js";
import { decideApproval, listApprovals, requestApproval } from "../src/web/approvals.js";
import type { TurnObserver } from "../src/log.js";
import { resetOutbox, type SentMessage, setSink, userMessage } from "../src/proactive/outbox.js";
import { addTask, cancelTask, listTasks, nextOccurrence, parseWhen, takeDueTask } from "../src/proactive/schedule.js";
import {
  heartbeatChecks,
  initHeartbeatFile,
  inQuietHours,
  proactivitySummary,
  runWake,
  startProactivity,
  type TurnRunner,
  wakePrompt,
} from "../src/proactive/wake.js";
import { ChannelObserver, TOOL_LABELS } from "../src/channels/channel.js";
import { splitMessage, TelegramChannel, type Update } from "../src/channels/telegram.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-test-tools-"));

async function main() {
  // Phase 2 has every tool built so far.
  const run = setRun(createRun(2, { stateDir: tmp, state: "test-tools" }));
  const workspace = run.paths.workspace;

  // Our tool definitions are generated from Zod and look like JSON Schema objects.
  for (const d of apiTools()) {
    if (!("input_schema" in d)) continue; // server tools have no schema
    assert.equal(d.input_schema.type, "object");
    assert.ok(!("$schema" in d.input_schema));
  }

  // Write, list, read round trip.
  let r = await runTool("write_file", { path: "a/b.txt", contents: "hello" });
  assert.equal(r.isError, false, r.content);
  r = await runTool("list_files", { folder: "a" });
  assert.equal(r.content, "a/b.txt");
  r = await runTool("read_file", { path: "a/b.txt" });
  assert.equal(r.content, "hello");
  r = await runTool("read_file", { path: "a/missing.txt" });
  assert.equal(r.isError, true);
  assert.match(r.content, /ENOENT/);

  // Escaping the workspace is refused.
  for (const bad of ["../package.json", "C:/Windows/win.ini", "/etc/passwd", "a/../../x.txt"]) {
    r = await runTool("read_file", { path: bad });
    assert.equal(r.isError, true, `should refuse ${bad}`);
    assert.match(r.content, /outside the workspace|ENOENT/);
  }
  r = await runTool("write_file", { path: "../escape.txt", contents: "nope" });
  assert.equal(r.isError, true);

  // A symlink inside the workspace that points out of it is refused too
  // (the bash container could create one). Windows may not allow creating
  // symlinks without developer mode, in which case this check is skipped.
  fs.writeFileSync(path.join(tmp, "secret.txt"), "secret");
  let linked = false;
  try {
    fs.symlinkSync(path.join(tmp, "secret.txt"), path.join(workspace, "link.txt"), "file");
    fs.symlinkSync(tmp, path.join(workspace, "linkdir"), "junction");
    linked = true;
  } catch {
    console.log("(skipped symlink check: this account can't create symlinks)");
  }
  if (linked) {
    r = await runTool("read_file", { path: "link.txt" });
    assert.equal(r.isError, true, "should refuse a symlink out of the workspace");
    r = await runTool("write_file", { path: "linkdir/new.txt", contents: "nope" });
    assert.equal(r.isError, true, "should refuse writing through a junction out of the workspace");
    assert.ok(!fs.existsSync(path.join(tmp, "new.txt")));
  }

  // Bad input and unknown tools come back as errors, not exceptions.
  r = await runTool("read_file", { nope: 1 });
  assert.equal(r.isError, true);
  r = await runTool("does_not_exist", {});
  assert.equal(r.isError, true);
  r = await runTool("bash", { command: "echo hi", timeout_seconds: 9999 });
  assert.equal(r.isError, true, "timeout above the max should be refused");

  r = await runTool("get_time", {});
  assert.equal(r.isError, false);

  // bash: runs in the container, sees the same workspace, never the host.
  r = await runTool("bash", { command: "cat a/b.txt && echo made-in-container > from-bash.txt && pwd && uname -s" });
  if (r.isError && /needs Docker or Podman/.test(r.content)) {
    console.log(`(skipped bash container check: ${r.content})`);
  } else {
    assert.equal(r.isError, false, r.content);
    assert.match(r.content, /exit code: 0/);
    assert.match(r.content, /hello/);
    assert.match(r.content, /\/workspace/);
    assert.match(r.content, /Linux/);
    r = await runTool("read_file", { path: "from-bash.txt" });
    assert.equal(r.content.trim(), "made-in-container");

    r = await runTool("bash", { command: "echo oops >&2; exit 3" });
    assert.match(r.content, /exit code: 3/);
    assert.match(r.content, /oops/);

    r = await runTool("bash", { command: "sleep 10", timeout_seconds: 1 });
    assert.match(r.content, /timed out/);
    console.log("bash container checks passed.");
  }

  await memoryChecks();
  await dreamChecks();
  await proactiveChecks();
  await approvalChecks();
  await channelChecks();
  console.log("All tool checks passed.");
}

/** Phase 6: Telegram against a fake Bot API, and the observer that streams replies to a channel. */
async function channelChecks() {
  const TOKEN = "123:SECRET";
  const calls: { method: string; params: any }[] = [];
  let replies: Record<string, unknown> = {};
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const method = String(url).split("/").pop()!;
    assert.ok(String(url).startsWith(`https://api.telegram.org/bot${TOKEN}/`));
    calls.push({ method, params: JSON.parse(String(init.body)) });
    const result = method in replies ? replies[method] : method === "sendMessage" ? { message_id: 99 } : true;
    return new Response(JSON.stringify({ ok: true, result }));
  }) as typeof fetch;
  const logs: string[] = [];
  const make = (ownerId?: number, approvalTimeoutMs = 60_000) =>
    new TelegramChannel({ token: TOKEN, ownerId, fetch: fakeFetch, log: (m) => logs.push(m), approvalTimeoutMs });
  const got: string[] = [];
  const onMessage = (m: { text: string }) => got.push(m.text);
  const msg = (fromId: number, text?: string, chatType = "private"): Update => ({
    update_id: 1,
    message: { message_id: 1, from: { id: fromId, first_name: "Sam" }, chat: { id: fromId, type: chatType }, date: 1_800_000_000, text },
  });
  const sends = () => calls.filter((c) => c.method === "sendMessage");

  replies = { getMe: { id: 1, username: "my_bot" } };
  assert.equal(await make().connect(), "my_bot");

  // No owner yet: answer no one, print the writer's id once, and tell them how to claim the bot.
  const unclaimed = make();
  await unclaimed.handleUpdate(msg(42, "hi"), onMessage);
  await unclaimed.handleUpdate(msg(42, "hello?"), onMessage);
  assert.deepEqual(got, []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /TELEGRAM_OWNER_ID=42/);
  assert.equal(sends().length, 1);
  assert.match(sends()[0].params.text, /TELEGRAM_OWNER_ID=42/);
  await assert.rejects(unclaimed.send("x"), /TELEGRAM_OWNER_ID isn't set/);

  // With an owner: only the owner, only in a private chat, only text.
  calls.length = 0;
  logs.length = 0;
  const tg = make(42);
  await tg.handleUpdate(msg(7, "let me in"), onMessage);
  await tg.handleUpdate(msg(7, "please"), onMessage);
  await tg.handleUpdate(msg(42, "in a group", "group"), onMessage);
  assert.deepEqual(got, []);
  assert.equal(sends().length, 0, "strangers get no answer");
  assert.equal(logs.length, 1, "a stranger is logged once");
  await tg.handleUpdate(msg(42, "hello from my phone"), onMessage);
  assert.deepEqual(got, ["hello from my phone"]);
  await tg.handleUpdate(msg(42), onMessage); // a photo or sticker
  assert.match(sends()[0].params.text, /only read text/);
  assert.equal(got.length, 1);

  // Long messages are split under Telegram's 4096 limit, at line breaks.
  calls.length = 0;
  const long = Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  await tg.send(long);
  assert.ok(sends().length >= 2);
  for (const c of sends()) assert.ok(c.params.text.length <= 4096);
  assert.equal(sends().map((c) => c.params.text).join("\n"), long);
  assert.deepEqual(splitMessage("a".repeat(10), 4), ["aaaa", "aaaa", "aa"]);
  assert.deepEqual(splitMessage("  short  "), ["short"]);

  // Email approval: buttons go to the owner, and only the owner's tap counts.
  calls.length = 0;
  const tap = (fromId: number, data: string): Update => ({ update_id: 2, callback_query: { id: "cb", from: { id: fromId }, data } });
  let answer = tg.confirm("To: a@example.com\nSubject: Hi");
  await new Promise((r) => setImmediate(r));
  const buttons = sends()[0].params.reply_markup.inline_keyboard[0];
  assert.deepEqual(buttons.map((b: any) => b.text), ["Send", "Don't send"]);
  await tg.handleUpdate(tap(7, buttons[0].callback_data), onMessage); // a stranger can't approve
  await tg.handleUpdate(tap(42, buttons[0].callback_data), onMessage);
  assert.equal(await answer, true);
  assert.ok(calls.some((c) => c.method === "editMessageText" && /Approved/.test(c.params.text)), "the buttons are replaced by the outcome");
  answer = tg.confirm("another");
  await new Promise((r) => setImmediate(r));
  await tg.handleUpdate(tap(42, sends().at(-1)!.params.reply_markup.inline_keyboard[0][1].callback_data), onMessage);
  assert.equal(await answer, false);
  // Phase 7: a tool call gets Allow / Deny, and the outcome says it ran or didn't.
  calls.length = 0;
  answer = tg.confirm("Allow bash?\n\n$ ls", TOOL_LABELS);
  await new Promise((r) => setImmediate(r));
  const toolButtons = sends()[0].params.reply_markup.inline_keyboard[0];
  assert.deepEqual(toolButtons.map((b: any) => b.text), ["Allow", "Deny"]);
  await tg.handleUpdate(tap(42, toolButtons[1].callback_data), onMessage);
  assert.equal(await answer, false);
  assert.ok(calls.some((c) => c.method === "answerCallbackQuery" && c.params.text === "Not run"));
  assert.ok(calls.some((c) => c.method === "editMessageText" && /Declined: not run\./.test(c.params.text)));
  // No answer in time is a no; so is stopping the bot.
  assert.equal(await make(42, 20).confirm("slow"), false);
  const stopping = make(42);
  answer = stopping.confirm("bye");
  await new Promise((r) => setImmediate(r));
  stopping.stop();
  assert.equal(await answer, false);

  // The token is in the URL: it never shows up in an error.
  const failing = new TelegramChannel({
    token: TOKEN,
    ownerId: 42,
    approvalTimeoutMs: 1000,
    log: () => {},
    fetch: (async () => {
      throw new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/sendMessage`);
    }) as typeof fetch,
  });
  await assert.rejects(failing.send("x"), (err: Error) => !err.message.includes("SECRET") && err.message.includes("<token>"));
  const apiError = new TelegramChannel({
    token: TOKEN,
    ownerId: 42,
    approvalTimeoutMs: 1000,
    log: () => {},
    fetch: (async () => new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden" }))) as typeof fetch,
  });
  await assert.rejects(apiError.send("x"), /press Start/);

  // The observer sends reply text in pieces (before each tool call, and at the end), and errors too.
  const terminal: string[] = [];
  const quiet: TurnObserver = {
    step: () => {},
    thinking: () => {},
    text: (d) => void terminal.push(d),
    endLine: () => {},
    toolCall: () => {},
    toolResult: () => {},
    info: () => {},
    error: () => {},
  };
  const out: string[] = [];
  const obs = new ChannelObserver(quiet, async (t) => void out.push(t), () => {});
  obs.step(1);
  obs.thinking("hmm");
  obs.text("Let me ");
  obs.text("check.");
  obs.toolCall("get_time", {});
  obs.toolResult("get_time", "noon", false);
  obs.step(2);
  obs.text("It's noon.");
  obs.endLine();
  obs.info("[2 steps]");
  obs.error("Rate limited.");
  await obs.done();
  assert.deepEqual(out, ["Let me check.", "It's noon.", "⚠️ Rate limited."]);
  assert.equal(terminal.join(""), "Let me check.It's noon.", "the terminal still sees everything");
  assert.equal(obs.sent, 3);
  // A failed send doesn't stop the next one.
  const errors: unknown[] = [];
  const flaky = new ChannelObserver(quiet, async (t) => {
    if (t === "one") throw new Error("down");
    out.push(t);
  }, (e) => errors.push(e));
  flaky.text("one");
  flaky.endLine();
  flaky.text("two");
  await flaky.done();
  assert.equal(errors.length, 1);
  assert.equal(out.at(-1), "two");

  console.log("channel checks passed.");
}

/** Web UI: the email approval queue that stands in for the terminal's y/N. */
async function approvalChecks() {
  const yes = requestApproval("To: me\nSubject: yes");
  const no = requestApproval("To: me\nSubject: no");
  const pending = listApprovals();
  assert.equal(pending.length, 2);
  const [a, b] = pending;
  assert.ok(decideApproval(a.id, true));
  assert.ok(decideApproval(b.id, false));
  assert.equal(await yes, true);
  assert.equal(await no, false);
  assert.equal(decideApproval(a.id, true), false, "an answered approval can't be answered again");
  assert.equal(listApprovals().length, 0);
  console.log("approval checks passed.");
}

/** Phase 4 dreaming, with a fake model: no API calls. */
async function dreamChecks() {
  const run = setRun(createRun(4, { stateDir: path.join(tmp, "dream-run") }));
  initMemory(run);
  const memFile = path.join(run.paths.memory, "MEMORY.md");
  const header = "# Memory\n\nLong-term facts.\n\n";
  fs.writeFileSync(memFile, `${header}- Ana lives in Chicago (saved 2026-12-01)\n- Ana lives in chicago (saved 2026-12-03)\n- Dentist on Dec 2 (saved 2026-11-20)\n`);

  // Notes from 10 days ago (too old for the first dream), yesterday and today.
  const at = (s: string) => new Date(s);
  const reply = (text: string) => [{ role: "assistant" as const, content: [{ type: "text" as const, text }] }];
  await appendDaily("ancient history", reply("ok"), at("2026-11-27T09:00:00"));
  await appendDaily("I'm training for a 10k in March", reply("Nice."), at("2026-12-06T18:00:00"));
  await appendDaily("my sister Ana moved to Denver", reply("Noted."), at("2026-12-07T08:00:00"));

  const calls: DreamInput[] = [];
  const tidy = (memory: string): Dreamer => async (input) => {
    calls.push(input);
    return { memory, changes: ["merged Ana", "dropped the dentist", "added the 10k"] };
  };
  const tidied = `${header}- Ana lives in Denver (saved 2026-12-07)\n- The user is training for a 10k in March (saved 2026-12-07)\n`;

  // First dream: reads the last week's notes, rewrites MEMORY.md, keeps a backup.
  const now = at("2026-12-07T12:00:00");
  const before = fs.readFileSync(memFile, "utf8");
  let r = await dream(tidy(tidied), { now });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].entries.map((e) => e.date), ["2026-12-06", "2026-12-07"]);
  assert.equal(calls[0].today, "2026-12-07");
  const prompt = dreamPrompt(calls[0]);
  assert.match(prompt, /10k in March/);
  assert.doesNotMatch(prompt, /ancient history/);
  assert.ok(prompt.includes(before.trim()));
  assert.deepEqual([r.ran, r.changed, r.entries], [true, true, 2]);
  assert.equal(fs.readFileSync(memFile, "utf8"), tidied);
  assert.equal(r.backup, path.join(run.paths.memory, "backups", "MEMORY.2026-12-07.md"));
  assert.equal(fs.readFileSync(r.backup!, "utf8"), before);
  const diff = lineDiff(r.before, r.after);
  assert.deepEqual(diff.filter((d) => d.op === "-").map((d) => d.line), before.trimEnd().split("\n").slice(-3));
  assert.equal(diff.filter((d) => d.op === "+").length, 2);
  assert.equal(diff.filter((d) => d.op === " ").length, 4);

  // Nothing new since: no model call.
  r = await dream(tidy("unused"), { now: at("2026-12-07T13:00:00") });
  assert.deepEqual([r.ran, r.changed, calls.length], [false, false, 1]);
  // Unless forced (/dream), which also makes a second, numbered backup if it changes anything.
  r = await dream(tidy(`${tidied}- forced (saved 2026-12-07)\n`), { now: at("2026-12-07T13:05:00"), force: true });
  assert.deepEqual([r.ran, r.changed, calls.length, calls[1].entries.length], [true, true, 2, 0]);
  assert.match(r.backup!, /MEMORY\.2026-12-07-2\.md$/);
  // Only exchanges after the last dream count as new; a manual edit to MEMORY.md also counts.
  await appendDaily("lunch with Sam on Friday", reply("Enjoy."), at("2026-12-07T14:00:00"));
  r = await dream(async (input) => (calls.push(input), { memory: input.memory, changes: [] }), { now: at("2026-12-07T15:00:00") });
  assert.deepEqual(calls[2].entries.map((e) => e.time), ["14:00:00"]);
  assert.deepEqual([r.ran, r.changed, r.backup], [true, false, undefined]);
  fs.appendFileSync(memFile, "- edited by hand\n");
  r = await dream(async (input) => ({ memory: input.memory, changes: [] }), { now: at("2026-12-07T15:30:00") });
  assert.equal(r.ran, true);

  // A fact saved with `remember` while the model is working isn't lost.
  const current = fs.readFileSync(memFile, "utf8");
  r = await dream(
    async () => {
      await runTool("remember", { fact: "saved mid-dream" });
      return { memory: current.replace("- edited by hand\n", ""), changes: ["dropped the hand edit"] };
    },
    { now: at("2026-12-07T16:00:00"), force: true },
  );
  assert.equal(r.keptConcurrent.length, 1);
  const afterConcurrent = fs.readFileSync(memFile, "utf8");
  assert.match(afterConcurrent, /- saved mid-dream \(saved/);
  assert.doesNotMatch(afterConcurrent, /edited by hand/);

  // Bad results are refused and leave MEMORY.md alone.
  await assert.rejects(dream(async () => ({ memory: "  ", changes: [] }), { force: true }), /came back empty/);
  await assert.rejects(dream(async () => ({ memory: "# Memory\n", changes: [] }), { force: true }), /dropped all \d+ facts/);
  assert.equal(fs.readFileSync(memFile, "utf8"), afterConcurrent);

  // The nightly clock.
  assert.deepEqual(parseClock("3:05"), { hour: 3, minute: 5 });
  assert.deepEqual(parseClock("3:20pm"), { hour: 15, minute: 20 });
  assert.deepEqual(parseClock("12:05 AM"), { hour: 0, minute: 5 });
  assert.deepEqual(parseClock("12:30pm"), { hour: 12, minute: 30 });
  assert.throws(() => parseClock("13:00pm"));
  assert.throws(() => parseClock("25:00"));
  assert.throws(() => parseClock("3am"));
  assert.equal(nextAt({ hour: 3, minute: 0 }, at("2026-12-07T02:59:00")).getTime(), at("2026-12-07T03:00:00").getTime());
  assert.equal(nextAt({ hour: 3, minute: 0 }, at("2026-12-07T03:00:00")).getTime(), at("2026-12-08T03:00:00").getTime());
  console.log("dream checks passed.");
}

/** Phase 5 proactivity, with a fake model: no API calls, no timers. */
async function proactiveChecks() {
  const run = setRun(createRun(5, { stateDir: path.join(tmp, "proactive-run") }));
  initMemory(run);
  initHeartbeatFile(run);
  resetOutbox();
  const at = (s: string) => new Date(s);

  // HEARTBEAT.md: the template's examples are commented out, so it has no checks.
  assert.ok(fs.existsSync(run.paths.heartbeat));
  assert.deepEqual(heartbeatChecks(run), []);
  fs.writeFileSync(run.paths.heartbeat, "# Heartbeat\n\nIntro text.\n<!--\n- commented out\n-->\n- check the calendar\n* check email\n");
  assert.deepEqual(heartbeatChecks(run), ["check the calendar", "check email"]);
  initHeartbeatFile(run); // never overwrites
  assert.equal(heartbeatChecks(run).length, 2);

  // Times: a local date-time or minutes from now, never both.
  const now = at("2026-12-07T15:00:00");
  assert.equal(parseWhen({ at: "2026-12-11T16:00" }, now).getTime(), at("2026-12-11T16:00:00").getTime());
  assert.equal(parseWhen({ at: "2026-12-11 16:00" }, now).getTime(), at("2026-12-11T16:00:00").getTime());
  assert.equal(parseWhen({ in_minutes: 2 }, now).getTime(), now.getTime() + 120_000);
  assert.throws(() => parseWhen({ at: "2026-12-11T16:00", in_minutes: 2 }, now), /exactly one/);
  assert.throws(() => parseWhen({}, now), /exactly one/);
  assert.throws(() => parseWhen({ at: "Friday at 4" }, now), /Expected a local date and time/);
  assert.throws(() => addTask({ task: "x", at: at("2026-12-07T14:00:00") }, now, run), /in the past\. It's now/);
  assert.throws(() => addTask({ task: "  ", at: at("2026-12-08T14:00:00") }, now, run), /empty/);

  // Due tasks: a one-off is removed, a repeating one moves on, missed repeats are skipped.
  const once = addTask({ task: "Remind the user to submit hours", at: at("2026-12-07T16:00:00") }, now, run);
  const daily = addTask({ task: "Morning summary", at: at("2026-12-08T08:00:00"), repeat: "daily" }, now, run);
  const weekdays = addTask({ task: "Standup nudge", at: at("2026-12-12T09:00:00"), repeat: "weekdays" }, now, run);
  assert.deepEqual([once.id, daily.id, weekdays.id], ["t1", "t2", "t3"]);
  assert.equal(new Date(weekdays.at).getDay(), 1, "a weekday task set for Saturday starts on Monday");
  assert.equal(takeDueTask(at("2026-12-07T15:59:00"), run), undefined);
  let due = takeDueTask(at("2026-12-07T16:00:10"), run)!;
  assert.equal(due.task.id, "t1");
  assert.equal(due.nextAt, undefined);
  assert.ok(!listTasks(run).some((t) => t.id === "t1"));
  // The bot was off for three days: the daily task fires once, then moves to tomorrow.
  due = takeDueTask(at("2026-12-11T12:00:00"), run)!;
  assert.equal(due.task.id, "t2");
  assert.equal(due.dueAt.getTime(), at("2026-12-08T08:00:00").getTime());
  assert.equal(due.nextAt!.getTime(), at("2026-12-12T08:00:00").getTime());
  assert.equal(takeDueTask(at("2026-12-11T12:00:00"), run), undefined, "a task fires once per due time");
  // Weekdays skip Saturday and Sunday.
  assert.equal(nextOccurrence(at("2026-12-18T09:00:00"), "weekdays", at("2026-12-18T09:00:30")).getTime(), at("2026-12-21T09:00:00").getTime());
  assert.equal(nextOccurrence(at("2026-12-18T09:00:00"), "weekly", at("2026-12-18T09:00:30")).getTime(), at("2026-12-25T09:00:00").getTime());
  cancelTask("t2", run);
  cancelTask("t3", run);

  // The tools.
  let r = await runTool("schedule_task", { task: "Tell the user a joke", in_minutes: 2 });
  assert.equal(r.isError, false, r.content);
  assert.match(r.content, /^Scheduled t4 for .*\(in 2 min\): Tell the user a joke$/);
  r = await runTool("schedule_task", { task: "x", at: "2020-01-01T09:00" });
  assert.equal(r.isError, true);
  assert.match(r.content, /in the past/);
  r = await runTool("schedule_task", { task: "x", at: "2030-01-01T09:00", in_minutes: 5 });
  assert.match(r.content, /exactly one/);
  r = await runTool("schedule_task", { task: "x", in_minutes: 5, repeat: "hourly" });
  assert.equal(r.isError, true, "only daily, weekdays and weekly repeats");
  r = await runTool("list_tasks", {});
  assert.match(r.content, /^t4 · .* · Tell the user a joke$/);
  r = await runTool("cancel_task", { id: "t99" });
  assert.match(r.content, /No scheduled task "t99"/);
  r = await runTool("cancel_task", { id: "t4" });
  assert.match(r.content, /Cancelled t4/);
  assert.equal((await runTool("list_tasks", {})).content, "No scheduled tasks.");
  // send_message only works during a wake.
  r = await runTool("send_message", { text: "hi" });
  assert.equal(r.isError, true);
  assert.match(r.content, /just reply/);

  // A scheduled task wakes the bot; it messages the user, and the wake is logged.
  const delivered: SentMessage[] = [];
  setSink((m) => delivered.push(m));
  const quiet: TurnObserver = { step() {}, thinking() {}, text() {}, endLine() {}, toolCall() {}, toolResult() {}, info() {}, error() {} };
  const stats = { steps: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, webSearches: 0, webFetches: 0 };
  const prompts: string[] = [];
  /** A fake model: optionally calls send_message, then ends with `note`. */
  const fakeTurn = (message: string | undefined, note: string): TurnRunner => async (history) => {
    prompts.push(String(history[0].content));
    if (message) {
      history.push({ role: "assistant", content: [{ type: "tool_use", id: "s1", name: "send_message", input: { text: message } }] });
      const out = await runTool("send_message", { text: message });
      history.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "s1", content: out.content }] });
    }
    history.push({ role: "assistant", content: [{ type: "text", text: note }] });
    return stats;
  };
  const jokeTask = addTask({ task: "Tell the user a joke", at: at("2026-12-07T15:02:00") }, now, run);
  const jokeDue = takeDueTask(at("2026-12-07T15:02:05"), run)!;
  const wakeAt = at("2026-12-07T15:02:05");
  let w = await runWake({ kind: "task", due: jokeDue }, fakeTurn("Why did the scarecrow win an award? He was outstanding in his field.", "Told a joke."), quiet, wakeAt);
  assert.equal(w.sent.length, 1);
  assert.equal(w.note, "Told a joke.");
  assert.deepEqual(delivered.map((m) => [m.source, m.text.slice(0, 7)]), [[`task ${jokeTask.id}`, "Why did"]]);
  assert.match(prompts[0], /^<wake reason="scheduled task" id="t5">/);
  assert.match(prompts[0], /Task: Tell the user a joke/);
  assert.match(prompts[0], /send_message is the only way to reach the user/);
  assert.doesNotMatch(prompts[0], /late/);
  const notes = fs.readFileSync(path.join(run.paths.daily, "2026-12-07.md"), "utf8");
  assert.match(notes, /you: \[task t5, not typed by the user\] Tell the user a joke\nbot: Why did the scarecrow[^\n]*\n\(tools: send_message\)/);
  // After the wake, send_message is off again.
  assert.equal((await runTool("send_message", { text: "hi" })).isError, true);

  // A task that fires late says so.
  const late = addTask({ task: "Late one", at: at("2026-12-07T15:10:00") }, now, run);
  assert.match(wakePrompt({ kind: "task", due: takeDueTask(at("2026-12-07T18:10:00"), run)! }, at("2026-12-07T18:10:00"), run), /firing 3 h late/);
  void late;

  // The chat learns what was sent with the user's next message, once.
  const { message: first, restore } = userMessage("haha, another one");
  assert.ok(Array.isArray(first.content));
  assert.match(JSON.stringify(first.content), /messages_you_sent_on_your_own[^"]*task t5\] Why did the scarecrow/);
  assert.deepEqual((first.content as { text: string }[])[1], { type: "text", text: "haha, another one" });
  assert.equal(userMessage("again").message.content, "again", "notes are attached once");
  restore(); // the turn failed: the notes come back for the retry
  assert.ok(Array.isArray(userMessage("retry").message.content));

  // A heartbeat with nothing to say sends nothing and leaves no trace in the notes.
  const notesBefore = fs.readFileSync(path.join(run.paths.daily, "2026-12-07.md"), "utf8");
  w = await runWake({ kind: "heartbeat", checks: heartbeatChecks(run) }, fakeTurn(undefined, "NO_REPLY"), quiet, at("2026-12-07T15:30:00"));
  assert.deepEqual([w.sent.length, w.note], [0, "NO_REPLY"]);
  assert.equal(fs.readFileSync(path.join(run.paths.daily, "2026-12-07.md"), "utf8"), notesBefore);
  const hb = prompts.at(-1)!;
  assert.match(hb, /^<wake reason="heartbeat">/);
  assert.match(hb, /- check the calendar\n- check email/);
  assert.match(hb, /<already_sent hours="12">\n\[\d{1,2}:\d{2} [AP]M, task t5\] Why did the scarecrow/);
  assert.match(hb, /reply with just NO_REPLY/);
  assert.equal(delivered.length, 1);

  // The scheduler: one wake per tick, tasks first, heartbeat when it's time, never while busy.
  const woken: string[] = [];
  let isBusy = false;
  const sched = startProactivity({
    heartbeatMs: 60_000,
    quietHours: undefined,
    isBusy: () => isBusy,
    wake: async (wk) => void woken.push(wk.kind === "task" ? wk.due.task.id : "heartbeat"),
    run,
    manual: true,
  });
  const soon = new Date(Date.now() + 1000);
  const t = addTask({ task: "ping", at: soon }, new Date(), run);
  assert.equal(await sched.tick(new Date(Date.now() + 2000)), "task");
  assert.equal(await sched.tick(new Date(Date.now() + 3000)), "idle", "not time for a heartbeat yet");
  isBusy = true;
  assert.equal(await sched.tick(new Date(Date.now() + 61_000)), "busy");
  isBusy = false;
  assert.equal(await sched.tick(new Date(Date.now() + 61_000)), "heartbeat");
  fs.writeFileSync(run.paths.heartbeat, "# Heartbeat\n\nNothing yet.\n");
  assert.equal(await sched.tick(new Date(Date.now() + 200_000)), "skipped", "no checks: no model call");
  assert.deepEqual(woken, [t.id, "heartbeat"]);
  assert.match(proactivitySummary(60_000, run), /heartbeat every 1m .*HEARTBEAT\.md has no checks/);
  assert.match(proactivitySummary(undefined, run), /^heartbeat off · 0 scheduled task\(s\)$/);

  // Quiet hours wrap past midnight.
  const q: [string, string] = ["22:00", "08:00"];
  assert.deepEqual(["21:59", "22:00", "03:00", "07:59", "08:00"].map((c) => inQuietHours(at(`2026-12-07T${c}:00`), q)), [false, true, true, true, false]);
  assert.equal(inQuietHours(at("2026-12-07T13:00:00"), ["12:00", "14:00"]), true);

  // Phase 4 has none of it.
  setRun(createRun(4, { stateDir: path.join(tmp, "proactive-run") }));
  r = await runTool("schedule_task", { task: "x", in_minutes: 5 });
  assert.match(r.content, /Unknown tool: schedule_task/);
  resetOutbox();
  console.log("proactivity checks passed.");
}

/** Phase 3 memory tools, in their own temp state folder. */
async function memoryChecks() {
  const dir = path.join(tmp, "memory-run");
  const run = setRun(createRun(3, { stateDir: dir }));
  initMemory(run);
  const mem = (name: string) => fs.readFileSync(path.join(run.paths.memory, name), "utf8");
  for (const name of ["SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"]) assert.ok(mem(name).length > 0, `${name} copied from the template`);

  // initMemory never overwrites what's there.
  fs.appendFileSync(path.join(run.paths.memory, "SOUL.md"), "\n- custom line\n");
  initMemory(run);
  assert.match(mem("SOUL.md"), /custom line/);

  // remember appends one bullet per fact and skips exact duplicates.
  let r = await runTool("remember", { fact: "The user's sister Ana\nlives in Chicago" });
  assert.equal(r.isError, false, r.content);
  r = await runTool("remember", { fact: "the user's sister ana lives in chicago" });
  assert.match(r.content, /Already in MEMORY\.md/);
  assert.equal((mem("MEMORY.md").match(/Ana lives in Chicago/g) ?? []).length, 1);
  assert.ok(mem("MEMORY.md").includes(`- The user's sister Ana lives in Chicago (saved ${localDate()})`));
  // Parallel calls don't lose each other's writes.
  await Promise.all(["a", "b", "c"].map((x) => runTool("remember", { fact: `fact ${x}` })));
  for (const x of ["a", "b", "c"]) assert.match(mem("MEMORY.md"), new RegExp(`- fact ${x} `));

  // update_user_profile adds, then replaces one line.
  r = await runTool("update_user_profile", { fact: "Coffee order: oat milk flat white" });
  assert.equal(r.isError, false, r.content);
  r = await runTool("update_user_profile", { fact: "Coffee order: cortado", replaces: "coffee order" });
  assert.equal(r.isError, false, r.content);
  assert.match(mem("USER.md"), /- Coffee order: cortado/);
  assert.doesNotMatch(mem("USER.md"), /flat white/);
  r = await runTool("update_user_profile", { fact: "x", replaces: "not there at all" });
  assert.equal(r.isError, true);
  assert.match(r.content, /Nothing changed/);

  // The snapshot holds all four files, and changes show up after a reload.
  const snap = loadMemory();
  for (const name of ["SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"]) assert.match(snap, new RegExp(`<file name="${name}">`));
  assert.match(snap, /cortado/);

  // Daily notes: each exchange is logged, and memory_search finds it.
  r = await runTool("memory_search", { query: "dentist" });
  assert.match(r.content, /No daily notes yet/);
  await appendDaily("my dentist appointment is on Tuesday at 3", [
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "remember", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    { role: "assistant", content: [{ type: "text", text: "Got it, Tuesday at 3." }] },
  ]);
  await appendDaily("what's the weather", [{ role: "assistant", content: [{ type: "text", text: "Sunny." }] }]);
  const today = fs.readFileSync(path.join(run.paths.daily, `${localDate()}.md`), "utf8");
  assert.match(today, /you: my dentist appointment[\s\S]*bot: Got it, Tuesday at 3\.\n\(tools: remember\)/);
  r = await runTool("memory_search", { query: "dentist Tuesday" });
  assert.equal(r.isError, false, r.content);
  assert.match(r.content, /\(2\/2 words\)/);
  assert.match(r.content, /dentist appointment/);
  assert.doesNotMatch(r.content, /weather/);
  r = await runTool("memory_search", { query: "zebra" });
  assert.match(r.content, /Nothing in the daily notes/);

  // The memory folder is outside the workspace: the file tools can't reach it.
  r = await runTool("read_file", { path: "../memory/MEMORY.md" });
  assert.equal(r.isError, true);

  // Phase 2 doesn't have the memory tools.
  setRun(createRun(2, { stateDir: dir }));
  r = await runTool("remember", { fact: "x" });
  assert.match(r.content, /Unknown tool: remember/);
  console.log("memory tool checks passed.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    stopSandbox();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
