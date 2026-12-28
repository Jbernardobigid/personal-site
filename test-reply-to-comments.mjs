/* Tests for the comment auto-reply: what counts as a trigger, the webhook signature,
   retries, and that a direct message's content never survives. */
import crypto from 'crypto';
import { anonymousSender, checkSignature, countSignature, extractComments, failedReplies, matchTrigger, openEnvelope, withRetries } from './reply-to-comments.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

t('keyword inside a sentence', matchTrigger('Quero o CENSO!')?.keyword, 'censo');
t('part of another word is not a trigger', matchTrigger('recenseamento'), null);
t('empty comment', matchTrigger(''), null);

const body = { entry: [{ id: '1', changes: [{ field: 'comments', value: { id: 'c1', text: 'censo' } }, { field: 'likes', value: {} }] }, { id: '2', changes: [{ field: 'comments', value: { id: 'c2', text: 'censo' } }] }] };
t('only comments on this account', extractComments(body, '1').map((c) => c.id), ['c1']);
t('no payload means no comments', extractComments(null, '1'), []);

const secret = 'app-secret';
const raw = Buffer.from(JSON.stringify(body));
const good = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
t('valid signature', checkSignature(raw, good, secret), 'ok');
t('changed body', checkSignature(Buffer.concat([raw, Buffer.from(' ')]), good, secret), 'mismatch');
t('garbage header does not throw', checkSignature(raw, 'x', secret), 'mismatch');
t('no header', checkSignature(raw, undefined, secret), 'missing');
t('no secret configured', checkSignature(raw, good, undefined), 'no-secret');

const opened = openEnvelope({ envelope: 1, raw: raw.toString('base64'), signature: good }, secret);
t('envelope: body and signature', [opened.payload, opened.signature], [body, 'ok']);
t('envelope with only DM senders', openEnvelope({ envelope: 1, dmSenders: [{ id: '9', at: 1 }, {}] }, secret), { payload: null, signature: 'not-checked', dmSenders: [{ id: '9', at: 1 }] });
t('bare Meta body still works', openEnvelope(body, secret).payload, body);

t('same sender, same code', anonymousSender('9', secret) === anonymousSender(9, secret), true);
t('the code does not contain the id', anonymousSender('123456789', secret).includes('123456789'), false);
t('another secret, another code', anonymousSender('9', secret) === anonymousSender('9', 'other'), false);

const at = new Date('2026-01-02T03:04:05Z');
t('signature totals', countSignature(countSignature({ since: 'x' }, 'ok', at), 'mismatch', at), { since: 'x', ok: 1, mismatch: 1, lastNotOkAt: at.toISOString() });

const flaky = (failures, permanent) => { let n = 0; return async () => { if (n++ < failures) throw Object.assign(new Error('down'), { permanent }); return n; }; };
const quick = { delays: [1, 1], wait: async () => {} };
t('recovers on the third try', await withRetries(flaky(2), quick), 3);
t('gives up after three', await withRetries(flaky(3), quick).catch((e) => e.message), 'down');
let tries = 0;
await withRetries(async () => { tries++; throw Object.assign(new Error('refused'), { permanent: true }); }, quick).catch(() => {});
t('a refusal is not retried', tries, 1);
t('failed replies are counted, skipped ones are not', failedReplies([{ sent: true }, { skipped: 'x' }, { error: 'y' }]).length, 1);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
