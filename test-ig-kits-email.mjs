/* Tests for the Sunday email that says the Reel kits are ready. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { announceKits, buildKitsEmail, createMemory } from './ig-kits-email.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kits-email-'));
const WEEK = '2027-01-04';
const card = (id, day, status = 'Draft', week = WEEK) => ({ url: `https://app.notion.com/p/${id}`, properties: {
  Name: { type: 'title', title: [{ plain_text: `kit-${week}-${id}` }] }, Status: { type: 'select', select: { name: status } }, 'Publish Date': { type: 'date', date: day && { start: day } },
} });
const bank = [{ id: 'humor-1', idea: 'A queda parado \u2014 no semáforo' }, { id: 'tips-1', idea: 'Pneu <certo> & barato' }];
let files = 0;
const world = (pages, over = {}) => {
  const w = { sent: [], logs: [], file: path.join(tmp, `m${files++}.json`), pages };
  w.run = (options = {}) => announceKits({ cards: async (prefix) => { w.prefix = prefix; return w.pages; }, bank, memory: createMemory(w.file), send: async (m) => { w.sent.push(m); }, log: (l) => w.logs.push(l), ...over }, { week: WEEK, dryRun: false, ...options });
  return w;
};

{
  const w = world([card('tips-1', '2027-01-08'), card('humor-1', '2027-01-05'), card('gear-9', '2027-01-10')]);
  t('sent', await w.run(), true);
  const [mail] = w.sent;
  t('asks Notion for the kits of that week only', w.prefix, 'kit-2027-01-04-');
  t('subject', mail.subject, '3 kits de Reel no Notion, semana de 04/01');
  t('in the order he films, each with its link', mail.text.match(/https:\S+/g), ['humor-1', 'tips-1', 'gear-9'].map((id) => `https://app.notion.com/p/${id}`));
  t('the day is written out', mail.text.includes('TERÇA-FEIRA, 5 DE JANEIRO'), true);
  t('the idea, not the code, unless it left the bank', [mail.text.includes('A queda parado, no semáforo'), mail.text.includes('kit-2027-01-04-gear-9')], [true, true]);
  t('says there is nothing to approve', /Não precisa aprovar/.test(mail.text), true);
  t('html is escaped and has a link per kit', [mail.html.includes('<certo>'), mail.html.match(/Abrir o kit/g).length], [false, 3]);
  t('no em dash', /[\u2014\u2015]/.test(mail.text + mail.html), false);
  t('running again sends nothing', [await w.run(), w.sent.length], [false, 1]);
}
{
  const w = world([card('humor-1', '2027-01-05')]);
  await w.run();
  t('one kit reads as one', w.sent[0].subject, '1 kit de Reel no Notion, semana de 04/01');
  w.pages = [card('humor-1', '2027-01-05'), card('tips-1', '2027-01-08')];
  await w.run();
  t('a kit made later is announced, with a new key', [w.sent.length, w.sent[0].idempotencyKey !== w.sent[1].idempotencyKey], [2, true]);
}
{
  const w = world([card('humor-1', '2027-01-05', 'Published'), card('tips-1', '2027-01-08', 'Archived'), card('gear-9', null, 'Draft', '2027-01-11')]);
  t('posted, archived or from another week: no email', [await w.run(), w.sent.length], [false, 0]);
}
{
  const w = world([]);
  t('no kits: no email, and it says so', [await w.run(), /no kits/.test(w.logs[0])], [false, true]);
}
{
  const w = world([card('humor-1', null)]);
  t('dry run prints it and remembers nothing', [await w.run({ dryRun: true }), w.sent.length, fs.existsSync(w.file), /\[dry-run\][\s\S]*SEM DIA/.test(w.logs[0])], [false, 0, false, true]);
}
{
  const w = world([card('humor-1', '2027-01-05')], { send: async () => { throw new Error('Resend HTTP 500'); } });
  let message; try { await w.run(); } catch (e) { message = e.message; }
  t('not sent: the run fails and the next one tries again', [message, fs.existsSync(w.file)], ['Resend HTTP 500', false]);
  fs.writeFileSync(w.file, '{oops');
  let broken = false; try { await w.run(); } catch { broken = true; }
  t('a damaged memory stops the run', broken, true);
}
{
  const file = path.join(tmp, 'long.json'); const memory = createMemory(file);
  for (let i = 1; i <= 12; i++) memory.remember(`2027-02-${String(i).padStart(2, '0')}`, ['x']);
  t('only the last weeks are kept', [Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).length, memory.announced('2027-02-12'), memory.announced('2027-02-01')], [8, ['x'], []]);
}
t('across a year', buildKitsEmail({ week: '2026-12-28', kits: [] }).text.includes('28/12 a 03/01'), true);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
