/* Keeps the ledger in a private GitHub repository, for the copy of the site on GitHub Pages.
   The page itself is public and holds no records. It carries a GitHub key, locked with the
   owners' password (lock.json), that can only open the records repository. Anyone can download
   lock.json and guess at it, so the password's strength is what protects the records. */
(() => {
  'use strict';

  const API = 'https://api.github.com';
  const OWNER = document.querySelector('meta[name="ledger-owner"]').content;
  const REPO = 'strike-yard-data';
  const SAVED = 'strike-yard-github';
  const FILE = 'ledger.json';

  let login = null;
  try { login = JSON.parse(localStorage.getItem(SAVED)); } catch { /* Ask again. */ }

  function call(path, options = {}, key = login?.key) {
    return fetch(`${API}/repos/${OWNER}/${REPO}${path}`, {
      cache: 'no-store',
      ...options,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', authorization: `Bearer ${key}`, ...options.headers },
    });
  }

  const toBase64 = blob => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  const fromBase64 = text => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/\s/g, '')), c => c.charCodeAt(0)));

  async function put(path, blob, message, sha) {
    const content = await toBase64(blob);
    return call(`/contents/${path}`, { method: 'PUT', body: JSON.stringify({ message, content, ...(sha ? { sha } : {}) }) });
  }

  async function load() {
    if (!login) return { status: 'signin' };
    const response = await call(`/contents/${FILE}`);
    if (response.status === 401) return { status: 'signin' };
    if (response.status === 404) {
      // GitHub also answers 404 when a key has lost access, so never treat that as an empty ledger.
      const repo = await call('');
      if (repo.status === 401 || repo.status === 404) return { status: 'signin' };
      return repo.ok ? { status: 'ok', state: null, version: null, viewer: login.name } : { status: 'offline' };
    }
    if (!response.ok) return { status: 'offline' };
    const file = await response.json();
    let text;
    if (file.content) text = fromBase64(file.content);
    else {
      // Files over 1 MB come back without their content.
      const raw = await call(`/git/blobs/${file.sha}`, { headers: { accept: 'application/vnd.github.raw+json' } });
      if (!raw.ok) return { status: 'offline' };
      text = await raw.text();
    }
    return { status: 'ok', state: JSON.parse(text), version: file.sha, viewer: login.name };
  }

  async function save(state, version, action) {
    const message = `${action}`.slice(0, 160) + ` (${login.name})`;
    const response = await put(FILE, new Blob([JSON.stringify(state)]), message, version);
    if (response.ok) return 'ok';
    if (response.status === 409 || response.status === 422) return 'conflict';
    return response.status === 401 ? 'signin' : 'offline';
  }

  async function putPhoto(id, blob) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await put(`photos/${id}.jpg`, blob, `Bill photo (${login.name})`);
      // 422 means this photo is already there; 409 means someone else saved at the same moment.
      if (response.ok || response.status === 422) return 'ok';
      if (response.status === 401) return 'signin';
      if (response.status !== 409) return 'offline';
    }
    return 'offline';
  }

  const seen = new Map();
  async function photo(id) {
    if (!seen.has(id)) {
      const response = await call(`/contents/photos/${id}.jpg`, { headers: { accept: 'application/vnd.github.raw+json' } });
      if (!response.ok) return null;
      seen.set(id, new Blob([await response.arrayBuffer()], { type: 'image/jpeg' }));
    }
    return seen.get(id);
  }

  /* ---------- The password ---------- */

  const ROUNDS = 3000000;
  const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const text64 = data => btoa(String.fromCharCode(...new Uint8Array(data)));

  async function passwordKey(password, salt, rounds) {
    const raw = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  async function lock(key, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await passwordKey(password, salt, ROUNDS), new TextEncoder().encode(key));
    return JSON.stringify({ rounds: ROUNDS, salt: text64(salt), iv: text64(iv), data: text64(data) });
  }

  // Gives the key, or null when the password is wrong.
  async function unlock(locked, password) {
    const opener = await passwordKey(password, bytes(locked.salt), locked.rounds);
    try {
      return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(locked.iv) }, opener, bytes(locked.data)));
    } catch { return null; }
  }

  // The locked key is public, so it must open the records repository and nothing else.
  async function checkForSetup(key) {
    if (!key.startsWith('github_pat_')) return 'Use a fine-grained key, which starts with "github_pat_". Other keys can open your whole GitHub account.';
    const problem = await check(key);
    if (problem) return problem;
    const others = await fetch(`${API}/user/repos?visibility=private&per_page=100`, { cache: 'no-store', headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${key}` } });
    if (others.ok && (await others.json()).some(repo => repo.full_name.toLowerCase() !== `${OWNER}/${REPO}`.toLowerCase())) {
      return `That key can open other private repositories too. Make one that is limited to ${REPO}.`;
    }
    const content = btoa('Strike Yard Ledger records. The ledger site writes these files.\n');
    const written = await call('/contents/README.md', { method: 'PUT', body: JSON.stringify({ message: 'Set up the ledger', content }) }, key);
    // 422 means the note is already there, so the key was allowed to write.
    if (written.ok || written.status === 422 || written.status === 409) return '';
    return written.status === 403 || written.status === 404 ? 'That key can read but not save. Give it "Contents: Read and write".' : 'GitHub is not answering. Try again in a minute.';
  }

  /* ---------- Connecting a device ---------- */

  async function check(key) {
    const response = await call('', {}, key);
    if (response.status === 401) return 'GitHub did not accept that key. Copy it again, or make a new one.';
    if (response.status === 404) return `That key can't open ${OWNER}/${REPO}. Check that the repository exists and the key is allowed to use it.`;
    if (!response.ok) return 'GitHub is not answering. Try again in a minute.';
    const repo = await response.json();
    if (!repo.private) return `${REPO} is public, so anyone could read your records. Make it private on GitHub first.`;
    if (!repo.permissions?.push) return 'That key can read but not save. Give it "Contents: Read and write".';
    return '';
  }

  const get = id => document.getElementById(id);

  function openSection(html) {
    get('connect')?.remove();
    const section = document.createElement('section');
    section.id = 'connect';
    section.className = 'narrow connect';
    section.innerHTML = html;
    document.body.classList.add('is-locked');
    document.querySelector('.top').after(section);
    return section;
  }

  function connect(done) {
    if (get('connect')) return;
    const section = openSection(`
      <h1>${login ? 'Enter the password again' : 'Open your ledger'}</h1>
      <p class="hint">${login ? 'The password or its key was changed. Nothing on this device is lost.' : 'You only do this once on each phone or computer.'}</p>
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
      </form>
      <button type="button" class="link" id="setup-open">Set or change the password</button>`);
    get('connect-name').value = login?.name ?? '';
    get('setup-open').addEventListener('click', () => setup(done));

    get('connect-form').addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.target.querySelector('[type=submit]');
      const name = get('connect-name').value.trim();
      const password = get('connect-password').value;
      const file = get('connect-file').files[0];
      const fail = message => { get('connect-error').textContent = message; button.disabled = false; button.textContent = 'Open ledger'; };
      if (!name) { fail('Enter your name.'); return; }
      if (!password) { fail('Enter the password.'); return; }
      button.disabled = true;
      button.textContent = 'Opening…';
      get('connect-error').textContent = '';
      const before = login;
      try {
        let old = null;
        if (file) {
          try { old = JSON.parse(await file.text()); old = old.state ?? old; } catch { old = null; }
          if (!Array.isArray(old?.transactions)) { fail('That file is not from the old ledger.'); return; }
        }
        const response = await fetch('lock.json', { cache: 'no-store' });
        if (response.status === 404) { fail('The password has not been set up yet.'); return; }
        if (!response.ok) { fail('The site is not answering. Try again in a minute.'); return; }
        const key = await unlock(await response.json(), password);
        if (!key) { fail('That password is not right.'); return; }
        const problem = await check(key);
        if (problem) { fail(problem.startsWith('GitHub did not accept') ? 'The password is right, but its GitHub key has expired or was deleted. Set the password again with a new key.' : problem); return; }
        login = { name, key };
        if (old) {
          const current = await load();
          if (current.status !== 'ok') { login = before; fail('GitHub is not answering. Try again in a minute.'); return; }
          if (current.state) { login = before; fail('This ledger already has entries, so the old file was not added. Remove the file to continue.'); return; }
          if (await save(old, null, 'Moved from the old site') !== 'ok') { login = before; fail('The old entries could not be saved. Try again.'); return; }
        }
        localStorage.setItem(SAVED, JSON.stringify(login));
      } catch { login = before; fail('No connection. Check your internet and try again.'); return; }
      section.remove();
      document.body.classList.remove('is-locked');
      done();
    });
  }

  function setup(done) {
    openSection(`
      <h1>Set the password</h1>
      <p class="hint">One owner does this once. Everyone else only needs the password.</p>
      <form class="settle" id="setup-form" novalidate>
        <ol>
          <li><a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">Open the new key page</a> on GitHub, name the key "Ledger", and choose how long it lasts.</li>
          <li>Under Repository access, choose <b>Only select repositories</b> and pick <b>${REPO}</b>.</li>
          <li>Under Permissions, add <b>Contents</b> and set it to <b>Read and write</b>.</li>
          <li>Generate the key, copy it, and paste it here.</li>
        </ol>
        <div class="field"><label for="setup-key">GitHub key</label><input id="setup-key" type="password" autocomplete="off" spellcheck="false"></div>
        <div class="field"><label for="setup-password">New password</label><input id="setup-password" type="password" autocomplete="new-password"></div>
        <div class="field"><label for="setup-again">New password again</label><input id="setup-again" type="password" autocomplete="new-password"></div>
        <p class="hint">Anyone on the internet can try to guess this, as many times as they like. Four or more unrelated words are strong. Your business name with numbers is easy to guess.</p>
        <p class="error" id="setup-error" role="alert"></p>
        <button type="submit" class="button primary">Lock the key</button>
      </form>
      <div id="setup-result" hidden>
        <p>Done. This is your key, locked with the password. It has to be published with the site before the password works.</p>
        <div class="field"><label for="setup-locked">Locked key</label><textarea id="setup-locked" rows="5" readonly></textarea></div>
        <p class="hint">If you are changing the password, delete the old key on GitHub too. Until you do, the old password still opens it.</p>
      </div>
      <button type="button" class="link" id="setup-back">Back</button>`);
    get('setup-back').addEventListener('click', () => { get('connect').remove(); connect(done); });

    get('setup-form').addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.target.querySelector('[type=submit]');
      const key = get('setup-key').value.trim();
      const password = get('setup-password').value;
      const fail = message => { get('setup-error').textContent = message; button.disabled = false; button.textContent = 'Lock the key'; };
      if (!key) { fail('Paste the GitHub key.'); return; }
      if (password.length < 12) { fail('Use at least 12 characters.'); return; }
      if (password !== get('setup-again').value) { fail('The two passwords are different.'); return; }
      button.disabled = true;
      button.textContent = 'Checking…';
      get('setup-error').textContent = '';
      try {
        const problem = await checkForSetup(key);
        if (problem) { fail(problem); return; }
        get('setup-locked').value = await lock(key, password);
      } catch { fail('No connection to GitHub. Check your internet and try again.'); return; }
      event.target.remove();
      get('setup-result').hidden = false;
    });
  }

  function disconnect(unsaved) {
    if (!confirm(unsaved ? 'Some entries on this device are not saved online yet and will be lost. Disconnect anyway?' : 'Disconnect this device? Your records stay safe on GitHub. You will need the password to open them here again.')) return;
    Object.keys(localStorage).filter(key => key.startsWith('strike-yard')).forEach(key => localStorage.removeItem(key));
    indexedDB.deleteDatabase('strike-yard-photos');
    location.reload();
  }

  window.ledgerStore = { load, save, putPhoto, photo, connect, disconnect, connected: () => Boolean(login) };
})();
