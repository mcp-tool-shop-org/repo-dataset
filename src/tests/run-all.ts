/** Cross-platform recursive test runner for Node 20/22/24+ (Windows & POSIX) */

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));

function collectTestFiles(dir: string, out: string[] = []): string[] {
  const entries = readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (entry.name === "fixtures") continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".test.js")) {
      out.push(fullPath);
    }
  }
  return out;
}

const extraArgs = process.argv.slice(2);
const testFiles = collectTestFiles(__dirname);

if (testFiles.length === 0) {
  console.error("No compiled *.test.js files found under", __dirname);
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ["--enable-source-maps", "--test", ...extraArgs, ...testFiles],
  { stdio: "inherit" }
);

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? (result.signal ? 1 : 0));
