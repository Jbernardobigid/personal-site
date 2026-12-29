/**
 * run-tests.mjs
 * Runs every test-*.mjs in this folder, several at a time, and exits 1 if any fails.
 * New test files are picked up on their own, so none can be forgotten in package.json.
 * Each file runs in its own process, exactly as `node test-x.mjs` would.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MAX_PARALLEL = Math.max(2, Math.min(6, os.cpus().length - 1));

function run(file) {
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawn(process.execPath, [file], { cwd: ROOT });
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => chunks.push(c));
    child.on('error', (err) => resolve({ file, code: 1, output: err.message }));
    child.on('close', (code) => resolve({ file, code, output: Buffer.concat(chunks).toString('utf8').trim() }));
  });
}

const files = fs.readdirSync(ROOT).filter((f) => /^test-.*\.mjs$/.test(f)).sort();
const queue = [...files];
const results = [];
await Promise.all(Array.from({ length: MAX_PARALLEL }, async () => {
  while (queue.length) results.push(await run(queue.shift()));
}));

const failed = results.filter((r) => r.code !== 0);
for (const { file, output } of results.sort((a, b) => a.file.localeCompare(b.file))) {
  console.log(`${file}: ${output.split('\n').at(-1)}`);
}
for (const { file, output } of failed) console.error(`\n=== ${file} FAILED ===\n${output}`);
console.log(`\n${files.length - failed.length} of ${files.length} test files passed`);
process.exit(failed.length || !files.length ? 1 : 0);
