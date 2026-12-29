/* Tests for failure alerts: no secrets in the email, no flood, and no silence either. */
import { buildAlert, decide, failureKey, redact } from './pipeline-alert.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

t('secret values are removed', redact('bad token abcdefgh12 here', { X_TOKEN: 'abcdefgh12', HOME: 'here' }), 'bad token *** here');
t('empty or tiny values do not blank the message', redact('a b', { A_KEY: '', B_KEY: 'b' }), 'a b');

const base = { workflowId: 'w', node: 'n', message: 'post 123 failed at https://a.b/c?x=1' };
t('same failure with other numbers and links', failureKey(base) === failureKey({ ...base, message: 'post 98 failed at https://z.y/' }), true);
t('another message is another failure', failureKey(base) === failureKey({ ...base, message: 'token expired' }), false);
t('another workflow is another failure', failureKey(base) === failureKey({ ...base, workflowId: 'v' }), false);

const H = 3_600_000;
const a = decide({}, 'k', 100 * H);
t('first time: send', a.send, true);
const b = decide(a.state, 'k', 101 * H);
t('an hour later: quiet', b.send, false);
const c = decide(b.state, 'k', 125 * H);
t('a day later: send again, with the count', [c.send, c.repeats], [true, 1]);
t('another failure is not held back', decide(b.state, 'other', 101 * H).send, true);
t('old failures are forgotten', Object.keys(decide(a.state, 'z', 100 * H + 31 * 24 * H).state), ['z']);
t('state is not mutated', a.state.k.repeats, 0);

const mail = buildAlert({ workflow: 'Teste', workflowId: 'w', executionId: '7', node: 'Etapa', message: 'x'.repeat(5000) }, 3);
t('email names workflow, step, repeats and links to the run', ['Teste', 'Etapa', '3 vez(es)', '/workflow/w/executions/7'].every((s) => mail.text.includes(s)), true);
t('long messages are cut', mail.text.length < 2000, true);
t('nothing known still makes a usable email', buildAlert({}, 0).text.includes('Sem mensagem de erro.'), true);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
