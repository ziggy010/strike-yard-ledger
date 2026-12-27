/* Keeps the ledger in a private GitHub repository, for the copy of the site on GitHub Pages.
   The page itself is public and holds no records. Each device keeps a GitHub key that can
   only open the records repository, and sends it to api.github.com and nowhere else. */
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

  function connect(done) {
    if (document.getElementById('connect')) return;
    const section = document.createElement('section');
    section.id = 'connect';
    section.className = 'narrow connect';
    section.innerHTML = `
      <h1>${login ? 'Your key stopped working' : 'Open your ledger'}</h1>
      <p class="hint">${login ? 'Make a new key on GitHub and paste it here. Nothing on this device is lost.' : 'You only do this once on each phone or computer.'}</p>
      <form class="settle" id="connect-form" novalidate>
        <div class="field"><label for="connect-name">Your name</label><input id="connect-name" autocomplete="username" maxlength="40"></div>
        <div class="field"><label for="connect-key">Your key</label><input id="connect-key" type="password" autocomplete="current-password" spellcheck="false"></div>
        <details>
          <summary>How to get a key</summary>
          <ol>
            <li><a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">Open the new key page</a> on GitHub.</li>
            <li>Give it a name, such as "Ledger phone", and the longest expiry you are comfortable with.</li>
            <li>Under Repository access, choose <b>Only select repositories</b> and pick <b>${REPO}</b>.</li>
            <li>Under Permissions, add <b>Contents</b> and set it to <b>Read and write</b>.</li>
            <li>Generate it, then copy and paste it above. Treat it like a password.</li>
          </ol>
        </details>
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
    const get = id => document.getElementById(id);
    get('connect-name').value = login?.name ?? '';

    get('connect-form').addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.target.querySelector('[type=submit]');
      const name = get('connect-name').value.trim();
      const key = get('connect-key').value.trim();
      const file = get('connect-file').files[0];
      const fail = message => { get('connect-error').textContent = message; button.disabled = false; button.textContent = 'Open ledger'; };
      if (!name) { fail('Enter your name.'); return; }
      if (!key) { fail('Paste your key.'); return; }
      button.disabled = true;
      button.textContent = 'Opening…';
      const before = login;
      try {
        let old = null;
        if (file) {
          try { old = JSON.parse(await file.text()); old = old.state ?? old; } catch { old = null; }
          if (!Array.isArray(old?.transactions)) { fail('That file is not from the old ledger.'); return; }
        }
        const problem = await check(key);
        if (problem) { fail(problem); return; }
        login = { name, key };
        if (old) {
          const current = await load();
          if (current.status !== 'ok') { login = before; fail('GitHub is not answering. Try again in a minute.'); return; }
          if (current.state) { login = before; fail('This ledger already has entries, so the old file was not added. Remove the file to continue.'); return; }
          if (await save(old, null, 'Moved from the old site') !== 'ok') { login = before; fail('The old entries could not be saved. Try again.'); return; }
        }
        localStorage.setItem(SAVED, JSON.stringify(login));
      } catch { login = before; fail('No connection to GitHub. Check your internet and try again.'); return; }
      section.remove();
      document.body.classList.remove('is-locked');
      done();
    });
  }

  function disconnect(unsaved) {
    if (!confirm(unsaved ? 'Some entries on this device are not saved online yet and will be lost. Disconnect anyway?' : 'Disconnect this device? Your records stay safe on GitHub. You will need a key to open them here again.')) return;
    Object.keys(localStorage).filter(key => key.startsWith('strike-yard')).forEach(key => localStorage.removeItem(key));
    indexedDB.deleteDatabase('strike-yard-photos');
    location.reload();
  }

  window.ledgerStore = { load, save, putPhoto, photo, connect, disconnect, connected: () => Boolean(login) };
})();
