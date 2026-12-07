import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { WORKSPACE } from "../config.js";
import { defineTool } from "./types.js";

const MAX_READ_BYTES = 100_000;
const MAX_LIST_ENTRIES = 200;

/**
 * Turns a path from the model into an absolute path inside the workspace,
 * or throws. The model's output is untrusted: "../", absolute paths and other
 * drives must all be rejected. (This check is lexical; it doesn't follow
 * symlinks, so don't create symlinks inside workspace/.)
 */
export function resolveInWorkspace(p: string): string {
  const target = path.resolve(WORKSPACE, p);
  const rel = path.relative(WORKSPACE, target);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`"${p}" is outside the workspace folder. Use a path relative to the workspace.`);
  }
  return target;
}

export const listFiles = defineTool({
  name: "list_files",
  description: "List files and folders in the workspace (recursively). Paths are relative to the workspace root.",
  input: z.object({
    folder: z.string().optional().describe('Folder inside the workspace to list. Defaults to the root ("").'),
  }),
  run: async ({ folder }) => {
    const base = resolveInWorkspace(folder ?? "");
    const entries = await fs.readdir(base, { recursive: true, withFileTypes: true });
    const lines = entries
      .filter((e) => e.name !== ".gitkeep")
      .map((e) => {
        const rel = path.relative(WORKSPACE, path.join(e.parentPath, e.name)).split(path.sep).join("/");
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
  description: "Read a text file from the workspace.",
  input: z.object({
    path: z.string().describe("File path relative to the workspace root, e.g. notes/todo.md"),
  }),
  run: async ({ path: p }) => {
    const target = resolveInWorkspace(p);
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
  run: async ({ path: p, contents }) => {
    const target = resolveInWorkspace(p);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, "utf8");
    return `Wrote ${Buffer.byteLength(contents)} bytes to ${p}`;
  },
});
