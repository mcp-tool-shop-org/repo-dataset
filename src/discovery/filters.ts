/** Binary, vendor, and generated file filters */

import { basename, extname } from "node:path";

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".svg", ".webp",
  ".mp3", ".mp4", ".wav", ".ogg", ".webm", ".flac",
  ".zip", ".tar", ".gz", ".bz2", ".7z", ".rar",
  ".woff", ".woff2", ".ttf", ".eot", ".otf",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx",
  ".exe", ".dll", ".so", ".dylib", ".o", ".obj",
  ".wasm", ".pyc", ".class",
  ".db", ".sqlite", ".sqlite3",
]);

const VENDOR_PATTERNS = [
  "node_modules/",
  "vendor/",
  ".venv/",
  "venv/",
  "__pycache__/",
  ".git/",
  ".hg/",
  ".svn/",
  "bower_components/",
  "target/debug/",
  "target/release/",
  ".gradle/",
  "build/",
  "dist/",
  ".next/",
  ".nuxt/",
  ".output/",
  "coverage/",
  ".nyc_output/",
];

const GENERATED_PATTERNS = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "composer.lock",
  ".min.js",
  ".min.css",
  ".bundle.js",
  ".chunk.js",
  ".generated.",
  "auto-generated",
];

const LOCK_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "go.sum",
]);

export function isBinary(relativePath: string): boolean {
  const ext = extname(relativePath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

export function isVendored(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  return VENDOR_PATTERNS.some((p) => normalized.includes(p));
}

export function isGenerated(relativePath: string): boolean {
  const name = basename(relativePath);
  if (LOCK_FILES.has(name)) return true;
  const normalized = relativePath.replace(/\\/g, "/").toLowerCase();
  return GENERATED_PATTERNS.some((p) => normalized.includes(p));
}

export function shouldInclude(
  relativePath: string,
  include: string[],
  exclude: string[]
): boolean {
  if (!relativePath || relativePath.includes("\0")) return false;
  if (isBinary(relativePath)) return false;
  if (isVendored(relativePath)) return false;
  if (isGenerated(relativePath)) return false;

  const normalized = relativePath.replace(/\\/g, "/");

  if (exclude.length > 0) {
    for (const pattern of exclude) {
      if (matchGlob(normalized, pattern)) return false;
    }
  }

  if (include.length > 0) {
    return include.some((pattern) => matchGlob(normalized, pattern));
  }

  return true;
}

type GlobToken =
  | { kind: "globstar" }
  | { kind: "star" }
  | { kind: "char"; ch: string };

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "*") {
      let count = 1;
      while (i + 1 < pattern.length && pattern[i + 1] === "*") {
        count++;
        i++;
      }
      const kind = count >= 2 ? "globstar" : "star";
      const prev = tokens[tokens.length - 1];
      if (!prev || (prev.kind !== "globstar" && prev.kind !== kind)) {
        tokens.push({ kind });
      }
    } else {
      tokens.push({ kind: "char", ch: pattern[i] });
    }
  }
  return tokens;
}

/** Linear-time O(N*M) glob matching — supports * and ** with zero ReDoS risk */
function matchGlob(path: string, pattern: string): boolean {
  if (!pattern || pattern.includes("\0")) return false;
  const tokens = tokenizeGlob(pattern);
  const n = path.length;

  // Match either full path (^...$) or any slash-delimited sub-path ((^|/)...($|/))
  let reachable = new Uint8Array(n + 1);
  reachable[0] = 1;
  for (let i = 1; i <= n; i++) {
    if (path[i - 1] === "/") reachable[i] = 1;
  }

  for (const tok of tokens) {
    const next = new Uint8Array(n + 1);
    if (tok.kind === "char") {
      for (let i = 0; i < n; i++) {
        if (reachable[i] && path[i] === tok.ch) next[i + 1] = 1;
      }
    } else if (tok.kind === "star") {
      for (let i = 0; i <= n; i++) {
        if (reachable[i]) next[i] = 1;
        if (i > 0 && next[i - 1] && path[i - 1] !== "/") next[i] = 1;
      }
    } else {
      let seen = 0;
      for (let i = 0; i <= n; i++) {
        if (reachable[i]) seen = 1;
        if (seen) next[i] = 1;
      }
    }
    reachable = next;
  }

  if (reachable[n]) return true;
  for (let i = 0; i < n; i++) {
    if (reachable[i] && path[i] === "/") return true;
  }
  return false;
}
