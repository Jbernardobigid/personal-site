/* Tests for where the Instagram pipeline keeps its data, and the Notion field helpers. */
import path from 'path';
import { resolveDataDir } from './ig-data-dir.mjs';
import { prop, getMultiSelect, getNumber, getDate } from './notion-api.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

t('explicit setting wins', resolveDataDir({ IG_DATA_DIR: '/tmp/x' }, () => true), '/tmp/x');
t('VPS: outside the checkout', resolveDataDir({}, (p) => p === '/home/ubuntu'), '/home/ubuntu/ig-data');
t('local: inside gitignored infra/', resolveDataDir({}, () => false).endsWith(path.join('infra', 'ig-data')), true);

const page = { properties: {
  People: { multi_select: [{ name: 'Major Taylor' }, { name: 'Kittie Knox' }] },
  'D7 Reach': { number: 0 },
  'Publish Date': { date: { start: '2026-12-28' } },
} };
t('multi-select read', getMultiSelect(page, 'People'), ['Major Taylor', 'Kittie Knox']);
t('missing multi-select is empty', getMultiSelect(page, 'Nope'), []);
t('zero is a number, not missing', getNumber(page, 'D7 Reach'), 0);
t('missing number is null', getNumber(page, 'Nope'), null);
t('date read', getDate(page, 'Publish Date'), '2026-12-28');
t('missing date is null', getDate(page, 'Nope'), null);
t('multi-select written, commas replaced (Notion rejects them)', prop.multiSelect(['A, B']), { multi_select: [{ name: 'A B' }] });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
