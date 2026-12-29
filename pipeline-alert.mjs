/**
 * pipeline-alert.mjs
 * Emails a failure of any n8n workflow that has "Pipeline: failure alert" as its error
 * workflow. n8n's SSH node reports success even when a script exits 1, so failures used
 * to be visible only to someone reading execution logs.
 *
 * The same failure is emailed at most once a day, with a count of the repeats in
 * between: a job that runs every 15 minutes must not send 60 emails.
 *
 * Usage:
 *   echo '{"workflow":"...","workflowId":"...","executionId":"1","node":"...","message":"..."}' | node pipeline-alert.mjs
 *   (add --dry-run to print the email instead)
 */

import './load-env.mjs';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { igDataDir } from './ig-data-dir.mjs';

export const ALERT_TO = 'jorge.mbernardo@gmail.com';
const N8N_URL = 'https://n8n.jorgebernardo.tech';
const REPEAT_AFTER_MS = 24 * 3_600_000;
const FORGET_AFTER_MS = 30 * 24 * 3_600_000;
const MAX_MESSAGE = 1500;
const MIN_SECRET_LENGTH = 8;
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD)$/;

/** Removes any secret from .env that ended up inside an error message. */
export function redact(text, env = process.env) {
  return Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && value && value.length >= MIN_SECRET_LENGTH)
    .reduce((out, [, value]) => out.split(value).join('***'), String(text ?? ''));
}

/** Two failures are "the same" when only ids, dates, numbers or links differ. */
export function failureKey({ workflowId, workflow, node, message }) {
  const shape = String(message ?? '')
    .replace(/https?:\/\/\S+/g, 'URL')
    .replace(/[0-9a-f]{8,}/gi, 'ID')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
  return crypto.createHash('sha256').update([workflowId ?? workflow, node, shape].join('|')).digest('hex').slice(0, 24);
}

/** Decides whether to email now. Returns { send, repeats, state } without mutating state. */
export function decide(state, key, now) {
  const kept = Object.fromEntries(Object.entries(state).filter(([, v]) => now - v.lastSeen < FORGET_AFTER_MS));
  const known = kept[key];
  const send = !known || now - known.lastSent >= REPEAT_AFTER_MS;
  const repeats = known?.repeats ?? 0;
  const next = send
    ? { lastSent: now, lastSeen: now, repeats: 0 }
    : { ...known, lastSeen: now, repeats: repeats + 1 };
  return { send, repeats, state: { ...kept, [key]: next } };
}

export function buildAlert(failure, repeats) {
  const link = failure.workflowId && failure.executionId
    ? `${N8N_URL}/workflow/${failure.workflowId}/executions/${failure.executionId}` : N8N_URL;
  const lines = [
    `O fluxo "${failure.workflow ?? 'desconhecido'}" falhou${failure.node ? ` na etapa "${failure.node}"` : ''}.`,
    '',
    redact(failure.message || 'Sem mensagem de erro.').slice(0, MAX_MESSAGE),
    '',
    ...(repeats ? [`O mesmo erro se repetiu ${repeats} vez(es) desde o último aviso.`, ''] : []),
    `Detalhes no n8n: ${link}`,
    '',
    'O mesmo erro gera no máximo um e-mail por dia.',
  ];
  return { subject: `Falha: ${failure.workflow ?? 'n8n'}`, text: lines.join('\n') };
}

const loadState = (file) => {
  if (!fs.existsSync(file)) return {};
  // An unreadable state file must not silence alerts: start over and send.
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
};

async function sendEmail({ subject, text }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'IG Pipeline <onboarding@resend.dev>', to: [ALERT_TO], subject, text }),
  });
  if (!res.ok) throw new Error(`alert email not sent: Resend HTTP ${res.status}`);
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const failure = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const file = path.join(igDataDir(), 'alerts.json');
  const { send, repeats, state } = decide(loadState(file), failureKey(failure), Date.now());
  const mail = buildAlert(failure, repeats);
  if (process.argv.includes('--dry-run')) { console.log(`[dry-run] send=${send}\n${mail.subject}\n\n${mail.text}`); return; }
  if (send) await sendEmail(mail);   // state is saved only after the email went out
  fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
  console.log(send ? 'Alert emailed.' : `Same failure as earlier today (${repeats + 1} repeat(s)); no email.`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exit(1);
  });
}
