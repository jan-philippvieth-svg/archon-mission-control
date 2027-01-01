// A repository with a linked worktree laid out as Archon does (`<root>/<repo>` and
// `<root>/worktrees/<branch>`), with uncommitted and untracked work in the worktree.
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync([
    "git",
    "-C",
    cwd,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    ...args,
  ]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

export function linkedWorktree(root: string, branch = "archon/task-1") {
  const repo = join(root, "demo-api");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
  git(repo, "add", "a.txt", ".gitignore");
  git(repo, "commit", "-q", "-m", "init");
  const worktree = join(root, "worktrees", branch);
  git(repo, "worktree", "add", "-q", "-b", branch, worktree);
  writeFileSync(join(worktree, "a.txt"), "two\n");
  mkdirSync(join(worktree, "notes"));
  writeFileSync(join(worktree, "notes", "new.txt"), "untracked\n");
  writeFileSync(join(worktree, "ignored.log"), "ignored\n");
  return { repo, worktree };
}

/** Every entry below `dir`, with its type, mode, size, modification time and content hash. */
export function treeState(dir: string): Record<string, string> {
  const state: Record<string, string> = {};
  const walk = (path: string) => {
    const st = lstatSync(path);
    const key = relative(dir, path) || ".";
    if (st.isSymbolicLink()) state[key] = `link ${readlinkSync(path)}`;
    else if (st.isDirectory()) {
      state[key] = `dir ${st.mode}`;
      for (const name of readdirSync(path)) walk(join(path, name));
    } else
      state[key] =
        `file ${st.mode} ${st.size} ${st.mtimeMs} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
  };
  walk(dir);
  return state;
}
