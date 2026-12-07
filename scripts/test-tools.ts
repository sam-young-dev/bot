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
import { apiTools, runTool } from "../src/tools/registry.js";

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
  console.log("All tool checks passed.");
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
