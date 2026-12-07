/**
 * Offline checks for the tools: no API calls, no cost.
 * Run with: npm run test:tools
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { WORKSPACE } from "../src/config.js";
import { apiTools, runTool } from "../src/tools/registry.js";

const scratch = "_selftest";

async function main() {
  // Tool definitions are generated and look like JSON Schema objects.
  const defs = apiTools();
  assert.deepEqual(defs.map((d) => d.name).sort(), ["get_time", "list_files", "read_file", "write_file"]);
  for (const d of defs) {
    assert.equal(d.input_schema.type, "object");
    assert.ok(!("$schema" in d.input_schema));
  }

  // Write, list, read round trip.
  let r = await runTool("write_file", { path: `${scratch}/a.txt`, contents: "hello" });
  assert.equal(r.isError, false, r.content);
  r = await runTool("list_files", { folder: scratch });
  assert.equal(r.content, `${scratch}/a.txt`);
  r = await runTool("read_file", { path: `${scratch}/a.txt` });
  assert.equal(r.content, "hello");

  // Escaping the workspace is refused.
  for (const bad of ["../package.json", "C:/Windows/win.ini", "/etc/passwd", `${scratch}/../../x.txt`]) {
    r = await runTool("read_file", { path: bad });
    assert.equal(r.isError, true, `should refuse ${bad}`);
    assert.match(r.content, /outside the workspace|ENOENT/);
  }
  r = await runTool("write_file", { path: "../escape.txt", contents: "nope" });
  assert.equal(r.isError, true);

  // Bad input and unknown tools come back as errors, not exceptions.
  r = await runTool("read_file", { nope: 1 });
  assert.equal(r.isError, true);
  r = await runTool("does_not_exist", {});
  assert.equal(r.isError, true);

  r = await runTool("get_time", {});
  assert.equal(r.isError, false);

  await fs.rm(path.join(WORKSPACE, scratch), { recursive: true, force: true });
  console.log("All tool checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
