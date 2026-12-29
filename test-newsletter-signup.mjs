/* Tests for the newsletter signup: api/subscribe.js, api/confirm.js and the shared
   pieces behind them. Resend is an in-memory fake reached through an injected fetch, so
   nothing is sent and no network is touched. The properties under test: without the new
   secret the endpoint behaves exactly as before; with it, nobody becomes active without
   pressing the button, and no answer reveals who is already on the list. */
import { createSubscribeHandler } from './api/subscribe.js';
import { createConfirmHandler } from './api/confirm.js';
import { createConfirmToken, readConfirmToken } from './api/_confirm-token.js';
import { inboxOf } from './api/_inbox.js';
import { describeSource, describeCountry, describeBrowser } from './api/_signup-source.js';
import { buildConfirmationEmail, buildReconfirmationEmail } from './api/_confirm-email.js';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

/* Expected failures are logged by the handlers; keep them out of the test output but
   keep them readable, because what gets logged is itself checked. */
const logged = [];
console.error = (...args) => logged.push(args.map(String).join(' '));

/* ── fakes ───────────────────────────────────────────────── */

const SEGMENT = 'seg-newsletter';
const SECRET = 'a-test-secret-that-is-long-enough-0123456789';
const NOW = Date.UTC(2030, 0, 15, 12, 20, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SITE = 'https://www.example.test';

const ALL_PROPERTIES = ['signup_source', 'signup_country', 'signup_browser', 'confirmed_at', 'reconfirm_sent_at'];

function makeResend({ contacts = [], properties = ALL_PROPERTIES } = {}) {
  const store = new Map(structuredClone(contacts).map((c) => [c.id, { unsubscribed: false, segments: [SEGMENT], properties: {}, ...c }]));
  const calls = [];
  const emails = [];
  const idempotent = new Map();
  const failures = [];     // { when: (method, path) => boolean, status, body } consumed once
  let nextId = 1;
  const find = (key) => store.get(key) || [...store.values()].find((c) => c.email === key);
  const reply = (status, body) => ({ status, body });
  const labelled = (props) => Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { value: v, type: 'string' }]));
  const unknownProperty = (props) => Object.keys(props || {}).find((k) => !properties.includes(k));

  function route(method, path, body, headers) {
    const [, resource, rawKey, sub, subId] = path.split('?')[0].split('/');
    const key = rawKey && decodeURIComponent(rawKey);
    if (resource === 'emails' && method === 'POST') {
      const idemKey = headers['Idempotency-Key'];
      const payload = JSON.stringify(body);
      if (idempotent.has(idemKey)) {
        return idempotent.get(idemKey) === payload
          ? reply(200, { id: 'email-replayed' })
          : reply(409, { name: 'invalid_idempotent_request', message: 'modified body' });
      }
      idempotent.set(idemKey, payload);
      emails.push({ ...body, idemKey });
      return reply(200, { id: `email-${emails.length}` });
    }
    if (resource !== 'contacts') return reply(404, { name: 'not_found', message: 'no such endpoint' });
    if (method === 'POST' && !key) {
      if (find(body.email)) return reply(409, { name: 'validation_error', message: 'Contact already exists' });
      const unknown = unknownProperty(body.properties);
      if (unknown) return reply(422, { name: 'validation_error', message: `Property ${unknown} is not defined for ${body.email}` });
      const id = `contact-${String(nextId++).padStart(8, '0')}`;
      store.set(id, { id, email: body.email, unsubscribed: body.unsubscribed, segments: (body.segments || []).map((s) => s.id), properties: body.properties || {} });
      return reply(201, { object: 'contact', id });
    }
    const contact = find(key);
    if (!contact) return reply(404, { name: 'not_found', message: 'Contact not found' });
    if (sub === 'segments' && method === 'GET') return reply(200, { data: contact.segments.map((id) => ({ id })), has_more: false });
    if (sub === 'segments' && method === 'POST') { contact.segments.push(subId); return reply(200, { id: subId }); }
    if (method === 'GET') return reply(200, { id: contact.id, email: contact.email, unsubscribed: contact.unsubscribed, properties: labelled(contact.properties) });
    if (method === 'PATCH') {
      const unknown = unknownProperty(body.properties);
      if (unknown) return reply(422, { name: 'validation_error', message: `Property ${unknown} is not defined` });
      if (typeof body.unsubscribed === 'boolean') contact.unsubscribed = body.unsubscribed;
      contact.properties = { ...contact.properties, ...body.properties };
      return reply(200, { object: 'contact', id: contact.id });
    }
    return reply(405, { name: 'method_not_allowed' });
  }

  const fetchImpl = async (url, init = {}) => {
    const path = url.replace('https://api.resend.com', '');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const hit = failures.findIndex((f) => f.when(method, path));
    let result;
    if (hit >= 0) {
      const [failure] = failures.splice(hit, 1);
      if (failure.network) throw new Error('socket hang up');
      result = reply(failure.status, failure.body ?? { name: 'application_error', message: 'boom' });
    } else {
      result = route(method, path, body, init.headers || {});
    }
    const text = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    return { ok: result.status < 400, status: result.status, text: async () => text, json: async () => JSON.parse(text) };
  };
  return { fetchImpl, calls, emails, contacts: store, byEmail: (e) => find(e), failOnce: (f) => failures.push(f) };
}

function makeRes() {
  const res = { statusCode: 200, headers: {}, body: undefined };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.body = data; return res; };
  res.send = (data) => { res.body = data; return res; };
  return res;
}

const BASE_ENV = { RESEND_API_KEY: 'test-key', RESEND_AUDIENCE_ID: SEGMENT, SITE_URL: SITE };
const CONFIRM_ENV = { ...BASE_ENV, NEWSLETTER_CONFIRM_SECRET: SECRET };
const HEADERS = {
  'x-forwarded-for': '203.0.113.9',
  'x-vercel-ip-country': 'BR',
  'user-agent': 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Instagram 300.0.0.0',
};

/** A handler with its own clock; `slept` collects every wait it asked for. */
function makeSubscribe(resend, { env = CONFIRM_ENV, now = NOW, callMs = 0 } = {}) {
  const clock = { now, slept: [] };
  const handler = createSubscribeHandler({
    env, now: () => clock.now,
    fetchImpl: (...args) => { clock.now += callMs; return resend.fetchImpl(...args); },
    sleep: async (ms) => { clock.slept.push(ms); clock.now += ms; },
  });
  const post = async (body, headers = {}) => {
    const res = makeRes();
    await handler({ method: 'POST', headers: { ...HEADERS, ...headers }, body }, res);
    return res;
  };
  return { handler, post, clock };
}
const signup = (over = {}) => ({ email: 'ana@example.com', company: '', elapsed: 9000, path: '/blog/posts/um-post.html', ...over });

function makeConfirm(resend, { env = CONFIRM_ENV, now = NOW } = {}) {
  const handler = createConfirmHandler({ env, fetchImpl: resend.fetchImpl, now: () => now });
  const call = async (method, { token, body } = {}) => {
    const res = makeRes();
    await handler({ method, headers: HEADERS, url: `/api/confirm${token ? `?t=${token}` : ''}`, body }, res);
    return res;
  };
  return { get: (token) => call('GET', { token }), post: (token) => call('POST', { body: { t: token } }), call };
}
const tokenIn = (email) => decodeURIComponent(email.text.match(/\/api\/confirm\?t=([^\s]+)/)[1]);

/* ── without the secret: exactly the old endpoint ────────── */
{
  const seen = [];
  const answer = { status: 201, text: '{}' };
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return { ok: answer.status < 400, status: answer.status, text: async () => answer.text }; };
  const run = async (body, env = BASE_ENV) => {
    const handler = createSubscribeHandler({ env, fetchImpl, now: () => NOW, sleep: async () => { throw new Error('legacy mode must not wait'); } });
    const res = makeRes();
    await handler({ method: 'POST', headers: HEADERS, body }, res);
    return res;
  };
  const ok = await run({ email: ' Ana@Example.com ', company: '' });
  t('legacy: answers ok without "pending"', [ok.statusCode, ok.body], [200, { ok: true }]);
  t('legacy: one call, same endpoint', seen.map((c) => c.url), [`https://api.resend.com/audiences/${SEGMENT}/contacts`]);
  t('legacy: contact is active, same body as before', JSON.parse(seen[0].init.body), { email: 'ana@example.com', unsubscribed: false });
  t('legacy: no minimum time', (await run({ email: 'b@example.com' })).statusCode, 200);
  t('legacy: raw string body still parsed', (await run('{"email":"c@example.com"}')).statusCode, 200);
  t('legacy: empty secret counts as missing', (await run({ email: 'd@example.com' }, { ...BASE_ENV, NEWSLETTER_CONFIRM_SECRET: '  ' })).body, { ok: true });
  t('legacy: invalid email', (await run({ email: 'nope' })).body, { ok: false, error: 'Email inválido.' });
  const before = seen.length;
  t('legacy: honeypot fakes success', (await run({ email: 'e@example.com', company: 'x' })).body, { ok: true });
  t('legacy: honeypot never reaches Resend', seen.length, before);
  Object.assign(answer, { status: 409, text: '{"message":"exists"}' });
  t('legacy: duplicate is still a success', (await run({ email: 'f@example.com' })).body, { ok: true });
  Object.assign(answer, { status: 500, text: 'down' });
  t('legacy: Resend error is a 502', (await run({ email: 'g@example.com' })).statusCode, 502);
  t('legacy: missing key is a 500', (await run({ email: 'h@example.com' }, {})).statusCode, 500);
}

/* ── confirmed signup: new address ───────────────────────── */
{
  const resend = makeResend();
  const { post, clock } = makeSubscribe(resend);
  const res = await post(signup());
  t('new: tells the page to ask for confirmation', [res.statusCode, res.body], [200, { ok: true, pending: true }]);
  const contact = resend.byEmail('ana@example.com');
  t('new: contact starts unsubscribed', contact.unsubscribed, true);
  t('new: contact is in the newsletter segment', contact.segments, [SEGMENT]);
  t('new: origin stored, nothing else', contact.properties, { signup_source: '/blog/posts/um-post.html', signup_country: 'BR', signup_browser: 'instagram' });
  t('new: exactly one email, to that address', resend.emails.map((e) => e.to), [['ana@example.com']]);
  t('new: neither the IP nor the user agent is sent anywhere', /203\.0\.113\.9|AppleWebKit/.test(JSON.stringify(resend.calls)), false);
  t('new: the link points at the site, not at the request host', resend.emails[0].text.includes(`${SITE}/api/confirm?t=`), true);
  const link = tokenIn(resend.emails[0]);
  t('new: the link shows no address, plain or encoded', /ana|example/.test(link + Buffer.from(link, 'base64url').toString('latin1')), false);
  t('new: the link names the address and the day', readConfirmToken(link, SECRET, NOW), { ok: true, email: 'ana@example.com', issuedOn: '2030-01-15' });
  t('new: works for seven days, whatever the hour it was sent', [readConfirmToken(link, SECRET, NOW + 7 * DAY).ok, readConfirmToken(link, SECRET, NOW + 8 * DAY).reason], [true, 'expired']);
  t('new: answer is held to three seconds', clock.slept, [3000]);
}

/* ── no answer reveals membership ────────────────────────── */
{
  const states = {
    unknown: [],
    pending: [{ id: 'contact-pending1', email: 'ana@example.com', unsubscribed: true }],
    active: [{ id: 'contact-active01', email: 'ana@example.com', unsubscribed: false }],
    confirmed: [{ id: 'contact-confirm1', email: 'ana@example.com', properties: { confirmed_at: '2030-01-01' } }],
    left: [{ id: 'contact-left0001', email: 'ana@example.com', unsubscribed: true, properties: { confirmed_at: '2030-01-01' } }],
  };
  const outcomes = {};
  for (const [name, contacts] of Object.entries(states)) {
    const resend = makeResend({ contacts });
    const { post, clock } = makeSubscribe(resend, { callMs: 400 });
    const res = await post(signup());
    outcomes[name] = JSON.stringify([res.statusCode, res.body, res.headers, clock.now - NOW, resend.emails.length, resend.emails[0].subject]);
    if (contacts.length) t(`${name}: status is left alone until confirmed`, resend.byEmail('ana@example.com').unsubscribed, contacts[0].unsubscribed ?? false);
  }
  t('same answer, total time and email whatever the state', new Set(Object.values(outcomes)).size, 1);
  t('and the total time is the floor', JSON.parse(outcomes.unknown)[3], 3000);

  // When email sending is down (an exhausted quota, for instance) everyone fails alike.
  const failed = {};
  for (const [name, contacts] of Object.entries(states)) {
    const resend = makeResend({ contacts });
    resend.failOnce({ when: (m, p) => p === '/emails', status: 429, body: { name: 'daily_quota_exceeded', message: 'quota' } });
    const res = await makeSubscribe(resend).post(signup());
    failed[name] = JSON.stringify([res.statusCode, res.body]);
  }
  t('same failure whatever the state', new Set(Object.values(failed)).size, 1);
  t('a failed email is an error, not a silent success', JSON.parse(failed.unknown)[0], 502);
}

/* ── repeated signups ────────────────────────────────────── */
{
  const resend = makeResend();
  const { post, clock } = makeSubscribe(resend);
  await post(signup());
  const again = await post(signup());
  t('repeat on the same day: same answer', again.body, { ok: true, pending: true });
  clock.now = Date.UTC(2030, 0, 16, 2, 59, 0);   // 23:59 in São Paulo, already the 16th in UTC
  await post(signup());
  t('repeat on the same day: no second email', resend.emails.length, 1);
  t('repeat: still one contact', resend.contacts.size, 1);
  clock.now = Date.UTC(2030, 0, 16, 3, 1, 0);
  await post(signup());
  t('repeat the next day: a fresh link goes out', resend.emails.length, 2);

  // The email went out but the contact could not be written: trying again repairs it.
  const halfway = makeResend();
  halfway.failOnce({ when: (m, p) => m === 'POST' && p === '/contacts', status: 500 });
  const third = makeSubscribe(halfway);
  t('contact not written: 502', (await third.post(signup())).statusCode, 502);
  t('contact not written: the second try succeeds without a second email', [(await third.post(signup())).statusCode, halfway.contacts.size, halfway.emails.length], [200, 1, 1]);
  t('contact not written: and the first link works', (await makeConfirm(halfway).post(tokenIn(halfway.emails[0]))).statusCode, 200);

  // Email text changed by a deploy on the same day: Resend refuses the replay.
  const changed = makeResend();
  const second = makeSubscribe(changed);
  await second.post(signup());
  changed.failOnce({ when: (m, p) => p === '/emails', status: 409, body: { name: 'invalid_idempotent_request', message: 'modified' } });
  t('repeat with a changed text counts as already sent', (await second.post(signup())).statusCode, 200);

  // Two tabs at once: the second create finds the contact the first one made.
  const race = makeResend({ contacts: [{ id: 'contact-race0001', email: 'ana@example.com', unsubscribed: true }] });
  race.failOnce({ when: (m, p) => m === 'GET' && p.startsWith('/contacts/'), status: 404 });
  t('race on create is resolved, not an error', (await makeSubscribe(race).post(signup())).statusCode, 200);
  t('race: still one contact', race.contacts.size, 1);
}

/* ── one inbox, many spellings ───────────────────────────── */
{
  t('inbox: a tag leads to the same one', inboxOf('ana+news@example.com'), 'ana@example.com');
  t('inbox: only the first plus counts', inboxOf('ana+a+b@example.com'), 'ana@example.com');
  t('inbox: Gmail ignores dots and has two names', [inboxOf('a.n.a+x@gmail.com'), inboxOf('ana@googlemail.com')], ['ana@gmail.com', 'ana@gmail.com']);
  t('inbox: dots count everywhere else', inboxOf('a.na@example.com'), 'a.na@example.com');
  t('inbox: a name that is only a tag is left alone', inboxOf('+x@example.com'), '+x@example.com');

  const resend = makeResend();
  const first = await makeSubscribe(resend).post(signup());
  // Every signup below lands on a different function instance and a different caller.
  for (let i = 0; i < 20; i++) {
    const res = await makeSubscribe(resend, { callMs: 100 }).post(signup({ email: `ana+${i}@example.com` }), { 'x-forwarded-for': `192.0.2.${i}` });
    if (JSON.stringify(res) !== JSON.stringify(first)) t(`tag ${i}: same answer as any signup`, res, first);
  }
  t('tags: twenty signups, still one email', resend.emails.length, 1);
  t('tags: no contact was created for them, not even for a moment', [resend.contacts.size, resend.calls.filter((c) => c.method === 'POST' && c.path === '/contacts').length], [1, 1]);
  t('tags: another inbox is not affected', [(await makeSubscribe(resend).post(signup({ email: 'bia@example.com' }))).statusCode, resend.emails.length], [200, 2]);
  await makeSubscribe(resend, { now: NOW + DAY }).post(signup({ email: 'ana+news@example.com' }));
  t('tags: the next day the tagged address can sign up as typed', [resend.emails.at(-1).to, resend.byEmail('ana+news@example.com')?.unsubscribed], [['ana+news@example.com'], true]);
  t('tags: the key sent to Resend shows no address', resend.emails.some((e) => /ana|bia|example/.test(e.idemKey)), false);

  const busy = makeResend();
  busy.failOnce({ when: (m, p) => p === '/emails', status: 409, body: { name: 'concurrent_idempotent_requests', message: 'in progress' } });
  t('two at the same moment: the second one stops there', [(await makeSubscribe(busy).post(signup())).body, busy.contacts.size], [{ ok: true, pending: true }, 0]);
}

/* ── the form without JavaScript ─────────────────────────── */
{
  const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
  const isPage = (res) => [res.headers['content-type'], /^<!DOCTYPE html>/.test(res.body), /<form|<script/.test(res.body)];
  const resend = makeResend();
  const refused = await makeSubscribe(resend).post({ email: 'ana@example.com', company: '' }, FORM);
  t('form post: a page that says what is missing', [refused.statusCode, ...isPage(refused), refused.body.includes('precisa de JavaScript')], [400, 'text/html; charset=utf-8', true, false, true]);
  t('form post: with a way back', refused.body.includes('href="/#newsletter"'), true);
  t('form post: nothing is written', resend.calls.length, 0);
  const typo = await makeSubscribe(resend).post({ email: '"><script>x</script>', company: '' }, FORM);
  t('form post: a bad address is a page too, and is not echoed', [typo.statusCode, ...isPage(typo), typo.body.includes('Email inválido')], [400, 'text/html; charset=utf-8', true, false, true]);
  const old = await makeSubscribe(makeResend(), { env: BASE_ENV }).post({ email: 'ana@example.com', company: '' }, FORM);
  t('form post without the secret: still tries, and answers with a page', isPage(old), ['text/html; charset=utf-8', true, false]);
  const broken = await makeSubscribe(resend, { env: {} }).post({ email: 'ana@example.com' }, FORM);
  t('form post: an outage is a page too', [broken.statusCode, ...isPage(broken)], [500, 'text/html; charset=utf-8', true, false]);
  const { post } = makeSubscribe(resend);
  let limited;
  for (let i = 0; i < 6; i++) limited = await post({ email: 'nope' }, FORM);
  t('form post: the limit is a page too', [limited.statusCode, ...isPage(limited)], [429, 'text/html; charset=utf-8', true, false]);
  const script = await makeSubscribe(makeResend()).post(signup({ elapsed: 1 }), { 'content-type': 'application/json' });
  t('the script keeps getting JSON', [script.statusCode, script.body.ok], [400, false]);
}

/* ── refusals ────────────────────────────────────────────── */
{
  const resend = makeResend();
  const { post, handler } = makeSubscribe(resend);
  t('honeypot answer looks like the real one', (await post(signup({ company: 'ACME' }), { 'x-forwarded-for': '198.51.100.1' })).body, { ok: true, pending: true });
  const fast = await post(signup({ elapsed: 400 }), { 'x-forwarded-for': '198.51.100.2' });
  t('too fast is refused with a reason', [fast.statusCode, fast.body.ok, typeof fast.body.error], [400, false, 'string']);
  for (const elapsed of [undefined, null, 'abc', -5, Infinity, '']) {
    t(`missing or nonsense time refused: ${elapsed}`, (await post(signup({ elapsed }), { 'x-forwarded-for': `198.51.100.${10 + Math.floor(Math.random() * 200)}` })).statusCode, 400);
  }
  for (const [i, email] of ['nope', 'a@b', 'Ana <ana@example.com>', 'a@b.com,c', `${'x'.repeat(250)}@example.com`, { $ne: 1 }].entries()) {
    t(`bad address refused: ${JSON.stringify(email).slice(0, 30)}`, (await post(signup({ email }), { 'x-forwarded-for': `192.0.2.${i + 1}` })).body, { ok: false, error: 'Email inválido.' });
  }
  t('refusals never reach Resend', resend.calls.length, 0);

  const wrong = makeRes();
  await handler({ method: 'GET', headers: HEADERS }, wrong);
  t('GET is not allowed', [wrong.statusCode, wrong.headers.allow], [405, 'POST']);

  const limited = [];
  for (let i = 0; i < 6; i++) limited.push((await post(signup(), { 'x-forwarded-for': '203.0.113.77' })).statusCode);
  t('sixth request from one address is limited', limited, [200, 200, 200, 200, 200, 429]);

  // A body the platform cannot parse throws on access.
  const broken = { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.78' }, get body() { throw new Error('Invalid JSON'); } };
  const res = makeRes();
  await handler(broken, res);
  t('malformed body is a 400, not a crash', res.statusCode, 400);

  const weak = await makeSubscribe(makeResend(), { env: { ...BASE_ENV, NEWSLETTER_CONFIRM_SECRET: 'short' } }).post(signup());
  t('a weak secret is an error, never a silent return to the old flow', weak.statusCode, 500);
}

/* ── Resend trouble ──────────────────────────────────────── */
{
  const cases = [
    ['lookup fails', { when: (m, p) => m === 'GET' && p.startsWith('/contacts/'), status: 500 }],
    ['create fails', { when: (m, p) => m === 'POST' && p === '/contacts', status: 500 }],
    ['network drops', { when: () => true, network: true }],
  ];
  for (const [name, failure] of cases) {
    const resend = makeResend();
    resend.failOnce(failure);
    const res = await makeSubscribe(resend).post(signup());
    t(`${name}: 502`, res.statusCode, 502);
    t(`${name}: nobody was made active`, [...resend.contacts.values()].some((c) => !c.unsubscribed), false);
  }
  // Resend rejects the WHOLE contact when a property key was never created there.
  logged.length = 0;
  const bare = makeResend({ properties: [] });
  t('undefined properties never cost a signup', (await makeSubscribe(bare).post(signup())).statusCode, 200);
  t('undefined properties: contact exists, inactive, unlabelled', [bare.byEmail('ana@example.com').unsubscribed, bare.byEmail('ana@example.com').properties], [true, {}]);
  t('undefined properties: the problem is logged', logged.some((l) => /propert/i.test(l)), true);
  t('logs never contain an address', logged.some((l) => l.includes('ana@example.com')), false);
}

/* ── token ───────────────────────────────────────────────── */
{
  const make = (over = {}) => createConfirmToken({ email: 'ana@example.com', issuedOn: '2030-01-15', expiresAt: NOW + DAY, secret: SECRET, ...over });
  const token = make();
  t('token: valid', readConfirmToken(token, SECRET, NOW), { ok: true, email: 'ana@example.com', issuedOn: '2030-01-15' });
  t('token: the same input gives the same token, so Resend sees a repeat', make(), token);
  t('token: safe in a URL as it is', encodeURIComponent(token), token);
  t('token: expired', readConfirmToken(token, SECRET, NOW + 2 * DAY), { ok: false, reason: 'expired' });
  t('token: wrong secret', readConfirmToken(token, `${SECRET}x`, NOW).reason, 'invalid');
  const flipped = [...token].map((c, i) => token.slice(0, i) + (c === 'A' ? 'B' : 'A') + token.slice(i + 1));
  t('token: changing any one character breaks it', flipped.filter((x) => readConfirmToken(x, SECRET, NOW).ok), []);
  t('token: so does adding or cutting one', [`${token}x`, `${token}xxxx`, token.slice(0, -1), token.slice(1)].filter((x) => readConfirmToken(x, SECRET, NOW).ok), []);
  t('token: longest and accented addresses survive', ['é'.repeat(242) + '@example.com', 'joão@example.com'].map((email) => readConfirmToken(make({ email }), SECRET, NOW).email.length), [254, 16]);
  for (const bad of ['', 'x', undefined, null, 42, {}, [token], `${token}.x`, 'a.b.c', '../../x', 'a'.repeat(100), 'a'.repeat(5000)]) {
    t(`token: garbage is invalid, never a crash: ${String(bad).slice(0, 20)}`, readConfirmToken(bad, SECRET, NOW), { ok: false, reason: 'invalid' });
  }
}

/* ── confirming ──────────────────────────────────────────── */
{
  const resend = makeResend();
  await makeSubscribe(resend).post(signup());
  const token = tokenIn(resend.emails[0]);
  const { get, post, call } = makeConfirm(resend);

  const before = resend.calls.length;
  const page = await get(token);
  await call('HEAD', { token });
  t('GET shows a page with a POST form', [page.statusCode, /<form[^>]+method="post"/.test(page.body), page.body.includes(token)], [200, true, true]);
  t('GET is html, uncached and unindexed', [page.headers['content-type'], page.headers['cache-control'], page.headers['x-robots-tag']], ['text/html; charset=utf-8', 'no-store', 'noindex, nofollow']);
  t('GET and HEAD touch nothing, so a scanner cannot confirm', resend.calls.length, before);
  t('still inactive after a GET', resend.byEmail('ana@example.com').unsubscribed, true);
  t('page has no script', /<script/i.test(page.body), false);

  const done = await post(token);
  const contact = resend.byEmail('ana@example.com');
  t('POST activates', [done.statusCode, contact.unsubscribed], [200, false]);
  t('POST records the day', contact.properties.confirmed_at, '2030-01-15');
  t('POST keeps where the signup came from', contact.properties.signup_source, '/blog/posts/um-post.html');
  t('confirming twice is fine', [(await post(token)).statusCode, contact.unsubscribed, contact.segments], [200, false, [SEGMENT]]);
  t('result page has no form left', /<form/.test(done.body), false);
}
{
  const contacts = [{ id: 'contact-00000009', email: 'z@example.com', unsubscribed: true, segments: ['seg-other'] }];
  const sign = (over = {}) => createConfirmToken({ email: 'z@example.com', issuedOn: '2030-01-15', expiresAt: NOW + DAY, secret: SECRET, ...over });

  const other = makeResend({ contacts });
  t('contact known from another list joins this one', [(await makeConfirm(other).post(sign())).statusCode, other.byEmail('z@example.com').segments], [200, ['seg-other', SEGMENT]]);

  const resend = makeResend({ contacts });
  const confirm = makeConfirm(resend);
  const late = await confirm.post(sign({ expiresAt: NOW - 1 }));
  t('expired: refused with a way back', [late.statusCode, late.body.includes('/#newsletter')], [410, true]);
  t('expired on GET too', (await confirm.get(sign({ expiresAt: NOW - 1 }))).statusCode, 410);
  t('tampered: refused', (await confirm.post(`${sign()}x`)).statusCode, 400);
  t('no token at all: refused', [(await confirm.get()).statusCode, (await confirm.post()).statusCode], [400, 400]);
  t('refused tokens never reach Resend', resend.calls.length, 0);
  t('markup in a token is not echoed', (await confirm.get('%22%3E%3Cscript%3Ealert(1)%3C/script%3E')).body.includes('<script'), false);
  t('deleted contact: link no longer valid', (await confirm.post(sign({ email: 'deleted@example.com' }))).statusCode, 410);

  for (const [name, failure] of [
    ['lookup', { when: (m, p) => m === 'GET' && !p.includes('/segments'), status: 500 }],
    ['segments', { when: (m, p) => p.includes('/segments'), status: 500 }],
    ['update', { when: (m) => m === 'PATCH', status: 500 }],
    ['network', { when: () => true, network: true }],
  ]) {
    const flaky = makeResend({ contacts });
    flaky.failOnce(failure);
    const res = await makeConfirm(flaky).post(sign());
    t(`Resend ${name} error: 502 with the button to try again`, [res.statusCode, res.body.includes('<form')], [502, true]);
    t(`Resend ${name} error: a second press works`, [(await makeConfirm(flaky).post(sign())).statusCode, flaky.byEmail('z@example.com').unsubscribed], [200, false]);
  }

  const bare = makeResend({ contacts, properties: [] });
  t('undefined confirmed_at does not block activation', [(await makeConfirm(bare).post(sign())).statusCode, bare.byEmail('z@example.com').unsubscribed], [200, false]);
  t('no secret configured: unavailable, nothing changes', (await makeConfirm(makeResend({ contacts }), { env: BASE_ENV }).post(sign())).statusCode, 503);
  const put = await confirm.call('PUT');
  t('other methods refused', [put.statusCode, put.headers.allow], [405, 'GET, HEAD, POST']);
}

/* ── an old link never undoes an unsubscribe ─────────────── */
{
  const start = async () => {
    const resend = makeResend();
    await makeSubscribe(resend).post(signup());
    const link = tokenIn(resend.emails[0]);
    await makeConfirm(resend, { now: NOW + DAY }).post(link);
    return { resend, link, ana: resend.byEmail('ana@example.com') };
  };
  const { resend, link, ana } = await start();
  t('left: was active after confirming', [ana.unsubscribed, ana.properties.confirmed_at], [false, '2030-01-16']);
  ana.unsubscribed = true;                       // the unsubscribe link in an edition
  const writesBefore = resend.calls.filter((c) => c.method !== 'GET').length;
  const page = await makeConfirm(resend, { now: NOW + 3 * DAY }).post(link);
  t('left: the old link does not bring them back', ana.unsubscribed, true);
  t('left: and nothing at all is written', resend.calls.filter((c) => c.method !== 'GET').length, writesBefore);
  t('left: the page says how to subscribe again', [page.statusCode, page.body.includes('href="/#newsletter"'), /coloque seu email/i.test(page.body), /<form/.test(page.body), page.body.includes('—')], [410, true, true, false, false]);

  await makeSubscribe(resend, { now: NOW + 3 * DAY }).post(signup());
  const back = await makeConfirm(resend, { now: NOW + 3 * DAY }).post(tokenIn(resend.emails.at(-1)));
  t('left: signing up again works, with the new link', [back.statusCode, ana.unsubscribed], [200, false]);

  // Confirmed, left and clicked again, all on one day: the dates are equal.
  const sameDay = makeResend();
  await makeSubscribe(sameDay).post(signup());
  await makeConfirm(sameDay).post(tokenIn(sameDay.emails[0]));
  sameDay.byEmail('ana@example.com').unsubscribed = true;
  t('left on the same day: the link stays dead', [(await makeConfirm(sameDay).post(tokenIn(sameDay.emails[0]))).statusCode, sameDay.byEmail('ana@example.com').unsubscribed], [410, true]);

  // Never confirmed, or confirmed long before this link: the button does its job.
  for (const [name, properties] of [['never confirmed', {}], ['confirmed before this link was sent', { confirmed_at: '2029-12-31' }]]) {
    const other = makeResend({ contacts: [{ id: 'contact-00000007', email: 'ana@example.com', unsubscribed: true, properties }] });
    await makeSubscribe(other).post(signup());
    t(`${name}: activates`, [(await makeConfirm(other).post(tokenIn(other.emails[0]))).statusCode, other.byEmail('ana@example.com').unsubscribed], [200, false]);
  }
}

/* ── where a signup came from ────────────────────────────── */
t('source: page path', describeSource({ path: '/blog/posts/2030-01-01-x.html' }), '/blog/posts/2030-01-01-x.html');
t('source: utm wins over path', describeSource({ path: '/', utm: { source: 'Instagram', medium: 'bio' } }), 'instagram/bio');
t('source: all three parts', describeSource({ utm: { source: 'instagram', medium: 'stories', campaign: 'Março 2030' } }), 'instagram/stories/mar-o-2030');
t('source: medium without source is ignored', describeSource({ path: '/', utm: { medium: 'bio' } }), '/');
t('source: disallowed characters never survive', /^[a-z0-9/._-]*$/.test(describeSource({ utm: { source: '<img src=x>"\'\n=cmd()', medium: '${x}' } })), true);
t('source: a utm part cannot fake a path or a second part', describeSource({ utm: { source: '/a/b' } }), 'a-b');
t('source: length is bounded', describeSource({ path: `/${'a'.repeat(900)}` }).length <= 120, true);
t('source: utm length is bounded', describeSource({ utm: { source: 'a'.repeat(900), medium: 'b'.repeat(900), campaign: 'c'.repeat(900) } }).length <= 124, true);
for (const bad of [{}, { path: 'blog' }, { path: 5 }, { utm: 'x' }, { utm: { source: {} } }, { path: null, utm: null }]) {
  t(`source: unusable input is "unknown": ${JSON.stringify(bad)}`, describeSource(bad), 'unknown');
}
t('country: two letters', [describeCountry('BR'), describeCountry('br'), describeCountry('Brazil'), describeCountry(undefined), describeCountry(['BR', 'US'])], ['BR', 'BR', 'unknown', 'unknown', 'unknown']);
const UA = {
  chrome: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  edge: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0',
  opera: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 OPR/120',
  samsung: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0 Mobile Safari/537.36',
  safari: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  firefox: 'Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/140.0',
  facebook: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 [FBAN/FBIOS;FBAV/400.0]',
  automated: 'python-requests/2.32',
  other: 'SomethingElse/1.0',
};
for (const [family, ua] of Object.entries(UA)) t(`browser: ${family}`, describeBrowser(ua), family);
t('browser: headless is automated', describeBrowser(UA.chrome.replace('Chrome/', 'HeadlessChrome/')), 'automated');
t('browser: missing header', describeBrowser(undefined), 'unknown');

/* ── the emails ──────────────────────────────────────────── */
for (const [name, build] of [['confirmation', buildConfirmationEmail], ['reconfirmation', buildReconfirmationEmail]]) {
  const url = `${SITE}/api/confirm?t=abc.def.ghi`;
  const mail = build({ confirmUrl: url });
  t(`${name}: no em dash anywhere`, /—|&mdash;/.test(mail.subject + mail.text + mail.html), false);
  t(`${name}: link in both versions`, [mail.text.includes(url), mail.html.includes(`href="${url}"`)], [true, true]);
  t(`${name}: subject fits a phone`, mail.subject.length > 0 && mail.subject.length <= 50, true);
  t(`${name}: no remote images or scripts`, /<img|<script|<link/i.test(mail.html), false);
  t(`${name}: every sentence of the text is in the html`, mail.text.split('\n').filter((l) => l && !l.startsWith('http')).every((l) => mail.html.replace(/&quot;/g, '"').includes(l.replace(/:$/, ''))), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
