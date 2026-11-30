/** Compare ESLint findings with the reviewed pre-existing baseline.
 * Refresh deliberately with --write-baseline after reviewing the changes.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ESLint } from 'eslint';

const baselinePath = new URL('../eslint-baseline.json', import.meta.url);
const eslint = new ESLint();
const results = await eslint.lintFiles(['.']);
const issues = [];
for (const result of results) {
  const file = path.relative(process.cwd(), result.filePath).split(path.sep).join('/');
  const lines = (result.source ?? await readFile(result.filePath, 'utf8')).split(/\r?\n/);
  for (const message of result.messages) {
    const start = Math.max(0, (message.line ?? 1) - 2);
    const end = Math.min(lines.length, (message.endLine ?? message.line ?? 1) + 1);
    const context = lines.slice(start, end).join('\n');
    const identity = JSON.stringify([file, message.ruleId, message.severity, message.message, context]);
    const hash = createHash('sha256').update(identity).digest('hex');
    issues.push({ hash, file, rule: message.ruleId ?? (message.fatal ? 'eslint/parse-error' : 'eslint/unused-disable'), message: message.message, line: message.line ?? 0, fatal: Boolean(message.fatal) });
  }
}
if (process.argv.includes('--write-baseline')) {
  const counts = new Map();
  for (const issue of issues) {
    counts.set(issue.hash, (counts.get(issue.hash) ?? 0) + 1);
  }
  const fingerprints = Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
  await writeFile(baselinePath, JSON.stringify({ version: 1, generatedFrom: 'working tree; see git history', fingerprints }, null, 2) + '\n');
  console.log(`Recorded ${issues.length} pre-existing ESLint findings.`);
  process.exit(0);
}
const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
if (baseline.version !== 1 || !baseline.fingerprints || Array.isArray(baseline.fingerprints)) throw new Error('Invalid ESLint baseline.');
const remaining = new Map(Object.entries(baseline.fingerprints));
const newIssues = [];
for (const issue of issues) {
  const count = remaining.get(issue.hash) ?? 0;
  if (count > 0 && !issue.fatal) remaining.set(issue.hash, count - 1);
  else newIssues.push(issue);
}
const shownIssues = process.argv.includes('--all') ? issues : newIssues;
for (const issue of shownIssues) console.error(`${issue.file}:${issue.line} ${issue.rule}: ${issue.message}`);
console.log(`ESLint: ${issues.length - newIssues.length} pre-existing findings, ${newIssues.length} new findings.`);
if (newIssues.length || (process.argv.includes('--all') && issues.length)) process.exitCode = 1;
