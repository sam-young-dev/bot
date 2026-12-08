import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getRun } from "../phases.js";
import { defineTool } from "./types.js";

const MAX_READ_BYTES = 100_000;
const MAX_LIST_ENTRIES = 200;
/** Phase 7: how much of a file the user sees when approving a write. */
const PREVIEW_MAX = 3_000;

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}

/**
 * Turns a path from the model into an absolute path inside the workspace,
 * or throws. The model's output is untrusted: "../", absolute paths and other
 * drives must all be rejected.
 *
 * Symlinks are resolved too. From Phase 2 the bash tool can write into the
 * workspace from inside the container, so a link like `x -> ../../../.env`
 * must not let read_file reach files on the host.
 */
export async function resolveInWorkspace(p: string): Promise<string> {
  const workspace = getRun().paths.workspace;
  const target = path.resolve(workspace, p);
  const outside = new Error(`"${p}" is outside the workspace folder. Use a path relative to the workspace.`);
  if (!isInside(workspace, target)) throw outside;

  // Find the deepest part of the path that exists and check where it really points.
  const realRoot = await fs.realpath(workspace);
  let existing = target;
  while (true) {
    try {
      const real = await fs.realpath(existing);
      if (!isInside(realRoot, real)) throw outside;
      break;
    } catch (err) {
      if (err === outside) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || existing === workspace) throw err;
      existing = path.dirname(existing);
    }
  }
  return target;
}

export const listFiles = defineTool({
  name: "list_files",
  tier: "auto",
  description: "List files and folders in the workspace (recursively). Paths are relative to the workspace root.",
  input: z.object({
    folder: z.string().optional().describe('Folder inside the workspace to list. Defaults to the root ("").'),
  }),
  run: async ({ folder }) => {
    const base = await resolveInWorkspace(folder ?? "");
    const entries = await fs.readdir(base, { recursive: true, withFileTypes: true });
    const lines = entries
      .filter((e) => e.name !== ".gitkeep")
      .map((e) => {
        const rel = path.relative(getRun().paths.workspace, path.join(e.parentPath, e.name)).split(path.sep).join("/");
        return e.isDirectory() ? `${rel}/` : rel;
      })
      .sort();
    if (lines.length === 0) return "(the folder is empty)";
    const shown = lines.slice(0, MAX_LIST_ENTRIES).join("\n");
    return lines.length > MAX_LIST_ENTRIES ? `${shown}\n... and ${lines.length - MAX_LIST_ENTRIES} more` : shown;
  },
});

export const readFile = defineTool({
  name: "read_file",
  tier: "auto",
  description: "Read a text file from the workspace.",
  input: z.object({
    path: z.string().describe("File path relative to the workspace root, e.g. notes/todo.md"),
  }),
  run: async ({ path: p }) => {
    const target = await resolveInWorkspace(p);
    const stat = await fs.stat(target);
    if (stat.size > MAX_READ_BYTES) {
      throw new Error(`File is ${stat.size} bytes; the limit is ${MAX_READ_BYTES}.`);
    }
    return await fs.readFile(target, "utf8");
  },
});

export const writeFile = defineTool({
  name: "write_file",
  description:
    "Create or overwrite a text file in the workspace. Parent folders are created as needed. " +
    "To change an existing file, read it first and write back the full new contents.",
  input: z.object({
    path: z.string().describe("File path relative to the workspace root, e.g. notes/todo.md"),
    contents: z.string().describe("The complete file contents"),
  }),
  tier: "ask",
  preview: ({ path: p, contents }) => {
    const shown = contents.length > PREVIEW_MAX ? `${contents.slice(0, PREVIEW_MAX)}
… (${contents.length - PREVIEW_MAX} more characters)` : contents;
    return `Write ${Buffer.byteLength(contents)} bytes to workspace/${p}
${"─".repeat(20)}
${shown}`;
  },
  run: async ({ path: p, contents }) => {
    const target = await resolveInWorkspace(p);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, "utf8");
    return `Wrote ${Buffer.byteLength(contents)} bytes to ${p}`;
  },
});

/**
 * Phase 7: deleting a file. It's here to show the `blocked` tier at work: the
 * permission gate refuses every call before this code runs. The code itself is
 * real (and limited to the workspace), so moving it to `ask` in a later phase
 * would make it work.
 */
export const deleteFile = defineTool({
  name: "delete_file",
  feature: "permissions",
  tier: "blocked",
  description: "Delete a file in the workspace.",
  input: z.object({
    path: z.string().describe("File path relative to the workspace root"),
  }),
  run: async ({ path: p }) => {
    const target = await resolveInWorkspace(p);
    await fs.unlink(target);
    return `Deleted ${p}`;
  },
});
