#!/usr/bin/env node
/**
 * Diffs current fallow dead-code findings against the committed baseline
 * (audit-baseline.json) and creates one GitHub `chore` issue per new finding.
 *
 * Modes:
 *   node scripts/audit-issues.cjs              — diff + create issues (CI use)
 *   node scripts/audit-issues.cjs --baseline   — print baseline JSON from current
 *                                                reports (run once after setup)
 *   node scripts/audit-issues.cjs --dry-run    — print new findings without
 *                                                creating issues
 *
 * Required env vars (for issue creation):
 *   GITHUB_TOKEN       — GITHUB_TOKEN or PAT with issues:write
 *   GITHUB_REPOSITORY  — "owner/repo"  (set automatically by GitHub Actions)
 *   GITHUB_SHA         — commit SHA    (set automatically by GitHub Actions)
 *   GITHUB_SERVER_URL  — e.g. https://github.com (set automatically)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const DEADCODE_JSON = path.join(ROOT, 'reports', 'fallow-deadcode.json');
const ARCHITECTURE_JSON = path.join(ROOT, 'reports', 'fallow-architecture.json');
// Tracked at repo root (NOT under .fallow/, which is gitignored and carries
// fallow's own auto-generated `.gitignore: *` that would un-track the file).
const BASELINE_JSON = path.join(ROOT, 'audit-baseline.json');

const DRY_RUN = process.argv.includes('--dry-run');
const WRITE_BASELINE = process.argv.includes('--baseline');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const start = raw.indexOf('{');
    return JSON.parse(start > 0 ? raw.slice(start) : raw);
  } catch {
    return null;
  }
}

/** The findings worth an issue each, and what to do about them. */
const REMEDIATION = {
  'unused-export': 'Remove the export, or add `// fallow-ignore-next-line unused-export` with a one-line justification if it is intentionally public.',
  'unused-type': 'Remove the type export, or add `// fallow-ignore-next-line unused-type` if it is part of a public API.',
  'unused-class-member': 'Remove the member, or add `// fallow-ignore-next-line unused-class-member` if it is part of a serialized format.',
  'unused-enum-member': 'Remove the enum member, or add `// fallow-ignore-next-line unused-enum-member`.',
  'unused-file': 'Delete the file or wire it into the dependency graph (import it from an active module).',
  'circular-dependency': 'Break the cycle by extracting shared types to a separate module or inverting a dependency direction.',
};

function findingName({ location, details = {} }) {
  if (details.files) return details.files.join(' → ');
  if (details.member_name) return `${details.parent_name}.${details.member_name}`;
  return details.export_name ?? location.path;
}

/**
 * Extract the findings worth an issue from a fallow JSON report (dead-code or
 * architecture). Returns an array of { key, category, name, file, line }.
 *
 * Every report has the same shape:
 *   { summary: {...}, findings: [{ rule, location: { path, line }, details: {...} }] }
 */
function extractFindings(report) {
  return (report?.findings ?? [])
    .filter((finding) => REMEDIATION[finding.rule])
    .map((finding) => {
      const name = findingName(finding);
      const { path: file, line } = finding.location;
      return { key: `${finding.rule}:${file}:${name}`, category: finding.rule, name, file, line: line ?? null };
    });
}

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

function loadBaseline() {
  const data = readJson(BASELINE_JSON);
  if (!data || !Array.isArray(data.findings)) return new Set();
  return new Set(data.findings);
}

/**
 * Return the findings whose `key` is not present in the baseline set.
 * Pure — the diff is what decides which findings become NEW chore issues.
 *
 * @param {Array<{key: string}>} findings
 * @param {Set<string>} baseline
 * @returns {Array<{key: string}>}
 */
function diffFindings(findings, baseline) {
  return findings.filter((f) => !baseline.has(f.key));
}

// ---------------------------------------------------------------------------
// GitHub API
// ---------------------------------------------------------------------------

function githubRequest(method, urlPath, body) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN not set');

  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        hostname: 'api.github.com',
        path: urlPath,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'cashflow-audit-issues',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 400) {
            reject(new Error(`GitHub API ${res.statusCode}: ${data}`));
          } else {
            resolve(data ? JSON.parse(data) : {});
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function ensureLabel(repo, name, color, description) {
  try {
    await githubRequest('POST', `/repos/${repo}/labels`, { name, color, description });
  } catch (e) {
    // 422 = label already exists — ignore
    if (!String(e.message).includes('422')) throw e;
  }
}

async function createIssue(repo, title, body, labels) {
  return githubRequest('POST', `/repos/${repo}/issues`, { title, body, labels });
}

// ---------------------------------------------------------------------------
// Issue body builder
// ---------------------------------------------------------------------------

function buildIssueBody(finding, sha, serverUrl, repo) {
  const { category: rule, name, file, line } = finding;
  const remedy = REMEDIATION[rule];

  const blobBase = `${serverUrl}/${repo}/blob/${sha ?? 'main'}`;
  const fileLink = line
    ? `[${file}](${blobBase}/${file}#L${line})`
    : `[${file}](${blobBase}/${file})`;

  return `Fallow flagged \`${name}\` as a **${rule}**.

**File:** ${fileLink}
**Rule:** \`${rule}\`

## Remediation

- [ ] ${remedy}

---
_Auto-created by the [code-audit workflow](${serverUrl}/${repo}/actions/workflows/audit-issues.yml) on commit \`${(sha ?? 'unknown').slice(0, 8)}\`. Update [audit-baseline.json](${serverUrl}/${repo}/blob/main/audit-baseline.json) after this is resolved._`;
}

function buildIssueTitle(finding) {
  const { category: rule, name, file } = finding;
  // Trim long file paths to the last two segments
  const shortFile = file.split('/').slice(-2).join('/');
  return `[chore] ${rule} \`${name}\` in ${shortFile}`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const reports = [DEADCODE_JSON, ARCHITECTURE_JSON].map(readJson);
  if (reports.includes(null)) {
    console.log('No fallow reports found in', path.dirname(DEADCODE_JSON), '— skipping.');
    process.exit(0);
  }

  const findings = reports.flatMap(extractFindings);
  console.log(`Found ${findings.length} total dead-code findings.`);

  if (WRITE_BASELINE) {
    const baseline = { version: 1, findings: findings.map((f) => f.key) };
    fs.writeFileSync(BASELINE_JSON, JSON.stringify(baseline, null, 2) + '\n');
    console.log(`Wrote baseline with ${findings.length} entries to ${BASELINE_JSON}`);
    return;
  }

  const known = loadBaseline();
  const newFindings = diffFindings(findings, known);
  console.log(`${newFindings.length} new findings not in baseline.`);

  if (newFindings.length === 0) {
    console.log('Nothing to do.');
    return;
  }

  if (DRY_RUN) {
    for (const f of newFindings) {
      console.log(' NEW:', f.key);
    }
    return;
  }

  const repo = process.env.GITHUB_REPOSITORY;
  const sha = process.env.GITHUB_SHA;
  const serverUrl = process.env.GITHUB_SERVER_URL ?? 'https://github.com';

  if (!repo) {
    console.error('GITHUB_REPOSITORY not set — cannot create issues.');
    process.exit(1);
  }

  // Ensure the labels we need exist
  await ensureLabel(repo, 'chore', 'C5DEF5', 'Maintenance / cleanup task');
  await ensureLabel(repo, 'code-audit', '0075CA', 'Found by automated code audit');
  await ensureLabel(repo, 'audit:dead-code', 'E4E669', 'Dead-code finding from fallow');

  let created = 0;
  for (const finding of newFindings) {
    const title = buildIssueTitle(finding);
    const body = buildIssueBody(finding, sha, serverUrl, repo);
    const labels = ['chore', 'code-audit', 'audit:dead-code'];

    console.log(`Creating issue: ${title}`);
    try {
      const issue = await createIssue(repo, title, body, labels);
      console.log(`  → #${issue.number} ${issue.html_url}`);
      created++;
      // Polite rate-limit backoff between requests
      await new Promise((r) => setTimeout(r, 500));
    } catch (e) {
      console.error(`  Failed to create issue for ${finding.key}:`, e.message);
    }
  }

  console.log(`Done — created ${created} issue(s).`);
}

module.exports = {
  extractFindings,
  diffFindings,
  buildIssueTitle,
  buildIssueBody,
  REMEDIATION,
};

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
