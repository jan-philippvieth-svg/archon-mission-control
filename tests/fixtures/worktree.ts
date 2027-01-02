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

/**
 * Gives the repository of `linkedWorktree` a remote that has `main`, then commits in the worktree
 * without pushing and leaves uncommitted and untracked work on top, as an orphaned run leaves it.
 */
export function unpushedWork(root: string, repo: string, worktree: string) {
  const origin = join(root, "origin.git");
  git(root, "clone", "-q", "--bare", "--single-branch", "-b", "main", repo, origin);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "fetch", "-q", "origin");
  writeFileSync(join(worktree, "committed.txt"), "fix for R1\n");
  git(worktree, "add", "a.txt", "committed.txt");
  git(worktree, "commit", "-q", "-m", "unpushed fix");
  writeFileSync(join(worktree, "a.txt"), "three\n");
  writeFileSync(join(worktree, "notes", "new.txt"), "untracked R2\n");
  return { origin };
}

/** Rebuilds a worktree's content from a fresh clone of `origin` and a recovery backup directory. */
export function restoreFromBackup(origin: string, backup: string, target: string): void {
  git(join(target, ".."), "clone", "-q", origin, target);
  git(target, "fetch", "-q", join(backup, "unpushed.bundle"), "HEAD:refs/heads/recovered");
  git(target, "checkout", "-q", "recovered");
  git(target, "apply", "--binary", join(backup, "uncommitted.patch"));
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const from = join(dir, name);
      const to = join(target, relative(join(backup, "untracked"), from));
      if (lstatSync(from).isDirectory()) {
        mkdirSync(to, { recursive: true });
        walk(from);
      } else writeFileSync(to, readFileSync(from));
    }
  };
  walk(join(backup, "untracked"));
}

/** Every file below `dir` except git's own data and ignored files, with its content. */
export function workContent(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const r = Bun.spawnSync([
    "git",
    "-C",
    dir,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  for (const path of r.stdout.toString().split("\0").filter(Boolean))
    files[path] = readFileSync(join(dir, path), "utf8");
  return files;
}

/**
 * A worktree mount over the mock Archon's working paths (`/srv/archon/…`) and a data directory,
 * both below `root`. `checkout` gives a run a committed git checkout at its mounted working path,
 * so Mission Control can back it up before resuming or adopting it.
 */
export function mockArchonCheckouts(root: string) {
  const mount = join(root, "archon");
  return {
    config: {
      dataDir: join(root, "data"),
      archon: { worktreesMount: mount, worktreesPrefix: "/srv/archon" },
    },
    checkout(workingPath: string | null | undefined) {
      if (!workingPath) throw new Error("the run has no working path");
      const dir = join(mount, relative("/srv/archon", workingPath));
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      writeFileSync(join(dir, "a.txt"), "one\n");
      git(dir, "add", "a.txt");
      git(dir, "commit", "-q", "-m", "init");
    },
  };
}
