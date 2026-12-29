/**
 * newsletter-block.mjs: the signup block that sits between a blog post and its related
 * posts. One copy, used by the template in generate-post.mjs and by
 * backfill-newsletter-block.mjs, so new and old posts carry the same markup.
 *
 * Style and behaviour are external files (assets/newsletter.css and .js, shared with the
 * home page): a later fix to either reaches all posts without touching their HTML.
 */

/**
 * THE SWITCH FOR BLOG POSTS. The blog publishes itself on a schedule, so while this is
 * false neither new posts nor the backfill get the block, whatever is merged. Turn it on
 * together with NEWSLETTER_CONFIRM_SECRET in Vercel: the form works without the secret,
 * but then it would collect unconfirmed addresses on every post.
 */
export const BLOCK_IN_POSTS = false;

const START = '<!-- newsletter:start -->';
const END = '<!-- newsletter:end -->';
const ANCHOR = '</article>';

export const NEWSLETTER_BLOCK = `${START}
<link rel="stylesheet" href="/assets/newsletter.css">
<section class="nl-block" aria-labelledby="nl-heading">
  <div class="nl-block-inner">
    <p class="nl-block-eyebrow">Newsletter</p>
    <h2 class="nl-block-heading" id="nl-heading">O próximo texto <em>vai até você.</em></h2>
    <p class="nl-block-note">Dados, identidade negra, ciclismo e estratégia, do blog para o seu email. Cancele quando quiser.</p>
    <form class="nl-form" data-newsletter action="/api/subscribe" method="post" novalidate>
      <div class="nl-field">
        <label class="nl-label" for="nl-email">Seu email</label>
        <input class="nl-input" type="email" id="nl-email" name="email" placeholder="seu@email.com" required autocomplete="email" aria-describedby="nl-status">
      </div>
      <div class="nl-hp" aria-hidden="true">
        <label>Deixe em branco <input type="text" name="company" tabindex="-1" autocomplete="off"></label>
      </div>
      <button type="submit" class="nl-submit">Assinar <span aria-hidden="true">→</span></button>
      <noscript><p class="nl-status is-error">A inscrição precisa de JavaScript. Ligue o JavaScript no navegador e abra a página de novo.</p></noscript>
      <p class="nl-fine"><a href="/privacidade/#newsletter">O que eu guardo e como apagar</a></p>
      <p class="nl-status" id="nl-status" role="status" aria-live="polite"></p>
    </form>
  </div>
</section>
<script src="/assets/newsletter.js" defer></script>
${END}`;

const count = (text, needle) => text.split(needle).length - 1;

/**
 * The page with the current block right after its article. A block that is already there
 * is replaced, so running this again changes nothing. Uses the file's own line endings.
 * Throws when the page does not look as expected instead of guessing where to write.
 * @param {string} html
 * @returns {string}
 */
export function insertNewsletterBlock(html) {
  const eol = html.includes('\r\n') ? '\r\n' : '\n';
  const block = NEWSLETTER_BLOCK.replace(/\n/g, eol);
  const starts = count(html, START);
  const ends = count(html, END);
  if (starts || ends) {
    const from = html.indexOf(START);
    const to = html.indexOf(END);
    if (starts !== 1 || ends !== 1 || to < from) throw new Error('newsletter markers are damaged');
    return html.slice(0, from) + block + html.slice(to + END.length);
  }
  if (count(html, ANCHOR) !== 1) throw new Error(`expected exactly one ${ANCHOR}, found ${count(html, ANCHOR)}`);
  const at = html.indexOf(ANCHOR) + ANCHOR.length;
  return html.slice(0, at) + eol + block + html.slice(at);
}
