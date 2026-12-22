// Expert Advisors that run live on the demo account: the form to start one, the list, and the
// strip that shows in every view that EAs run, with the button that stops them all.
//
// The server is the only one that knows what runs, so this page shows its list and never repeats
// a start. `stopping` means that the EA may still run. Names, errors and logs come from programs
// of others: they are only ever written as text.

import { tr } from './lang.js';
import {
  $, START_TIMEOUT_MS, createLog, definitions, el, explainLoad, moment, narrow, question, setNote, setText, textButton,
} from './ea-setup.js';

const POLL_MS = 3000;
const POLL_CLOSED_MS = 5000; // only the strip shows it
const STOPPING_MS = 1000;
const STOP_TIMEOUT_MS = 15000; // the server answers after at most 8 seconds
const DOUBLE_MS = 800; // a second click this soon belongs to the first
const UNCLEAR_MS = 60000; // how long to look for an EA after a start without a clear answer
const STATES = { starting: tr('Sedang mulai'), running: tr('Jalan'), stopping: tr('Belum pasti berhenti'), stopped: tr('Berhenti'), failed: tr('Gagal') };
const REASONS = {
  request: tr('EA berhenti atas permintaan.'),
  restart: tr('EA berhenti karena MT5 atau server mulai ulang. EA tetap berhenti sampai kamu menjalankannya lagi.'),
  account: tr('EA berhenti karena akun MT5 berganti, bukan akun demo, atau belum bisa dicek selama 60 detik.'),
  ended: tr('EA berhenti sendiri, atau menolak mulai. Cek log di bawah, lalu cocokkan input, simbol, dan timeframe.'),
};

const isActive = ({ state }) => state === 'starting' || state === 'running' || state === 'stopping';
const title = ({ program, symbol, tf }) => `${program.name}, ${symbol} ${tf}`;

/** Why an EA failed, in plain words. The original text follows when it says more. */
function explainFailure(text) {
  const has = (part) => text.includes(part);
  const input = /^the input (.+) has another value/s.exec(text)?.[1];
  if (input) return tr`MT5 memakai nilai lain untuk input ${input}, jadi server menghentikan EA ini. Cek nilainya, lalu jalankan lagi.`;
  if (has('permission to trade')) return tr('MT5 memakai izin order yang berbeda, jadi server menghentikan EA ini. Jalankan lagi.');
  if (has('did not start, or ended')) return tr('EA belum sempat jalan, atau langsung berhenti. Cek log di bawah, lalu cocokkan input, simbol, dan timeframe.');
  if (has('stopped while it started')) return tr('EA berhenti saat baru mulai.');
  if (has('another program is on')) return tr('Program lain menempati chart EA ini di MT5. Jalankan lagi.');
  if (has('chart was closed')) return tr('Chart EA ini tertutup di MT5. Jalankan lagi bila perlu.');
  if (has('opened no') || has('new chart is not empty')) return tr('MT5 belum bisa membuka chart baru untuk EA ini. Jalankan lagi.');
  if (has('not a demo account')) return tr('Akun MT5 ini bukan akun demo. Login akun demo di MT5, lalu jalankan lagi.');
  return tr`MT5 belum bisa menjalankan EA ini. Jalankan lagi. Pesan asli: ${text}`;
}

function explainStart({ status, message }, { symbol, tf }) {
  const has = (part) => message.includes(part);
  if (status === 403 && has('demo')) return tr('Akun MT5 ini bukan akun demo. Login akun demo di MT5, lalu coba lagi.');
  if (status === 403 && has('MT5_TRADING')) return tr('Trading sedang mati di server. Isi MT5_TRADING=1 di .env dan jalankan ulang server, atau matikan izin order.');
  if (status === 403) return tr('Trading sedang mati di MT5. Nyalakan Algo Trading di MT5, atau matikan izin order.');
  if (status === 404) return tr('EA ini sudah tidak ada di server. Pilih EA lain atau unggah lagi.');
  if (status === 409 && has('at most')) return tr('Sudah ada 5 EA aktif, batas paling banyak. Hentikan satu EA dulu.');
  if (status === 409 && has('already')) return tr`EA ini sudah aktif di ${symbol} ${tf}. Hentikan dulu, atau pilih simbol atau timeframe lain.`;
  if (status === 409 && has('account')) return tr('Akun MT5 baru berganti. Tunggu EA dari akun lama berhenti, lalu coba lagi.');
  if (status === 409) return tr('Server sedang menyiapkan EA atau tes lain. Coba lagi sebentar lagi.');
  if (status === 503 && has('shutting down')) return tr('Server sedang berhenti. Coba lagi setelah server jalan.');
  if (status === 503) return tr`EA belum jalan. ${explainLoad({ status, message })} Coba lagi sebentar lagi.`;
  return tr`Server menolak setelan ini (${message}).`;
}

export function createExperts({ api, state, views, setup, moved, showPositions }) {
  let epoch = 0; // Answers from before a logout are ignored.
  let list = null; // null: not known yet
  let failing = null; // why the list is old or missing
  let loadJob = 0;
  let timer;
  let seenState = '';

  let trade = false; // Off at first, and never stored.
  let starting = false;
  let unclear = null; // { known, sent, until }: a start without a clear answer
  let report = null; // { ids, names, pending, failed } of "stop all"
  let stopAllAt = -Infinity;
  const stops = new Map(); // id -> { pending, error } of single stops
  const cards = new Map(); // id -> the card

  const isOpen = () => views.isOpen('experts');
  const active = () => list?.filter(isActive) ?? [];

  // ---- The list ----

  async function load() {
    clearTimeout(timer);
    if (!state().signed || document.hidden) return;
    const id = epoch;
    const job = ++loadJob;
    let next, failure = null;
    try {
      next = await api('/api/experts');
    } catch (e) {
      failure = e;
    }
    if (id !== epoch || job !== loadJob) return;
    failing = failure && explainLoad(failure);
    if (!failure) {
      list = next;
      settle();
    }
    draw();
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    const busy = report?.pending || active().some((one) => one.state === 'stopping');
    if (!isOpen() && !busy && !unclear && !failing && !active().length) return;
    timer = setTimeout(load, busy ? STOPPING_MS : isOpen() || unclear ? POLL_MS : POLL_CLOSED_MS);
  }

  /** The new list can answer what was open. */
  function settle() {
    for (const [id, stop] of stops) {
      const one = list.find((other) => other.id === id);
      if (one && isActive(one)) continue;
      stops.delete(id);
      if (one && !stop.gone) showMessage(tr`${title(one)} sudah berhenti. Posisi dan pending order tetap terbuka.`, true);
    }
    if (!unclear) return;
    const { known, sent } = unclear;
    const found = list.find((one) => !known.has(one.id) && one.program.id === sent.program && one.symbol === sent.symbol && one.tf === sent.tf);
    if (found) {
      unclear = null;
      setText($('ea-start-error'), '');
      showMessage(tr`${title(found)} ternyata sudah masuk daftar. Statusnya: ${STATES[found.state].toLowerCase()}.`);
    } else if (performance.now() > unclear.until) {
      unclear = null;
      setText($('ea-start-error'), tr('EA ini belum muncul di daftar setelah 1 menit. Kamu bisa menjalankannya lagi.'));
    }
  }

  function showMessage(text = '', positions = false) {
    const box = $('experts-message');
    box.hidden = !text;
    box.replaceChildren(text);
    if (!positions) return;
    const link = textButton(tr('Lihat posisi terbuka'), '', showPositions);
    link.className = 'to-positions';
    box.append(' ', link);
  }

  // ---- The strip ----

  function drawStrip() {
    const all = active();
    const left = all.filter((one) => one.state === 'stopping').length;
    const traders = all.filter((one) => one.trade).length;
    const unknown = list === null && failing !== null;
    const strip = $('ea-strip');
    strip.hidden = !all.length && !unknown && !report;
    strip.toggleAttribute('data-trade', traders > 0);
    const parts = [];
    if (all.length > left) parts.push(tr`${all.length - left} EA jalan`);
    if (left) parts.push(tr`${left} EA belum pasti berhenti`);
    if (all.length) {
      parts.push(!traders ? tr('tanpa izin order') : traders === all.length ? tr('dengan izin order')
        : tr`${traders} dengan izin order, ${all.length - traders} tanpa izin`);
    }
    const text = unknown ? tr('Status EA belum terbaca') : parts.length ? parts.join(', ') : tr('Semua EA sudah berhenti');
    setText($('ea-status'), `${failing && all.length ? tr('Status terakhir: ') : ''}${text}`);
    const button = $('ea-stop-all');
    const focused = document.activeElement === button;
    button.hidden = !all.length && !unknown && !report?.failed;
    drawReport();
    if (focused && button.hidden) $('ea-report-close').focus();
  }

  function drawReport() {
    $('ea-report').hidden = !report;
    if (!report) return;
    const { ids, names, pending, failed } = report;
    const rows = [...ids].map((id) => ({ id, one: list?.find((other) => other.id === id) }));
    const left = rows.filter(({ one }) => one && isActive(one));
    const unasked = left.some(({ one }) => one.state !== 'stopping' && !one.reason);
    let text;
    if (pending) text = tr('Meminta semua EA berhenti.');
    else if (failed && (unasked || list === null)) text = tr('Server belum menjawab, jadi EA mungkin masih jalan. Klik Hentikan semua EA lagi.');
    else if (left.length) text = tr`${left.length} EA mungkin masih jalan. Server mencoba menghentikannya lagi sendiri.`;
    else text = ids.size ? tr('Semua EA sudah berhenti.') : tr('Server tidak menemukan EA yang aktif.');
    if (failing && !pending) text += tr(' Status terbaru belum terbaca. Halaman ini mencoba lagi sendiri.');
    setText($('ea-report-title'), text);
    const lines = rows.map(({ id, one }) => {
      const now = !one || !isActive(one) ? tr('sudah berhenti') : one.state === 'stopping' ? tr('belum pasti berhenti, mungkin masih jalan') : one.reason ? tr('sedang mulai, lalu langsung dihentikan') : tr('masih jalan');
      return `${names.get(id) ?? `EA ${id}`}: ${list === null ? tr('status belum terbaca') : now}`;
    });
    const box = $('ea-report-list');
    if (lines.join('\n') !== [...box.children].map((item) => item.textContent).join('\n')) box.replaceChildren(...lines.map((line) => el('li', line)));
  }

  // The views below start under the strip, and its text can take two lines.
  let stripHeight = 0;
  new ResizeObserver(() => {
    const height = $('ea-strip').offsetHeight;
    if (height === stripHeight) return;
    stripHeight = height;
    $('app').style.setProperty('--strip', `${height}px`);
    moved();
  }).observe($('ea-strip'));

  $('ea-status').onclick = () => {
    views.show('experts');
    showTab('list');
  };
  $('ea-report-close').onclick = () => {
    report = null;
    draw();
    ($('ea-strip').hidden ? $('experts-open') : $('ea-status')).focus();
  };
  for (const button of document.querySelectorAll('.to-positions')) button.onclick = showPositions;

  /** The states that a stop answered. */
  function apply(answers) {
    for (const { id, state: now, error } of answers) {
      const one = list?.find((other) => other.id === id);
      if (one) Object.assign(one, { state: now, error });
    }
  }

  // Never locked: it has to work when nothing else does.
  $('ea-stop-all').onclick = async () => {
    if (performance.now() - stopAllAt < DOUBLE_MS) return;
    stopAllAt = performance.now();
    const id = epoch;
    const mine = { ids: new Set(), names: new Map(), pending: true, failed: false };
    const include = (one) => {
      mine.ids.add(one.id);
      mine.names.set(one.id, title(one));
    };
    active().forEach(include);
    report = mine;
    draw();
    schedule();
    let answers;
    try {
      answers = await api('/api/experts/stop-all', { method: 'POST', timeout: STOP_TIMEOUT_MS });
    } catch {
      mine.failed = true;
    }
    if (id !== epoch) return;
    mine.pending = false;
    if (answers) {
      apply(answers);
      for (const answer of answers) {
        const one = list?.find((other) => other.id === answer.id);
        if (one) include(one);
        else mine.ids.add(answer.id);
      }
    }
    draw();
    await load();
    for (const one of list ?? []) if (mine.ids.has(one.id)) include(one);
    if (report === mine) draw();
  };

  // ---- The view ----

  views.add('experts', {
    section: $('experts'),
    opener: $('experts-open'),
    opened() {
      showTab(active().length ? 'list' : 'setup');
      setTrade(false);
      setup.use(form);
      draw();
      load();
    },
  });

  function showTab(name) {
    $('experts').dataset.tab = name;
    for (const button of $('experts-tabs').children) button.setAttribute('aria-pressed', button.value === name);
  }

  for (const button of $('experts-tabs').children) button.onclick = () => showTab(button.value);

  // ---- The form ----

  // See `createSetup`. The switch is not in it, because it is never stored.
  const form = {
    key: 'mt5d-experts',
    slot: $('experts-setup'),
    form: { symbol: '', tf: 'H1', inputs: {} },
    texts: [],
    draw: drawStart,
    fill() {},
    clear() {
      setTrade(trade); // Stays for another EA, only its note starts over.
      setText($('ea-start-error'), '');
    },
    showForm: () => { if (narrow.matches) showTab('setup'); },
  };

  function setTrade(on) {
    trade = $('ea-trade').checked = on;
    setText($('ea-trade-note'), on ? tr('EA mengirim order sendiri di akun demo, tanpa bertanya lagi.') : tr('EA jalan tanpa mengirim order. MT5 menolak order dari EA ini.'));
    drawStart();
  }

  $('ea-trade').onchange = () => setTrade($('ea-trade').checked);

  function drawStart() {
    const { live, demo, trading } = state();
    const why = unclear ? tr('Memeriksa apakah EA sudah jalan. Tombol ini aktif lagi setelah jelas.')
      : live && !demo ? tr('EA live hanya untuk akun demo. Login akun demo di MT5 dulu.')
      : setup.waiting() || (trade && !trading ? tr('Trading sedang mati. Nyalakan trading di server dan MT5, atau matikan izin order.') : '');
    $('ea-start').disabled = why !== '' || starting;
    $('ea-trade').disabled = starting;
    setText($('ea-start'), starting && !$('tester-ask').open ? tr('Mengirim setelan') : tr('Jalankan EA'));
    setNote($('ea-start-note'), why);
  }

  $('ea-start').onclick = async () => {
    if (starting || unclear) return;
    const id = epoch;
    setText($('ea-start-error'), '');
    showMessage();
    const inputs = setup.read();
    if (!inputs) return setText($('ea-start-error'), setup.focusWrong());
    const sent = { program: setup.program.id, symbol: setup.form.symbol, tf: setup.form.tf, inputs, trade };
    const { name } = setup.program;
    starting = true;
    if (trade) {
      const changed = setup.describe(inputs);
      const go = await question(tr`Jalankan ${name} dengan izin order?`, tr('EA ini mengirim order sendiri di akun demo, tanpa bertanya lagi.'), tr('Jalankan EA'), {
        rows: [['EA', name], [tr('Simbol'), sent.symbol], ['Timeframe', sent.tf], ...(changed.length ? changed : [[tr('Input'), tr('Semua nilai bawaan')]])],
        armed: true,
      });
      if (id !== epoch) return;
      if (!go) {
        starting = false;
        drawStart();
        return $('ea-start').focus();
      }
    }
    drawStart();
    const known = new Set(list?.map((one) => one.id));
    let failure;
    try {
      await api('/api/experts', { method: 'POST', timeout: START_TIMEOUT_MS, body: JSON.stringify(sent) });
    } catch (e) {
      failure = e;
    }
    if (id !== epoch) return;
    starting = false;
    const { status } = failure ?? {};
    if (failure && status !== undefined && (status < 500 || status === 503)) {
      setText($('ea-start-error'), setup.refused(failure) || explainStart(failure, sent));
      if (status === 404) setup.loadPrograms();
    } else {
      // Otherwise the switch stays as it is for the next EA. One that may send orders is confirmed every time.
      if (failure) {
        setTrade(false);
        // It may run by now, so it is never sent again: the list tells.
        unclear = { known, sent, until: performance.now() + UNCLEAR_MS };
        setText($('ea-start-error'), tr('Jawaban server belum jelas, jadi EA mungkin sudah jalan. Halaman ini memeriksa daftar EA.'));
      } else showMessage(tr`Server menerima ${name} di ${sent.symbol} ${sent.tf}. Statusnya tampil di daftar.`);
      showTab('list');
    }
    drawStart();
    load(); // After a refusal too: it can be about another EA.
  };

  /** Fills the form with earlier settings. The switch stays off. */
  function prepare({ program, symbol, tf, inputs }, traded = false) {
    views.show('experts');
    showMessage();
    if (!setup.restore({ program, symbol, tf, inputs })) return;
    setTrade(false);
    if (traded) setText($('ea-trade-note'), tr('Sebelumnya EA ini boleh mengirim order. Sekarang izinnya mati. Nyalakan sendiri bila perlu.'));
  }

  // ---- The cards ----

  function createCard(id) {
    const node = el('article', '', 'ea');
    node.dataset.id = id;
    const name = el('h4');
    name.tabIndex = -1;
    const actions = el('div', '', 'ea-actions');
    const facts = el('p', '', 'ea-facts');
    const [now, since, may] = [el('b'), el('span'), el('span')];
    facts.append(now, ', ', since, ', ', may);
    const why = el('p', '', 'ea-why');
    const error = el('p', '', 'error');
    error.setAttribute('role', 'alert');
    const details = el('details');
    const inputs = el('dl');
    const inputsNote = el('p', tr('EA ini tidak punya input.'), 'note');
    const logNote = el('p', '', 'note');
    const log = createLog();
    details.append(el('summary', tr('Input dan log')), el('h5', tr('Input')), inputsNote, inputs, el('h5', 'Log'), logNote, log.node);
    node.append(name, actions, facts, why, error, details);
    const stop = textButton(tr('Hentikan'), '', () => stopOne(id));
    const again = textButton(tr('Jalankan lagi'), '', () => {
      const one = list.find((other) => other.id === id);
      prepare({ ...one, inputs: Object.fromEntries(one.changed.map((key) => [key, one.inputs[key]])) }, one.trade);
    });
    actions.append(stop, again);
    let inputsDrawn = false;

    function drawDetails(one) {
      if (!details.open) return;
      if (!inputsDrawn) {
        inputsDrawn = true;
        inputsNote.hidden = definitions(inputs, Object.entries(one.inputs).map(([key, value]) => [key, value === '' ? tr('(kosong)') : value, one.changed.includes(key)]));
      }
      if (one.log) log.draw(one.log);
      const lines = log.node.childElementCount;
      log.node.hidden = lines === 0;
      setNote(logNote, !one.log ? tr`MT5 belum memberi log.${lines ? tr(' Baris di bawah adalah log terakhir yang terbaca.') : tr(' Halaman ini mencoba lagi sendiri.')}`
        : lines ? tr('Baris terbaru ada di bawah, paling banyak 200. Log terlambat paling lama 5 detik, dan jamnya mengikuti server.')
        : tr('EA ini belum menulis log.'));
    }

    details.ontoggle = () => {
      const one = list?.find((other) => other.id === id);
      if (!one) return;
      drawDetails(one);
      log.end();
    };

    return {
      node,
      draw(one) {
        const on = isActive(one);
        const asked = stops.get(id);
        node.dataset.state = one.state;
        setText(name, title(one));
        setText(now, one.state === 'starting' && one.reason ? tr('Sedang mulai, lalu langsung dihentikan') : STATES[one.state]);
        setText(since, on ? tr`sejak ${moment(one.started_ms)}` : tr`${moment(one.started_ms)} sampai ${one.ended_ms ? moment(one.ended_ms) : tr('waktu yang belum diketahui')}`);
        setText(may, !one.trade ? tr('tanpa izin order') : on ? tr('boleh mengirim order') : tr('dengan izin order'));
        may.classList.toggle('mark', one.trade && on);
        setText(why, one.state === 'stopping'
          ? tr`EA ini mungkin masih jalan${one.trade ? tr(' dan mengirim order') : ''}. Server mencoba menghentikannya lagi setiap 5 detik.${one.error ? tr` Pesan terakhir: ${one.error}` : ''}`
          : one.state === 'failed' ? explainFailure(one.error ?? '')
          : one.state === 'stopped' ? (REASONS[one.reason] ?? tr('EA sudah berhenti.')) + (one.error ? tr` Pesan asli: ${one.error}` : '') : '');
        setText(error, on ? asked?.error ?? '' : '');
        if (!on && document.activeElement === stop) name.focus({ preventScroll: true });
        stop.hidden = !on;
        stop.disabled = asked?.pending ?? false;
        setText(stop, asked?.pending ? tr('Menghentikan') : one.state === 'stopping' ? tr('Hentikan lagi') : tr('Hentikan'));
        stop.setAttribute('aria-label', `${stop.textContent} ${title(one)}`);
        again.hidden = one.state !== 'stopped' || one.reason !== 'restart';
        again.setAttribute('aria-label', tr`Jalankan lagi ${title(one)}`);
        drawDetails(one);
      },
    };
  }

  async function stopOne(id) {
    const login = epoch;
    showMessage();
    stops.set(id, { pending: true, error: '' });
    draw();
    const stop = { pending: false, error: '' };
    try {
      apply([await api(`/api/experts/${id}/stop`, { method: 'POST', timeout: STOP_TIMEOUT_MS })]);
    } catch (e) {
      // 409 and 404: it has ended already, and the list tells how.
      if (e.status === 409 || e.status === 404) stop.gone = true;
      else stop.error = tr`Permintaan berhenti belum berhasil, jadi EA ini mungkin masih jalan. ${explainLoad(e)} Coba hentikan lagi.`;
    }
    if (login !== epoch) return;
    stops.set(id, stop);
    draw();
    load();
  }

  function drawCards() {
    const ids = new Set(list?.map((one) => one.id));
    for (const id of cards.keys()) if (!ids.has(id)) cards.delete(id);
    const groups = { 'experts-active': active(), 'experts-ended': list?.filter((one) => !isActive(one)) ?? [] };
    for (const [box, members] of Object.entries(groups)) {
      $(box).hidden = members.length === 0;
      const place = $(box).querySelector('.eas');
      const nodes = members.map((one) => {
        if (!cards.has(one.id)) cards.set(one.id, createCard(one.id));
        return cards.get(one.id).node;
      });
      // Moving a card would lose the focus and the place in its log.
      if (nodes.length !== place.children.length || nodes.some((node, i) => node !== place.children[i])) place.replaceChildren(...nodes);
      for (const one of members) cards.get(one.id).draw(one);
    }
    setText($('experts-error'), failing ? tr`Daftar EA belum terbaca. ${failing} Halaman ini mencoba lagi sendiri.${list?.length ? tr(' Daftar di bawah mungkin sudah berubah.') : ''}` : '');
    setNote($('experts-empty'), list === null ? (failing ? '' : tr('Memuat daftar EA.')) : list.length ? '' : tr('Belum ada EA yang jalan. Pilih EA dan setelannya, lalu klik Jalankan EA.'));
  }

  function draw() {
    drawStrip();
    if (!isOpen()) return;
    drawCards();
    drawStart();
  }

  // ---- From app.js ----

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else load();
  });

  /** The connection or the account changed. */
  function changed() {
    const { signed, linked, live, demo } = state();
    const now = [signed, linked, live, demo].join();
    if (now === seenState) return;
    seenState = now;
    load();
  }

  /** Forgets everything of this login. */
  function reset() {
    epoch++;
    clearTimeout(timer);
    list = failing = unclear = report = null;
    starting = false;
    seenState = '';
    stops.clear();
    form.program = null;
    setText($('ea-start-error'), '');
    showMessage();
    setTrade(false);
    drawStrip();
    drawCards();
  }

  showTab('setup');
  setTrade(false);

  return { changed, reset, prepare };
}
