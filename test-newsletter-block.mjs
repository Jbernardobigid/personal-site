/* Tests for the newsletter form on the pages: the shared block, the blog template that
   carries it, the backfill for published posts, and the home and privacy pages. The
   backfill only ever runs on copies in a temporary folder here. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { NEWSLETTER_BLOCK, BLOCK_IN_POSTS, insertNewsletterBlock } from './newsletter-block.mjs';
import { backfill, assertMayWrite } from './backfill-newsletter-block.mjs';
import { buildPostHtml, sanitizeContent } from './generate-post.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const count = (text, needle) => text.split(needle).length - 1;
const START = '<!-- newsletter:start -->';
const END = '<!-- newsletter:end -->';

/* ── the block itself ────────────────────────────────────── */
t('block: starts and ends with its markers', [NEWSLETTER_BLOCK.startsWith(START), NEWSLETTER_BLOCK.endsWith(END)], [true, true]);
t('block: no inline script or handler, the CSP covers it as it is', /<script(?![^>]*\ssrc="\/)|\son\w+\s*=|javascript:/i.test(NEWSLETTER_BLOCK), false);
t('block: no em dash', NEWSLETTER_BLOCK.includes('—'), false);
t('block: the field has a label and an error line', [/<label[^>]+for="nl-email"/.test(NEWSLETTER_BLOCK), /aria-describedby="nl-status"/.test(NEWSLETTER_BLOCK), /id="nl-status"[^>]+role="status"/.test(NEWSLETTER_BLOCK)], [true, true, true]);
t('block: says the signup needs JavaScript when there is none', /<noscript>[^]*precisa de JavaScript[^]*<\/noscript>/.test(NEWSLETTER_BLOCK), true);
t('block: links to the privacy section', NEWSLETTER_BLOCK.includes('href="/privacidade/#newsletter"'), true);
for (const asset of ['assets/newsletter.css', 'assets/newsletter.js']) {
  t(`block: ${asset} is referenced and exists`, [NEWSLETTER_BLOCK.includes(`"/${asset}"`), fs.existsSync(asset)], [true, true]);
}

/* ── inserting it ────────────────────────────────────────── */
const post = '<html><body>\n<article class="post-body">\n<p>Corpo.</p>\n</article>\n\n<aside></aside>\n</body></html>';
const once = insertNewsletterBlock(post);
t('insert: right after the article', once.includes(`</article>\n${START}`), true);
t('insert: the rest is untouched', once.replace(`\n${NEWSLETTER_BLOCK}`, ''), post);
t('insert: twice is the same as once', insertNewsletterBlock(once), once);
t('insert: an older block is replaced in place', insertNewsletterBlock(once.replace(NEWSLETTER_BLOCK, `${START}\nold\n${END}`)), once);
const crlf = insertNewsletterBlock(post.replace(/\n/g, '\r\n'));
t('insert: a CRLF file stays CRLF throughout', /(^|[^\r])\n/.test(crlf), false);
t('insert: CRLF twice is the same as once', insertNewsletterBlock(crlf), crlf);
for (const [name, html] of [
  ['no article', '<html></html>'],
  ['two articles', `${post}${post}`],
  ['start without end', once.replace(END, '')],
  ['end without start', once.replace(START, '')],
  ['two blocks', once.replace(START, `${START}${END}${START}`)],
  ['markers in the wrong order', post.replace('<aside>', `${END}${START}<aside>`)],
]) t(`insert: refuses ${name}`, throws(() => insertNewsletterBlock(html)), true);

/* ── the blog template ───────────────────────────────────── */
const samplePost = {
  title: 'Título', seoTitle: 'Título curto', excerpt: 'Resumo.', pillar: { id: 'cycling', label: 'Ciclismo' },
  date: new Date('2030-01-15T12:00:00Z'), readTime: 4, content: '<p>Corpo.</p>', filename: '2030-01-15-titulo.html',
  imageUrl: '', faq: [], related: [1, 2, 3].map((n) => ({ filename: `${n}.html`, title: `Post ${n}`, pillar: 'cycling' })),
};
const generated = buildPostHtml({ ...samplePost, newsletterBlock: true });
t('template: follows the switch when nobody overrides it', buildPostHtml(samplePost).includes(START), BLOCK_IN_POSTS);
t('template: switched off, a post is exactly what it was', buildPostHtml({ ...samplePost, newsletterBlock: false }), generated.replace(`\n${NEWSLETTER_BLOCK}`, ''));
t('template: one block, exactly the shared one', [count(generated, START), generated.includes(NEWSLETTER_BLOCK)], [1, true]);
t('template: between the article and the related posts', generated.indexOf('</article>') < generated.indexOf(START) && generated.indexOf(END) < generated.indexOf('class="related-posts"'), true);
t('template: a backfilled post equals a generated one', insertNewsletterBlock(generated.replace(`\n${NEWSLETTER_BLOCK}`, '')), generated);

t('backfill: published posts are locked while the switch is off', throws(() => assertMayWrite({ dir: path.join('blog', 'posts'), blockInPosts: false })), true);
t('backfill: and open once it is on', throws(() => assertMayWrite({ dir: path.join('blog', 'posts'), blockInPosts: true })), false);
t('backfill: a copy elsewhere is never locked', throws(() => assertMayWrite({ dir: os.tmpdir(), blockInPosts: false })), false);

/* ── backfill, on copies ─────────────────────────────────── */
const POSTS = path.join('blog', 'posts');
const names = fs.readdirSync(POSTS).filter((f) => f.endsWith('.html'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'newsletter-backfill-'));
try {
  for (const name of names) fs.copyFileSync(path.join(POSTS, name), path.join(tmp, name));
  fs.writeFileSync(path.join(tmp, 'notes.txt'), 'not a post');
  const read = () => Object.fromEntries(names.map((n) => [n, fs.readFileSync(path.join(tmp, n), 'utf8')]));
  const before = read();
  const pending = names.filter((n) => !before[n].includes(START)).length;

  const dry = backfill({ dir: tmp, apply: false });
  t('backfill: a dry run finds every post without the block', [dry.changed.length, dry.failed], [pending, []]);
  t('backfill: a dry run writes nothing', JSON.stringify(read()) === JSON.stringify(before), true);

  backfill({ dir: tmp, apply: true });
  const after = read();
  t('backfill: every post has the block once', names.filter((n) => count(after[n], START) !== 1), []);
  t('backfill: nothing but the block was added', names.filter((n) => after[n].replace(/\r?\n<!-- newsletter:start -->[\s\S]*?<!-- newsletter:end -->/, '') !== before[n].replace(/\r?\n<!-- newsletter:start -->[\s\S]*?<!-- newsletter:end -->/, '')), []);
  const body = (html) => html.match(/<article class="post-body"[^>]*>([\s\S]*?)<\/article>/)[1];
  t('backfill: article bodies identical', names.filter((n) => body(after[n]) !== body(before[n])), []);
  t('backfill: a second run changes nothing', [backfill({ dir: tmp, apply: true }).changed, JSON.stringify(read()) === JSON.stringify(after)], [[], true]);

  // One bad file: report it and write none, so the archive is never half done.
  for (const [n, html] of Object.entries(before)) fs.writeFileSync(path.join(tmp, n), html);
  fs.writeFileSync(path.join(tmp, names[0]), '<html>broken</html>');
  const broken = backfill({ dir: tmp, apply: true });
  t('backfill: a bad file is named', broken.failed.map((f) => f.filename), [names[0]]);
  t('backfill: and then nothing is written', fs.readFileSync(path.join(tmp, names[1]), 'utf8') === before[names[1]], true);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* ── home and privacy pages ──────────────────────────────── */
const home = fs.readFileSync('index.html', 'utf8');
const homeSection = home.slice(home.indexOf('<section id="newsletter">'), home.indexOf('<section id="contato">'));
t('home: uses the shared script and style', [homeSection.includes('data-newsletter'), homeSection.includes('/assets/newsletter.css'), homeSection.includes('/assets/newsletter.js'), home.includes("fetch('/api/subscribe'")], [true, true, true, false]);
t('home: newsletter section has no em dash', homeSection.replace(/<!--[\s\S]*?-->/g, '').includes('—'), false);
// Without JavaScript everything marked gsap-hidden stays invisible, the form included.
const beforeNoscript = homeSection.slice(0, Math.max(0, homeSection.indexOf('<noscript>')));
t('home: the no-JavaScript line is there and outside the hidden form', [/<noscript>[^]*precisa de JavaScript[^]*<\/noscript>/.test(homeSection), count(beforeNoscript, '<form'), count(beforeNoscript, '</form>')], [true, 1, 1]);
t('home: the language switcher cannot relabel this form', /class="[^"]*\bform-(?:label|submit|input)\b/.test(homeSection), false);
const privacy = fs.readFileSync(path.join('privacidade', 'index.html'), 'utf8');
const privacySection = privacy.match(/<section[^>]+id="newsletter"[\s\S]*?<\/section>/)?.[0] || '';
t('privacy: section exists, names both companies and has no em dash', [/Resend/.test(privacySection), /Vercel/.test(privacySection), privacySection.includes('—')], [true, true, false]);
t('privacy: confirmation is described as a condition, so it is true with the switch off', [/Se depois disso chegar um email de confirmação/.test(privacySection), /passa pela confirmação/.test(privacySection)], [true, true]);
t('privacy: sections are numbered in order', [...privacy.matchAll(/class="policy-num">(\d+)</g)].map((m) => Number(m[1])), [1, 2, 3, 4, 5, 6, 7, 8]);
t('sanitizer still strips a block typed into a post', sanitizeContent(NEWSLETTER_BLOCK).includes('<form'), false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
