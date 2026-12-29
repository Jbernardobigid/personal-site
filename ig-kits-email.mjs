/**
 * ig-kits-email.mjs
 * Tells Jorge that the week's Reel kits are ready, with a link that opens each card.
 * Runs right after ig-kits.mjs. It lists whatever is in Notion, so if one kit failed he
 * still hears about the others, and running again only sends when there is a new kit.
 *
 * Usage:  node ig-kits-email.mjs [--dry-run] [--week YYYY-MM-DD]
 *   --dry-run  prints the email; nothing is sent or remembered
 *   --week     any day of the week the kits are for. Default: the coming one
 *
 * Requires: NOTION_API_KEY, NOTION_IG_DB_ID, RESEND_API_KEY. Optional: IG_ALERT_TO.
 */

import './load-env.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { shiftDay } from './ig-account-metrics.mjs';
import { igDataDir } from './ig-data-dir.mjs';
import { kitPrefix } from './ig-kit-card.mjs';
import { failureLine, parseArgs } from './ig-kits.mjs';
import { sendWithResend } from './ig-outlier.mjs';
import { dayMonth } from './ig-review-blocks.mjs';
import { getDate, getSelect, getTitle, queryDatabase } from './notion-api.mjs';

const BANK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cycling-topics-bank.json');
const REMEMBERED_WEEKS = 8;
const HOW_TO = 'Em cada card: escolha um gancho, grave as cenas e poste pelo celular com a legenda que está lá. Não precisa aprovar. O dia é uma sugestão.';

/* ── the email ─────────────────────────────────────────────── */

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const noDashes = (text) => String(text).replace(/\s*[\u2014\u2015]\s*/g, ', ');
const longDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('pt-BR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });

/** @param {{ week: string, kits: { name: string, day: string|null, idea: string, url: string }[] }} input */
export function buildKitsEmail({ week, kits }) {
  const count = kits.length === 1 ? '1 kit de Reel' : `${kits.length} kits de Reel`;
  const intro = `${count} para gravar na semana de ${dayMonth(week)} a ${dayMonth(shiftDay(week, 6))}.`;
  const rows = kits.map((kit) => ({ when: kit.day ? longDay(kit.day) : 'sem dia', idea: noDashes(kit.idea), url: kit.url }));
  return {
    subject: `${count} no Notion, semana de ${dayMonth(week)}`,
    text: [intro, ...rows.map((r) => `${r.when.toUpperCase()}\n${r.idea}\n${r.url}`), HOW_TO].join('\n\n'),
    html: [
      '<div style="font-family:Georgia,serif;max-width:600px;line-height:1.6;color:#1e1a14">',
      `<p><strong>${escapeHtml(intro)}</strong></p>`,
      ...rows.map((r) => `<p style="margin:0 0 22px"><span style="color:#5e412d">${escapeHtml(r.when)}</span><br>${escapeHtml(r.idea)}<br><a href="${escapeHtml(r.url)}" style="color:#1c314a">Abrir o kit</a></p>`),
      `<p style="font-size:14px">${escapeHtml(HOW_TO)}</p>`,
      '</div>',
    ].join('\n'),
  };
}

/* ── memory ────────────────────────────────────────────────── */

/** Which kits were already announced, by week. A damaged file is an error, not an empty one. */
export function createMemory(file) {
  const load = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
  return {
    announced: (week) => load()[week] ?? [],
    remember(week, names) {
      const weeks = Object.entries({ ...load(), [week]: names }).sort(([a], [b]) => a.localeCompare(b)).slice(-REMEMBERED_WEEKS);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(weeks), null, 2), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    },
  };
}

/* ── the run ───────────────────────────────────────────────── */

/**
 * Every outside effect comes in through `deps`, so tests can fake all of it.
 * @returns {Promise<boolean>} whether an email went out
 */
export async function announceKits({ cards, bank, memory, send, log }, { week, dryRun }) {
  const prefix = kitPrefix(week);
  const kits = (await cards(prefix))
    .filter((page) => getTitle(page).startsWith(prefix) && getSelect(page, 'Status') === 'Draft')
    .map((page) => {
      const name = getTitle(page);
      return { name, day: getDate(page, 'Publish Date'), url: page.url, idea: bank.find((i) => name === `${prefix}${i.id}`)?.idea ?? name };
    })
    .sort((a, b) => (a.day ?? '').localeCompare(b.day ?? ''));
  const names = kits.map((k) => k.name);
  const known = memory.announced(week);
  if (!names.some((name) => !known.includes(name))) {
    log(`Week of ${week}: ${kits.length ? 'these kits were already announced' : 'no kits in Notion'}, nothing to send.`);
    return false;
  }
  const mail = buildKitsEmail({ week, kits });
  if (dryRun) {
    log(`[dry-run] ${mail.subject}\n\n${mail.text}`);
    return false;
  }
  await send({ ...mail, idempotencyKey: `ig-kits-${week}-${names.length}` });
  memory.remember(week, [...new Set([...known, ...names])]);
  log(`Week of ${week}: ${names.length} kit(s) announced by email.`);
  return true;
}

async function main() {
  const { dryRun, week, ideaId } = parseArgs(process.argv.slice(2));
  if (ideaId) throw new Error('--idea is for ig-kits.mjs');
  for (const name of ['NOTION_API_KEY', 'NOTION_IG_DB_ID', 'RESEND_API_KEY']) {
    if (!process.env[name]) throw new Error(`${name} is missing from .env`);
  }
  await announceKits({
    cards: (prefix) => queryDatabase(process.env.NOTION_IG_DB_ID, { property: 'Name', title: { starts_with: prefix } }),
    bank: JSON.parse(fs.readFileSync(BANK_PATH, 'utf8')).ideas,
    memory: createMemory(path.join(igDataDir(), 'kits-email.json')),
    send: sendWithResend, log: console.log,
  }, { dryRun, week });
}

// Entrypoint guard: importing this module (tests) must not send anything.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(failureLine(err));
    process.exitCode = 1;
  });
}
