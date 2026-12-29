import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  validateContamination,
  secretScan,
  piiScan,
  benchmarkSignatures,
  extractRecordText,
  redactSensitiveText,
} from "../../validate/contamination.js";
import { runValidation } from "../../validate/report.js";
import type { ParsedPair } from "../../validate/distribution.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, "..", "..", "cli.js");

function runCli(args: string[]): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf-8",
      timeout: 30000,
    });
    return { stdout, stderr: "", exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { stdout: e.stdout || "", stderr: e.stderr || "", exitCode: e.status ?? 1 };
  }
}

// Construct synthetic test tokens dynamically (no literal credential strings in source)
const SYNTH_AWS = "AKIA" + "0123456789ABCDEF";
const SYNTH_GHP = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const SYNTH_GHO = "gho_" + "z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3I2";
const SYNTH_GHS = "ghs_" + "m1N2o3P4q5R6s7T8u9V0w1X2y3Z4a5B6c7D8";
const SYNTH_GHPAT = "github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnop";
const SYNTH_NPM = "npm_" + "1234567890abcdefghijklmnopqrstuvwxyz";
const SYNTH_SK = "sk-" + "ant-api03-1234567890abcdefghijKLMNOP";
const SYNTH_GOOGLE = "AIza" + "SyB1234567890abcdefghijklmnopqrstuv";
const SYNTH_SLACK = "xoxb-" + "123456789012-1234567890123-abcdefGHIJ";
const SYNTH_PRIVKEY = "-----BEGIN " + "OPENSSH PRIVATE KEY-----";
const SYNTH_GENERIC_VAL = "super_secret_token_value_987654";
const SYNTH_URL_CREDS = "admin:s3cr3tP4ssword";
const SYNTH_EMAIL = "alice.dev@example.org";
const SYNTH_IP = "192.168.42.7";

function makePair(overrides: Partial<ParsedPair>): ParsedPair {
  return {
    tokens: 30,
    source: "code",
    signalType: "explanation",
    text: "clean output content",
    instruction: "clean instruction",
    ...overrides,
  };
}

describe("contamination scanner", () => {
  it("detects all supported secret patterns", () => {
    const cases: Array<[string, string]> = [
      [`const key = "${SYNTH_AWS}";`, "AWS Access Key"],
      [`const tok = "${SYNTH_GHP}";`, "GitHub Token (ghp)"],
      [`const tok = "${SYNTH_GHO}";`, "GitHub Token (gho)"],
      [`const tok = "${SYNTH_GHS}";`, "GitHub Token (ghs)"],
      [`const tok = "${SYNTH_GHPAT}";`, "GitHub Token (fine-grained)"],
      [`//registry.npmjs.org/:_authToken=${SYNTH_NPM}`, "npm Token"],
      [`export OPENAI_KEY=${SYNTH_SK}`, "OpenAI/Anthropic API Key"],
      [`const g = "${SYNTH_GOOGLE}";`, "Google API Key"],
      [`const s = "${SYNTH_SLACK}";`, "Slack Token"],
      [SYNTH_PRIVKEY + "\nAAAAB3Nza...", "Private Key Header"],
      [`API_KEY = "${SYNTH_GENERIC_VAL}"`, "Generic Secret Assignment"],
      [`"password": "${SYNTH_GENERIC_VAL}"`, "Generic Secret Assignment"],
      [`db_secret: '${SYNTH_GENERIC_VAL}'`, "Generic Secret Assignment"],
      [`https://${SYNTH_URL_CREDS}@db.internal.example/app`, "URL Embedded Credentials"],
    ];

    for (const [sample, expectedName] of cases) {
      const hits = secretScan(sample);
      assert.ok(
        hits.some((h) => h.name === expectedName),
        `Expected ${expectedName} to match sample, got: ${JSON.stringify(hits)}`
      );
    }
  });

  it("does not falsely flag function calls or short placeholders as generic secrets", () => {
    assert.equal(secretScan("const password = validateUserPassword(input);").length, 0);
    assert.equal(secretScan("const api_key = 'short';").length, 0);
    assert.equal(secretScan("https://example.com/public/repo").length, 0);
  });

  it("detects PII (email and IPv4) without misclassifying URL creds as email", () => {
    const pii = piiScan(`Contact ${SYNTH_EMAIL} from host ${SYNTH_IP}`);
    assert.ok(pii.some((h) => h.name === "Email Address"));
    assert.ok(pii.some((h) => h.name === "IPv4 Address"));

    // URL embedded credentials should be reported as secret, not email PII
    const urlOnly = piiScan(`postgres://${SYNTH_URL_CREDS}@db.example.com:5432/main`);
    assert.equal(urlOnly.length, 0);
  });

  it("detects HumanEval benchmark signatures", () => {
    const hits = benchmarkSignatures("def has_close_elements(numbers, threshold):");
    assert.equal(hits.length, 1);
    assert.equal(hits[0].name, "HumanEval: has_close_elements");
  });

  it("redacts secrets and PII completely in redactSensitiveText and finding.line", () => {
    const raw = `Connect https://${SYNTH_URL_CREDS}@db.example.com with ${SYNTH_AWS}, ${SYNTH_GHP}, api_key="${SYNTH_GENERIC_VAL}", email ${SYNTH_EMAIL}, ip ${SYNTH_IP}`;
    const redacted = redactSensitiveText(raw);

    assert.ok(redacted.includes("[REDACTED]"));
    assert.ok(!redacted.includes(SYNTH_URL_CREDS), "URL credentials must be redacted");
    assert.ok(!redacted.includes(SYNTH_AWS), "AWS key must be redacted");
    assert.ok(!redacted.includes(SYNTH_GHP), "GitHub token must be redacted");
    assert.ok(!redacted.includes(SYNTH_GENERIC_VAL), "Generic secret value must be redacted");
    assert.ok(!redacted.includes(SYNTH_EMAIL), "Email must be redacted");
    assert.ok(!redacted.includes(SYNTH_IP), "IPv4 must be redacted");

    const res = validateContamination([makePair({ fullText: raw })]);
    assert.equal(res.pass, false);
    for (const f of res.findings) {
      assert.ok(!f.line.includes(SYNTH_AWS), "finding.line must never contain raw AWS key");
      assert.ok(!f.line.includes(SYNTH_GHP), "finding.line must never contain raw GitHub token");
      assert.ok(!f.line.includes(SYNTH_URL_CREDS), "finding.line must never contain raw URL creds");
      assert.ok(!f.line.includes(SYNTH_GENERIC_VAL), "finding.line must never contain raw generic secret");
      assert.ok(!f.line.includes(SYNTH_EMAIL), "finding.line must never contain raw email");
      assert.ok(!f.line.includes(SYNTH_IP), "finding.line must never contain raw IP");
    }
  });

  it("counts all findings before capping samples and prioritizes secrets & benchmarks ahead of PII", () => {
    const pairs: ParsedPair[] = [];
    // 60 PII pairs FIRST (exceeds MAX_FINDINGS = 50)
    for (let i = 0; i < 60; i++) {
      pairs.push(makePair({ fullText: `Author contact user${i}@example.com for module ${i}` }));
    }
    // 3 secret pairs AFTER the 60 PII pairs
    pairs.push(makePair({ fullText: `const k1 = "${SYNTH_AWS}";` }));
    pairs.push(makePair({ fullText: `const k2 = "${SYNTH_GHP}";` }));
    pairs.push(makePair({ fullText: `const k3 = "${SYNTH_SK}";` }));
    // 2 benchmark pairs AFTER secrets
    pairs.push(makePair({ fullText: "def has_close_elements(xs, t): pass" }));
    pairs.push(makePair({ fullText: "def separate_paren_groups(s): pass" }));

    const result = validateContamination(pairs);
    assert.equal(result.pass, false);
    assert.equal(result.piiCount, 60, "All 60 PII findings must be counted");
    assert.equal(result.secretCount, 3, "All 3 secrets after 60 PII must be counted");
    assert.equal(result.benchmarkCount, 2, "All 2 benchmark leaks must be counted");
    assert.equal(result.totalFindings, 65, "totalFindings must reflect true uncapped total");
    assert.equal(result.findings.length, 50, "Sample findings array is capped at 50");

    // Secrets come first, then benchmarks, then PII
    assert.equal(result.findings[0].type, "secret");
    assert.equal(result.findings[1].type, "secret");
    assert.equal(result.findings[2].type, "secret");
    assert.equal(result.findings[3].type, "benchmark");
    assert.equal(result.findings[4].type, "benchmark");
    assert.equal(result.findings[5].type, "pii");
    assert.equal(result.scorePenalty, -(3 * 10 + 60 * 5 + 2 * 15));
  });

  it("extracts text across every supported dataset format", () => {
    const formats: Array<[string, Record<string, unknown>, string]> = [
      ["alpaca-input", { instruction: "Explain", input: `key=${SYNTH_AWS}`, output: "Done" }, SYNTH_AWS],
      ["alpaca-instruction", { instruction: `Use ${SYNTH_GHP}`, input: "", output: "Done" }, SYNTH_GHP],
      ["openai", { messages: [{ role: "user", content: `Token: ${SYNTH_NPM}` }] }, SYNTH_NPM],
      [
        "visual-content-array",
        { messages: [{ role: "user", content: [{ type: "image" }, { type: "text", text: `Key ${SYNTH_GOOGLE}` }] }] },
        SYNTH_GOOGLE,
      ],
      ["sharegpt", { conversations: [{ from: "human", value: `Slack ${SYNTH_SLACK}` }] }, SYNTH_SLACK],
      ["raw-completion", { text: `const s = "${SYNTH_SK}";` }, SYNTH_SK],
      ["fim-prompt-completion", { prompt: "fn main()", completion: `token = "${SYNTH_GENERIC_VAL}"` }, SYNTH_GENERIC_VAL],
      [
        "visual-dpo",
        {
          prompt: [{ role: "user", content: [{ type: "text", text: "Compare" }] }],
          chosen: [{ role: "assistant", content: [{ type: "text", text: `Prefer ${SYNTH_AWS}` }] }],
          rejected: [{ role: "assistant", content: [{ type: "text", text: "Reject" }] }],
        },
        SYNTH_AWS,
      ],
      ["visual-kto", { prompt: "Rate image", completion: `Found ${SYNTH_PRIVKEY}`, label: true }, SYNTH_PRIVKEY],
      ["qwen2vl", { query: "Inspect", response: "OK", rejected_response: `Leak ${SYNTH_GHO}` }, SYNTH_GHO],
    ];

    for (const [label, record, expectedToken] of formats) {
      const extracted = extractRecordText(record);
      assert.ok(extracted.includes(expectedToken), `Format ${label} must extract full text`);
      assert.ok(secretScan(extracted).length > 0, `Format ${label} secret must be detected`);
    }
  });

  it("runs in linear time on adversarial inputs", () => {
    const adversarial = "a".repeat(50_000) + " api_key " + " ".repeat(5_000) + "b".repeat(50_000);
    const start = Date.now();
    assert.equal(secretScan(adversarial).length, 0);
    assert.equal(piiScan(adversarial).length, 0);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 500, `Expected linear-time scan (<500ms), took ${elapsed}ms`);
  });

  describe("runValidation and CLI exit code integration", () => {
    let tempDir: string;

    before(async () => {
      tempDir = await mkdtemp(join(tmpdir(), "contam-cli-test-"));
    });

    after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("detects secrets across OpenAI/ShareGPT/Alpaca JSONL via runValidation and exits 1 from CLI without leaking secret", async () => {
      const dirtyFile = join(tempDir, "dirty.jsonl");
      const lines = [
        JSON.stringify({ instruction: "Explain auth", input: `const aws = "${SYNTH_AWS}";`, output: "Uses AWS key." }),
        JSON.stringify({ messages: [{ role: "user", content: `Use ${SYNTH_GHP}` }, { role: "assistant", content: "OK" }] }),
        JSON.stringify({ conversations: [{ from: "human", value: `DB: https://${SYNTH_URL_CREDS}@db.local/app` }] }),
      ].join("\n");
      await writeFile(dirtyFile, lines, "utf-8");

      const report = await runValidation(dirtyFile);
      assert.equal(report.contamination.pass, false);
      assert.equal(report.contamination.secretCount, 3);

      // CLI text mode exits 1 and never prints raw secret
      const textRes = runCli(["validate", dirtyFile]);
      assert.equal(textRes.exitCode, 1, "CLI validate must exit 1 when contamination fails");
      assert.ok(!textRes.stdout.includes(SYNTH_AWS), "CLI stdout must not leak raw AWS key");
      assert.ok(!textRes.stdout.includes(SYNTH_GHP), "CLI stdout must not leak raw GitHub token");
      assert.ok(!textRes.stdout.includes(SYNTH_URL_CREDS), "CLI stdout must not leak raw URL creds");
      assert.ok(textRes.stdout.includes("[REDACTED]"));

      // CLI --json mode exits 1 and outputs valid JSON with redacted previews
      const jsonRes = runCli(["validate", "--json", dirtyFile]);
      assert.equal(jsonRes.exitCode, 1, "CLI validate --json must exit 1 when contamination fails");
      const parsed = JSON.parse(jsonRes.stdout);
      assert.equal(parsed.contamination.pass, false);
      assert.equal(parsed.contamination.secretCount, 3);
      assert.ok(!jsonRes.stdout.includes(SYNTH_AWS));
      assert.ok(!jsonRes.stdout.includes(SYNTH_GHP));
    });

    it("CLI validate exits 1 on structurally invalid JSONL and 0 on clean valid JSONL", async () => {
      const badJsonl = join(tempDir, "broken.jsonl");
      await writeFile(badJsonl, "{not valid json\n", "utf-8");
      const badRes = runCli(["validate", "--json", badJsonl]);
      assert.equal(badRes.exitCode, 1, "Structurally invalid JSONL must exit 1");

      const cleanJsonl = join(tempDir, "clean.jsonl");
      await writeFile(
        cleanJsonl,
        JSON.stringify({
          instruction: "Explain how addition works in TypeScript",
          input: "export function add(a: number, b: number) { return a + b; }",
          output: "This function takes two numeric parameters and returns their arithmetic sum.",
          metadata: { source: "code", tokens: 45, signal_type: "explanation", file: "src/math.ts" },
        }) + "\n",
        "utf-8"
      );
      const cleanRes = runCli(["validate", "--json", cleanJsonl]);
      assert.equal(cleanRes.exitCode, 0, "Clean structurally valid JSONL must exit 0");
      const parsed = JSON.parse(cleanRes.stdout);
      assert.equal(parsed.structural.pass, true);
      assert.equal(parsed.contamination.pass, true);
    });
  });
});
