/** Git CLI wrapper — shells out to git */

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { RepoDatasetError, ErrorCodes } from "../errors.js";
import type { CommitInfo } from "../types.js";

const exec = promisify(execFile);

const SAFE_URL_SCHEME_RE = /^(?:https?|ssh|git|file):\/\//i;

export async function getHeadSha(path: string): Promise<string | null> {
  try {
    const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: path });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function isGitRepo(path: string): Promise<boolean> {
  try {
    await exec("git", ["rev-parse", "--git-dir"], { cwd: path });
    return true;
  } catch {
    return false;
  }
}

export async function gitLog(
  repoPath: string,
  count: number
): Promise<CommitInfo[]> {
  // Prefix each commit record with NUL so --name-only filenames stay attached to their commit
  const format = `%x00%H%n%s%n%an%n%aI`;

  try {
    const { stdout } = await exec(
      "git",
      ["log", `--max-count=${count}`, `--pretty=format:${format}`, "--name-only"],
      { cwd: repoPath, maxBuffer: 50 * 1024 * 1024 }
    );

    const commits: CommitInfo[] = [];
    const blocks = stdout.split("\0").filter((b) => b.trim());

    for (const block of blocks) {
      const lines = block.trim().split(/\r?\n/);
      if (lines.length < 4) continue;

      const sha = lines[0].trim();
      const message = lines[1];
      const author = lines[2];
      const date = lines[3];
      // After the 4 format fields, --name-only appends a blank line then filenames.
      const files = lines.slice(4).map((f) => f.trim()).filter(Boolean);

      commits.push({ sha, message, author, date, files, diff: "" });
    }

    return commits;
  } catch {
    // No commits yet or git error — return empty
    return [];
  }
}

export async function gitDiff(
  repoPath: string,
  sha: string,
  files?: string[]
): Promise<string> {
  if (!sha || sha.startsWith("-")) return "";

  try {
    const args = ["show", "--patch", "--no-color", sha];
    if (files && files.length > 0) {
      args.push("--", ...files);
    }
    const { stdout } = await exec("git", args, {
      cwd: repoPath,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return "";
  }
}

async function isAllowedCloneUrl(url: string): Promise<boolean> {
  if (!url || url.startsWith("-") || /[\x00-\x1F]/.test(url)) {
    return false;
  }
  if (SAFE_URL_SCHEME_RE.test(url)) {
    return true;
  }
  // Reject unknown/unsafe schemes (e.g. ext::, fd::, ftp://) while permitting existing local paths
  const isWindowsDrivePath = /^[A-Za-z]:[/\\]/.test(url);
  if (!isWindowsDrivePath && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) {
    return false;
  }
  try {
    await stat(url);
    return true;
  } catch {
    return false;
  }
}

export async function gitClone(
  url: string,
  targetDir: string
): Promise<void> {
  if (!targetDir || targetDir.startsWith("-") || /[\x00-\x1F]/.test(targetDir)) {
    throw new RepoDatasetError(
      ErrorCodes.CLONE_FAILED,
      `Invalid clone target directory: ${targetDir}`,
      "Target directory must be a non-empty path that does not start with '-'"
    );
  }

  if (!(await isAllowedCloneUrl(url))) {
    throw new RepoDatasetError(
      ErrorCodes.CLONE_FAILED,
      `Refusing to clone unsafe or disallowed URL: ${url}`,
      "Use https://, http://, ssh://, git://, file://, or an existing local repository path"
    );
  }

  try {
    await exec("git", ["clone", "--depth=100", "--", url, targetDir], {
      maxBuffer: 50 * 1024 * 1024,
    });
  } catch {
    throw new RepoDatasetError(
      ErrorCodes.CLONE_FAILED,
      `Failed to clone ${url}`,
      "Check that the URL is accessible and git is installed"
    );
  }
}
