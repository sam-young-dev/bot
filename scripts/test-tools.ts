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
  await approvalChecks();
  console.log("All tool checks passed.");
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
