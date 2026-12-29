// api/_confirm-page.js: the small pages behind a confirmation link, and the answer to a
// signup form sent without JavaScript. No script: the button is a plain form, so it works
// in every in-app browser, and the site's CSP (vercel.json) covers it as it is.

const STYLE = `
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{--ground:#1e1a14;--terra:#5e412d;--terra-light:#a0714f;--terra-bright:#b8825a;--ash:#d9d9d9;--white:#fff;
--display:'Noto Serif Display',Georgia,serif;--body:'Lora',Georgia,serif;--mono:'DM Mono',monospace}
body{min-height:100vh;min-height:100svh;display:flex;flex-direction:column;background:radial-gradient(110% 80% at 0% 0%,rgba(160,113,79,.13),transparent 58%),radial-gradient(90% 90% at 100% 100%,rgba(39,63,41,.3),transparent 62%),var(--ground);color:var(--white);font-family:var(--body);-webkit-font-smoothing:antialiased}
body::after{content:'';position:fixed;inset:0;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");opacity:.025;pointer-events:none}
header{padding:26px clamp(20px,6vw,72px)}
.home{font-family:var(--mono);font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--ash);text-decoration:none;transition:color .2s ease}
.home:hover{color:var(--terra-bright)}
main{position:relative;flex:1;display:flex;flex-direction:column;justify-content:center;padding:56px clamp(20px,6vw,72px) 88px calc(clamp(20px,6vw,72px) + clamp(22px,5vw,64px))}
main::before,main::after{content:'';position:absolute;background:rgba(184,130,90,.42)}
main::before{top:0;bottom:0;width:1px;left:clamp(20px,6vw,72px)}
main::after{left:0;right:0;height:1px;bottom:56px}
.eyebrow{font-family:var(--mono);font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:var(--terra-bright);margin-bottom:22px}
h1{font-family:var(--display);font-size:clamp(38px,8vw,88px);font-weight:900;letter-spacing:-.035em;line-height:.98;max-width:11ch;margin-bottom:26px}
p{font-size:17px;line-height:1.7;color:var(--ash);max-width:46ch}
form,.next{margin-top:36px}
.action{display:inline-flex;align-items:center;gap:14px;min-height:52px;padding:16px 32px;border:1px solid var(--terra-light);border-radius:1px;background:var(--terra);color:var(--white);font-family:var(--mono);font-size:12px;letter-spacing:.14em;text-transform:uppercase;text-decoration:none;cursor:pointer;box-shadow:0 1px 0 rgba(217,217,217,.08) inset,0 14px 34px -18px rgba(94,65,45,.9);transition:background-color .2s ease,color .2s ease}
.action span{transition:transform .35s cubic-bezier(.16,1,.3,1)}
.action:hover{background:var(--ash);color:var(--ground)}
.action:hover span{transform:translateX(5px)}
.action:active{transform:translateY(1px)}
.action:focus-visible,.home:focus-visible{outline:2px solid var(--terra-bright);outline-offset:4px}
@media(prefers-reduced-motion:reduce){.action span{transition:none}.action:hover span,.action:active{transform:none}}
`;

const escapeHtml = (text) => String(text)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const SIGN_UP_AGAIN = { href: '/#newsletter', label: 'Pedir outro link' };

const PAGES = {
  ask: {
    status: 200, title: 'Falta um clique.', button: 'Confirmar inscrição',
    text: 'Aperte o botão para receber a minha newsletter neste email. Se não foi você quem pediu, feche a página. Nada muda.',
  },
  done: {
    status: 200, title: 'Você está na lista.', link: { href: '/blog/', label: 'Ler o blog' },
    text: 'A próxima edição chega no seu email. Se um dia quiser sair, o link para cancelar está no fim de cada uma.',
  },
  expired: {
    status: 410, title: 'Este link venceu.', link: SIGN_UP_AGAIN,
    text: 'Ele não vale mais. Coloque seu email no site e eu mando um novo.',
  },
  invalid: {
    status: 400, title: 'Este link não abre.', link: SIGN_UP_AGAIN,
    text: 'Seu programa de email pode ter cortado um pedaço dele. Tente copiar o endereço inteiro, ou peça outro amanhã. Eu mando um link por dia.',
  },
  left: {
    status: 410, title: 'Você saiu da lista.', link: { href: '/#newsletter', label: 'Assinar de novo' },
    text: 'Este email já confirmou a inscrição e depois cancelou, então este link não vale mais. Para voltar, coloque seu email no site e confirme pelo link novo. Eu mando um por dia: se você confirmou hoje, espere até amanhã.',
  },
  failed: {
    status: 502, title: 'Não deu certo agora.', button: 'Tentar de novo',
    text: 'A sua inscrição ainda não foi confirmada. O problema é daqui, não do seu link. Espere um pouco e tente de novo.',
  },
  busy: {
    status: 429, title: 'Muitas tentativas.', button: 'Tentar de novo',
    text: 'Espere alguns minutos e tente de novo. Seu link continua valendo.',
  },
  unavailable: {
    status: 503, title: 'Volte daqui a pouco.', link: { href: '/', label: 'Ir para o site' },
    text: 'A confirmação está fora do ar neste momento.',
  },
};

const arrow = '<span aria-hidden="true">→</span>';

/** @param {{ status: number, title: string, text: string, button?: string, link?: { href: string, label: string } }} page */
function render(page, token = '') {
  const action = page.button
    ? `<form action="/api/confirm" method="post">
    <input type="hidden" name="t" value="${escapeHtml(token)}">
    <button class="action" type="submit">${page.button} ${arrow}</button>
  </form>`
    : `<p class="next"><a class="action" href="${page.link.href}">${page.link.label} ${arrow}</a></p>`;
  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>${page.title} Newsletter de Jorge Bernardo</title>
<link rel="icon" href="/favicon.png" type="image/png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Noto+Serif+Display:wght@900&family=Lora:wght@400&family=DM+Mono:wght@400&display=swap" rel="stylesheet">
<style>${STYLE}</style>
</head>
<body>
<header><a class="home" href="/">Jorge Bernardo</a></header>
<main>
  <p class="eyebrow">Newsletter</p>
  <h1>${page.title}</h1>
  <p>${page.text}</p>
  ${action}
</main>
</body>
</html>`;
  return { status: page.status, html };
}

/** @param {keyof PAGES} name @param {string} [token] needed by the pages with a button */
export const confirmPage = (name, token) => render(PAGES[name], token);

/** The JSON answer of api/subscribe.js as a page, for a form sent without JavaScript. */
export function signupPage({ status, body }) {
  if (!body.ok) return render({ status, title: 'Não deu certo.', text: body.error, link: { href: '/#newsletter', label: 'Voltar ao site' } });
  if (!body.pending) return confirmPage('done');
  return render({ ...PAGES.done, title: 'Falta um passo.', text: 'Abra o email que mandei hoje e confirme. Se não aparecer, olhe no spam.' });
}

export function sendPage(res, { status, html }) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  return res.status(status).send(html);
}
