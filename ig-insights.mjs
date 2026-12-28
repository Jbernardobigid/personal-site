/**
 * ig-insights.mjs
 * Weekly account numbers: Instagram profile and 7-day window plus newsletter
 * subscribers. Writes one row per week to the Notion IG Metrics database and to
 * metrics-history.json, and emails a short digest.
 *
 * One entry per week, whatever day it runs: the window is always the 7 Instagram days
 * before that week's Monday, so a second run fills gaps and never sends the email twice.
 *
 * Any number that could not be read is shown as "n/d" (never as zero), named in the
 * email, and makes the script exit 1 so n8n raises an alert.
 *
 * Usage:
 *   node ig-insights.mjs             (update the week, email once)
 *   node ig-insights.mjs --dry-run   (print everything, write and send nothing)
 */

import './load-env.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { graphCall } from './post-to-instagram.mjs';
import { createPage, updatePage, queryDatabase, prop } from './notion-api.mjs';
import { fetchProfile, fetchWindowMetrics, mondayOf, saoPauloDay, shiftDay, windowBefore } from './ig-account-metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HISTORY_PATH = path.join(__dirname, 'metrics-history.json');
const DIGEST_TO = 'jorge.mbernardo@gmail.com';
const LEGACY_RUN_TIME = 'T08:07:00-03:00';   // entries before 2026-12-29 only stored the day
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/* ── reading ───────────────────────────────────────────────── */

/** Active subscribers, across every page of the audience. */
export async function countSubscribers({ fetchJson, audienceId }) {
  let active = 0;
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = `limit=${PAGE_SIZE}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const body = await fetchJson(`https://api.resend.com/audiences/${audienceId}/contacts?${query}`);
    const contacts = body.data ?? [];
    active += contacts.filter((c) => !c.unsubscribed).length;
    if (!body.has_more || contacts.length === 0) return active;
    after = contacts[contacts.length - 1].id;
  }
  throw new Error(`subscriber list longer than ${MAX_PAGES * PAGE_SIZE}; refusing a partial count`);
}

/** How many posts still on the profile were published after `sinceIso`. */
export async function countPublishedSince({ graph, creds, sinceIso }) {
  const since = Date.parse(sinceIso);
  let count = 0;
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await graph('GET', `/${creds.igUserId}/media`, {
      fields: 'id,timestamp', limit: String(PAGE_SIZE), access_token: creds.token, ...(after ? { after } : {}),
    });
    const items = body.data ?? [];
    count += items.filter((m) => Date.parse(m.timestamp) > since).length;
    const reachedOlder = items.some((m) => Date.parse(m.timestamp) <= since);
    after = body.paging?.cursors?.after;
    if (reachedOlder || items.length === 0 || !body.paging?.next || !after) return count;
  }
  throw new Error('media list did not end; refusing a partial count');
}

/* ── history ───────────────────────────────────────────────── */

export function loadHistory(file = HISTORY_PATH) {
  if (!fs.existsSync(file)) return [];
  const history = JSON.parse(fs.readFileSync(file, 'utf8'));   // corrupt file: stop, never overwrite it
  if (!Array.isArray(history)) throw new Error(`${path.basename(file)} is not a list`);
  return history;
}

function saveHistory(history, file = HISTORY_PATH) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(history, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

const weekOfEntry = (e) => e.week ?? mondayOf(e.date);
export const entryForWeek = (history, week) => history.find((e) => weekOfEntry(e) === week) ?? null;

/** The latest entry from an earlier week. */
export function previousEntry(history, week) {
  const earlier = history.filter((e) => weekOfEntry(e) < week);
  return earlier.length ? earlier.reduce((a, b) => (b.date > a.date ? b : a)) : null;
}

/** First non-null reading wins, so a rerun fills gaps without moving Monday's numbers. */
export function mergeEntry(existing, fresh) {
  if (!existing) return fresh;
  const known = Object.fromEntries(Object.entries(existing).filter(([, v]) => v !== null && v !== undefined));
  return { ...fresh, ...known };
}

export function upsertHistory(history, entry) {
  const week = weekOfEntry(entry);
  const rest = history.filter((e) => weekOfEntry(e) !== week);
  return [...rest, entry].sort((a, b) => a.date.localeCompare(b.date));
}

/** Posts that left the profile since `prev`: an estimate until the daily inventory exists. */
export function estimateRemoved({ prev, posts, published }) {
  if (!prev || typeof prev.posts !== 'number' || published === null) return null;
  return Math.max(0, prev.posts + published - posts);
}

/* ── output ────────────────────────────────────────────────── */

const show = (n) => (n === null || n === undefined ? 'n/d' : String(n));
export function formatDelta(curr, prev) {
  if (typeof curr !== 'number' || typeof prev !== 'number') return '';
  const d = curr - prev;
  return d === 0 ? ' (=)' : d > 0 ? ` (+${d})` : ` (${d})`;
}
const dayMonth = (day) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

export function buildDigest(entry, prev, problems = []) {
  const withDelta = (key) => `${show(entry[key])}${formatDelta(entry[key], prev?.[key])}`;
  const first = shiftDay(entry.week, -7);
  const last = shiftDay(entry.week, -1);
  const lines = [
    `@${entry.username}, ${dayMonth(first)} a ${dayMonth(last)} (entre parênteses, a diferença para a semana anterior)`,
    '',
    `Seguidores: ${withDelta('followers')}`,
    `  Novos: ${show(entry.follows7d)} · Saíram: ${show(entry.unfollows7d)}`,
    `Alcance em 7 dias: ${withDelta('reach7d')}`,
    `Visitas ao perfil em 7 dias: ${withDelta('profileVisits7d')}`,
    `Toques no link da bio em 7 dias: ${withDelta('bioTaps7d')}`,
    `Newsletter: ${withDelta('newsletterSubs')} inscritos`,
    '',
    `Posts: ${show(entry.published)} publicados desde o último resumo, ${show(entry.removed)} removidos (estimativa), ${show(entry.posts)} no perfil agora`,
    ...(problems.length ? ['', 'Não consegui ler ou gravar tudo desta vez:', ...problems.map((p) => `  - ${p}`)] : []),
    '',
    'Histórico completo: Notion, IG Metrics.',
  ];
  return {
    subject: `IG semanal: ${show(entry.profileVisits7d)} visitas ao perfil, ${show(entry.followers)} seguidores${formatDelta(entry.followers, prev?.followers)}`,
    text: lines.join('\n'),
  };
}

const NOTION_NUMBERS = {
  Followers: 'followers',
  'Posts Total': 'posts',
  'Newsletter Subs': 'newsletterSubs',
  'Reach (7d)': 'reach7d',
  'Profile Visits 7d': 'profileVisits7d',
  'Follows 7d': 'follows7d',
  'Unfollows 7d': 'unfollows7d',
  'Bio Taps 7d': 'bioTaps7d',
  Published: 'published',
  Removed: 'removed',
};

/** The old "Profile Views (7d)" column held about two days of visits; it is never written again. */
export function notionProperties(entry) {
  const numbers = Object.entries(NOTION_NUMBERS)
    .filter(([, key]) => typeof entry[key] === 'number')
    .map(([name, key]) => [name, prop.number(entry[key])]);
  return { 'Week Of': prop.title(`Semana de ${entry.date}`), Date: prop.date(entry.date), ...Object.fromEntries(numbers) };
}

/* ── the run ───────────────────────────────────────────────── */

async function writeNotionRow(notion, dbId, entry) {
  const rows = await notion.queryDatabase(dbId, { and: [
    { property: 'Date', date: { on_or_after: entry.week } },
    { property: 'Date', date: { before: shiftDay(entry.week, 7) } },
  ] });
  return rows.length
    ? notion.updatePage(rows[0].id, notionProperties(entry))
    : notion.createPage(dbId, notionProperties(entry));
}

/**
 * Everything the run needs comes in through `deps`, so tests cover reruns and partial
 * failures. Returns { entry, problems, emailed }.
 */
export async function runWeekly(deps) {
  const { now, graph, creds, subscribers, notion, dbId, history, save, sendEmail, dryRun, log } = deps;
  const date = saoPauloDay(now);
  const week = mondayOf(date);
  const existing = entryForWeek(history, week);
  const prev = previousEntry(history, week);
  const problems = [];
  const attempt = async (label, run) => {
    try { return await run(); } catch (err) { problems.push(`${label}: ${err.message}`); return null; }
  };

  const profile = await fetchProfile({ graph, creds });
  const [window, newsletterSubs, published] = await Promise.all([
    fetchWindowMetrics({ graph, creds, window: windowBefore(week) }),
    attempt('newsletter', subscribers),
    prev ? attempt('posts publicados', () => countPublishedSince({ graph, creds, sinceIso: prev.takenAt ?? `${prev.date}${LEGACY_RUN_TIME}` })) : null,
  ]);
  problems.push(...window.errors);

  const { values } = window;
  const entry = mergeEntry(existing, {
    week, date, takenAt: now.toISOString(), ...profile, published,
    removed: estimateRemoved({ prev, posts: profile.posts, published }),
    reach7d: values.reach, profileVisits7d: values.profileVisits, bioTaps7d: values.bioTaps,
    follows7d: values.follows, unfollows7d: values.unfollows, newsletterSubs,
  });
  if (dryRun) {
    const mail = buildDigest(entry, prev, problems);
    log(`[dry-run] entry: ${JSON.stringify(entry)}\n[dry-run] email${entry.emailedAt ? ' (already sent this week)' : ''}: ${mail.subject}\n\n${mail.text}`);
    return { entry, problems, emailed: false };
  }

  save(upsertHistory(history, entry));
  if (dbId) await attempt('Notion', () => writeNotionRow(notion, dbId, entry));
  if (entry.emailedAt) { log('This week was already emailed; row updated, no second email.'); return { entry, problems, emailed: false }; }

  const mail = buildDigest(entry, prev, problems);
  const sent = await attempt('e-mail', async () => { await sendEmail(mail); return true; });
  if (!sent) return { entry, problems, emailed: false };
  const done = { ...entry, emailedAt: new Date().toISOString() };
  save(upsertHistory(history, done));
  return { entry: done, problems, emailed: true };
}

async function resendJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}`);
  return res.json();
}

/** Counts active subscribers with the settings from .env. */
export const subscriberCounter = () => () => countSubscribers({ fetchJson: resendJson, audienceId: process.env.RESEND_AUDIENCE_ID });

function requireVars(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`missing in .env: ${missing.join(', ')}`);
}

async function main() {
  requireVars(['INSTAGRAM_ACCESS_TOKEN', 'INSTAGRAM_USER_ID', 'RESEND_API_KEY', 'RESEND_AUDIENCE_ID', 'NOTION_METRICS_DB_ID']);
  const { entry, problems, emailed } = await runWeekly({
    now: new Date(),
    graph: graphCall,
    creds: { token: process.env.INSTAGRAM_ACCESS_TOKEN, igUserId: process.env.INSTAGRAM_USER_ID },
    subscribers: subscriberCounter(),
    notion: { createPage, updatePage, queryDatabase },
    dbId: process.env.NOTION_METRICS_DB_ID,
    history: loadHistory(),
    save: saveHistory,
    sendEmail: ({ subject, text }) => resendJson('https://api.resend.com/emails', {
      method: 'POST',
      body: JSON.stringify({ from: 'IG Pipeline <onboarding@resend.dev>', to: [DIGEST_TO], subject, text }),
    }),
    dryRun: process.argv.includes('--dry-run'),
    log: console.log,
  });
  console.log(`Week ${entry.week}: ${emailed ? 'digest emailed' : 'no email sent'}, ${problems.length} problem(s).`);
  if (problems.length) throw new Error(`weekly numbers incomplete: ${problems.join(' | ')}`);
}

// Entrypoint guard: importing this module (tests, collector) must not run the job.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exit(1);
  });
}
