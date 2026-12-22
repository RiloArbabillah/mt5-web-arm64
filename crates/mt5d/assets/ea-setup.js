// What the Strategy Tester and the live Expert Advisors share: the list of programs with the
// upload, the symbol and the timeframe, and the inputs. There is one such form on the page, and
// the open view holds it. Also the small tools of both views.
//
// Names and messages come from programs and files of others: they are only ever written as text.

import { LOCALE, tr } from './lang.js';

const RETRY_MS = 5000;
const MAX_UPLOAD = 5 * 1024 * 1024;
const MAX_OWN = 20;
const MAX_MESSAGES = 100;
const UPLOAD_TIMEOUT_MS = 240000; // the compiler gets 120 seconds, the rest is for a slow line
export const START_TIMEOUT_MS = 60000;
const ARM_MS = 500; // the confirming button stays locked this long for a second click
const VIEW_KEY = 'mt5d-view'; // in sessionStorage, so that a reload comes back to the open view
const INTEGERS = {
  char: [-128n, 127n],
  uchar: [0n, 255n],
  short: [-32768n, 32767n],
  ushort: [0n, 65535n],
  int: [-2147483648n, 2147483647n],
  uint: [0n, 4294967295n],
  color: [0n, 4294967295n],
  long: [-(2n ** 63n), 2n ** 63n - 1n],
  ulong: [0n, 2n ** 64n - 1n],
  datetime: [0n, 32535215999n],
};
const TYPES = [...Object.keys(INTEGERS), 'bool', 'double', 'float', 'enum', 'string'];
const PREPARING = tr('MT5 masih bersiap. Pada pemasangan baru, ini butuh sekitar 4 menit.');
const FIX = tr('Perbaiki isian yang bertanda dulu.');
const NO_SYMBOL = tr('Broker tidak menyediakan simbol ini. Pilih simbol lain.');

export const narrow = matchMedia('(max-width: 899px)'); // There the form and the results take turns.

export const $ = (id) => document.getElementById(id);

export function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

export function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

/** Shows a line only while it has something to say. */
export function setNote(node, text) {
  setText(node, text);
  node.hidden = text === '';
}

export function textButton(text, label, action) {
  const button = el('button', text);
  button.type = 'button';
  if (label) button.setAttribute('aria-label', label);
  button.onclick = action;
  return button;
}

export function definitions(list, rows) {
  list.replaceChildren(...rows.filter(([, value]) => value !== null).map(([name, value, changed]) => {
    const row = el('div');
    const term = el('dt', name);
    if (changed) term.append(' ', el('span', tr('diubah'), 'mark'));
    row.append(term, el('dd', value));
    return row;
  }));
  return list.childElementCount > 0;
}

/** Lines of a log, the newest at the end. New lines never move what the user reads. */
export function createLog() {
  const node = el('ol', '', 'log');
  node.tabIndex = 0;
  node.setAttribute('aria-label', 'Log');
  let shown = [];
  const key = ({ ms, text }) => `${ms} ${text}`;
  const end = () => { node.scrollTop = node.scrollHeight; };

  return {
    node,
    end,
    draw(lines) {
      const next = lines.map(key);
      // The first lines drop out when the log is full.
      let dropped = 0;
      while (dropped < shown.length && shown.slice(dropped).some((line, i) => line !== next[i])) dropped++;
      const kept = shown.length - dropped;
      if (dropped === 0 && kept === next.length) return;
      shown = next;
      const atEnd = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
      const before = node.children[dropped]?.offsetTop;
      const top = node.scrollTop;
      for (let i = 0; i < dropped; i++) node.firstChild.remove();
      const moved = kept && dropped ? before - node.firstChild.offsetTop : 0;
      node.append(...lines.slice(kept).map(({ ms, text }) => {
        const line = el('li');
        line.append(el('time', iso(ms).slice(11, 19)), el('span', text));
        return line;
      }));
      if (atEnd) end();
      else node.scrollTop = top - moved;
    },
  };
}

// ---- Dates ----

export const pad = (n) => String(n).padStart(2, '0');
export const iso = (ms) => new Date(ms).toISOString();

export const dateText = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** A moment on this computer's clock, unlike the times of deals. */
export function moment(ms) {
  const d = new Date(ms);
  return `${d.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' })} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ---- Files ----

/** The name that the server will give the program, so that a replacement is known before. */
function cleanName(file) {
  const [, stem, kind] = /^(.*)\.(mq5|ex5)$/i.exec(file) ?? [];
  if (kind === undefined) return { error: tr('Pilih file EA dengan akhiran .mq5 atau .ex5.') };
  const name = stem.replace(/[^\p{Alphabetic}\p{N} \-_.()+]/gu, '_').trim().replace(/^\.+/, '');
  if (!name || [...name].length > 64) return { error: tr('Beri nama file 1 sampai 64 karakter sebelum titik, lalu unggah lagi.') };
  return { name };
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const fileSize = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

// ---- Inputs of a program ----

const colorHex = (value) => `#${[0, 8, 16].map((shift) => ((value >> shift) & 255).toString(16).padStart(2, '0')).join('')}`;
const colorValue = (hex) => String(parseInt(hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3), 16));

/** The value as the server wants it. Throws what to do about a value that it would refuse. */
function canonical({ type, options }, text) {
  if (INTEGERS[type]) {
    const [min, max] = INTEGERS[type];
    if (/^\s*[+-]?\d+\s*$/.test(text)) {
      const value = BigInt(text.trim());
      if (value >= min && value <= max) return String(value);
    }
    throw new Error(type === 'datetime' ? tr('Isi tanggal dan jam.') : tr`Isi angka bulat antara ${min} dan ${max}.`);
  }
  switch (type) {
    case 'bool':
      return text === '1' || text === 'true' ? 'true' : 'false';
    case 'double':
    case 'float': {
      const number = text.trim().replace(',', '.');
      if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(number) && Number.isFinite(Number(number))) return String(Number(number));
      throw new Error(tr('Isi angka, misalnya 0.1.'));
    }
    case 'enum':
      if (options.some(({ value }) => value === text)) return text;
      throw new Error(tr('Pilih satu nilai dari daftar.'));
    default:
      if (/[,|\p{Cc}]/u.test(text)) throw new Error(tr('MT5 belum bisa menerima koma, tanda |, dan baris baru di sini.'));
      if ([...text].length > 200) throw new Error(tr('Pendekkan teks ini menjadi paling panjang 200 karakter.'));
      return text;
  }
}

function differs(input, text) {
  if (text === input.default) return false;
  try {
    return canonical(input, text) !== canonical(input, input.default);
  } catch {
    return true;
  }
}

/** A default in words. */
function valueText({ type, options }, value) {
  if (type === 'enum') return options.find((option) => option.value === value)?.label || value;
  if (type === 'datetime' && /^\d{1,11}$/.test(value)) return iso(value * 1000).slice(0, 19).replace('T', ' ');
  if (type === 'color' && /^\d+$/.test(value)) return value > 0xffffff ? tr('tanpa warna') : [0, 8, 16].map((shift) => (value >> shift) & 255).join(',');
  return value === '' ? tr('kosong') : value;
}

// ---- Words for the answers of the server ----

/** Why something did not load. The page tries again by itself. */
export function explainLoad({ status, message }) {
  if (status === 503 && message.includes('may trade')) return tr('Fitur ini mati karena MCP di MT5 boleh mengirim order. Matikan izin trading MCP di MT5.');
  if (status === 503 && message.includes('bridge')) return tr('MT5 sedang terputus.');
  if (status === 503 || status === 502) return PREPARING;
  if (status === 504) return tr('MT5 belum menjawab.');
  if (status === undefined) return tr('Server belum menjawab.');
  return tr`Server menolak permintaan (${message}).`;
}

function explainUpload({ status, message }) {
  if (status === undefined) return tr('Server belum menjawab. Periksa daftar di bawah: EA mungkin sudah masuk.');
  if (status === 413) return tr('File ini lebih besar dari 5 MB. Pilih file yang lebih kecil.');
  if (status === 409 && message.includes('running test')) return tr('Tes atau EA live memakai EA dengan nama ini. Hentikan dulu, lalu unggah lagi.');
  if (status === 409 && message.includes('places')) return tr`Semua ${MAX_OWN} tempat sudah terisi. Hapus satu EA dulu.`;
  if (status === 409) return tr('Server sedang menyiapkan EA atau tes lain. Coba lagi sebentar lagi.');
  if (status === 422) return tr('MT5 belum bisa membuka file ini sebagai Expert Advisor. Pastikan file ini EA, lalu unggah lagi.');
  if (status === 504) return tr('Compiler belum selesai setelah 2 menit. Coba unggah lagi.');
  if (status === 502) return tr('Compiler berhenti tanpa hasil. Coba unggah lagi.');
  const path = /^this path is not allowed: (.*)$/s.exec(message)?.[1];
  if (path !== undefined) return tr`File ini memuat alamat di luar folder MQL5: ${path}. Hapus baris itu, lalu unggah lagi.`;
  return status === 503 ? explainLoad({ status, message }) : tr`Server menolak file ini (${message}).`;
}

// ---- The views over the trading panes ----

/** One view at a time. `moved` runs when the panes come back under the pointer. */
export function createViews(moved) {
  const views = new Map();
  let current = null;

  function show(name) {
    if (name === current) return;
    const before = views.get(current);
    if (before) {
      before.section.hidden = true;
      before.opener.setAttribute('aria-expanded', false);
    }
    current = name;
    $('app').toggleAttribute('data-over', name !== null);
    if (name === null) {
      sessionStorage.removeItem(VIEW_KEY);
      moved();
      before.opener.focus({ preventScroll: true });
      return;
    }
    const { section, opener, opened } = views.get(name);
    sessionStorage.setItem(VIEW_KEY, name);
    section.hidden = false;
    opener.setAttribute('aria-expanded', true);
    opened();
    section.querySelector('h2').focus({ preventScroll: true });
  }

  return {
    show,
    isOpen: (name) => (name ? current === name : current !== null),
    add(name, view) {
      views.set(name, view);
      view.opener.onclick = () => show(current === name ? null : name);
      view.section.querySelector('.over-close').onclick = () => show(null);
    },
    /** Opens what was open before a reload. */
    restore() {
      const name = sessionStorage.getItem(VIEW_KEY);
      if (views.has(name)) show(name);
    },
  };
}

let ask; // resolves the open question

/** `rows` are facts below the text. `armed`: a double click must not answer. */
export function question(title, text, go, { rows = [], armed = false } = {}) {
  setText($('tester-ask-title'), title);
  setText($('tester-ask-text'), text);
  definitions($('tester-ask-rows'), rows);
  setText($('tester-ask-go'), go);
  $('tester-ask-go').disabled = armed;
  if (armed) setTimeout(() => { $('tester-ask-go').disabled = false; }, ARM_MS);
  $('tester-ask').showModal();
  $('tester-ask-back').focus();
  return new Promise((resolve) => { ask = resolve; });
}

$('tester-ask').onclose = () => ask?.(false);
$('tester-ask-back').onclick = () => $('tester-ask').close();
$('tester-ask-go').onclick = () => {
  ask?.(true);
  ask = null;
  $('tester-ask').close();
};

// ---- The form ----

/**
 * `use(owner)` gives the form to a view. An owner has `key` (localStorage: { last, programs:
 * { [id]: form } }), `slot` (where the form goes), `form` (the defaults), `texts` (the names of its
 * own fields), and the functions `draw` (after any change), `fill` (its own fields), `clear` (their
 * errors) and `showForm`.
 */
export function createSetup({ api, timeframes, state, views }) {
  let epoch = 0; // Answers from before a logout are ignored.
  let owner = null;
  let saved = { last: null, programs: {} };

  let programs = null; // null: not loaded yet
  let programsTimer;
  let program = null; // the chosen one
  let uploading = null; // { name, at }

  let form = { symbol: '', tf: 'H1', inputs: {} };
  let inputs = null; // of the chosen program
  let inputRows = [];
  let inputsTimer;
  let inputsJob = 0;

  const awake = () => views.isOpen() && !document.hidden;
  const own = () => programs?.filter((p) => !p.builtin) ?? [];

  function use(next) {
    if (owner !== next) {
      if (owner) Object.assign(owner, { program, form });
      owner = next;
      owner.slot.prepend($('ea-setup'));
      ({ form } = owner);
      saved = readStorage();
      const id = owner.program?.id ?? saved.last;
      choose(programs?.find((p) => p.id === id) ?? null);
      drawPrograms();
    }
    fillForm();
    wake();
  }

  /** Loads what is missing. */
  function wake() {
    if (!owner || !awake() || !state().linked) return;
    if (programs === null) loadPrograms();
    else if (program && inputs === null) loadInputs();
  }

  // ---- Storage ----

  function readStorage() {
    try {
      const { last, programs: forms } = JSON.parse(localStorage.getItem(owner.key));
      return { last, programs: forms && typeof forms === 'object' ? forms : {} };
    } catch {
      return { last: null, programs: {} };
    }
  }

  function save() {
    if (!program) return;
    saved.last = program.id;
    saved.programs[program.id] = form;
    localStorage.setItem(owner.key, JSON.stringify(saved));
  }

  /** The stored form of a program, with anything unusable left out. */
  function readForm(id) {
    const old = saved.programs[id];
    const next = { ...form, inputs: {} };
    if (!old || typeof old !== 'object') return next;
    for (const key of ['symbol', 'tf', ...owner.texts]) if (typeof old[key] === 'string') next[key] = old[key];
    if ('months' in old) next.months = Number.isInteger(old.months) ? old.months : null;
    for (const [name, value] of Object.entries(old.inputs ?? {})) if (typeof value === 'string') next.inputs[name] = value;
    return next;
  }

  // ---- Programs ----

  async function loadPrograms() {
    clearTimeout(programsTimer);
    const id = epoch;
    if (programs === null) setNote($('programs-state'), tr('Memuat daftar EA.'));
    try {
      const list = await api('/api/programs');
      if (id !== epoch) return false;
      programs = list;
    } catch (e) {
      if (id !== epoch) return false;
      setNote($('programs-state'), tr`Daftar EA belum termuat. ${explainLoad(e)} Halaman ini mencoba lagi sendiri.`);
      programsTimer = setTimeout(() => { if (awake()) loadPrograms(); }, RETRY_MS);
      return false;
    }
    setNote($('programs-state'), own().length ? '' : tr('Belum ada EA milikmu. Unggah file pertama, atau coba EA bawaan MT5 di bawah.'));
    const before = program?.id ?? saved.last;
    const kept = programs.find((p) => p.id === before) ?? null;
    if (kept && program) program = kept;
    else choose(kept);
    drawPrograms();
    return true;
  }

  function programButton(p) {
    const button = textButton('', '', () => {
      if (program?.id !== p.id || inputs === null) choose(p);
      drawPrograms();
    });
    button.className = 'program';
    button.dataset.id = p.id;
    button.setAttribute('aria-pressed', p.id === program?.id);
    button.append(el('b', p.name));
    if (!p.builtin) button.append(el('span', `.${p.kind}, ${fileSize(p.size)}, ${moment(p.uploaded_ms)}`, 'note'));
    return button;
  }

  function drawPrograms() {
    const focused = document.activeElement?.dataset?.id;
    $('programs-own').replaceChildren(...own().map((p) => {
      const item = el('li');
      item.append(programButton(p), textButton(tr('Hapus'), tr`Hapus ${p.name}`, () => removeProgram(p)));
      return item;
    }));
    const all = programs?.filter((p) => p.builtin) ?? [];
    const query = $('programs-search').value.trim().toLowerCase();
    const found = all.filter(({ name, id }) => name.toLowerCase().includes(query) || id.includes(query));
    const box = $('programs-builtin');
    box.hidden = all.length === 0;
    setText(box.querySelector('summary'), tr`Bawaan MT5 (${all.length})${program?.builtin ? tr`, dipilih: ${program.name}` : ''}`);
    box.querySelector('ul').replaceChildren(...found.map((p) => {
      const item = el('li');
      item.append(programButton(p));
      return item;
    }));
    setNote(box.querySelector('p'), found.length ? '' : tr('Nama ini belum ditemukan. Coba nama lain.'));
    if (focused) [...$('programs').querySelectorAll('.program')].find((b) => b.dataset.id === focused)?.focus({ preventScroll: true });
  }

  $('programs-search').oninput = drawPrograms;

  async function removeProgram(p) {
    const id = epoch;
    if (!await question(tr`Hapus ${p.name}?`, tr('File EA ini hilang dari server. Hasil tes lamanya tetap tersimpan.'), tr('Hapus EA'))) return;
    showUpload();
    try {
      await api(`/api/programs/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
    } catch (e) {
      if (id !== epoch) return;
      if (e.status !== 404) {
        const why = e.status === 409 ? (e.message.includes('running test') ? tr('Tes atau EA live memakai EA ini. Hentikan dulu, lalu hapus lagi.') : tr('Server sedang menyiapkan EA atau tes lain. Coba lagi sebentar lagi.')) : explainLoad(e);
        return showUpload(tr`${p.name} belum terhapus. ${why}`);
      }
    }
    if (id !== epoch) return;
    delete saved.programs[p.id];
    localStorage.setItem(owner.key, JSON.stringify(saved));
    if (program?.id === p.id) choose(null);
    await loadPrograms();
    $('upload').focus();
  }

  // ---- Upload ----

  // Phones may lock every file when they do not know the extension.
  if (matchMedia('(pointer: fine)').matches) $('upload-file').accept = '.mq5,.ex5';
  $('upload').onclick = () => { if (!uploading) $('upload-file').click(); };
  $('upload-file').onchange = () => {
    const [file] = $('upload-file').files;
    $('upload-file').value = ''; // The same file can come again after a fix.
    if (file) upload(file);
  };

  const hasFiles = (event) => views.isOpen() && event.dataTransfer?.types.includes('Files');
  // On the whole page: a file that misses its place would replace the page.
  addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = uploading ? 'none' : 'copy';
    $('programs').toggleAttribute('data-drop', !uploading);
  });
  addEventListener('dragleave', (event) => { if (!event.relatedTarget) $('programs').removeAttribute('data-drop'); });
  addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    $('programs').removeAttribute('data-drop');
    const { files } = event.dataTransfer;
    if (uploading || document.querySelector('dialog[open]')) return;
    owner.showForm();
    if (files.length === 1) upload(files[0]);
    else showUpload(tr('Jatuhkan satu file saja.'));
  });

  /** The outcome of an upload: an error, and the messages of the compiler. */
  function showUpload(error = '', { done = '', messages = [], source = '' } = {}) {
    const box = $('upload-result');
    box.hidden = !error && !done;
    const parts = [];
    if (done) parts.push(el('p', done));
    if (error) {
      const line = el('p', error, 'error');
      line.setAttribute('role', 'alert');
      parts.push(line);
    }
    if (messages.length) {
      const list = el('ol', '', 'messages');
      list.append(...messages.slice(0, MAX_MESSAGES).map(({ severity, file, line, column, text }) => {
        const place = line === null ? (file ?? source) : tr`${file ? tr`${file}, baris` : tr('Baris')} ${line}, kolom ${column}`;
        const item = el('li');
        item.append(el('b', `${severity === 'error' ? 'Error' : tr('Peringatan')}. ${place}`), el('span', text.replace(/^\d+: /, '')));
        return item;
      }));
      parts.push(list);
      if (messages.length > MAX_MESSAGES) parts.push(el('p', tr`${MAX_MESSAGES} pesan pertama dari ${messages.length}. Perbaiki yang paling atas dulu.`, 'note'));
      if (error && messages.some(({ text }) => /\.mqh|include/i.test(text))) parts.push(el('p', tr('File include buatan sendiri (.mqh) belum bisa ikut terunggah. Salin isinya ke file .mq5, lalu unggah lagi.')));
    }
    if (parts.length) parts.push(textButton(tr('Tutup pesan'), '', () => { showUpload(); $('upload').focus(); }));
    box.replaceChildren(...parts);
    if (error) box.scrollIntoView({ block: 'nearest' });
  }

  async function upload(file) {
    const id = epoch;
    showUpload();
    const { name, error } = cleanName(file.name);
    if (error) return showUpload(error);
    if (file.size === 0) return showUpload(tr('File ini kosong. Pilih file lain.'));
    if (file.size > MAX_UPLOAD) return showUpload(tr`File ini ${fileSize(file.size)}. Pilih file yang paling besar 5 MB.`);

    uploading = { name, at: performance.now() };
    drawUpload();
    // The list can be old: another device may have uploaded this name.
    if (!await loadPrograms()) {
      if (id !== epoch) return;
      uploading = null;
      drawUpload();
      return showUpload(tr('EA belum terkirim karena daftar EA belum termuat. Coba lagi setelah daftarnya muncul.'));
    }
    const old = own().find((p) => same(p.name, name));
    if (!old && own().length >= MAX_OWN) {
      uploading = null;
      drawUpload();
      return showUpload(tr`Semua ${MAX_OWN} tempat sudah terisi. Hapus satu EA dulu.`);
    }
    if (old) {
      const go = await question(tr`Ganti ${old.name}?`, tr`EA dengan nama ini sudah ada, unggahan ${moment(old.uploaded_ms)}. File baru menggantikannya, dan file lama hilang dari server.`, tr('Ganti EA'));
      if (id !== epoch) return;
      if (!go) {
        uploading = null;
        return drawUpload();
      }
      uploading.at = performance.now();
    }

    let answer, failure;
    try {
      answer = await api(`/api/programs?${new URLSearchParams({ name: file.name })}`, { method: 'POST', body: file, timeout: UPLOAD_TIMEOUT_MS });
    } catch (e) {
      failure = e;
    }
    if (id !== epoch) return;
    uploading = null;
    drawUpload();
    if (failure) {
      if (failure.status === 422 && failure.messages) {
        showUpload(tr`${name} belum bisa dipakai: compiler menemukan error. Perbaiki file-nya, lalu unggah lagi.${old ? tr(' EA yang lama tetap ada.') : ''}`, { messages: failure.messages, source: file.name });
      } else showUpload(explainUpload(failure));
      return loadPrograms();
    }
    const { messages, ...added } = answer;
    const warnings = messages.length ? tr`, dengan ${messages.length} peringatan dari compiler` : '';
    showUpload('', { done: tr`${added.name} siap dipakai${warnings}.`, messages, source: file.name });
    choose(added);
    await loadPrograms();
  }

  function drawUpload() {
    const seconds = uploading && Math.floor((performance.now() - uploading.at) / 1000);
    $('upload').disabled = uploading !== null;
    $('upload-state').hidden = !uploading;
    // Only the first line is worth reading out, so the seconds stay out of it.
    if (uploading && $('upload-state').dataset.name !== uploading.name) {
      $('upload-state').dataset.name = uploading.name;
      const bar = el('progress');
      bar.setAttribute('aria-label', tr('Memeriksa EA'));
      const time = el('span', '', 'note');
      time.setAttribute('aria-hidden', 'true');
      $('upload-state').replaceChildren(tr`Mengirim dan memeriksa ${uploading.name}. Biasanya 5 sampai 20 detik, paling lama 2 menit.`, bar, time);
    } else if (!uploading) delete $('upload-state').dataset.name;
    if (uploading) setText($('upload-state').lastChild, tr`${seconds} detik`);
    owner?.draw();
  }

  // ---- The form ----

  /** Chooses a program. `preset` are the settings of an earlier run. */
  function choose(next, preset) {
    clearTimeout(inputsTimer);
    inputsJob++;
    program = next;
    inputs = null;
    inputRows = [];
    $('inputs-list').replaceChildren();
    setText($('settings-title'), next ? tr`Setelan untuk ${next.name}` : tr('Setelan'));
    fieldError('symbol');
    owner?.clear();
    if (next) {
      form = preset ?? readForm(next.id);
      save();
    }
    fillForm();
    drawInputs();
    if (next) loadInputs();
  }

  function fillForm() {
    const now = state();
    if (!form.symbol && now.symbol) Object.assign(form, { symbol: now.symbol, tf: now.tf });
    drawSymbols();
    $('t-tf').value = form.tf;
    owner?.fill();
    owner?.draw();
  }

  let symbolsDrawn = null;

  function drawSymbols() {
    const { infos, watched } = state();
    const select = $('t-symbol');
    const drawnFor = [infos, watched.join()];
    if (!symbolsDrawn?.every((value, i) => value === drawnFor[i])) {
      symbolsDrawn = drawnFor;
      const group = (label, names) => {
        const node = el('optgroup');
        node.label = label;
        node.append(...names.map((name) => el('option', name)));
        return node;
      };
      const rest = [...infos.keys()].filter((name) => !watched.includes(name));
      select.replaceChildren(group('Watchlist', watched.filter((name) => infos.has(name))), group(tr('Simbol lain'), rest));
    }
    select.querySelector(':scope > option')?.remove();
    select.value = form.symbol;
    if (select.selectedIndex >= 0) return;
    const missing = el('option', form.symbol ? `${form.symbol} (${infos.size ? tr('tidak tersedia') : tr('memuat')})` : tr('Memuat simbol'));
    missing.value = form.symbol;
    missing.selected = missing.disabled = true;
    select.prepend(missing);
  }

  $('t-tf').append(...Object.entries(timeframes).map(([label, names]) => {
    const group = el('optgroup');
    group.label = label;
    group.append(...names.map((name) => el('option', name)));
    return group;
  }));
  const symbolError = () => (state().infos.size && !state().infos.has(form.symbol) ? NO_SYMBOL : '');

  function fieldError(key, text = '') {
    setText($(`t-${key}-error`), text);
    $(`t-${key}`).setAttribute('aria-invalid', text !== '');
  }

  for (const key of ['symbol', 'tf']) {
    $(`t-${key}`).oninput = () => {
      form[key] = $(`t-${key}`).value;
      if (key === 'symbol') fieldError(key);
      save();
      owner.draw();
    };
  }

  // ---- The inputs of the program ----

  async function loadInputs() {
    clearTimeout(inputsTimer);
    const id = epoch;
    const job = ++inputsJob;
    const { id: wanted } = program;
    setNote($('inputs-state'), tr('Memuat input dari MT5.'));
    let list;
    try {
      list = await api(`/api/programs/${encodeURIComponent(wanted)}/inputs`, { timeout: START_TIMEOUT_MS });
    } catch (e) {
      if (id !== epoch || job !== inputsJob) return;
      if (e.status === 404) {
        choose(null);
        showUpload(tr('EA yang kamu pilih sudah tidak ada di server. Pilih EA lain.'));
        return loadPrograms();
      }
      setNote($('inputs-state'), tr`Input belum termuat. ${explainLoad(e)} Halaman ini mencoba lagi sendiri.`);
      inputsTimer = setTimeout(() => { if (awake() && program) loadInputs(); }, RETRY_MS);
      return;
    }
    if (id !== epoch || job !== inputsJob) return;
    inputs = list;
    // An input that the program no longer has would only be refused.
    for (const name of Object.keys(form.inputs)) if (!list.some((input) => input.name === name)) delete form.inputs[name];
    drawInputs();
    owner?.draw();
  }

  function drawInputs() {
    setNote($('inputs-state'), !program ? tr('Pilih EA untuk melihat input-nya.') : inputs?.length === 0 ? tr('EA ini tidak punya input.') : '');
    inputRows = (inputs ?? []).map(inputRow);
    const groups = [];
    for (const { input, node } of inputRows) {
      if (!groups.length || groups.at(-1).name !== input.group) {
        const set = el(input.group ? 'fieldset' : 'div');
        if (input.group) set.append(el('legend', input.group));
        groups.push({ name: input.group, set });
      }
      groups.at(-1).set.append(node);
    }
    $('inputs-list').replaceChildren(...groups.map(({ set }) => set));
    drawChanged();
  }

  function drawChanged() {
    const count = inputRows.filter(({ input, value }) => differs(input, value())).length;
    setText($('inputs-changed'), count ? tr`${count} diubah` : '');
    $('inputs-reset').hidden = count === 0;
  }

  $('inputs-reset').onclick = () => {
    form.inputs = {};
    save();
    for (const row of inputRows) row.fill();
    drawChanged();
    $('inputs-title').parentElement.scrollIntoView({ block: 'nearest' });
  };

  function inputRow(input, index) {
    const { name, type, label, options } = input;
    const id = `t-input-${index}`;
    const node = el('div', '', 'input');
    const text = el('label', label || name);
    text.htmlFor = id;
    const hint = el('span', '', 'note');
    if (label) hint.textContent = name;
    const error = el('p', '', 'error');
    error.id = `${id}-error`;
    error.setAttribute('role', 'alert');
    const value = () => form.inputs[name] ?? input.default;

    let control;
    if (type === 'bool' || type === 'enum') {
      control = el('select');
      const choices = type === 'bool' ? ['true', 'false'].map((v) => ({ value: v, label: v })) : options;
      control.append(...choices.map((choice) => {
        const option = el('option', choice.label || choice.value);
        option.value = choice.value;
        return option;
      }));
    } else {
      control = el('input');
      control.autocomplete = 'off';
      control.spellcheck = false;
      if (type === 'color') control.type = 'color';
      else if (type === 'datetime') {
        control.type = 'datetime-local';
        control.step = 1;
      } else if (type !== 'string') {
        control.inputMode = type === 'double' || type === 'float' ? 'decimal' : 'numeric';
        // The keypads of iPhones have no minus.
        if (!type.startsWith('u') && matchMedia('(pointer: coarse)').matches) control.inputMode = 'text';
        control.className = 'n';
      }
    }
    control.id = id;
    control.setAttribute('aria-describedby', error.id);
    if (!TYPES.includes(type)) {
      control.disabled = true;
      error.textContent = tr('Jenis input ini belum bisa diubah. EA memakai nilai bawaan.');
    }

    const reset = textButton(tr`Bawaan: ${valueText(input, input.default)}`, tr`Kembalikan ${label || name} ke ${valueText(input, input.default)}`, () => {
      delete form.inputs[name];
      fill();
      save();
      drawChanged();
      control.focus();
    });
    reset.className = 'reset';

    function mark() {
      const changed = differs(input, value());
      node.toggleAttribute('data-changed', changed);
      reset.hidden = !changed;
    }

    function fill() {
      const now = value();
      if (type === 'bool') control.value = canonical(input, now);
      else if (type === 'color') control.value = /^\d+$/.test(now) && now <= 0xffffff ? colorHex(now) : '#000000';
      else if (type === 'datetime') control.value = /^\d{1,11}$/.test(now) ? iso(now * 1000).slice(0, 19) : '';
      else control.value = now;
      if (type === 'color') hint.textContent = [label ? name : '', valueText(input, now)].filter(Boolean).join(', ');
      if (TYPES.includes(type)) check('');
      mark();
    }

    function check(message) {
      setText(error, message);
      control.setAttribute('aria-invalid', message !== '');
    }

    control.oninput = () => {
      let next = control.value;
      if (type === 'color') next = colorValue(next);
      if (type === 'datetime') next = next ? String(Date.parse(`${next}Z`) / 1000) : '';
      if (type === 'datetime' && next === 'NaN') next = '';
      form.inputs[name] = next;
      if (type === 'color') hint.textContent = [label ? name : '', valueText(input, next)].filter(Boolean).join(', ');
      check('');
      mark();
      save();
      drawChanged();
    };
    /** The value to send: undefined for the default. */
    function read() {
      check('');
      if (!TYPES.includes(type) || !differs(input, value())) return undefined;
      try {
        return canonical(input, value());
      } catch (e) {
        check(e.message);
        return null;
      }
    }
    if (TYPES.includes(type)) control.onchange = read;

    const side = el('div', '', 'input-name');
    side.append(text, hint, reset);
    node.append(side, control, error);
    fill();
    return { input, node, control, value, fill, read, check };
  }

  /** The changed inputs for the server, or null when something has to be corrected first. */
  function read() {
    fieldError('symbol', symbolError());
    const values = {};
    for (const { input, read: value } of inputRows) {
      const one = value();
      if (one !== undefined) values[input.name] = one;
    }
    return owner.slot.querySelector('[aria-invalid=true]') ? null : values;
  }

  /** Changed inputs as rows for `definitions`. */
  function describe(values) {
    return inputRows.filter(({ input }) => input.name in values).map(({ input }) => [input.label || input.name, valueText(input, values[input.name]) || tr('(kosong)'), true]);
  }

  function focusWrong() {
    owner.slot.querySelector('[aria-invalid=true]')?.focus();
    return FIX;
  }

  /** Puts a refusal of the server at the field it is about. Returns what to say, or '' for others. */
  function refused({ status, message }) {
    if (status !== 400) return '';
    if (message === 'unknown symbol') {
      fieldError('symbol', NO_SYMBOL);
      return focusWrong();
    }
    const name = /^input (.+?) (must|is longer|has the type)/s.exec(message)?.[1];
    const row = inputRows.find(({ input }) => input.name === name);
    if (row) {
      row.check(tr`Server menolak nilai ini (${message.slice(`input ${name} `.length)}).`);
      return focusWrong();
    }
    return message.startsWith('the program has no input') ? tr('Input EA ini sudah berubah di server. Pilih EA ini lagi untuk memuat input terbaru.') : '';
  }

  /** Fills the form with the settings of an earlier run. Returns whether the program is still there. */
  function restore({ program: { id, name }, ...preset }) {
    const found = programs?.find((p) => p.id === id);
    owner.showForm();
    if (!found) {
      showUpload(programs ? tr`${name} sudah tidak ada di server. Unggah lagi untuk memakainya.` : tr('Daftar EA belum termuat. Coba lagi setelah daftarnya muncul.'));
      return false;
    }
    showUpload();
    choose(found, { ...form, ...preset, inputs: { ...preset.inputs } });
    drawPrograms();
    $('settings').scrollIntoView({ block: 'nearest' });
    $('t-symbol').focus({ preventScroll: true });
    return true;
  }

  setInterval(() => { if (uploading && awake()) drawUpload(); }, 1000);

  /** Forgets everything of this login. */
  function reset() {
    epoch++;
    clearTimeout(programsTimer);
    programs = uploading = null;
    $('tester-ask').close();
    $('programs-search').value = '';
    choose(null);
    form.symbol = '';
    if (owner) owner.program = null;
    owner = null;
    showUpload();
    drawUpload();
    drawPrograms();
  }

  return {
    use, changed: wake, reset, fillForm, save, fieldError, read, describe, focusWrong, refused, restore, loadPrograms,
    get form() { return form; },
    get program() { return program; },
    /** Why the form cannot be sent yet. */
    waiting() {
      return uploading ? tr('Tunggu pemeriksaan EA selesai.')
        : !program ? tr('Pilih EA dulu.')
        : !state().live ? tr('Menunggu koneksi MT5. Tombol ini aktif lagi setelah tersambung.')
        : inputs === null ? tr('Menunggu input EA dari MT5.') : '';
    },
  };
}
