/* Checks on the hand-curated slide templates in templates/. */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'templates');
const files = fs.readdirSync(DIR, { recursive: true }).filter((f) => f.endsWith('.html'));

// The Instagram account ends in a zero, and the site is jorgebernardo.tech. The spelling with
// the letter O is neither: the slide would send people to a stranger, or to no site at all.
const wrong = files.filter((f) => /jotabernardo/i.test(fs.readFileSync(path.join(DIR, f), 'utf8')));
const failed = [
  ...(files.length ? [] : ['no templates found']),
  ...wrong.map((f) => `${f} says "jotabernardo": the account is @jotabernard0, the site is jorgebernardo.tech`),
];
for (const problem of failed) console.log(`FAIL ${problem}`);
console.log(`${files.length - wrong.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
