/** Contamination validation — secrets, PII, and benchmark leakage detection */

import type { ParsedPair } from "./distribution.js";

// ── Secret patterns (strictly linear-time, bounded quantifiers, zero polynomial backtracking) ──

interface SecretPattern {
  name: string;
  /** Must use global flag so all occurrences can be redacted cleanly */
  regex: RegExp;
  /** Optional custom replacer for redaction */
  redact?: (match: string, prefix: string, value: string, offset: number, full: string) => string;
}

const SECRET_PATTERNS: SecretPattern[] = [
  { name: "AWS Access Key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "GitHub Token (ghp)", regex: /\bghp_[A-Za-z0-9_]{36,255}\b/g },
  { name: "GitHub Token (gho)", regex: /\bgho_[A-Za-z0-9_]{36,255}\b/g },
  { name: "GitHub Token (ghs)", regex: /\bghs_[A-Za-z0-9_]{36,255}\b/g },
  { name: "GitHub Token (fine-grained)", regex: /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g },
  { name: "npm Token", regex: /\bnpm_[A-Za-z0-9]{36,255}\b/g },
  { name: "OpenAI/Anthropic API Key", regex: /\bsk-[A-Za-z0-9_-]{20,255}\b/g },
  { name: "Google API Key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "Slack Token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,255}\b/g },
  {
    name: "Private Key Header",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    name: "Generic Secret Assignment",
    regex: /((?:api[_-]?key|secret(?:[_-]?key)?|token|password)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?)([A-Za-z0-9_.+/=\-]{16,256})/gi,
    redact: (match: string, prefix: string, _val: string, offset: number, full: string) =>
      full[offset + match.length] === "(" ? match : `${prefix}[REDACTED]`,
  },
];

// ── PII patterns (linear-time) ──

const IPV4_REGEX = /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g;
const SSN_REGEX = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
const PHONE_REGEX = /(?<![\dA-Za-z._-])(?:\+1[-.\s])?(?:\(\d{3}\)[ \t.-]|\d{3}[-.])\d{3}[-.]\d{4}(?![\dA-Za-z._-])/g;
const LONGEST_DEF_REGEX = /\b(?:def|function|fn)[ \t]+longest[ \t]*\(/i;

// ── HumanEval benchmark function signatures ──
// These are well-known function signatures from the HumanEval benchmark.
// If training data contains them, it contaminates evaluation results.

const BENCHMARK_SIGNATURES: string[] = [
  "has_close_elements",
  "separate_paren_groups",
  "truncate_number",
  "below_zero",
  "mean_absolute_deviation",
  "intersperse",
  "parse_nested_parens",
  "filter_by_substring",
  "sum_product",
  "rolling_max",
  "make_palindrome",
  "string_xor",
  "greatest_common_divisor",
  "all_prefixes",
];

// ── Types ──

export interface ContaminationFinding {
  type: "secret" | "pii" | "benchmark";
  name: string;
  line: string;
  pairIndex: number;
}

export interface ContaminationResult {
  pass: boolean;
  secretCount: number;
  piiCount: number;
  benchmarkCount: number;
  totalFindings: number;
  findings: ContaminationFinding[];
  /** Score penalty to apply (negative number) */
  scorePenalty: number;
}

interface TextSpan {
  start: number;
  end: number;
}

// ── Linear-time helper scanners (zero regex backtracking) ──

function isSchemeChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 43 || code === 45 || code === 46 // + - .
  );
}

function isUrlBoundary(code: number): boolean {
  return (
    code <= 32 || // whitespace / control
    code === 34 || code === 39 || // " '
    code === 60 || code === 62 || // < >
    code === 47 || code === 63 || code === 35 || // / ? #
    code === 41 || code === 93 || code === 125 || // ) ] }
    code === 44 || code === 59 // , ;
  );
}

/** Single-pass O(n) scan for URLs with embedded user:pass@host credentials */
function findUrlCredentialSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let pos = 0;

  while (pos < text.length) {
    const idx = text.indexOf("://", pos);
    if (idx === -1) break;

    // Verify valid scheme before "://"
    let schemeStart = idx;
    while (schemeStart > 0 && idx - schemeStart < 20 && isSchemeChar(text.charCodeAt(schemeStart - 1))) {
      schemeStart--;
    }
    const authStart = idx + 3;
    let authEnd = authStart;
    while (authEnd < text.length && !isUrlBoundary(text.charCodeAt(authEnd))) {
      authEnd++;
    }

    if (schemeStart < idx && authEnd > authStart) {
      const authority = text.slice(authStart, authEnd);
      const atIdx = authority.lastIndexOf("@");
      if (atIdx > 0 && atIdx < authority.length - 1) {
        const userinfo = authority.slice(0, atIdx);
        const colonIdx = userinfo.indexOf(":");
        if (colonIdx > 0 && colonIdx < userinfo.length - 1) {
          spans.push({ start: authStart, end: authStart + atIdx });
        }
      }
    }

    pos = Math.max(authEnd, idx + 3);
  }

  return spans;
}

function isEmailLocalChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 46 || code === 95 || code === 37 || code === 43 || code === 45 // . _ % + -
  );
}

function isEmailDomainChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 46 || code === 45 // . -
  );
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** Single-pass O(n) email scanner — avoids regex backtracking on long local-part runs */
function findEmailSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let pos = 0;

  while (pos < text.length) {
    const at = text.indexOf("@", pos);
    if (at === -1) break;

    let localStart = at;
    while (localStart > 0 && at - localStart < 64 && isEmailLocalChar(text.charCodeAt(localStart - 1))) {
      localStart--;
    }

    let domainEnd = at + 1;
    while (domainEnd < text.length && domainEnd - (at + 1) < 253 && isEmailDomainChar(text.charCodeAt(domainEnd))) {
      domainEnd++;
    }

    // Strip trailing dots from domain (e.g. end-of-sentence period)
    while (domainEnd > at + 1 && text.charCodeAt(domainEnd - 1) === 46) {
      domainEnd--;
    }

    if (localStart < at && domainEnd > at + 3) {
      const domain = text.slice(at + 1, domainEnd);
      const lastDot = domain.lastIndexOf(".");
      if (lastDot > 0 && lastDot < domain.length - 2) {
        const tld = domain.slice(lastDot + 1);
        let tldAlpha = tld.length >= 2 && tld.length <= 24;
        for (let k = 0; k < tld.length && tldAlpha; k++) {
          if (!isAsciiAlpha(tld.charCodeAt(k))) tldAlpha = false;
        }
        if (tldAlpha) {
          spans.push({ start: localStart, end: domainEnd });
        }
      }
    }

    pos = Math.max(domainEnd, at + 1);
  }

  return spans;
}

function replaceSpans(text: string, spans: TextSpan[], replacement: string): string {
  if (spans.length === 0) return text;
  let result = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    result += text.slice(cursor, span.start) + replacement;
    cursor = span.end;
  }
  result += text.slice(cursor);
  return result;
}

/** Redact all detected secrets, URL credentials, and PII from a text snippet */
export function redactSensitiveText(text: string): string {
  let out = text;

  // Redact URL embedded credentials first (before email check could treat pass@host as email)
  const urlSpans = findUrlCredentialSpans(out);
  if (urlSpans.length > 0) {
    out = replaceSpans(out, urlSpans, "[REDACTED]");
  }

  // Redact regex-based secrets
  for (const pattern of SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0;
    if (pattern.redact) {
      out = out.replace(pattern.regex, pattern.redact);
    } else {
      out = out.replace(pattern.regex, "[REDACTED]");
    }
    pattern.regex.lastIndex = 0;
  }

  // Redact emails
  const emailSpans = findEmailSpans(out);
  if (emailSpans.length > 0) {
    out = replaceSpans(out, emailSpans, "[REDACTED]");
  }

  // Redact IPv4 addresses, SSNs, and US phone numbers
  IPV4_REGEX.lastIndex = 0;
  out = out.replace(IPV4_REGEX, "[REDACTED]");
  IPV4_REGEX.lastIndex = 0;

  SSN_REGEX.lastIndex = 0;
  out = out.replace(SSN_REGEX, "[REDACTED]");
  SSN_REGEX.lastIndex = 0;

  PHONE_REGEX.lastIndex = 0;
  out = out.replace(PHONE_REGEX, "[REDACTED]");
  PHONE_REGEX.lastIndex = 0;

  return out;
}

// ── Multi-format record text extraction ──

function collectMessageContent(content: unknown, out: string[]): void {
  if (typeof content === "string") {
    if (content) out.push(content);
    return;
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string" && p.text) {
          out.push(p.text);
        } else if (typeof p.value === "string" && p.value) {
          out.push(p.value);
        } else if ("content" in p) {
          collectMessageContent(p.content, out);
        }
      }
    }
  }
}

function collectTurnOrText(field: unknown, out: string[]): void {
  if (typeof field === "string") {
    if (field) out.push(field);
    return;
  }
  if (Array.isArray(field)) {
    for (const item of field) {
      collectTurnOrText(item, out);
    }
    return;
  }
  if (field && typeof field === "object") {
    const rec = field as Record<string, unknown>;
    if ("content" in rec) collectMessageContent(rec.content, out);
    if (typeof rec.value === "string" && rec.value) out.push(rec.value);
    if (typeof rec.text === "string" && rec.text) out.push(rec.text);
  }
}

/**
 * Extract ALL text content from any supported dataset JSONL record format:
 * - alpaca (instruction, input, output)
 * - openai / chatml / visual content-array (messages[].content string or {type:"text", text}[])
 * - sharegpt / llava / llama_factory (conversations[].value)
 * - raw / completion / fim (text, prompt, completion)
 * - visual DPO / KTO / Qwen2-VL (prompt, chosen, rejected, query, response, rejected_response)
 */
export function extractRecordText(obj: Record<string, unknown>): string {
  const parts: string[] = [];

  // Alpaca / raw / completion / fim / KTO / Qwen2-VL string fields
  for (const key of ["instruction", "input", "output", "text", "completion", "query", "response", "rejected_response"]) {
    const val = obj[key];
    if (typeof val === "string" && val) {
      parts.push(val);
    }
  }

  // prompt / chosen / rejected (may be string, {from, value}, or message array)
  for (const key of ["prompt", "chosen", "rejected"]) {
    if (key in obj) {
      collectTurnOrText(obj[key], parts);
    }
  }

  // OpenAI / ChatML / TRL / Axolotl messages
  if (Array.isArray(obj.messages)) {
    for (const msg of obj.messages) {
      if (msg && typeof msg === "object" && !Array.isArray(msg)) {
        collectMessageContent((msg as Record<string, unknown>).content, parts);
      }
    }
  }

  // ShareGPT / LLaVA / LLaMA-Factory conversations
  if (Array.isArray(obj.conversations)) {
    for (const turn of obj.conversations) {
      if (turn && typeof turn === "object" && !Array.isArray(turn)) {
        const val = (turn as Record<string, unknown>).value;
        if (typeof val === "string" && val) parts.push(val);
      }
    }
  }

  return parts.join("\n");
}

// ── Scanner functions ──

export function secretScan(text: string): Array<{ name: string }> {
  const hits: Array<{ name: string }> = [];

  for (const pattern of SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.regex.exec(text)) !== null) {
      // Avoid false positives on function calls like `password = validateUserPassword(x)`
      if (pattern.name === "Generic Secret Assignment") {
        const afterIdx = match.index + match[0].length;
        if (text[afterIdx] === "(") continue;
      }
      hits.push({ name: pattern.name });
      break;
    }
    pattern.regex.lastIndex = 0;
  }

  if (findUrlCredentialSpans(text).length > 0) {
    hits.push({ name: "URL Embedded Credentials" });
  }

  return hits;
}

export function piiScan(text: string): Array<{ name: string }> {
  const hits: Array<{ name: string }> = [];

  // Mask URL credentials before scanning for emails so `pass@host.com` in a URL isn't misclassified as PII
  const urlSpans = findUrlCredentialSpans(text);
  const scrubbed = urlSpans.length > 0 ? replaceSpans(text, urlSpans, "") : text;

  if (findEmailSpans(scrubbed).length > 0) {
    hits.push({ name: "Email Address" });
  }

  IPV4_REGEX.lastIndex = 0;
  if (IPV4_REGEX.test(scrubbed)) {
    hits.push({ name: "IPv4 Address" });
  }
  IPV4_REGEX.lastIndex = 0;

  SSN_REGEX.lastIndex = 0;
  if (SSN_REGEX.test(scrubbed)) {
    hits.push({ name: "SSN" });
  }
  SSN_REGEX.lastIndex = 0;

  PHONE_REGEX.lastIndex = 0;
  if (PHONE_REGEX.test(scrubbed)) {
    hits.push({ name: "Phone Number" });
  }
  PHONE_REGEX.lastIndex = 0;

  return hits;
}

export function benchmarkSignatures(text: string): Array<{ name: string }> {
  const hits: Array<{ name: string }> = [];
  const lower = text.toLowerCase();
  for (const sig of BENCHMARK_SIGNATURES) {
    if (lower.includes(sig)) {
      hits.push({ name: `HumanEval: ${sig}` });
    }
  }
  if (LONGEST_DEF_REGEX.test(text)) {
    hits.push({ name: "HumanEval: longest" });
  }
  return hits;
}

function makePreview(redactedText: string): string {
  const singleLine = redactedText.replace(/\r?\n/g, " ").trim();
  const markerIdx = singleLine.indexOf("[REDACTED]");
  if (markerIdx > 60) {
    const start = Math.max(0, markerIdx - 40);
    return singleLine.slice(start, start + 120);
  }
  return singleLine.slice(0, 120);
}

// ── Main validation entry point ──

export function validateContamination(pairs: ParsedPair[]): ContaminationResult {
  const MAX_FINDINGS = 50;
  const secretFindings: ContaminationFinding[] = [];
  const benchmarkFindings: ContaminationFinding[] = [];
  const piiFindings: ContaminationFinding[] = [];

  let secretCount = 0;
  let benchmarkCount = 0;
  let piiCount = 0;

  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    const text = pair.fullText ?? [pair.instruction, pair.text].filter(Boolean).join("\n");
    if (!text) continue;

    const secrets = secretScan(text);
    const benchmarks = benchmarkSignatures(text);
    const pii = piiScan(text);

    // Count ALL findings across ALL pairs BEFORE sample truncation
    secretCount += secrets.length;
    benchmarkCount += benchmarks.length;
    piiCount += pii.length;

    if (secrets.length === 0 && benchmarks.length === 0 && pii.length === 0) {
      continue;
    }

    // Only redact when we will actually store at least one sample finding
    const needSecretSample = secrets.length > 0 && secretFindings.length < MAX_FINDINGS;
    const needBenchSample = benchmarks.length > 0 && benchmarkFindings.length < MAX_FINDINGS;
    const needPiiSample = pii.length > 0 && piiFindings.length < MAX_FINDINGS;

    if (!needSecretSample && !needBenchSample && !needPiiSample) {
      continue;
    }

    const preview = makePreview(redactSensitiveText(text));

    for (const s of secrets) {
      if (secretFindings.length < MAX_FINDINGS) {
        secretFindings.push({ type: "secret", name: s.name, line: preview, pairIndex: i });
      }
    }

    for (const b of benchmarks) {
      if (benchmarkFindings.length < MAX_FINDINGS) {
        benchmarkFindings.push({ type: "benchmark", name: b.name, line: preview, pairIndex: i });
      }
    }

    for (const p of pii) {
      if (piiFindings.length < MAX_FINDINGS) {
        piiFindings.push({ type: "pii", name: p.name, line: preview, pairIndex: i });
      }
    }
  }

  // Prioritize secret & benchmark samples ahead of PII so early PII never hides secrets
  const findings: ContaminationFinding[] = [
    ...secretFindings,
    ...benchmarkFindings,
    ...piiFindings,
  ].slice(0, MAX_FINDINGS);

  const totalFindings = secretCount + piiCount + benchmarkCount;

  // Hard penalties: -10 per secret, -5 per PII, -15 per benchmark leak
  const scorePenalty = -(secretCount * 10 + piiCount * 5 + benchmarkCount * 15);

  // Pass only if zero findings
  const pass = totalFindings === 0;

  return {
    pass,
    secretCount,
    piiCount,
    benchmarkCount,
    totalFindings,
    findings,
    scorePenalty,
  };
}
