#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

const FORBIDDEN_COMMIT_PATTERNS = [
  /(co-authored-by|signed-off-by|authored-by|committed-by|reviewed-by|helped-by)\s*:.*(claude|anthropic|noreply@anthropic\.com|codex|openai|chatgpt|gemini|antigravity|deepmind|cursor|copilot|opencode|grok|composer|coding\s+agent|ai\s+assistant|\[bot\])/i,
  /(noreply@anthropic\.com|claude@anthropic\.com|codex@openai\.com|noreply@openai\.com|copilot@github\.com)/i,
  /(generated\s+(with|by)\s+.*(claude|anthropic|codex|openai|chatgpt|gemini|antigravity|cursor|copilot|opencode|grok|composer|ai|agent)|done\s+end\s+to\s+end\s+by\s+timi.?s\s+coding\s+agents|🤖\s*generated)/i,
];

const FORBIDDEN_FILE_PATTERNS = [
  /co-authored-by\s*:.*(claude|anthropic|codex|openai|gemini|antigravity|cursor|copilot|opencode)/i,
  /generated\s+(with|by)\s+\[?claude\s+code/i,
  /noreply@anthropic\.com/i,
  /done\s+end\s+to\s+end\s+by\s+timi.?s\s+coding\s+agents/i,
];

const violations = [];

// 1. Check all commits reachable from HEAD
const logRaw = execFileSync(
  'git',
  ['-C', REPO_ROOT, 'log', 'HEAD', '--format=%H%x1f%an <%ae>%x1f%cn <%ce>%x1f%B%x1e'],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
);

for (const entry of logRaw.split('\x1e')) {
  const trimmed = entry.trim();
  if (!trimmed) continue;
  const [sha, author, committer, body = ''] = trimmed.split('\x1f');
  const full = `${author}\n${committer}\n${body}`;
  for (const re of FORBIDDEN_COMMIT_PATTERNS) {
    if (re.test(full)) {
      violations.push(`commit ${sha}: matches forbidden attribution pattern ${re}`);
      break;
    }
  }
}

// 2. Check all tracked files (excluding this script and the hook itself)
const tracked = execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '-z'], {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
})
  .split('\0')
  .filter(Boolean);

const SKIP_PATHS = new Set([
  '.githooks/commit-msg',
  'scripts/quality/check-no-attribution.mjs',
]);

for (const rel of tracked) {
  if (SKIP_PATHS.has(rel)) continue;
  const abs = path.join(REPO_ROOT, rel);
  let buf;
  try {
    buf = fs.readFileSync(abs);
  } catch {
    continue;
  }
  if (buf.includes(0)) continue; // binary
  const text = buf.toString('utf8');
  for (const re of FORBIDDEN_FILE_PATTERNS) {
    if (re.test(text)) {
      violations.push(`file ${rel}: matches forbidden attribution pattern ${re}`);
      break;
    }
  }
}

if (violations.length > 0) {
  console.error('Attribution check FAILED:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(`Attribution check passed (${tracked.length} tracked files + HEAD commit history clean).`);
