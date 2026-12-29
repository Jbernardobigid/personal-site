/* Newsletter signup form, on the home page and in every blog post.
   Any form with data-newsletter that has an email field, a submit button and a
   .nl-status line works. Sends to api/subscribe.js, which decides everything: with
   confirmation on it answers { ok, pending }, without it { ok }. */
(function () {
  'use strict';

  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  // The server refuses anything sent within 3 seconds of opening the page, which is how
  // scripts behave. A person that quick just waits here a moment instead.
  var MIN_ELAPSED_MS = 3200;

  var TEXT = {
    invalid: 'Digite um email válido.',
    sending: 'Enviando…',
    pending: 'Falta um passo para receber A Interseção: abra o email que mandei hoje e confirme. Se não aparecer, olhe no spam.',
    added: 'Pronto! Você está na lista. 🖤',
    limited: 'Muitas tentativas. Tente de novo em alguns minutos.',
    failed: 'Não foi possível inscrever agora.',
    offline: 'Erro de conexão. Tente de novo.'
  };

  function whereFrom() {
    var query = new URLSearchParams(window.location.search);
    return {
      path: window.location.pathname,
      utm: { source: query.get('utm_source'), medium: query.get('utm_medium'), campaign: query.get('utm_campaign') }
    };
  }

  function waitForMinimum() {
    var missing = MIN_ELAPSED_MS - performance.now();
    return new Promise(function (resolve) { setTimeout(resolve, Math.max(0, missing)); });
  }

  function send(email, company) {
    var from = whereFrom();
    return fetch('/api/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email, company: company, elapsed: Math.round(performance.now()), path: from.path, utm: from.utm
      })
    }).then(function (response) {
      // The body is not always ours: a rate-limited request is answered by the Vercel
      // Firewall before it reaches the function, with its own JSON (or none at all).
      return response.json().catch(function () { return null; }).then(function (data) {
        return { ok: response.ok, status: response.status, data: data || {} };
      });
    });
  }

  /* Only show an error the function wrote. The Firewall's 429 carries an object in
     "error", which would otherwise render as "[object Object]". */
  function errorText(result) {
    if (result.status === 429) return TEXT.limited;
    return typeof result.data.error === 'string' ? result.data.error : TEXT.failed;
  }

  function enhance(form) {
    var input = form.elements.namedItem('email');
    var button = form.querySelector('button[type="submit"]');
    var status = form.querySelector('.nl-status');

    function show(message, kind) {
      status.textContent = message;
      status.classList.toggle('is-success', kind === 'success');
      status.classList.toggle('is-error', kind === 'error');
    }

    input.addEventListener('input', function () {
      if (!input.hasAttribute('aria-invalid')) return;
      input.removeAttribute('aria-invalid');
      show('');
    });

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (button.getAttribute('aria-disabled') === 'true') return;
      var email = input.value.trim();
      if (!EMAIL_RE.test(email)) {
        input.setAttribute('aria-invalid', 'true');
        show(TEXT.invalid, 'error');
        input.focus();
        return;
      }
      var company = form.elements.namedItem('company').value;
      // Not the disabled attribute: that would drop keyboard focus from the button.
      button.setAttribute('aria-disabled', 'true');
      show(TEXT.sending);
      waitForMinimum()
        .then(function () { return send(email, company); })
        .then(function (result) {
          if (!result.ok || !result.data.ok) return show(errorText(result), 'error');
          show(result.data.pending ? TEXT.pending : TEXT.added, 'success');
          form.reset();
        })
        .catch(function () { show(TEXT.offline, 'error'); })
        // Always usable again: a typo in the address is noticed right after sending it.
        .then(function () { button.removeAttribute('aria-disabled'); });
    });
  }

  document.querySelectorAll('form[data-newsletter]').forEach(enhance);
})();
