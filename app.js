(() => {
  'use strict';

  const TIME_ZONE = 'Asia/Kathmandu';
  const CACHE_KEY = 'strike-yard-cache-v2';
  const PENDING_KEY = 'strike-yard-pending-v2';
  const PAGE_SIZE = 60;
  const METHODS = ['Cash', 'eSewa', 'Bank transfer', 'Card'];
  const UNPAID = 'Not paid yet';
  const MIXED = 'Mixed';
  const SITE_METHODS = { cash: 'Cash', qr: 'QR', unknown: 'Not recorded' }; // Payments on the booking site.
  const SIDES = { games: 'Games', garden: 'Beer garden', general: 'Shared' };

  // Category name as stored, and the part of the business it normally belongs to.
  const CATEGORIES = {
    income: {
      'Futsal booking': 'games', 'Pickleball booking': 'games', 'Equipment rental': 'games',
      'Food sales': 'garden', 'Beer sales': 'garden', 'Soft drinks': 'garden',
      'Events': 'garden', 'Other income': 'general',
    },
    expense: {
      'Stock purchase': 'garden', 'Staff wages': 'general', 'Rent': 'general', 'Utilities': 'general',
      'Maintenance': 'games', 'Cleaning': 'general', 'Equipment': 'games', 'Marketing': 'general',
      'Licenses & fees': 'general', 'Other expense': 'general',
    },
  };

  // Shorter names for the screen. The stored names stay the same so old entries still match.
  const SHORT = {
    'Futsal booking': 'Futsal', 'Pickleball booking': 'Pickleball', 'Equipment rental': 'Rentals', 'Food sales': 'Food',
    'Beer sales': 'Beer', 'Other income': 'Other', 'Stock purchase': 'Stock', 'Staff wages': 'Wages', 'Maintenance': 'Repairs',
    'Licenses & fees': 'Fees', 'Other expense': 'Other', 'Bank transfer': 'Bank',
  };
  const short = name => SHORT[name] ?? name;

  const $ = id => document.getElementById(id);
  const form = $('entry-form');

  /* ---------- Dates, money, text ---------- */

  const todayKey = () => new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const utc = key => new Date(`${key.length === 7 ? `${key}-01` : key}T00:00:00Z`);
  const showDate = (key, options) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...options }).format(utc(key));
  function addDays(key, count) { const d = utc(key); d.setUTCDate(d.getUTCDate() + count); return d.toISOString().slice(0, 10); }
  function addMonths(key, count) { const d = utc(key); d.setUTCMonth(d.getUTCMonth() + count); return d.toISOString().slice(0, 7); }
  const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(utc(value).getTime());

  function dayName(key) {
    if (key === todayKey()) return 'Today';
    if (key === addDays(todayKey(), -1)) return 'Yesterday';
    const sameYear = key.slice(0, 4) === todayKey().slice(0, 4);
    return showDate(key, { weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
  }

  // Weeks and months are both named by their first day. Weeks run Sunday to Saturday.
  const startOf = (kind, key) => (kind === 'month' ? `${key.slice(0, 7)}-01` : addDays(key, -utc(key).getUTCDay()));
  const shift = (kind, first, count) => (kind === 'month' ? `${addMonths(first, count)}-01` : addDays(first, count * 7));
  const endOf = (kind, first) => addDays(shift(kind, first, 1), -1);
  function periodName(kind, first) {
    if (kind === 'month') return showDate(first, { month: 'long', year: 'numeric' });
    const last = endOf(kind, first);
    const year = last.slice(0, 4) === todayKey().slice(0, 4) ? {} : { year: 'numeric' };
    return `${showDate(first, first.slice(0, 7) === last.slice(0, 7) ? { day: 'numeric' } : { day: 'numeric', month: 'short' })} to ${showDate(last, { day: 'numeric', month: 'short', ...year })}`;
  }

  const digits = new Intl.NumberFormat('en-NP', { maximumFractionDigits: 0 });
  const money = value => `${value < 0 ? '−' : ''}Rs ${digits.format(Math.abs(value))}`;
  const signed = t => `${t.type === 'income' ? '+' : '−'} ${money(Number(t.amount))}`;
  const total = (items, type) => items.reduce((sum, t) => sum + (t.type === type ? Number(t.amount) : 0), 0);
  const esc = value => String(value ?? '').replace(/[&<>'"]/g, c => `&#${c.charCodeAt(0)};`);
  const uid = prefix => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  const readAmount = input => input.value.replace(/\D/g, '');
  function formatAmount(input) {
    const before = input.value.slice(0, input.selectionStart ?? input.value.length).replace(/\D/g, '').length;
    const raw = readAmount(input).slice(0, 10);
    input.value = raw ? digits.format(Number(raw)) : '';
    let caret = 0;
    for (let seen = 0; caret < input.value.length && seen < before; caret++) if (/\d/.test(input.value[caret])) seen++;
    if (document.activeElement === input) input.setSelectionRange(caret, caret);
  }

  /* ---------- Storage and sync ----------
     Every change is a small operation ("put this entry", "delete that one"). It is kept on
     this device until the server has it, then replayed on top of the newest shared copy, so
     two people saving together, or a dropped connection, never loses an entry. */

  const memory = {};
  function read(key) {
    try { return JSON.parse(localStorage.getItem(key)) ?? memory[key] ?? null; } catch { return memory[key] ?? null; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); delete memory[key]; } catch { memory[key] = value; }
  }
  const list = value => (Array.isArray(value) ? value : []);
  const pending = () => list(read(PENDING_KEY));

  function normalise(data) {
    // Bookings and inventory have no screen any more, but their records are kept as they are.
    return { ...data, transactions: list(data?.transactions), bookings: list(data?.bookings), inventory: list(data?.inventory), closings: list(data?.closings), debts: list(data?.debts), staff: list(data?.staff), saleNotes: list(data?.saleNotes) };
  }

  function firstCopy() {
    const cached = read(CACHE_KEY);
    if (cached) return normalise(cached);
    return normalise({ ...read('strike-yard-operations-v1'), transactions: read('strike-yard-ledger-v1') });
  }

  function apply(data, ops) {
    const next = { ...data, transactions: [...data.transactions], closings: [...data.closings], bookings: [...data.bookings], debts: [...data.debts], staff: [...data.staff], saleNotes: [...data.saleNotes] };
    for (const op of ops) {
      const id = op.item?.id ?? op.id;
      const rows = next[op.in];
      const at = rows.findIndex(row => row.id === id);
      if (op.item) { if (at < 0) rows.push(op.item); else rows[at] = op.item; }
      else if (at >= 0) rows.splice(at, 1);
    }
    return next;
  }

  // Where the shared copy lives: this site's own server, or Firebase on the GitHub Pages copy.
  const serverStore = {
    async load() {
      const response = await fetch('/api/state', { headers: { accept: 'application/json' } });
      if (response.status === 401) return { status: 'signin' };
      if (!response.ok) return { status: 'offline' };
      const shared = await response.json();
      return { status: 'ok', state: shared.state, version: Number(shared.version) || 0, viewer: shared.viewer?.email ?? null };
    },
    async save(state, version, action) {
      const response = await fetch('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state, version, action }) });
      return response.ok ? 'ok' : { 401: 'signin', 409: 'conflict', 413: 'full' }[response.status] ?? 'offline';
    },
    async putPhoto(id, blob) {
      const response = await fetch(`/api/photo/${id}`, { method: 'PUT', headers: { 'content-type': 'image/jpeg' }, body: blob });
      return response.ok ? 'ok' : response.status === 401 ? 'signin' : 'offline';
    },
    async photo(id) {
      const response = await fetch(`/api/photo/${id}`);
      return response.ok ? response.blob() : null;
    },
  };
  const store = window.ledgerStore ?? serverStore;

  let base = firstCopy();
  let data = apply(base, pending());
  let viewer = null;
  let loaded = Boolean(read(CACHE_KEY));
  let syncing = false;
  let syncAgain = false;

  function change(ops, label) {
    write(PENDING_KEY, [...pending(), ...ops.map(op => ({ ...op, key: uid('o'), label }))]);
    data = apply(base, pending());
    render();
    void sync();
  }

  function showSync(kind) {
    const box = $('sync');
    const waiting = pending().length;
    box.classList.toggle('is-problem', kind === 'offline' || kind === 'signin' || kind === 'full' || kind === 'photos');
    if (kind === 'saving') box.textContent = waiting ? 'Saving…' : '';
    else if (kind === 'saved') box.textContent = 'Saved';
    else if (kind === 'signin' && store.connect) { box.textContent = ''; store.connect(() => void sync()); }
    else if (kind === 'signin') box.innerHTML = 'Not signed in. <a href="/signin-with-chatgpt?return_to=/" target="_top">Sign in</a>';
    else if (kind === 'full') box.textContent = 'Not saved online: storage is full';
    else {
      box.innerHTML = `${kind === 'photos' ? 'Photo not uploaded yet.' : waiting ? 'Saved on this device only.' : 'Offline.'} <button type="button">Try again</button>`;
      box.querySelector('button').addEventListener('click', () => void sync());
    }
  }

  async function sync() {
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    showSync('saving');
    let result = 'offline';
    try {
      do { syncAgain = false; result = await syncOnce(); if (result === 'saved') result = await uploadPhotos(); } while (syncAgain && result === 'saved');
    } catch { result = 'offline'; }
    syncing = false;
    showSync(result);
    if (result === 'saved') void bringBookings();
  }

  async function syncOnce() {
    for (let attempt = 0; attempt < 5; attempt++) {
      const shared = await store.load();
      if (shared.status !== 'ok') return shared.status;
      viewer = shared.viewer;
      const ops = pending();
      const start = shared.state ? normalise(shared.state) : base;
      const next = apply(start, ops);

      if (ops.length || !shared.state) {
        const labels = [...new Set(ops.map(op => op.label))];
        const saved = await store.save(next, shared.version, labels.join('; ') || 'Started ledger');
        if (saved === 'conflict') continue;
        if (saved !== 'ok') return saved;
      }

      const done = new Set(ops.map(op => op.key));
      const before = JSON.stringify(data);
      base = next;
      write(CACHE_KEY, base);
      write(PENDING_KEY, pending().filter(op => !done.has(op.key)));
      data = apply(base, pending());
      const first = !loaded;
      loaded = true;
      if (first || JSON.stringify(data) !== before) render();
      return 'saved';
    }
    return 'offline';
  }

  /* ---------- Booking site ----------
     Court payments are recorded on the booking site. Its daily totals are copied in as ordinary
     entries, one per day, activity and payment method. The id is made from those three, so every
     device writes the same entry, and a correction over there changes it here. */

  const BOOKINGS_FROM = '2026-12-27';
  const BOOKINGS_EVERY = 5 * 60_000;
  const SITE_KINDS = { futsal: 'Futsal booking', pickleball: 'Pickleball booking', other: 'Other income' };
  let bookingsNext = 0;
  let bookingsBusy = false;
  let bookingsFailed = false;

  async function bringBookings() {
    if (!store.bookings || bookingsBusy || Date.now() < bookingsNext) return;
    bookingsBusy = true;
    const recent = addDays(today, -60);
    const from = recent > BOOKINGS_FROM ? recent : BOOKINGS_FROM;
    const to = today;
    const lines = await store.bookings(from, to).catch(() => null);
    bookingsBusy = false;
    bookingsNext = Date.now() + (lines ? BOOKINGS_EVERY : 60_000);
    bookingsFailed = !lines;
    renderBookingsNote();
    if (!lines) return;

    const ops = [];
    const old = new Map(data.transactions.filter(t => t.fromBookings && t.date >= from && t.date <= to).map(t => [t.id, t]));
    for (const { date, kind, method, amount, hours = [] } of lines) {
      const category = SITE_KINDS[kind];
      if (!category || !SITE_METHODS[method] || !isDate(date) || date < from || date > to || !(amount > 0)) continue;
      const id = `b${date}-${kind}-${method}`;
      const known = old.get(id);
      old.delete(id);
      if (known?.amount === amount && JSON.stringify(known.hours ?? []) === JSON.stringify(hours)) continue;
      ops.push({ in: 'transactions', item: {
        id, date, type: 'income', category, description: category, amount, method: SITE_METHODS[method],
        ledger: CATEGORIES.income[category], reference: '', notes: 'From booking site', fromBookings: true, hours,
      } });
    }
    for (const id of old.keys()) ops.push({ in: 'transactions', id });
    if (ops.length) change(ops, 'Updated from booking site');
  }

  // Typing a court sale by hand as well would count it twice.
  const isSiteSale = (type, category, date) => Boolean(store.bookings) && type === 'income' && date >= BOOKINGS_FROM
    && (category === SITE_KINDS.futsal || category === SITE_KINDS.pickleball);

  function renderBookingsNote() { $('bookings-note').hidden = !bookingsFailed || day < BOOKINGS_FROM; }

  /* ---------- Bill photos ----------
     A photo is shrunk on the phone and kept in its own small database there until the server
     has it. The entry only stores the photo's id. */

  const MAX_PHOTOS = 4;
  const drafts = new Map(); // Picked for the open form, not saved yet.
  const waiting = new Map(); // Fallback when the browser blocks its database.
  let photos = [];
  let shrinking = 0;
  let photoDb;

  function photoStore(mode, run) {
    photoDb ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('strike-yard-photos', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('waiting');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return photoDb.then(db => new Promise((resolve, reject) => {
      const transaction = db.transaction('waiting', mode);
      const request = run(transaction.objectStore('waiting'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    }));
  }

  async function shrink(file) {
    const picture = await createImageBitmap(file, { imageOrientation: 'from-image' });
    for (const [side, quality] of [[1600, 0.72], [1300, 0.6], [1000, 0.5]]) {
      const scale = Math.min(1, side / Math.max(picture.width, picture.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(picture.width * scale));
      canvas.height = Math.max(1, Math.round(picture.height * scale));
      const pen = canvas.getContext('2d');
      pen.fillStyle = 'white';
      pen.fillRect(0, 0, canvas.width, canvas.height);
      pen.drawImage(picture, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size < 700_000) { picture.close(); return blob; }
    }
    throw new Error('Photo could not be made small enough.');
  }

  async function addPhotos(files) {
    const room = MAX_PHOTOS - photos.length;
    const list = photos;
    $('photo-error').textContent = files.length > room ? `Up to ${MAX_PHOTOS} photos for each entry.` : '';
    for (const file of files.slice(0, room)) {
      shrinking++;
      renderPhotos();
      try {
        const blob = await shrink(file);
        // The form may have been closed or saved while the photo was being shrunk.
        if (photos === list) { const id = uid('p'); drafts.set(id, blob); photos.push(id); }
      } catch { $('photo-error').textContent = 'That picture could not be opened. Try taking a new photo.'; }
      shrinking--;
      renderPhotos();
    }
  }

  async function keepDrafts() {
    for (const [id, blob] of drafts) {
      if (!photos.includes(id)) continue;
      try { await photoStore('readwrite', store => store.put(blob, id)); } catch { waiting.set(id, blob); }
    }
    drafts.clear();
  }

  async function uploadPhotos() {
    let ids = [];
    try { ids = await photoStore('readonly', store => store.getAllKeys()); } catch { /* Only the fallback is left. */ }
    for (const id of [...ids, ...waiting.keys()]) {
      const blob = waiting.get(id) ?? await photoStore('readonly', store => store.get(id));
      const sent = await store.putPhoto(id, blob).catch(() => 'offline');
      if (sent !== 'ok') return sent === 'signin' ? 'signin' : 'photos';
      if (!waiting.delete(id)) await photoStore('readwrite', store => store.delete(id));
    }
    return 'saved';
  }

  function photoButtons(ids, removable) {
    return ids.map((id, i) => `<div class="photo"><button type="button" class="photo-open" data-photo="${esc(id)}" aria-label="Open photo ${i + 1}">Loading…</button>${removable ? `<button type="button" class="photo-remove" data-remove-photo="${esc(id)}" aria-label="Remove photo ${i + 1}">×</button>` : ''}</div>`).join('');
  }
  async function photoSource(id) {
    let blob = drafts.get(id) ?? waiting.get(id);
    if (!blob) try { blob = await photoStore('readonly', store => store.get(id)); } catch { /* Use the shared copy. */ }
    blob ??= await store.photo(id).catch(() => null);
    return blob ? URL.createObjectURL(blob) : '';
  }
  function loadPhotos(box) {
    box.querySelectorAll('[data-photo]').forEach(async button => {
      const img = new Image();
      img.alt = '';
      const free = () => URL.revokeObjectURL(img.src);
      img.onload = () => { button.replaceChildren(img); free(); };
      img.onerror = () => { button.textContent = 'Not here yet'; free(); };
      const source = await photoSource(button.dataset.photo);
      if (source) img.src = source; else button.textContent = 'Not here yet';
    });
  }
  function renderPhotos() {
    $('photo-field').hidden = picked('type') !== 'expense' && !photos.length;
    $('photos').innerHTML = photoButtons(photos, true);
    loadPhotos($('photos'));
    $('photo-label').textContent = shrinking ? 'Adding photo…' : photos.length ? 'Add another photo' : 'Add photo of the bill';
    $('photo-input').disabled = shrinking > 0;
    $('photo-input').parentElement.hidden = photos.length >= MAX_PHOTOS;
    $('save').disabled = shrinking > 0;
  }
  async function openPhoto(id) {
    const source = await photoSource(id);
    if (!source) { toast('That photo has not been uploaded yet.'); return; }
    $('photo-full').src = source;
    $('photo-dialog').showModal();
    $('photo-dialog').addEventListener('close', () => { $('photo-full').removeAttribute('src'); URL.revokeObjectURL(source); }, { once: true });
  }

  /* ---------- Screen state ---------- */

  let view = 'summary';
  let today = todayKey();
  let day = today;
  let choosingDay = false; // "Another day" was tapped, so keep its date box open.
  let period = 'month';
  let start = startOf(period, today);
  let editing = null;
  let returnTo = 'today';
  let shown = PAGE_SIZE;
  let tillDay = null;
  let tillText = '';
  let openDebt = null;
  let openPerson = null;
  let week = null; // The whole-week form: its first day and the amounts it opened with.
  let editingPerson = null;

  const newestFirst = items => items
    .map((t, index) => ({ t, index }))
    .sort((a, b) => b.t.date.localeCompare(a.t.date) || b.index - a.index)
    .map(x => x.t);

  function rows(items) {
    // A week's note is kept on each of its entries, but one mention in a list is enough.
    const noted = new Set();
    const noteOf = t => { if (t.weekOf && noted.has(t.weekOf)) return ''; if (t.weekOf && t.notes) noted.add(t.weekOf); return t.notes; };
    const siteSales = new Set();
    return `<ul class="rows">${items.map(t => {
      if (t.fromBookings) {
        // Cash and QR from the booking site are separate entries, shown together under one total.
        const key = saleKey(t);
        if (siteSales.has(key)) return '';
        siteSales.add(key);
        return siteSale(key, items.filter(x => x.fromBookings && x.date === t.date && x.category === t.category));
      }
      const title = !t.description || t.description === t.category ? short(t.category) : t.description;
      const detail = [t.weekOf ? `Whole week, ${periodName('week', t.weekOf)}` : '', title === short(t.category) ? '' : short(t.category), short(t.method), t.photos?.length ? 'Photo' : '', noteOf(t), t.reference].filter(Boolean).join(' · ');
      return `<li><button type="button" class="row" data-edit="${esc(t.id)}"><span>${esc(title)}<small>${esc(detail)}</small></span><b class="${t.type === 'income' ? 'is-in' : 'is-out'}">${signed(t)}</b></button></li>`;
    }).join('')}</ul>`;
  }

  const openSales = new Set(); // Kept open when the list is drawn again.
  const clock = hour => `${hour % 12 || 12} ${hour % 24 >= 12 ? 'PM' : 'AM'}`;
  const hourSpan = hour => (clock(hour).slice(-2) === clock(hour + 1).slice(-2) ? `${hour % 12 || 12} – ${clock(hour + 1)}` : `${clock(hour)} – ${clock(hour + 1)}`);

  // Notes on court sales are kept apart from the sales, which are replaced when the booking site changes.
  const saleKey = t => `${t.date} ${t.category}`;
  const saleNote = key => data.saleNotes.find(n => n.id === key)?.text ?? '';
  const noteDrafts = new Map(); // Typed but not saved, so a redraw does not lose it.

  function saveSaleNote(event) {
    const key = event.target.dataset?.saleNote;
    if (!key) return;
    event.preventDefault();
    const text = event.target.querySelector('input').value.trim();
    const old = data.saleNotes.find(n => n.id === key);
    noteDrafts.delete(key);
    if (text === (old?.text ?? '')) { render(); return; }
    change([text ? { in: 'saleNotes', item: { id: key, text } } : { in: 'saleNotes', id: key }], `${text ? 'Saved' : 'Removed'} note on ${key}`);
    toast(text ? 'Note saved.' : 'Note removed.', [old ? { in: 'saleNotes', item: old } : { in: 'saleNotes', id: key }]);
  }

  function siteSale(key, group) {
    const note = saleNote(key);
    const line = (name, amount, note = '') => `<div><dt>${esc(name)}${note ? ` <small>${esc(note)}</small>` : ''}</dt><dd>${money(amount)}</dd></div>`;
    const methods = Object.values(SITE_METHODS).map(name => [name, total(group.filter(t => t.method === name), 'income')]).filter(([, amount]) => amount);
    const hours = group.flatMap(t => list(t.hours).map(h => ({ ...h, method: t.method }))).sort((a, b) => a.hour - b.hour || (a.court ?? 0) - (b.court ?? 0));
    return `<li><details class="sale" data-sale="${esc(key)}"${openSales.has(key) ? ' open' : ''}>
      <summary class="row"><span>${esc(short(group[0].category))}<small>From booking site</small>${note ? `<small class="sale-note">${esc(note)}</small>` : ''}</span><b class="is-in">+ ${money(total(group, 'income'))}</b></summary>
      <form class="note-form" data-sale-note="${esc(key)}"><label>Note<input maxlength="200" autocomplete="off" placeholder="Took Rs 5,000 cash home" value="${esc(noteDrafts.get(key) ?? note)}"></label><button class="button">Save note</button></form>
      <dl>${methods.map(([name, amount]) => line(name, amount)).join('')}</dl>
      ${hours.length ? `<h4>By hour</h4><dl>${hours.map(h => line(hourSpan(h.hour), h.amount, [h.court ? `Court ${h.court}` : '', h.method].filter(Boolean).join(' · '))).join('')}</dl>` : ''}
    </details></li>`;
  }

  function sums(items) {
    const moneyIn = total(items, 'income');
    const moneyOut = total(items, 'expense');
    return `<div><dt>Money in</dt><dd class="is-in">${money(moneyIn)}</dd></div>
      <div><dt>Money out</dt><dd class="is-out">${money(moneyOut ? -moneyOut : 0)}</dd></div>
      <div class="total"><dt>Left over</dt><dd>${money(moneyIn - moneyOut)}</dd></div>`;
  }

  /* ---------- Today ---------- */

  function renderDay() {
    const items = newestFirst(data.transactions.filter(t => t.date === day && !t.weekOf));
    const weekly = data.transactions.filter(t => t.date === day && t.weekOf);
    $('day-week').hidden = !weekly.length;
    $('day-week-list').innerHTML = rows(weekly);
    $('day-title').textContent = dayName(day);
    $('day-next').disabled = day >= today;
    $('day-sums').innerHTML = sums(items);
    $('day-list').innerHTML = items.length ? rows(items) : `<p class="empty">${loaded ? 'Nothing added for this day yet.' : 'Loading…'}</p>`;
    const byMethod = [...METHODS, SITE_METHODS.qr, SITE_METHODS.unknown].map(name => [name, items.filter(t => (name === 'Cash' ? isCash(t) : t.method === name))]).filter(([, group]) => group.length);
    $('day-methods').textContent = byMethod.map(([name, group]) => `${short(name)} ${money(total(group, 'income') - total(group, 'expense'))}`).join(' · ');
    $('share').hidden = !items.length;
    renderBookingsNote();
    renderTill();
    renderRepeats();
    renderBills();
  }

  /* Entries added at least twice lately, offered as one tap. */
  function repeats(type) {
    const since = addDays(today, -60);
    const found = new Map();
    data.transactions.filter(t => t.type === type && t.date >= since && !t.staffId && !t.weekOf && !t.fromBookings && !isSample(t)).forEach(t => {
      const key = [t.category, t.amount, t.method, t.ledger].join('|');
      const entry = found.get(key) ?? { t, count: 0 };
      entry.count++;
      found.set(key, entry);
    });
    return [...found.values()].filter(x => x.count > 1).sort((a, b) => b.count - a.count).slice(0, 4).map(x => x.t);
  }
  function renderRepeats() {
    const items = editing ? [] : repeats(picked('type'));
    $('repeats').hidden = !items.length;
    $('repeat-list').innerHTML = items.map(t => `<button type="button" data-fill="${esc(t.id)}">${esc(short(t.category))} ${digits.format(Number(t.amount))}${isCash(t) ? '' : ` · ${esc(short(t.method))}`}</button>`).join('');
  }

  /* Regular bills paid last month, once this month reaches the same day without them. */
  function dueBills() {
    const now = today.slice(0, 7);
    const last = addMonths(now, -1);
    return ['Rent', ...(data.staff.length ? [] : ['Staff wages']), 'Utilities'].flatMap(category => {
      const paid = data.transactions.filter(t => t.type === 'expense' && t.category === category && !isSample(t));
      const before = paid.filter(t => t.date.startsWith(last)).sort((a, b) => a.date.localeCompare(b.date));
      const waiting = data.debts.some(d => d.type === 'expense' && d.category === category && d.date.startsWith(now));
      if (!before.length || waiting || paid.some(t => t.date.startsWith(now)) || today.slice(8) < before[0].date.slice(8)) return [];
      return [{ category, entry: before[0], amount: before.length === 1 ? Number(before[0].amount) : 0 }];
    });
  }
  function renderBills() {
    const bills = view === 'today' && !editing ? dueBills() : [];
    $('bills').hidden = !bills.length;
    $('bill-list').innerHTML = bills.map(b => `<button type="button" data-bill="${esc(b.category)}">${esc(short(b.category))}${b.amount ? ` ${digits.format(b.amount)}` : ''}</button>`).join('');
  }

  function fill(t, amount) {
    setType(t.type, t.category);
    setMethod(t.method || 'Cash');
    $('side').value = SIDES[t.ledger] ? t.ledger : 'general';
    $('amount').value = amount ? digits.format(amount) : '';
    $('amount-error').textContent = '';
    labelSave();
    (amount ? $('save') : $('amount')).focus();
  }

  function shareDay() {
    const items = data.transactions.filter(t => t.date === day && !t.weekOf);
    const saved = closing();
    const lines = [`Strike Yard, ${showDate(day, { weekday: 'long', day: 'numeric', month: 'long' })}`,
      `Money in: ${money(total(items, 'income'))}`, `Money out: ${money(total(items, 'expense'))}`,
      `Left over: ${money(total(items, 'income') - total(items, 'expense'))}`, $('day-methods').textContent];
    if (saved) {
      const difference = Number(saved.counted?.Cash || 0) - expectedCash();
      lines.push(difference === 0 ? 'Cash counted: matches' : `Cash counted: ${money(Math.abs(difference))} ${difference > 0 ? 'extra' : 'short'}`);
    }
    const text = lines.join('\n');
    if (navigator.share) navigator.share({ text }).catch(error => { if (error.name !== 'AbortError') copy(text); });
    else copy(text);
  }
  function copy(text) {
    navigator.clipboard.writeText(text).then(() => toast('Copied. Paste it into a message.'), () => toast('Could not copy on this device.'));
  }

  const isCash = t => t.method === 'Cash' || ![...METHODS, SITE_METHODS.qr, SITE_METHODS.unknown].includes(t.method);
  function expectedCash() {
    const cash = data.transactions.filter(t => t.date === day && !t.weekOf && isCash(t));
    return total(cash, 'income') - total(cash, 'expense');
  }
  const closing = () => data.closings.find(c => c.date === day);

  function renderTill() {
    const saved = closing();
    // Refill when the day or the saved count changes, but never over a number being typed.
    const savedText = saved ? digits.format(Number(saved.counted?.Cash) || 0) : '';
    if (tillDay !== day || $('counted').value === tillText) $('counted').value = savedText;
    tillDay = day;
    tillText = savedText;
    const expected = expectedCash();
    $('till-expected').textContent = expected < 0
      ? `${money(-expected)} more cash was paid out than came in, so there should be no new cash in the till.`
      : `There should be ${money(expected)} in the till, not counting the change you started with.`;
    renderTillResult();
  }

  function renderTillResult() {
    const raw = readAmount($('counted'));
    const saved = closing();
    const box = $('till-result');
    box.className = 'till-result';
    if (!raw) { box.textContent = ''; return; }
    const difference = Number(raw) - expectedCash();
    const isSaved = saved && Number(saved.counted?.Cash) === Number(raw);
    box.textContent = `${difference === 0 ? 'It matches.' : difference > 0 ? `${money(difference)} extra.` : `${money(-difference)} short.`}${isSaved ? ' Count saved.' : ''}`;
    box.classList.add(difference === 0 ? 'is-in' : 'is-out');
  }

  function saveTill(event) {
    event.preventDefault();
    const raw = readAmount($('counted'));
    if (!raw) { $('till-result').textContent = 'Enter the cash you counted.'; $('counted').focus(); return; }
    const old = closing();
    const expected = { ...old?.expected, Cash: expectedCash() };
    const counted = { ...old?.counted, Cash: Number(raw) };
    const add = values => Object.values(values).reduce((a, b) => a + (Number(b) || 0), 0);
    const item = { note: '', ...old, id: old?.id ?? uid('c'), date: day, expected, counted, difference: add(counted) - add(expected), closedBy: viewer ?? 'Owner', closedAt: Date.now() };
    change([{ in: 'closings', item }], `Counted cash for ${day}`);
    toast('Cash count saved.', [old ? { in: 'closings', item: old } : { in: 'closings', id: item.id }]);
  }

  function setDay(key) {
    day = key;
    if (!editing) $('date').value = key;
    renderDay();
    labelSave();
  }

  function stepDay(key) {
    if (!editing) choosingDay = false;
    setDay(key);
  }

  /* ---------- Entry form ---------- */

  const picked = name => form.querySelector(`input[name="${name}"]:checked`)?.value ?? '';
  const chip = (name, value, checked) => `<label><input type="radio" name="${name}" value="${esc(value)}"${checked ? ' checked' : ''}><span>${esc(short(value))}</span></label>`;

  function setType(type, category = '') {
    form.dataset.type = type;
    form.querySelector(`input[name="type"][value="${type}"]`).checked = true;
    const names = Object.keys(CATEGORIES[type]);
    if (category && !names.includes(category)) names.push(category);
    $('categories').innerHTML = names.map(name => chip('category', name, name === category)).join('');
    $('category-error').textContent = '';
    showStaffHint();
    showPerson();
    renderPhotos();
    renderRepeats();
    labelSave();
  }

  function setMethod(method) {
    const names = METHODS.includes(method) || method === UNPAID ? [...METHODS] : [...METHODS, method];
    if (!editing) names.push(UNPAID);
    $('methods').innerHTML = names.map(name => chip('method', name, name === method)).join('');
    showPerson();
  }

  function showStaffHint() {
    $('staff-hint').hidden = Boolean(editing) || !data.staff.length || picked('category') !== 'Staff wages';
    $('site-hint').hidden = !isSiteSale(picked('type'), picked('category'), $('date').value);
  }

  function showPerson() {
    $('person-field').hidden = picked('method') !== UNPAID;
    $('person-label').textContent = picked('type') === 'income' ? 'Who owes you?' : 'Who do you owe?';
    $('person-error').textContent = '';
  }

  // Matches the day buttons to the form's date.
  function showWhen() {
    const date = $('date').value;
    const when = choosingDay || !date ? 'other' : date === today ? 'today' : date === addDays(today, -1) ? 'yesterday' : 'other';
    document.querySelector(`input[name="when"][value="${when}"]`).checked = true;
    $('date').hidden = when !== 'other';
    $('date').max = today;
  }

  function pickWhen(when) {
    choosingDay = when === 'other';
    $('date-error').textContent = '';
    if (choosingDay) {
      $('date').value = '';
      labelSave();
      $('date').focus();
      try { $('date').showPicker(); } catch { /* The box can still be tapped or typed in. */ }
      return;
    }
    pickDate(when === 'today' ? today : addDays(today, -1));
  }

  // Shows that day's list too, so it is clear what has already been added.
  function pickDate(date) {
    $('date').value = date;
    $('date-error').textContent = '';
    if (!editing && isDate(date) && date > '2000' && date <= today) setDay(date);
    else labelSave();
  }

  function labelSave() {
    showWhen();
    showStaffHint();
    const amount = Number(readAmount($('amount')));
    const date = $('date').value;
    const words = picked('type') === 'income' ? 'in' : 'out';
    const when = isDate(date) && date !== today ? ` for ${dayName(date)}` : '';
    if (picked('method') === UNPAID) { $('save').textContent = `Save ${amount ? money(amount) : ''} as unpaid`.replace('  ', ' '); return; }
    $('save').textContent = editing ? 'Save changes' : amount ? `Save ${money(amount)} ${words}${when}` : `Save money ${words}${when}`;
  }

  function resetForm(type = 'income') {
    editing = null;
    choosingDay = false;
    $('date-error').textContent = '';
    $('form-title').textContent = 'Add an entry';
    $('open-week').hidden = false;
    $('form-title').classList.remove('is-editing');
    $('edit-actions').hidden = true;
    $('more-fields').open = false;
    $('amount').value = '';
    $('amount-error').textContent = '';
    $('note').value = '';
    $('person').value = '';
    $('date').value = day;
    $('side').value = type === 'income' ? 'games' : 'general';
    setMethod('Cash');
    photos = [];
    drafts.clear();
    $('photo-error').textContent = '';
    setType(type);
  }

  function startEdit(id) {
    const t = data.transactions.find(x => x.id === id);
    if (!t) return;
    if (t.weekOf) { openWeek(t.weekOf); return; }
    if (t.fromBookings) { toast('This comes from the booking site. Change it there and it will update here.'); return; }
    returnTo = view;
    editing = t;
    choosingDay = false;
    $('date-error').textContent = '';
    $('form-title').textContent = 'Change this entry';
    $('open-week').hidden = true;
    $('form-title').classList.add('is-editing');
    $('edit-actions').hidden = false;
    $('more-fields').open = true;
    $('amount').value = digits.format(Number(t.amount));
    $('amount-error').textContent = '';
    $('note').value = t.description === t.category ? '' : t.description ?? '';
    $('date').value = t.date;
    setMethod(t.method || 'Cash');
    photos = [...list(t.photos)];
    drafts.clear();
    $('photo-error').textContent = '';
    setType(t.type, t.category);
    $('side').value = SIDES[t.ledger] ? t.ledger : 'general';
    show('today');
    $('amount').focus();
  }

  function finishEdit() {
    const back = returnTo;
    resetForm();
    if (view !== back) show(back, true);
  }

  async function savingPhotos() {
    if (!drafts.size) return;
    $('save').disabled = true;
    await keepDrafts();
    $('save').disabled = false;
  }

  async function saveEntry(event) {
    event.preventDefault();
    if ($('save').disabled) return;
    const amount = Number(readAmount($('amount')));
    const category = picked('category');
    const date = $('date').value;
    $('amount-error').textContent = amount ? '' : 'Enter an amount.';
    $('category-error').textContent = category ? '' : 'Pick what it was for.';
    if (!amount) { $('amount').focus(); return; }
    if (!category) { form.querySelector('input[name="category"]').focus(); return; }
    if (!isDate(date) || (date > today && date !== editing?.date)) {
      $('date-error').textContent = date > today ? 'That day has not happened yet.' : 'Pick the day.';
      $('date').focus();
      return;
    }

    if (picked('method') === UNPAID && !editing) {
      const person = $('person').value.trim();
      if (!person) { $('person-error').textContent = 'Enter a name.'; $('person').focus(); return; }
      await savingPhotos();
      const debt = { photos, id: uid('d'), date, type: picked('type'), ledger: $('side').value, category, person, description: $('note').value.trim(), amount };
      resetForm(debt.type);
      change([{ in: 'debts', item: debt }], `Added unpaid: ${person}`);
      toast(`${money(amount)} added to Unpaid.`, [{ in: 'debts', id: debt.id }]);
      return;
    }

    await savingPhotos();
    const old = editing;
    const item = {
      reference: '', notes: '', ...old, photos,
      id: old?.id ?? uid('t'), date, type: picked('type'), ledger: $('side').value,
      category, description: $('note').value.trim() || category, amount, method: picked('method') || 'Cash',
    };
    const type = item.type;
    if (old) finishEdit();
    else { day = date; resetForm(type); }
    change([{ in: 'transactions', item }], `${old ? 'Changed' : 'Added'} ${type}: ${item.description}`);
    toast(old ? 'Changes saved.' : `${money(amount)} ${type === 'income' ? 'in' : 'out'} added.`, [old ? { in: 'transactions', item: old } : { in: 'transactions', id: item.id }]);
  }

  function deleteEntry() {
    const old = editing;
    if (!old) return;
    finishEdit();
    change([{ in: 'transactions', id: old.id }], `Deleted transaction: ${old.description}`);
    toast('Entry deleted.', [{ in: 'transactions', item: old }]);
  }

  /* ---------- Whole week ----------
     One entry per category, marked with the week it covers. The id comes from the week and the
     category, so opening a week again changes its totals, and two people can't add it twice. */

  const weekLines = first => data.transactions.filter(t => t.weekOf === first);
  const lineId = (first, type, category) => `w${first}-${type}-${category.toLowerCase().replace(/[^a-z]+/g, '-')}`;
  const weekInputs = () => [...document.querySelectorAll('#view-week [data-category]')];
  const weekMethod = () => document.querySelector('input[name="week-method"]:checked').value;
  const weekNote = first => weekLines(first).find(t => t.notes)?.notes ?? '';
  const weekDirty = () => $('week-note').value.trim() !== week.note || weekInputs().some(input => readAmount(input) !== (week.opened[input.id] ?? ''));

  // The week that has just ended, or this week once it reaches Saturday.
  function lastFullWeek() {
    const now = startOf('week', today);
    return today === endOf('week', now) ? now : shift('week', now, -1);
  }

  function fillWeek(first) {
    const lines = weekLines(first);
    const methods = new Set(lines.map(t => t.method));
    week = { first, opened: {}, note: weekNote(first), method: methods.size === 1 ? [...methods][0] : MIXED };
    $('week-note').value = week.note;
    for (const type of ['income', 'expense']) {
      const names = Object.keys(CATEGORIES[type]).filter(name => name !== 'Staff wages' || !data.staff.length || lines.some(t => t.category === name));
      $(`week-${type}`).innerHTML = names.map(name => {
        const id = lineId('', type, name);
        const amount = lines.find(t => t.type === type && t.category === name)?.amount;
        if (amount) week.opened[id] = String(amount);
        return `<div class="line"><label for="${id}">${esc(short(name))}</label><input id="${id}" data-type="${type}" data-category="${esc(name)}" inputmode="numeric" autocomplete="off" maxlength="14" placeholder="0" value="${amount ? digits.format(Number(amount)) : ''}"></div>`;
      }).join('');
    }
    $('week-methods').innerHTML = [MIXED, ...METHODS].map(name => chip('week-method', name, name === week.method)).join('');
    $('week-error').textContent = '';
    renderWeek();
  }

  function openWeek(first = lastFullWeek()) {
    fillWeek(first);
    show('week');
  }

  function moveWeek(count) {
    const next = shift('week', week.first, count);
    if (weekDirty()) {
      const typed = [$('week-note'), ...weekInputs()].map(input => [input.id, input.value]);
      if (!Object.keys(week.opened).length && !weekLines(next).length) {
        // Both weeks are empty, so keep what was typed: the wrong week was showing.
        fillWeek(next);
        typed.forEach(([id, value]) => { if ($(id)) $(id).value = value; });
        renderWeek();
        return;
      }
      if (!confirm('Leave this week without saving what you typed?')) return;
    }
    fillWeek(next);
  }

  // Only the words and totals, never the boxes, so an update from your partner can't undo typing.
  function renderWeek() {
    const end = endOf('week', week.first);
    const date = end < today ? end : today;
    $('week-title').textContent = periodName('week', week.first);
    $('week-next').disabled = week.first >= startOf('week', today);
    const others = between(data.transactions, week.first, end).filter(t => !t.weekOf);
    $('week-already').hidden = !others.length;
    $('week-already').textContent = `Already added for this week: ${money(total(others, 'income'))} in and ${money(total(others, 'expense'))} out. Leave those out here, or they will count twice.`;
    $('week-month').hidden = week.first.slice(0, 7) === date.slice(0, 7);
    $('week-month').textContent = `This week covers two months. It will count in ${showDate(date, { month: 'long' })}.`;
    $('week-staff').hidden = !data.staff.length;
    $('week-sums').innerHTML = sums(weekInputs().map(input => ({ type: input.dataset.type, amount: Number(readAmount(input)) })));
  }

  function saveWeek(event) {
    event.preventDefault();
    const { first, opened } = week;
    const end = endOf('week', first);
    const method = weekMethod();
    const existing = weekLines(first);
    const typedNote = $('week-note').value.trim();
    const renoted = typedNote !== week.note;
    const note = renoted ? typedNote : weekNote(first);
    const ops = [], undo = [];
    for (const input of weekInputs()) {
      const { type, category } = input.dataset;
      const old = existing.find(t => t.type === type && t.category === category);
      const typed = readAmount(input);
      const amount = typed === (opened[input.id] ?? '') ? Number(old?.amount ?? 0) : Number(typed);
      const how = old && method === week.method ? old.method : method;
      if (amount === Number(old?.amount ?? 0) && (!old || (how === old.method && !renoted))) continue;
      const id = old?.id ?? lineId(first, type, category);
      undo.push(old ? { in: 'transactions', item: old } : { in: 'transactions', id });
      ops.push(amount ? { in: 'transactions', item: {
        reference: '', description: category, ledger: CATEGORIES[type][category], ...old,
        id, notes: note, date: end < today ? end : today, type, category, amount, method: how, weekOf: first,
      } } : { in: 'transactions', id });
    }
    if (!ops.length) {
      $('week-error').textContent = existing.length ? 'Nothing has changed.' : 'Enter at least one amount.';
      return;
    }
    change(ops, `Saved whole week ${first}`);
    showWeekSummary(first);
    toast(`Week of ${periodName('week', first)} saved.`, undo);
  }

  function showWeekSummary(first) {
    period = 'week';
    start = first;
    document.querySelector('input[name="period"][value="week"]').checked = true;
    show('summary');
    showPeriod();
  }

  /* ---------- Unpaid ---------- */

  // Unpaid bookings from the first version show up here too, apart from its made-up ones.
  function unpaid() {
    const old = data.bookings.filter(b => b.payment !== 'paid' && Number(b.amount) > 0 && !/^b0[1-6]$/.test(b.id)).map(b => ({
      id: b.id, booking: b, date: b.date, type: 'income', ledger: 'games', person: b.customer, amount: Number(b.amount),
      category: b.court === 'Futsal court' ? 'Futsal booking' : 'Pickleball booking',
      description: [b.payment === 'partial' ? 'part paid' : '', b.note].filter(Boolean).join(', '),
    }));
    return [...data.debts, ...old].sort((a, b) => a.date.localeCompare(b.date));
  }

  function debtRow(d) {
    const open = d.id === openDebt;
    const detail = [short(d.category), dayName(d.date), d.description].filter(Boolean).join(' · ');
    return `<li><button type="button" class="row" data-debt="${esc(d.id)}" aria-expanded="${open}"><span>${esc(d.person)}<small>${esc(detail)}</small></span><b>${money(Number(d.amount))}</b></button>${open ? `
      <form class="settle" id="settle-form" novalidate>
        ${list(d.photos).length ? `<div class="photos">${photoButtons(d.photos, false)}</div>` : ''}
        <div class="field"><label for="settle-amount">${d.type === 'income' ? 'How much did they pay?' : 'How much did you pay?'}</label><input id="settle-amount" inputmode="numeric" autocomplete="off" maxlength="14" value="${digits.format(Number(d.amount))}"><p class="error" id="settle-error" role="alert"></p></div>
        <fieldset class="field"><legend>Paid by</legend><div class="chips">${METHODS.map(name => chip('settle-method', name, name === 'Cash')).join('')}</div></fieldset>
        <div><button type="submit" class="button primary">Mark as paid</button><button type="button" class="button danger" id="remove-debt">Remove</button></div>
      </form>` : ''}</li>`;
  }

  function renderUnpaid() {
    const typed = $('settle-amount')?.value;
    const method = document.querySelector('input[name="settle-method"]:checked')?.value;
    const formFor = $('settle-form')?.dataset.debt;
    for (const [type, box, none] of [['income', 'owed-in', 'Nobody owes you anything.'], ['expense', 'owed-out', 'You have nothing to pay.']]) {
      const items = unpaid().filter(d => d.type === type);
      $(box).innerHTML = items.length ? `<p class="owed-total">${money(items.reduce((sum, d) => sum + Number(d.amount), 0))}</p><ul class="rows">${items.map(debtRow).join('')}</ul>` : `<p class="empty">${loaded ? none : 'Loading…'}</p>`;
    }
    if (!$('settle-form')) return;
    loadPhotos($('settle-form'));
    $('settle-form').dataset.debt = openDebt;
    if (formFor === openDebt) {
      // Keep what is being typed when a partner's change redraws the list.
      $('settle-amount').value = typed;
      document.querySelector(`input[name="settle-method"][value="${method}"]`).checked = true;
    }
  }

  function clearDebt(d, payment) {
    return d.booking
      ? { ops: [{ in: 'bookings', item: { ...d.booking, payment } }], undo: [{ in: 'bookings', item: d.booking }] }
      : { ops: [{ in: 'debts', id: d.id }], undo: [{ in: 'debts', item: d }] };
  }

  function settleDebt(event) {
    event.preventDefault();
    const d = unpaid().find(x => x.id === openDebt);
    if (!d) return;
    const amount = Number(readAmount($('settle-amount')));
    const left = Number(d.amount) - amount;
    if (!amount || left < 0) {
      $('settle-error').textContent = amount ? `That is more than the ${money(Number(d.amount))} owed.` : 'Enter an amount.';
      $('settle-amount').focus();
      return;
    }
    const { ops, undo } = clearDebt(d, 'paid');
    const item = { id: uid('t'), date: today, type: d.type, ledger: d.ledger, category: d.category, description: d.person, amount, method: document.querySelector('input[name="settle-method"]:checked').value, reference: '', notes: d.description ?? '', photos: list(d.photos) };
    ops.push({ in: 'transactions', item });
    undo.push({ in: 'transactions', id: item.id });
    if (left && d.booking) {
      const { booking, ...rest } = d;
      const remaining = { ...rest, id: uid('d'), amount: left };
      ops.push({ in: 'debts', item: remaining });
      undo.push({ in: 'debts', id: remaining.id });
    } else if (left) ops[0] = { in: 'debts', item: { ...d, amount: left } };
    openDebt = null;
    change(ops, `Paid: ${d.person}`);
    toast(left ? `${money(amount)} added to today. ${money(left)} still owed.` : `${money(amount)} added to today.`, undo);
  }

  function removeDebt() {
    const d = unpaid().find(x => x.id === openDebt);
    if (!d) return;
    const { ops, undo } = clearDebt(d, 'cancelled');
    openDebt = null;
    change(ops, `Removed unpaid: ${d.person}`);
    toast('Removed without adding any money.', undo);
  }

  /* ---------- Entries ---------- */

  function filtered() {
    const query = $('search').value.trim().toLowerCase();
    const type = $('type-filter').value;
    return newestFirst(data.transactions.filter(t => (type === 'all' || (type === 'photo' ? t.photos?.length : t.type === type))
      && (!query || [t.description, t.category, short(t.category), t.notes, t.fromBookings ? saleNote(saleKey(t)) : '', t.reference, t.method, SIDES[t.ledger], t.amount].join(' ').toLowerCase().includes(query))));
  }

  function renderEntries() {
    const items = filtered();
    const days = new Map();
    items.slice(0, shown).forEach(t => days.set(t.date, [...(days.get(t.date) ?? []), t]));
    $('entry-list').innerHTML = items.length
      ? [...days].map(([date, group]) => {
        return `<div class="day-head"><h3>${esc(dayName(date))}</h3></div>${rows(group)}`;
      }).join('')
      : `<p class="empty">${!loaded ? 'Loading…' : data.transactions.length ? 'Nothing matches that search.' : 'No entries yet. Add your first one on the Today screen.'}</p>`;
    $('more').hidden = items.length <= shown;
    $('export').disabled = !items.length;
  }

  function download() {
    // A leading apostrophe stops a spreadsheet from running typed text as a formula.
    const cell = value => {
      const text = typeof value === 'string' && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value ?? '');
      return `"${text.replaceAll('"', '""')}"`;
    };
    // Cash and QR are separate lines here, so the sale's note goes on the first one only.
    const noted = new Set();
    const noteOf = t => { if (!t.fromBookings || noted.has(saleKey(t))) return ''; noted.add(saleKey(t)); return saleNote(saleKey(t)); };
    const lines = [['Date', 'In or out', 'Amount', 'What for', 'Note', 'Paid by', 'Part of business', 'Reference', 'Details'],
      ...filtered().map(t => [t.date, t.type === 'income' ? 'In' : 'Out', Number(t.amount), short(t.category), t.description === t.category ? '' : t.description, short(t.method), SIDES[t.ledger] ?? '', t.reference, [t.weekOf ? `Whole week, ${periodName('week', t.weekOf)}` : '', t.notes, noteOf(t)].filter(Boolean).join('. ')])];
    const url = URL.createObjectURL(new Blob([`\ufeff${lines.map(line => line.map(cell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: `strike-yard-${today}.csv` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------- Staff wages ----------
     Wages are ordinary "Staff wages" entries that also say who they were for and which week
     or month they cover, so what is left to pay is always worked out from the entries. */

  const rateFor = (person, start) => Number((person.rates.filter(r => r.from <= start).at(-1) ?? person.rates[0]).pay);
  const wages = (person, start) => data.transactions.filter(t => t.type === 'expense' && t.category === 'Staff wages' && t.staffId === person.id && t.wageFor === start);

  function wagePeriod(person, start) {
    const payments = wages(person, start);
    const paid = total(payments, 'expense');
    const done = list(person.skipped).includes(start) || payments.some(t => t.wageFull);
    return { start, paid, left: done ? 0 : Math.max(0, rateFor(person, start) - paid) };
  }
  function wagesLeft(person) {
    const found = [];
    for (let start = person.since; start <= startOf(person.every, today); start = shift(person.every, start, 1)) {
      const p = wagePeriod(person, start);
      if (p.left) found.push(p);
    }
    return found;
  }
  const isLate = person => wagesLeft(person).some(p => p.start < startOf(person.every, today));

  function wageForm(person) {
    const now = startOf(person.every, today);
    const left = wagesLeft(person);
    const starts = [...new Set([...left.map(p => p.start), shift(person.every, now, -1), now])].sort();
    const chosen = left[0]?.start ?? now;
    const amount = wagePeriod(person, chosen).left;
    return `<form class="settle" id="wage-form" data-person="${esc(person.id)}" novalidate>
        <div class="pair">
          <div class="field"><label for="wage-amount">Amount</label><input id="wage-amount" inputmode="numeric" autocomplete="off" maxlength="14" placeholder="0" value="${amount ? digits.format(amount) : ''}"></div>
          <div class="field"><label for="wage-for">Wages for</label><select id="wage-for">${starts.map(start => `<option value="${start}"${start === chosen ? ' selected' : ''}>${esc(person.every === 'month' ? showDate(start, { month: 'short', year: 'numeric' }) : periodName('week', start))}</option>`).join('')}</select></div>
        </div>
        <p class="error" id="wage-error" role="alert"></p>
        <fieldset class="field"><legend>Paid by</legend><div class="chips">${METHODS.map(name => chip('wage-method', name, name === 'Cash')).join('')}</div></fieldset>
        <label class="check"><input type="checkbox" id="wage-full"><span>Nothing more to pay for this ${person.every}</span></label>
        <button type="submit" class="button primary">Save payment</button>
        <div class="minor"><button type="button" class="link" id="change-staff">Change wage</button><button type="button" class="link" id="remove-staff">Remove from list</button></div>
      </form>`;
  }

  function renderStaff() {
    const old = $('wage-form');
    const kept = old && { person: old.dataset.person, amount: $('wage-amount').value, start: $('wage-for').value, full: $('wage-full').checked, method: document.querySelector('input[name="wage-method"]:checked').value };
    const people = [...data.staff].sort((a, b) => a.name.localeCompare(b.name));
    const everything = people.reduce((sum, person) => sum + wagesLeft(person).reduce((n, p) => n + p.left, 0), 0);
    $('staff-list').innerHTML = !people.length
      ? `<p class="empty">${loaded ? 'Add each person and their wage once. After that you can see who still needs paying.' : 'Loading…'}</p>`
      : `<p>Left to pay</p><p class="owed-total">${money(everything)}</p><ul class="rows">${people.map(person => {
        const left = wagesLeft(person);
        const now = startOf(person.every, today);
        const open = person.id === openPerson;
        const status = left.length ? `<b class="${isLate(person) ? 'is-out' : ''}">${money(left.reduce((n, p) => n + p.left, 0))} left</b>` : '<b class="is-in">Paid</b>';
        const paidNow = wagePeriod(person, now).paid;
        const detail = [`${money(rateFor(person, now))} a ${person.every}`, paidNow && left.some(p => p.start === now) ? `${money(paidNow)} paid so far` : '', ...left.filter(p => p.start < now).map(p => `${periodName(person.every, p.start)} not finished`)].filter(Boolean).join(' · ');
        return `<li><button type="button" class="row" data-person="${esc(person.id)}" aria-expanded="${open}"><span>${esc(person.name)}<small>${esc(detail)}</small></span>${status}</button>${open ? wageForm(person) : ''}</li>`;
      }).join('')}</ul>`;
    if (kept && $('wage-form')?.dataset.person === kept.person) {
      $('wage-for').value = kept.start;
      if (!$('wage-for').value) $('wage-for').selectedIndex = 0;
      $('wage-amount').value = kept.amount;
      $('wage-full').checked = kept.full;
      document.querySelector(`input[name="wage-method"][value="${kept.method}"]`).checked = true;
    }
  }

  const personOpen = () => data.staff.find(p => p.id === openPerson);

  function saveWage() {
    const person = personOpen();
    if (!person) return;
    const amount = Number(readAmount($('wage-amount')));
    const start = $('wage-for').value;
    const full = $('wage-full').checked;
    if (!amount && !full) { $('wage-error').textContent = 'Enter an amount.'; $('wage-amount').focus(); return; }
    openPerson = null;
    if (!amount) {
      change([{ in: 'staff', item: { ...person, skipped: [...list(person.skipped), start] } }], `Wages finished: ${person.name}`);
      toast(`Nothing more to pay ${person.name} for ${periodName(person.every, start)}.`, [{ in: 'staff', item: person }]);
      return;
    }
    const item = {
      id: uid('t'), date: today, type: 'expense', ledger: 'general', category: 'Staff wages', description: person.name, amount,
      method: document.querySelector('input[name="wage-method"]:checked').value, reference: '', notes: `For ${periodName(person.every, start)}`,
      staffId: person.id, wageFor: start, wageFull: full,
    };
    change([{ in: 'transactions', item }], `Paid wages: ${person.name}`);
    toast(`${money(amount)} paid to ${person.name}.`, [{ in: 'transactions', id: item.id }]);
  }

  function openStaffForm(person) {
    editingPerson = person;
    $('staff-form').hidden = false;
    $('staff-form-title').textContent = person ? `Change ${person.name}` : 'Add person';
    $('staff-name').value = person?.name ?? '';
    $('staff-pay').value = person ? digits.format(rateFor(person, startOf(person.every, today))) : '';
    $('staff-every').value = person?.every ?? 'month';
    $('staff-every').disabled = Boolean(person);
    $('staff-error').textContent = '';
    window.scrollTo(0, 0);
    $(person ? 'staff-pay' : 'staff-name').focus();
  }

  function saveStaff() {
    const name = $('staff-name').value.trim();
    const pay = Number(readAmount($('staff-pay')));
    if (!name || !pay) { $('staff-error').textContent = name ? 'Enter their wage.' : 'Enter a name.'; $(name ? 'staff-pay' : 'staff-name').focus(); return; }
    // Take the newest copy, in case your partner changed this person while the form was open.
    const old = editingPerson && (data.staff.find(p => p.id === editingPerson.id) ?? editingPerson);
    const every = old?.every ?? $('staff-every').value;
    const now = startOf(every, today);
    const rates = old ? (rateFor(old, now) === pay ? old.rates : [...old.rates.filter(r => r.from < now), { from: now, pay }]) : [{ from: now, pay }];
    const item = { skipped: [], since: now, ...old, id: old?.id ?? uid('s'), name, every, rates };
    $('staff-form').hidden = true;
    openPerson = null;
    change([{ in: 'staff', item }], `${old ? 'Changed' : 'Added'} staff: ${name}`);
    toast(old ? `Saved. The new wage starts this ${every}.` : `${name} added.`, [old ? { in: 'staff', item: old } : { in: 'staff', id: item.id }]);
  }

  function removeStaff() {
    const person = personOpen();
    if (!person) return;
    openPerson = null;
    change([{ in: 'staff', id: person.id }], `Removed staff: ${person.name}`);
    toast(`${person.name} removed. Past payments are kept.`, [{ in: 'staff', item: person }]);
  }

  /* ---------- Summary ---------- */

  function bars(items, type) {
    const totals = new Map();
    items.filter(t => t.type === type).forEach(t => totals.set(t.category, (totals.get(t.category) ?? 0) + Number(t.amount)));
    const sorted = [...totals].sort((a, b) => b[1] - a[1]);
    if (!sorted.length) return `<p class="empty">Nothing this ${period}.</p>`;
    return sorted.map(([name, value]) => `<div class="bar"><p><span>${esc(short(name))}</span><b>${money(value)}</b></p><i class="${type === 'income' ? 'is-in' : 'is-out'}" style="width:${Math.max(1, value / sorted[0][1] * 100)}%"></i></div>`).join('');
  }

  const between = (items, from, to) => items.filter(t => t.date >= from && t.date <= to);

  function renderComparison(all, items) {
    const last = shift(period, start, -1);
    const lastEnd = endOf(period, last);
    const isNow = start === startOf(period, today);
    const before = between(all, last, lastEnd);
    // While a week or month is still running, compare it with the same number of days before.
    const daysIn = Math.round((utc(today) - utc(start)) / 864e5);
    const sameDay = addDays(last, daysIn) < lastEnd ? addDays(last, daysIn) : lastEnd;
    const net = group => total(group, 'income') - total(group, 'expense');
    const difference = isNow ? net(between(items, start, today)) - net(between(before, last, sameDay)) : net(items) - net(before);
    const name = period === 'month' ? showDate(last, { month: 'long' }) : isNow ? 'last week' : 'the week before';
    // A whole-week total sits on one date, so part of a week can't be compared with it.
    $('compare').hidden = !before.length || !items.length || (isNow && [...before, ...items].some(t => t.weekOf));
    $('compare').textContent = difference === 0 ? `The same as ${name}${isNow ? ' at this point' : ''}.`
      : `${money(Math.abs(difference))} ${difference > 0 ? 'more' : 'less'} left over than ${isNow ? 'at this point ' : ''}${period === 'month' ? 'in ' : isNow ? '' : 'in '}${name}.`;
  }

  /* The headline: everything ever added, whatever week or month is chosen below it. */
  function renderHero() {
    const all = data.transactions;
    const now = all.filter(t => t.date === today && !t.weekOf);
    const owed = unpaid().filter(d => d.type === 'income').reduce((sum, d) => sum + Number(d.amount), 0);
    $('hero-total').textContent = all.length || loaded ? money(total(all, 'income') - total(all, 'expense')) : 'Loading…';
    $('hero-total').classList.toggle('is-long', $('hero-total').textContent.length > 11);
    $('hero-note').hidden = !all.length;
    if (all.length) {
      const first = all.reduce((least, t) => { const from = t.weekOf ?? t.date; return from < least ? from : least; }, today);
      $('hero-note').textContent = `All money in minus all money out, since ${showDate(first, { day: 'numeric', month: 'long', year: 'numeric' })}`;
    }
    const facts = [['In today', total(now, 'income')], ['Out today', total(now, 'expense')], ...(owed ? [['Still owed to you', owed]] : [])];
    $('hero-facts').innerHTML = facts.map(([name, value]) => `<div><dt>${name}</dt><dd>${money(value)}</dd></div>`).join('');
  }

  function renderFlow(items) {
    const moneyIn = total(items, 'income'), moneyOut = total(items, 'expense'), left = moneyIn - moneyOut;
    $('month-sums').innerHTML = `<div><dt>Money in</dt><dd class="is-in">${money(moneyIn)}</dd></div>
      <div><dt>Money out</dt><dd class="is-out">${money(moneyOut)}</dd></div>
      <div class="total"><dt>Left over</dt><dd>${money(left)}</dd></div>`;
    $('share-bar').hidden = $('share-text').hidden = !moneyIn || !moneyOut;
    if (!moneyIn || !moneyOut) return;
    const spent = Math.min(100, moneyOut / moneyIn * 100);
    $('share-bar').innerHTML = `<i style="width:${100 - spent}%"></i>`;
    const kept = Math.round(100 - spent);
    $('share-text').textContent = left < 0 ? `${money(-left)} more went out than came in.`
      : `Out of every Rs 100 that came in, you kept ${kept < 1 ? 'less than Rs 1' : `Rs ${kept}`}.`;
  }

  /* One column for each day. A see-through slider on top gives tapping, dragging and arrow keys. */
  let dayBars = [];
  let pickedBar = null;

  function niceTop(value) {
    const size = 10 ** Math.floor(Math.log10(value));
    return [1, 2, 4, 5, 10].find(step => step * size >= value) * size;
  }

  function renderDays(items) {
    const daily = items.filter(t => !t.weekOf);
    $('days').hidden = !daily.some(t => t.type === 'income');
    if ($('days').hidden) return;
    $('days-hint').hidden = daily.length === items.length;
    dayBars = [];
    for (let key = start; key <= endOf(period, start); key = addDays(key, 1)) {
      const group = daily.filter(t => t.date === key);
      dayBars.push({ key, moneyIn: total(group, 'income'), moneyOut: total(group, 'expense') });
    }
    const top = niceTop(Math.max(...dayBars.map(d => d.moneyIn)));
    $('days-grid').innerHTML = [top, top / 2].map(value => `<span>${digits.format(value)}</span>`).join('');
    $('days-columns').innerHTML = dayBars.map(d => `<span class="${d.key > today ? 'is-later' : ''}"><i style="height:${d.moneyIn / top * 100}%"></i></span>`).join('');
    $('days-ticks').innerHTML = dayBars.map((d, i) => `<span>${period === 'week' ? showDate(d.key, { weekday: 'short' }) : i % 7 === 0 ? i + 1 : ''}</span>`).join('');
    const past = dayBars.filter(d => d.key <= today).length;
    $('days-pick').min = 0;
    $('days-pick').max = past - 1;
    const kept = dayBars.findIndex(d => d.key === pickedBar);
    pickBar(kept >= 0 ? kept : past - 1);
  }

  function pickBar(index) {
    const at = Math.max(0, Math.min(index, Number($('days-pick').max)));
    const d = dayBars[at];
    pickedBar = d.key;
    const text = `${showDate(d.key, { weekday: 'short', day: 'numeric', month: 'short' })}: ${money(d.moneyIn)} in, ${money(d.moneyOut)} out`;
    $('days-pick').value = at;
    $('days-pick').setAttribute('aria-valuetext', text);
    $('days-read').textContent = text;
    [...$('days-columns').children].forEach((column, i) => column.classList.toggle('is-picked', i === at));
  }

  function pointAtBar(event) {
    const box = $('days-columns').getBoundingClientRect();
    pickBar(Math.floor((event.clientX - box.left) / box.width * dayBars.length));
  }

  function renderWeekdays(items) {
    const income = items.filter(t => t.type === 'income' && !t.weekOf);
    $('weekdays').hidden = period === 'week' || new Set(income.map(t => t.date)).size < 7;
    if ($('weekdays').hidden) return;
    $('weekday-title').textContent = 'Busiest days';
    $('weekday-hint').textContent = 'Average money in for each day of the week this month.';
    const days = Array.from({ length: 7 }, () => ({ sum: 0, count: 0 }));
    for (let key = start; key <= endOf(period, start) && key <= today; key = addDays(key, 1)) days[utc(key).getUTCDay()].count++;
    income.forEach(t => { days[utc(t.date).getUTCDay()].sum += Number(t.amount); });
    const values = days.map(d => (d.count ? d.sum / d.count : 0));
    const most = Math.max(...values, 1);
    $('weekday-list').innerHTML = values.map((value, i) => `<div class="weekday"><span>${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][i]}</span><i style="width:${value / most * 100}%"></i><b>${money(Math.round(value))}</b></div>`).join('');
  }

  function renderSummary() {
    renderHero();
    const side = $('side-filter').value;
    const all = data.transactions.filter(t => side === 'all' || t.ledger === side);
    const end = endOf(period, start);
    const items = between(all, start, end);
    $('month-title').textContent = periodName(period, start);
    $('month-next').disabled = start >= startOf(period, today);
    renderFlow(items);
    renderDays(items);
    $('week-note-shown').textContent = period === 'week' ? weekNote(start) : '';
    $('week-note-shown').hidden = !$('week-note-shown').textContent;
    $('summary-week').hidden = period !== 'week';
    $('summary-week').textContent = weekLines(start).length ? 'Change whole-week totals' : 'Add totals for this week';
    renderComparison(all, items);
    renderWeekdays(items);
    const shared = total(between(data.transactions, start, end).filter(t => !['games', 'garden'].includes(t.ledger)), 'expense');
    $('shared-hint').hidden = side === 'all' || !shared;
    $('shared-hint').textContent = `This leaves out ${money(shared)} of shared costs, such as rent and wages.`;
    $('in-list').innerHTML = bars(items, 'income');
    $('out-list').innerHTML = bars(items, 'expense');

    const groups = new Map();
    all.forEach(t => { const key = startOf(period, t.date); groups.set(key, [...(groups.get(key) ?? []), t]); });
    const keys = [...groups.keys()].sort().reverse();
    $('periods-title').textContent = period === 'month' ? 'All months' : keys.length > 26 ? 'Last 26 weeks' : 'All weeks';
    $('periods-head').textContent = period === 'month' ? 'Month' : 'Week';
    $('months').innerHTML = keys.slice(0, period === 'week' ? 26 : keys.length).map(key => {
      const moneyIn = total(groups.get(key), 'income'), moneyOut = total(groups.get(key), 'expense');
      const label = period === 'month' ? showDate(key, { month: 'short', year: 'numeric' }) : periodName(period, key);
      return `<tr class="${key === start ? 'is-current' : ''}"><td><button type="button" data-start="${key}">${label}</button></td><td>${digits.format(moneyIn)}</td><td>${digits.format(moneyOut)}</td><td><b>${moneyIn < moneyOut ? '−' : ''}${digits.format(Math.abs(moneyIn - moneyOut))}</b></td></tr>`;
    }).join('') || `<tr><td colspan="4">${loaded ? 'No entries yet.' : 'Loading…'}</td></tr>`;
  }

  function setPeriod(kind) {
    // Stay near what was on screen: the current week or month if today was in view, else the last part of it.
    const end = endOf(period, start);
    start = startOf(kind, today >= start && today <= end ? today : end);
    period = kind;
    renderSummary();
  }

  /* ---------- Example data from the first version ---------- */

  const isSample = t => /^t(0[1-9]|[12]\d|3[0-5])$/.test(t.id);
  function renderSampleNotice() {
    const count = data.transactions.filter(isSample).length;
    $('sample-notice').hidden = !count;
    $('sample-text').textContent = `${count} made-up example ${count === 1 ? 'entry is' : 'entries are'} still counted in your totals.`;
  }
  function removeSamples() {
    const entries = data.transactions.filter(isSample);
    const closings = data.closings.filter(c => c.id === 'c01');
    change([...entries.map(t => ({ in: 'transactions', id: t.id })), ...closings.map(c => ({ in: 'closings', id: c.id }))], 'Removed example entries');
    toast('Examples removed.', [...entries.map(item => ({ in: 'transactions', item })), ...closings.map(item => ({ in: 'closings', item }))]);
  }

  /* ---------- Shared bits ---------- */

  let undoOps = [];
  let toastTimer;
  function toast(text, undo = []) {
    undoOps = undo;
    $('undo').hidden = !undo.length;
    $('toast').hidden = false;
    $('toast-text').textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 7000);
  }

  const showPeriod = () => $('period-head').scrollIntoView();

  function startAdding(type) {
    show('today');
    // An amount half typed is kept, but always on the side that was pressed.
    if (!$('amount').value) { setDay(today); resetForm(type); }
    else if (picked('type') !== type) setType(type);
    $('amount').focus();
  }

  function show(next, keepScroll = false) {
    if (next !== 'today' && editing) resetForm();
    view = next;
    ['today', 'week', 'entries', 'unpaid', 'staff', 'summary'].forEach(name => { $(`view-${name}`).hidden = name !== view; });
    document.querySelectorAll('[data-view]').forEach(b => { if (b.dataset.view === (view === 'week' ? 'today' : view)) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    render();
    if (!keepScroll) window.scrollTo(0, 0);
  }

  function render() {
    // Drawing a list again must not take the cursor out of a note being typed.
    const typing = document.activeElement?.closest?.('[data-sale-note]') && document.activeElement.matches('input') ? document.activeElement : null;
    const cursor = typing && { key: typing.form.dataset.saleNote, from: typing.selectionStart, to: typing.selectionEnd };
    renderSampleNotice();
    if (view === 'today') renderDay();
    if (view === 'week') renderWeek();
    if (view === 'entries') renderEntries();
    if (view === 'unpaid') renderUnpaid();
    if (view === 'staff') renderStaff();
    const late = data.staff.filter(isLate).length;
    $('staff-count').hidden = !late;
    $('staff-count').textContent = late;
    renderBills();
    const owed = unpaid();
    $('unpaid-count').hidden = !owed.length;
    $('unpaid-count').textContent = owed.length;
    $('people').innerHTML = [...new Set(data.debts.map(d => d.person))].map(name => `<option value="${esc(name)}"></option>`).join('');
    if (view === 'summary') renderSummary();
    if (cursor && !typing.isConnected) {
      const input = document.querySelector(`main section:not([hidden]) [data-sale-note="${CSS.escape(cursor.key)}"] input`);
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(cursor.from, cursor.to);
    }
  }

  function wake() {
    if (document.hidden) return;
    const now = todayKey();
    if (now !== today) {
      const wasToday = day === today;
      today = now;
      if (wasToday && !editing && !$('amount').value) setDay(now);
      render();
      labelSave();
    }
    void sync();
  }

  /* ---------- Events ---------- */

  document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));
  document.addEventListener('click', event => {
    const edit = event.target.closest('[data-edit]');
    if (edit) startEdit(edit.dataset.edit);
    const photo = event.target.closest('[data-photo]');
    if (photo) void openPhoto(photo.dataset.photo);
    const drop = event.target.closest('[data-remove-photo]');
    if (drop) { photos = photos.filter(id => id !== drop.dataset.removePhoto); drafts.delete(drop.dataset.removePhoto); renderPhotos(); }
    const again = event.target.closest('[data-fill]');
    if (again) { const t = data.transactions.find(x => x.id === again.dataset.fill); if (t) fill(t, Number(t.amount)); }
    const bill = event.target.closest('[data-bill]');
    if (bill) { const b = dueBills().find(x => x.category === bill.dataset.bill); if (b) fill(b.entry, b.amount); }
    const debt = event.target.closest('[data-debt]');
    if (debt) { openDebt = openDebt === debt.dataset.debt ? null : debt.dataset.debt; renderUnpaid(); document.querySelector(`[data-debt="${CSS.escape(debt.dataset.debt)}"]`)?.focus(); }
    if (event.target.id === 'remove-debt') removeDebt();
    const person = event.target.closest('button[data-person]');
    if (person) { openPerson = openPerson === person.dataset.person ? null : person.dataset.person; renderStaff(); document.querySelector(`button[data-person="${CSS.escape(person.dataset.person)}"]`)?.focus(); }
    if (event.target.id === 'change-staff') openStaffForm(personOpen());
    if (event.target.id === 'remove-staff') removeStaff();
    const pick = event.target.closest('[data-start]');
    if (pick) { start = pick.dataset.start; renderSummary(); showPeriod(); }
    const add = event.target.closest('[data-add]');
    if (add) startAdding(add.dataset.add);
  });
  form.addEventListener('submit', saveEntry);
  form.addEventListener('change', event => {
    if (event.target.name === 'type') setType(event.target.value);
    if (event.target.name === 'when') pickWhen(event.target.value);
    if (event.target.name === 'method') { showPerson(); labelSave(); }
    if (event.target.name === 'category') {
      $('category-error').textContent = '';
      showStaffHint();
      $('side').value = CATEGORIES[picked('type')][event.target.value] ?? 'general';
    }
    if (event.target.id === 'date') { choosingDay = true; pickDate(event.target.value); }
  });
  $('amount').addEventListener('input', () => { formatAmount($('amount')); $('amount-error').textContent = ''; labelSave(); });
  document.querySelectorAll('input[name="period"]').forEach(input => input.addEventListener('change', () => setPeriod(input.value)));
  $('open-week').addEventListener('click', () => openWeek());
  $('summary-week').addEventListener('click', () => openWeek(start));
  $('week-cancel').addEventListener('click', () => show('today'));
  $('week-prev').addEventListener('click', () => moveWeek(-1));
  $('week-next').addEventListener('click', () => moveWeek(1));
  $('week-form').addEventListener('submit', saveWeek);
  $('week-form').addEventListener('input', event => { if (event.target.dataset.category) { formatAmount(event.target); $('week-error').textContent = ''; renderWeek(); } });
  $('go-staff').addEventListener('click', () => show('staff'));
  $('add-staff').addEventListener('click', () => openStaffForm(null));
  $('cancel-staff').addEventListener('click', () => { $('staff-form').hidden = true; });
  $('view-staff').addEventListener('submit', event => { event.preventDefault(); if (event.target.id === 'staff-form') saveStaff(); else saveWage(); });
  $('view-staff').addEventListener('input', event => {
    if (event.target.id === 'wage-amount' || event.target.id === 'staff-pay') { formatAmount(event.target); $(event.target.id === 'staff-pay' ? 'staff-error' : 'wage-error').textContent = ''; }
  });
  $('view-staff').addEventListener('change', event => {
    if (event.target.id !== 'wage-for') return;
    const { left } = wagePeriod(personOpen(), event.target.value);
    $('wage-amount').value = left ? digits.format(left) : '';
  });
  $('view-unpaid').addEventListener('submit', settleDebt);
  $('view-unpaid').addEventListener('input', event => { if (event.target.id === 'settle-amount') { formatAmount(event.target); $('settle-error').textContent = ''; } });
  $('add-unpaid').addEventListener('click', () => { show('today'); resetForm(); setMethod(UNPAID); labelSave(); $('amount').focus(); });
  $('share').addEventListener('click', shareDay);
  document.addEventListener('toggle', event => {
    const key = event.target.dataset?.sale;
    if (key) openSales[event.target.open ? 'add' : 'delete'](key);
  }, true);
  document.addEventListener('submit', saveSaleNote);
  document.addEventListener('input', event => {
    const key = event.target.form?.dataset.saleNote;
    if (key) noteDrafts.set(key, event.target.value);
  });
  $('photo-input').addEventListener('change', event => { const files = [...event.target.files]; event.target.value = ''; void addPhotos(files); });
  $('photo-close').addEventListener('click', () => $('photo-dialog').close());
  $('photo-dialog').addEventListener('click', event => { if (event.target === event.currentTarget) event.currentTarget.close(); });
  $('cancel-edit').addEventListener('click', finishEdit);
  $('delete-entry').addEventListener('click', deleteEntry);
  $('day-prev').addEventListener('click', () => stepDay(addDays(day, -1)));
  $('day-next').addEventListener('click', () => stepDay(addDays(day, 1)));
  $('till-form').addEventListener('submit', saveTill);
  $('counted').addEventListener('input', () => { formatAmount($('counted')); renderTillResult(); });
  $('search').addEventListener('input', () => { shown = PAGE_SIZE; renderEntries(); });
  $('type-filter').addEventListener('change', () => { shown = PAGE_SIZE; renderEntries(); });
  $('more').addEventListener('click', () => { shown += PAGE_SIZE; renderEntries(); });
  $('export').addEventListener('click', download);
  $('month-prev').addEventListener('click', () => { start = shift(period, start, -1); renderSummary(); });
  $('month-next').addEventListener('click', () => { start = shift(period, start, 1); renderSummary(); });
  $('side-filter').addEventListener('change', renderSummary);
  let pointing = false; // While a finger or mouse is down, its position says which day, not the slider.
  $('days-pick').addEventListener('pointerdown', event => { pointing = true; pointAtBar(event); });
  $('days-pick').addEventListener('pointermove', pointAtBar);
  ['pointerup', 'pointercancel'].forEach(name => window.addEventListener(name, () => { setTimeout(() => { pointing = false; }); }));
  $('days-pick').addEventListener('input', event => { if (pointing) pickBar(dayBars.findIndex(d => d.key === pickedBar)); else pickBar(Number(event.target.value)); });
  $('days-open').addEventListener('click', () => { const key = pickedBar; show('today'); setDay(key); document.querySelector('.day').scrollIntoView(); });
  $('remove-samples').addEventListener('click', removeSamples);
  $('undo').addEventListener('click', () => { $('toast').hidden = true; tillDay = null; change(undoOps, 'Undid last change'); });
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  setInterval(wake, 60_000);

  $('footer').hidden = !store.disconnect;
  $('disconnect').addEventListener('click', () => store.disconnect(pending().length > 0));

  resetForm();
  render();
  void sync();
})();
