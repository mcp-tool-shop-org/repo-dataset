/** Repo structure scanner — walks file tree, classifies files */

import { readdir, realpath, stat } from "node:fs/promises";
import { join, extname, basename, relative, resolve, isAbsolute } from "node:path";
import { detectLanguage, isSourceFile, isDocFile } from "./languages.js";
import { shouldInclude, isVendored } from "./filters.js";
import type { RepoInfo, FileEntry, LanguageStats } from "../types.js";

/** VCS internals and OS junk — always skipped regardless of config */
const ALWAYS_SKIP = new Set([".git", ".hg", ".svn", ".DS_Store"]);

function isWithinRoot(canonicalRoot: string, targetRealPath: string): boolean {
  const rel = relative(canonicalRoot, targetRealPath);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return false;
  return true;
}

export async function scanRepo(
  repoPath: string,
  include: string[],
  exclude: string[]
): Promise<RepoInfo> {
  const sourceFiles: FileEntry[] = [];
  const docFiles: FileEntry[] = [];
  const testFiles: FileEntry[] = [];
  const langCounts: Record<string, number> = {};
  let skippedOversized = 0;

  const canonicalRoot = await realpath(repoPath).catch(() => resolve(repoPath));
  const visitedDirs = new Set<string>([canonicalRoot]);

  await walkDir(repoPath, canonicalRoot, repoPath, include, exclude, visitedDirs, (entry) => {
    if (entry.size < 0) {
      // Sentinel: file was skipped for exceeding size limit
      skippedOversized++;
      return;
    }

    const ext = extname(entry.relativePath).toLowerCase();
    const lang = detectLanguage(ext);
    langCounts[lang] = (langCounts[lang] || 0) + 1;

    if (isTestFile(entry.relativePath)) {
      testFiles.push(entry);
    } else if (isDocFile(ext)) {
      docFiles.push(entry);
    } else if (isSourceFile(ext)) {
      sourceFiles.push(entry);
    }
  });

  const totalFiles = sourceFiles.length + docFiles.length + testFiles.length;
  const languages: LanguageStats[] = Object.entries(langCounts)
    .filter(([lang]) => lang !== "unknown")
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([language, fileCount]) => ({
      language,
      fileCount,
      percentage: totalFiles > 0 ? Math.round((fileCount / totalFiles) * 100) : 0,
    }));

  return {
    path: repoPath,
    name: basename(repoPath),
    languages,
    fileCount: totalFiles,
    sourceFiles,
    docFiles,
    testFiles,
    skippedOversized,
  };
}

async function walkDir(
  rootPath: string,
  canonicalRoot: string,
  dirPath: string,
  include: string[],
  exclude: string[],
  visitedDirs: Set<string>,
  onFile: (entry: FileEntry) => void
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  // Sort deterministically by code-point order so output is OS/filesystem independent
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name);
    const relativePath = relative(rootPath, fullPath).replace(/\\/g, "/");

    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    let targetPath = fullPath;

    if (entry.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = await realpath(fullPath);
      } catch {
        continue; // Broken symlink
      }
      if (!isWithinRoot(canonicalRoot, realTarget)) {
        continue; // Symlink escapes repository root
      }
      let targetStat;
      try {
        targetStat = await stat(realTarget);
      } catch {
        continue;
      }
      targetPath = realTarget;
      isDir = targetStat.isDirectory();
      isFile = targetStat.isFile();
    }

    if (isDir) {
      if (ALWAYS_SKIP.has(entry.name) || entry.name === "node_modules") continue;
      if (isVendored(relativePath + "/")) continue;
      if (exclude.length > 0 && !shouldInclude(relativePath, [], exclude)) continue;

      let realDir: string;
      try {
        realDir = await realpath(targetPath);
      } catch {
        continue;
      }
      if (!isWithinRoot(canonicalRoot, realDir) || visitedDirs.has(realDir)) {
        continue;
      }
      visitedDirs.add(realDir);

      await walkDir(rootPath, canonicalRoot, fullPath, include, exclude, visitedDirs, onFile);
    } else if (isFile) {
      if (!shouldInclude(relativePath, include, exclude)) continue;

      let fileSize = 0;
      try {
        const st = await stat(targetPath);
        fileSize = st.size;
      } catch {
        continue;
      }

      // Skip very large files (>1MB likely not useful training data)
      if (fileSize > 1024 * 1024) {
        onFile({ path: fullPath, relativePath, language: "unknown", size: -1 });
        continue;
      }

      const ext = extname(entry.name).toLowerCase();
      const language = detectLanguage(ext);

      onFile({
        path: fullPath,
        relativePath,
        language,
        size: fileSize,
      });
    }
  }
}

function isTestFile(relativePath: string): boolean {
  const name = basename(relativePath).toLowerCase();
  const dir = relativePath.toLowerCase();
  return (
    name.includes(".test.") ||
    name.includes(".spec.") ||
    name.includes("_test.") ||
    name.startsWith("test_") ||
    dir.includes("/tests/") ||
    dir.includes("/test/") ||
    dir.includes("/__tests__/")
  );
}
