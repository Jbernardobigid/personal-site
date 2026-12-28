/* Tests for the two operator scripts behind confirmed signup: newsletter-properties.mjs
   (creates the contact fields in Resend) and newsletter-reconfirm.mjs (asks the current
   contacts to confirm, once). Everything external is a fake. The properties under test:
   nothing is sent without the exact phrase, nobody is asked twice, and a run that could
   only send dead links refuses to start. */
import { parseArgs, reconfirm } from './newsletter-reconfirm.mjs';
import { ensureProperties } from './newsletter-properties.mjs';
import { CONTACT_PROPERTIES } from './api/_resend.js';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const rejects = async (name, promise, pattern) => {
  const message = await promise.then(() => 'no error', (err) => err.message);
  t(name, pattern.test(message) || message, true);
};

const SEGMENT = 'seg-newsletter';
const SECRET = 'a-test-secret-that-is-long-enough-0123456789';
const NOW = Date.UTC(2030, 0, 15, 12, 0, 0);
const value = (v) => ({ value: v, type: 'string' });

function makeWorld({ contacts, properties = CONTACT_PROPERTIES, pageSize = 2 } = {}) {
  const store = structuredClone(contacts ?? [
    { id: 'contact-0001', email: 'ana@example.com', unsubscribed: false, properties: {} },
    { id: 'contact-0002', email: 'bia@example.com', unsubscribed: false, properties: { confirmed_at: value('2030-01-02') } },
    { id: 'contact-0003', email: 'caio@example.com', unsubscribed: true, properties: {} },
    { id: 'contact-0004', email: 'duda@example.com', unsubscribed: false, properties: { reconfirm_sent_at: value('2030-01-10') } },
    { id: 'contact-0005', email: 'edu@example.com', unsubscribed: false, properties: {} },
  ]);
  const world = { emails: [], writes: [], calls: 0, failures: [], keys: [...properties].map((key) => ({ key, type: 'string' })), created: [], lines: [], waits: [], probed: [], probe: (url) => ({ status: 200, body: url.split('t=')[1] }) };
  const reply = (status, data) => ({ ok: status < 400, status, data });
  world.resend = async (method, path, body, headers = {}) => {
    world.calls++;
    const hit = world.failures.findIndex((f) => f.when(method, path));
    if (hit >= 0) { const [f] = world.failures.splice(hit, 1); return reply(f.status, f.data ?? { name: 'application_error', message: 'boom' }); }
    const url = new URL(path, 'https://x');
    if (url.pathname === '/contact-properties' && method === 'GET') return reply(200, { data: world.keys, has_more: false });
    if (url.pathname === '/contact-properties' && method === 'POST') { world.created.push(body); return reply(201, { id: 'p' }); }
    if (url.pathname === `/segments/${SEGMENT}/contacts`) {
      if (!url.searchParams.get('limit')) return reply(422, { message: 'limit is required' });
      const from = url.searchParams.get('after') ? store.findIndex((c) => c.id === url.searchParams.get('after')) + 1 : 0;
      const data = store.slice(from, from + pageSize).map(({ properties: _, ...rest }) => rest);
      return reply(200, { data, has_more: from + pageSize < store.length });
    }
    if (url.pathname === '/emails') { world.emails.push({ ...body, key: headers['Idempotency-Key'] }); return reply(200, { id: 'e' }); }
    const contact = store.find((c) => url.pathname === `/contacts/${c.id}`);
    if (!contact) return reply(404, { name: 'not_found' });
    if (method === 'GET') return reply(200, contact);
    if (method === 'PATCH') {
      world.writes.push({ id: contact.id, body });
      for (const [k, v] of Object.entries(body.properties || {})) contact.properties[k] = value(v);
      return reply(200, { id: contact.id });
    }
    return reply(405, {});
  };
  world.run = (args = {}) => reconfirm({
    resend: world.resend, segmentId: SEGMENT, secret: SECRET, siteUrl: 'https://www.example.test', now: () => NOW,
    fetchPage: async (url) => { world.probed.push(url); return world.probe(url); },
    sleep: async (ms) => { world.waits.push(ms); }, log: (line) => world.lines.push(line), ...args,
  });
  return world;
}
const PHRASE = 'enviar para 2 contatos';

/* ── arguments: a dry run unless everything is spelled out ── */
t('args: nothing means dry run', parseArgs([]), { send: false, phrase: '' });
t('args: --send with a phrase', parseArgs(['--send', '--phrase', 'x y']), { send: true, phrase: 'x y' });
t('args: --dry-run beats --send', parseArgs(['--send', '--phrase', 'x', '--dry-run']).send, false);
t('args: --phrase with no value', parseArgs(['--send', '--phrase']), { send: true, phrase: '' });

/* ── dry run ─────────────────────────────────────────────── */
{
  const world = makeWorld();
  const result = await world.run();
  t('dry run: counts across pages', result, { active: 4, confirmed: 1, alreadyAsked: 1, toAsk: 2, sent: 0, failed: [] });
  t('dry run: sends and writes nothing', [world.emails.length, world.writes.length], [0, 0]);
  const output = world.lines.join('\n');
  t('dry run: shows the exact phrase', output.includes(PHRASE), true);
  t('dry run: shows the subject', /newsletter\?/.test(output), true);
  t('dry run: no full address printed', /ana@example\.com|edu@example\.com/.test(output), false);
}

/* ── the locks ───────────────────────────────────────────── */
{
  const world = makeWorld();
  await rejects('--send without the phrase refuses', world.run({ send: true, phrase: '' }), /enviar para 2 contatos/);
  await rejects('a phrase for another count refuses', world.run({ send: true, phrase: 'enviar para 3 contatos' }), /enviar para 2 contatos/);
  t('refusals sent nothing', world.emails.length, 0);

  const noField = makeWorld({ properties: ['confirmed_at'] });
  await rejects('missing contact fields refuse, the answer could not be recorded', noField.run({ send: true, phrase: PHRASE }), /reconfirm_sent_at/);
  await rejects('no secret refuses', makeWorld().run({ send: true, phrase: PHRASE, secret: '' }), /NEWSLETTER_CONFIRM_SECRET/);

  for (const [name, probe] of [
    ['site rejects the token (another secret there)', () => ({ status: 400, body: '' })],
    ['page not deployed yet', () => ({ status: 404, body: '' })],
    ['some other page answers', () => ({ status: 200, body: 'hello' })],
  ]) {
    const dead = makeWorld();
    dead.probe = probe;
    await rejects(`dead links: ${name}`, dead.run({ send: true, phrase: PHRASE }), /link/);
    t(`dead links: ${name}: nothing sent`, dead.emails.length, 0);
  }
}

/* ── sending ─────────────────────────────────────────────── */
{
  const world = makeWorld();
  const result = await world.run({ send: true, phrase: PHRASE });
  t('send: only the active, unconfirmed and not yet asked', world.emails.map((e) => e.to[0]), ['ana@example.com', 'edu@example.com']);
  t('send: result', [result.sent, result.failed], [2, []]);
  t('send: each contact is marked, its status untouched', world.writes, [
    { id: 'contact-0001', body: { properties: { reconfirm_sent_at: '2030-01-15' } } },
    { id: 'contact-0005', body: { properties: { reconfirm_sent_at: '2030-01-15' } } },
  ]);
  t('send: one link checked on the live site first', world.probed.length, 1);
  t('send: stays under the rate limit', world.waits.length > 0 && world.waits.every((ms) => ms >= 200), true);
  t('send: links differ per person', new Set(world.emails.map((e) => e.text)).size, 2);
  const again = await world.run();
  t('second run finds nobody left to ask', [again.toAsk, again.alreadyAsked], [0, 3]);
  t('nobody to ask: --send ends cleanly', (await world.run({ send: true, phrase: 'enviar para 0 contatos' })).sent, 0);
}
{
  const bad = makeWorld();
  bad.failures.push({ when: (m, p) => p === '/emails', status: 422, data: { name: 'validation_error', message: 'Invalid `to` field' } });
  const result = await bad.run({ send: true, phrase: PHRASE });
  t('one bad address does not stop the others', [result.sent, result.failed.length], [1, 1]);
  t('the bad one is not marked as asked', bad.writes.map((w) => w.id), ['contact-0005']);

  const quota = makeWorld();
  quota.failures.push({ when: (m, p) => p === '/emails', status: 429, data: { name: 'daily_quota_exceeded', message: 'quota' } });
  const stopped = await quota.run({ send: true, phrase: PHRASE });
  t('an exhausted quota stops the run', [stopped.sent, stopped.failed.length, quota.emails.length], [0, 1, 0]);

  // Sent but not marked: going on would leave more people who could be asked twice.
  const unmarked = makeWorld();
  unmarked.failures.push({ when: (m) => m === 'PATCH', status: 500 });
  const half = await unmarked.run({ send: true, phrase: PHRASE });
  t('a failed mark stops the run and is reported', [unmarked.emails.length, half.sent, half.failed.length], [1, 1, 1]);
  const sameDay = await unmarked.run({ send: true, phrase: PHRASE });
  t('running again the same day repeats the same key and body, so Resend drops it',
    JSON.stringify(unmarked.emails[1]) === JSON.stringify(unmarked.emails[0]) && sameDay.sent, 2);

  const blind = makeWorld();
  blind.failures.push({ when: (m, p) => p.startsWith('/contacts/'), status: 500 });
  await rejects('an unreadable contact stops everything, never a partial list', blind.run(), /contact/);
  t('failure text has no full address', [...quota.lines, ...bad.lines].join('\n').includes('@example.com') && !/ana@|edu@/.test([...quota.lines, ...bad.lines].join('\n')), true);
}

/* ── contact fields ──────────────────────────────────────── */
{
  const world = makeWorld({ properties: ['signup_source'] });
  const missing = CONTACT_PROPERTIES.filter((k) => k !== 'signup_source');
  t('fields: dry run lists and creates nothing', [await ensureProperties(world.resend, { apply: false }), world.created], [{ missing, created: [] }, []]);
  t('fields: apply creates only the missing ones', (await ensureProperties(world.resend, { apply: true })).created, missing);
  t('fields: all text', world.created.every((p) => p.type === 'string'), true);
  world.failures.push({ when: (m) => m === 'POST', status: 500 });
  await rejects('fields: a failure is an error', ensureProperties(world.resend, { apply: true }), /signup_country/);
  const typed = makeWorld();
  typed.keys[0].type = 'number';
  await rejects('fields: wrong type is an error, values would be refused', ensureProperties(typed.resend, { apply: true }), /number/);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
