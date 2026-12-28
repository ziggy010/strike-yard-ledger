/* Keeps the ledger in Firebase, for the copy of the site on GitHub Pages.
   The owners share one sign-in, so they only type a password. Google checks it and slows down
   repeated guesses. The web API key in the page only names the project: the database rules
   (firestore.rules) are what keep everyone else out. */
(() => {
  'use strict';

  const setting = name => document.querySelector(`meta[name="ledger-${name}"]`).content;
  const PROJECT = setting('project');
  const WEB_KEY = setting('web-key');
  const ACCOUNT = setting('account');
  const BOOKING_SITE = setting('bookings');
  const LOGIN_API = 'https://identitytoolkit.googleapis.com';
  const TOKEN_API = 'https://securetoken.googleapis.com';
  const DATA_API = 'https://firestore.googleapis.com';
  const ROOT = `projects/${PROJECT}/databases/(default)/documents`;
  const SAVED = 'strike-yard-cloud';

  // One database record holds at most 1 MB, so the ledger is kept in pieces.
  const PIECE = 300000;
  const PIECES = 10;

  let login = null; // { name, refresh }
  try { login = JSON.parse(localStorage.getItem(SAVED)); } catch { /* Ask again. */ }
  let pass = null; // { token, until }

  const remember = () => localStorage.setItem(SAVED, JSON.stringify(login));

  // Gives a short-lived pass, or null when the password has to be typed again.
  async function getPass(fresh = false) {
    if (!login) return null;
    if (!fresh && pass && Date.now() < pass.until) return pass.token;
    const response = await fetch(`${TOKEN_API}/v1/token?key=${WEB_KEY}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: login.refresh }),
    });
    if (response.status === 400) {
      const code = (await response.json()).error?.message ?? '';
      if (/TOKEN_EXPIRED|INVALID_REFRESH_TOKEN|USER_DISABLED|USER_NOT_FOUND/.test(code)) return null;
    }
    if (!response.ok) throw new Error('offline');
    const result = await response.json();
    pass = { token: result.id_token, until: Date.now() + (Number(result.expires_in) - 120) * 1000 };
    if (result.refresh_token !== login.refresh) { login.refresh = result.refresh_token; remember(); }
    return pass.token;
  }

  async function call(action, body) {
    for (const fresh of [false, true]) {
      const token = await getPass(fresh);
      if (!token) return null;
      const response = await fetch(`${DATA_API}/v1/${ROOT}:${action}`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      if (response.status !== 401 || fresh) return response;
    }
  }

  // Reads several records as they were at one single moment.
  async function read(names) {
    const response = await call('batchGet', { documents: names.map(name => `${ROOT}/${name}`) });
    if (!response || response.status === 401) return { status: 'signin' };
    if (!response.ok) return { status: 'offline' };
    const found = new Map();
    for (const row of await response.json()) if (row.found) found.set(row.found.name.slice(ROOT.length + 1), row.found);
    return { status: 'ok', found };
  }

  // Saves all the writes together, or none of them.
  async function write(writes) {
    const response = await call('commit', { writes });
    if (!response || response.status === 401) return 'signin';
    if (response.ok) return 'ok';
    const code = (await response.json().catch(() => null))?.error?.status;
    return ['FAILED_PRECONDITION', 'ABORTED', 'ALREADY_EXISTS'].includes(code) ? 'conflict' : 'offline';
  }

  const pieceName = index => `ledger/piece-${index}`;

  async function load() {
    const names = ['ledger/main', ...Array.from({ length: PIECES }, (_, index) => pieceName(index))];
    const { status, found } = await read(names);
    if (status !== 'ok') return { status };
    const main = found.get('ledger/main');
    if (!main) return { status: 'ok', state: null, version: null, viewer: login.name };
    let text = '';
    for (let index = 0; index < Number(main.fields.pieces.integerValue); index++) text += found.get(pieceName(index)).fields.text.stringValue;
    return { status: 'ok', state: JSON.parse(text), version: main.updateTime, viewer: login.name };
  }

  async function save(state, version, action) {
    // Letters outside plain English are escaped, so a piece never cuts one in half.
    const text = JSON.stringify(state).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    const pieces = Math.ceil(text.length / PIECE);
    if (pieces > PIECES) return 'full';
    const writes = [{
      update: { name: `${ROOT}/ledger/main`, fields: {
        pieces: { integerValue: String(pieces) },
        by: { stringValue: login.name },
        action: { stringValue: `${action}`.slice(0, 300) },
        at: { timestampValue: new Date().toISOString() },
      } },
      // Refused if someone else saved after this copy was read.
      currentDocument: version ? { updateTime: version } : { exists: false },
    }];
    for (let index = 0; index < pieces; index++) {
      writes.push({ update: { name: `${ROOT}/${pieceName(index)}`, fields: { text: { stringValue: text.slice(index * PIECE, (index + 1) * PIECE) } } } });
    }
    return write(writes);
  }

  const toBase64 = blob => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  async function putPhoto(id, blob) {
    const result = await write([{
      update: { name: `${ROOT}/photos/${id}`, fields: { jpeg: { bytesValue: await toBase64(blob) }, by: { stringValue: login?.name ?? '' } } },
      currentDocument: { exists: false },
    }]);
    // A conflict means this photo is already there.
    return result === 'conflict' ? 'ok' : result;
  }

  const seen = new Map();
  async function photo(id) {
    if (!seen.has(id)) {
      const record = (await read([`photos/${id}`])).found?.get(`photos/${id}`);
      if (!record) return null;
      seen.set(id, new Blob([Uint8Array.from(atob(record.fields.jpeg.bytesValue), c => c.charCodeAt(0))], { type: 'image/jpeg' }));
    }
    return seen.get(id);
  }

  // Daily totals from the booking site, which checks this same sign-in. Gives null when it can't be reached.
  async function bookings(from, to) {
    const token = await getPass();
    if (!token) return null;
    const response = await fetch(`${BOOKING_SITE}/api/ledger/totals?from=${from}&to=${to}`, { cache: 'no-store', headers: { authorization: `Bearer ${token}` } });
    const result = response.ok ? await response.json() : null;
    return Array.isArray(result?.lines) ? result.lines : null;
  }

  /* ---------- Signing in ---------- */

  const get = id => document.getElementById(id);

  // Gives a message when the password does not work, or '' when signed in.
  async function signIn(name, password) {
    const response = await fetch(`${LOGIN_API}/v1/accounts:signInWithPassword?key=${WEB_KEY}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ACCOUNT, password, returnSecureToken: true }),
    });
    const result = await response.json();
    if (response.ok) {
      login = { name, refresh: result.refreshToken };
      pass = { token: result.idToken, until: Date.now() + (Number(result.expiresIn) - 120) * 1000 };
      return '';
    }
    const code = result.error?.message ?? '';
    if (code.startsWith('TOO_MANY_ATTEMPTS')) return 'Too many wrong tries. Wait a few minutes, then try again.';
    if (/^(INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND)/.test(code)) return 'That password is not right.';
    return 'The ledger is not answering. Try again in a minute.';
  }

  function connect(done) {
    if (get('connect')) return;
    const section = document.createElement('section');
    section.id = 'connect';
    section.className = 'narrow connect';
    section.innerHTML = `
      <h1>${login ? 'Enter the password again' : 'Open your ledger'}</h1>
      <p class="hint">${login ? 'The password was changed. Nothing on this device is lost.' : 'You only do this once on each phone or computer.'}</p>
      <form class="settle" id="connect-form" novalidate>
        <div class="field"><label for="connect-name">Your name</label><input id="connect-name" autocomplete="username" maxlength="40"></div>
        <div class="field"><label for="connect-password">Password</label><input id="connect-password" type="password" autocomplete="current-password"></div>
        <details>
          <summary>Bring entries from the old site</summary>
          <p class="hint">Only for the first device, before anything has been added here. Choose the file you saved from the old site.</p>
          <input type="file" id="connect-file" accept=".json,.txt,application/json,text/plain" aria-label="File from the old site">
        </details>
        <p class="error" id="connect-error" role="alert"></p>
        <button type="submit" class="button primary">Open ledger</button>
      </form>`;
    document.body.classList.add('is-locked');
    document.querySelector('.top').after(section);
    get('connect-name').value = login?.name ?? '';

    get('connect-form').addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.target.querySelector('[type=submit]');
      const name = get('connect-name').value.trim();
      const password = get('connect-password').value;
      const file = get('connect-file').files[0];
      const before = login;
      const fail = message => { login = before; pass = null; get('connect-error').textContent = message; button.disabled = false; button.textContent = 'Open ledger'; };
      if (!name) { fail('Enter your name.'); return; }
      if (!password) { fail('Enter the password.'); return; }
      button.disabled = true;
      button.textContent = 'Opening…';
      get('connect-error').textContent = '';
      try {
        let old = null;
        if (file) {
          try { old = JSON.parse(await file.text()); old = old.state ?? old; } catch { old = null; }
          if (!Array.isArray(old?.transactions)) { fail('That file is not from the old ledger.'); return; }
        }
        const problem = await signIn(name, password);
        if (problem) { fail(problem); return; }
        const current = await load();
        if (current.status !== 'ok') { fail('The ledger is not answering. Try again in a minute.'); return; }
        if (old) {
          if (current.state) { fail('This ledger already has entries, so the old file was not added. Remove the file to continue.'); return; }
          if (await save(old, null, 'Moved from the old site') !== 'ok') { fail('The old entries could not be saved. Try again.'); return; }
        }
        remember();
        localStorage.removeItem('strike-yard-github'); // Left by the earlier version that used a GitHub key.
      } catch { fail('No connection. Check your internet and try again.'); return; }
      section.remove();
      document.body.classList.remove('is-locked');
      done();
    });
  }

  function disconnect(unsaved) {
    if (!confirm(unsaved ? 'Some entries on this device are not saved online yet and will be lost. Disconnect anyway?' : 'Disconnect this device? Your records stay safe online. You will need the password to open them here again.')) return;
    Object.keys(localStorage).filter(key => key.startsWith('strike-yard')).forEach(key => localStorage.removeItem(key));
    indexedDB.deleteDatabase('strike-yard-photos');
    location.reload();
  }

  window.ledgerStore = { load, save, putPhoto, photo, bookings, connect, disconnect };
})();
