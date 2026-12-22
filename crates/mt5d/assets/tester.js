// The Strategy Tester: the form of a test, its progress, the result and the list of tests.
//
// app.js owns the connection, the prices and the trading panes. They keep running under this
// view. A test runs on the server, so this page only asks how far it is. Names, messages and
// comments come from programs and files of others: they are only ever written as text.

import { LOCALE, tr } from './lang.js';
import { LineSeries, LineStyle, LineType, TickMarkType, createChart } from './lightweight-charts.js';
import {
  $, START_TIMEOUT_MS, dateText, definitions, el, explainLoad, iso, moment, narrow, pad, question, setNote, setText, textButton,
} from './ea-setup.js';

const POLL_MS = 2000;
const RETRY_MS = 5000;
const PAGE = 100; // deals per page
const MAX_DEPOSIT = 1e9;
const MAX_LEVERAGE = 3000;
const NONE = '—';
const MODELS = [
  ['open_prices', tr('Harga buka saja'), tr('Paling cepat. Cocok untuk EA yang hanya bekerja saat candle baru terbuka.')],
  ['m1_ohlc', tr('OHLC 1 menit'), tr('Cepat. Cocok untuk percobaan awal.')],
  ['every_tick', tr('Setiap tick'), tr('Lebih lama. MT5 menyusun tick dari data 1 menit.')],
  ['real_ticks', tr('Tick asli'), tr('Paling dekat dengan pasar dan paling lama. MT5 mengunduh tick dari broker.')],
];
const RANGES = [1, 3, 6, 12]; // months
const STATES = { done: tr('selesai'), failed: tr('gagal'), stopped: tr('dihentikan'), lost: tr('terputus') };

const ended = ({ state }) => state in STATES;
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

// ---- Dates ----

// The server compares with the date in UTC.
const today = () => iso(Date.now()).slice(0, 10);

function monthsAgo(months) {
  const [year, month, day] = today().split('-').map(Number);
  const last = new Date(Date.UTC(year, month - months, 0)).getUTCDate(); // of that shorter month
  return iso(Date.UTC(year, month - 1 - months, Math.min(day, last))).slice(0, 10);
}

const period = ({ from, to }) => tr`${dateText(from)} sampai ${dateText(to)}`;

const duration = (ms) => `${Math.floor(ms / 60000)}:${pad(Math.floor(ms / 1000) % 60)}`;

// ---- Files ----

/** A spreadsheet runs a text that starts like a formula. */
function csvText(text) {
  const safe = /^[\s]*[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

// ---- Words for the answers of the server ----

/** The field with the problem, if there is one, and what to do. */
function explainStart({ status, message }) {
  if (status === undefined || status === 504) return ['', tr('Jawaban belum datang. Lihat Riwayat tes sebelum mencoba lagi: tes mungkin sudah berjalan.')];
  if (status === 409 && message.includes('prepared')) return ['', tr('Server sedang menyiapkan EA atau tes lain. Coba lagi sebentar lagi.')];
  if (status === 409) return ['', tr('Tes lain sedang berjalan. Server menjalankan satu tes dalam satu waktu.')];
  if (status === 404) return ['', tr('EA ini sudah tidak ada di server. Pilih EA lain atau unggah lagi.')];
  if (status === 503) return ['', explainLoad({ status, message })];
  if (status === 502) return ['', tr`MT5 menolak tes ini (${message.replace('the terminal refused: ', '')}).`];
  if (message.startsWith('from must be before')) return ['from', tr('Pilih tanggal sebelum tanggal Sampai.')];
  if (message.startsWith('from ')) return ['from', tr('Isi tanggal ini.')];
  if (message.startsWith('to must not')) return ['to', tr('Pilih tanggal paling akhir hari ini.')];
  if (message.startsWith('to ')) return ['to', tr('Isi tanggal ini.')];
  if (message.startsWith('deposit')) return ['deposit', DEPOSIT_ERROR];
  if (message.startsWith('leverage')) return ['leverage', LEVERAGE_ERROR];
  return ['', tr`Server menolak setelan ini (${message}).`];
}

const DEPOSIT_ERROR = tr('Isi 1 sampai 1 000 000 000, paling banyak 2 angka di belakang koma.');
const LEVERAGE_ERROR = tr`Isi angka bulat 1 sampai ${MAX_LEVERAGE}.`;

/** Why a test has no result. The last part is the original text when it says more. */
function explainEnd({ state, error }) {
  const text = error ?? '';
  const has = (part) => text.includes(part);
  if (state === 'stopped') return has('shut down') ? [tr('Server berhenti saat tes berjalan. Jalankan tes lagi.')] : [tr('Tes ini berhenti atas permintaanmu sebelum selesai.')];
  if (has('OnInit')) return [tr('EA menolak mulai. Biasanya nilai input, simbol, atau timeframe-nya belum cocok. Ubah setelan, lalu coba lagi.'), text];
  if (has('no history data') || has('no prices')) return [tr('Broker tidak punya data harga untuk simbol dan periode ini. Pilih periode lain.')];
  if (has('30 minutes')) return [tr('Tes melewati batas 30 menit. Pilih periode lebih pendek atau model harga yang lebih cepat.')];
  if (has('mt5d restarted')) return [tr('Server mulai ulang saat tes berjalan. Jalankan tes lagi.')];
  if (has('terminal restarted') || has('lost the test') || has('does not answer')) return [tr('MT5 terputus saat tes berjalan. Jalankan tes lagi.')];
  return [tr('MT5 belum bisa memastikan hasil tes ini, jadi angkanya tidak tampil. Jalankan tes lagi.'), text];
}

function explainNote(text) {
  const ticks = /real ticks begin from (\d{4})\.(\d\d)\.(\d\d)/.exec(text);
  if (ticks) return tr`Tick asli dari broker baru ada sejak ${dateText(ticks.slice(1).join('-'))}. Untuk tanggal sebelumnya, MT5 menyusun tick dari data 1 menit.`;
  const early = /on (\d+)% of testing interval/.exec(text);
  if (early && /stop out/i.test(text)) return tr`Stop out terjadi setelah ${early[1]}% periode. Tes berhenti di sana karena dana habis.`;
  if (early && text.includes('TesterStop')) return tr`EA menghentikan tes sendiri setelah ${early[1]}% periode.`;
  return tr`Catatan MT5: ${text}`;
}

export function createTester({ api, money, price, volume, parseNumber, state, views, setup, runLive }) {
  const signed = (value) => `${value > 0 ? '+' : ''}${money(value)}`;
  const tone = (value) => (value > 0 ? 'up' : value < 0 ? 'down' : '');

  let epoch = 0; // Answers from before a logout are ignored.
  let tab = 'setup';

  let runs = null;
  let runsTimer;
  let running = null; // the summary of the running test
  let runningAt = 0; // when it arrived, on performance.now()
  let finished = null; // a test that ended while this view was closed
  let stopping = false;
  let starting = false;
  let pollTimer;
  let shown = null; // id of the test in the result
  let detail = null;
  let page = 0;
  let compared = []; // ids

  const isOpen = () => views.isOpen('tester');
  const awake = () => isOpen() && !document.hidden;

  // ---- The view ----

  views.add('tester', {
    section: $('tester'),
    opener: $('tester-open'),
    opened() {
      finished = null;
      drawOpener();
      setup.use(form);
      wake();
    },
  });

  function showTab(name) {
    tab = name;
    $('tester').dataset.tab = name;
    const active = name === 'setup' && !narrow.matches ? 'result' : name;
    for (const button of $('tester-tabs').children) button.setAttribute('aria-pressed', button.value === active);
  }

  for (const button of $('tester-tabs').children) button.onclick = () => showTab(button.value);
  narrow.addEventListener('change', () => showTab(tab));

  /** The button in the header also tells how a test is doing while this view is closed. */
  function drawOpener() {
    const text = running ? (running.progress === null ? tr(' jalan') : ` ${Math.floor(running.progress * 100)}%`) : finished ? ` ${STATES[finished]}` : '';
    setText($('tester-progress'), text);
  }

  /** Loads what is missing. Runs when the view opens, the tab wakes up or the connection changes. */
  function wake() {
    if (!state().linked || document.hidden) return;
    if (running) poll();
    else loadRuns();
  }

  document.addEventListener('visibilitychange', wake);

  // ---- The form ----

  // See `createSetup`.
  const form = {
    key: 'mt5d-tester',
    slot: $('tester-setup'),
    form: { symbol: '', tf: 'H1', model: 'm1_ohlc', months: 3, from: '', to: '', deposit: '10000', leverage: '100', inputs: {} },
    texts: ['model', 'from', 'to', 'deposit', 'leverage'],
    draw: drawStart,
    fill,
    clear() {
      for (const key of Object.keys(CHECKS)) fieldError(key);
      setText($('start-error'), '');
    },
    showForm: () => { if (narrow.matches) showTab('setup'); },
  };

  const { fieldError } = setup;

  function applyMonths() {
    const now = setup.form;
    if (now.months === null) return;
    now.to = today();
    now.from = monthsAgo(now.months);
  }

  function fill() {
    const now = setup.form;
    const { currency } = state();
    applyMonths();
    $('t-model').value = now.model;
    if ($('t-model').selectedIndex < 0) $('t-model').value = now.model = 'm1_ohlc';
    $('t-from').max = $('t-to').max = today();
    for (const key of ['from', 'to', 'deposit', 'leverage']) $(`t-${key}`).value = now[key];
    setText($('t-currency'), currency && `(${currency})`);
    drawChoices();
  }

  function drawChoices() {
    const { months, model } = setup.form;
    for (const button of $('t-ranges').children) button.setAttribute('aria-pressed', Number(button.value) === months);
    setText($('t-model-note'), MODELS.find(([id]) => id === model)[2]);
  }

  $('t-model').append(...MODELS.map(([id, name]) => {
    const option = el('option', name);
    option.value = id;
    return option;
  }));
  $('t-ranges').append(...RANGES.map((months) => {
    const button = textButton(tr`${months} bulan`, '', () => {
      setup.form.months = months;
      fieldError('from');
      fieldError('to');
      fill();
      setup.save();
    });
    button.value = months;
    return button;
  }));

  const CHECKS = {
    from: ({ from, to }) => (!from ? tr('Isi tanggal ini.') : from < '1970-01-01' ? tr('Pilih tanggal mulai 1970.') : to && from >= to ? tr('Pilih tanggal sebelum tanggal Sampai.') : ''),
    to: ({ to }) => (!to ? tr('Isi tanggal ini.') : to > today() ? tr('Pilih tanggal paling akhir hari ini.') : ''),
    deposit: ({ deposit }) => {
      const value = parseNumber(deposit);
      return value >= 1 && value <= MAX_DEPOSIT && Math.abs(value * 100 - Math.round(value * 100)) <= 1e-3 ? '' : DEPOSIT_ERROR;
    },
    leverage: ({ leverage }) => (/^\d{1,4}$/.test(leverage) && leverage >= 1 && leverage <= MAX_LEVERAGE ? '' : LEVERAGE_ERROR),
  };

  for (const key of ['model', 'from', 'to', 'deposit', 'leverage']) {
    const field = $(`t-${key}`);
    field.oninput = () => {
      const now = setup.form;
      now[key] = field.value.trim();
      if (key === 'from' || key === 'to') now.months = null;
      if (CHECKS[key]) fieldError(key);
      if (key === 'to') fieldError('from');
      drawChoices();
      setup.save();
    };
    field.onchange = () => {
      const now = setup.form;
      if (CHECKS[key]) fieldError(key, CHECKS[key](now));
      if (key === 'to' && now.from && now.to) fieldError('from', CHECKS.from(now));
    };
  }

  // ---- Start ----

  function drawStart() {
    const why = running ? tr('Satu tes berjalan dalam satu waktu. Tunggu tes ini selesai, atau hentikan dulu.') : setup.waiting();
    $('start').disabled = why !== '' || starting;
    setText($('start'), starting ? tr('Mengirim setelan') : tr('Jalankan tes'));
    setNote($('start-note'), why);
  }

  $('start').onclick = async () => {
    const id = epoch;
    setText($('start-error'), '');
    applyMonths(); // Midnight can have passed.
    const { form: now, program } = setup;
    for (const [key, check] of Object.entries(CHECKS)) fieldError(key, check(now));
    const inputs = setup.read();
    if (!inputs) return setText($('start-error'), setup.focusWrong());
    starting = true;
    drawStart();
    let answer, failure;
    try {
      answer = await api('/api/backtests', {
        method: 'POST',
        timeout: START_TIMEOUT_MS,
        body: JSON.stringify({
          program: program.id, symbol: now.symbol, tf: now.tf, model: now.model, from: now.from, to: now.to,
          deposit: parseNumber(now.deposit), leverage: Number(now.leverage), inputs,
        }),
      });
    } catch (e) {
      failure = e;
    }
    if (id !== epoch) return;
    starting = false;
    if (failure) {
      showStartError(failure);
      if (failure.status === 404) setup.loadPrograms();
    } else {
      openRun(answer.id, 'result');
    }
    drawStart();
    loadRuns(); // After a failure too: another test can run, or this one after all.
  };

  function showStartError(failure) {
    const refused = setup.refused(failure);
    if (refused) return setText($('start-error'), refused);
    const [key, text] = explainStart(failure);
    if (key) fieldError(key, text);
    setText($('start-error'), key ? setup.focusWrong() : text);
  }

  // ---- The running test ----

  async function loadRuns() {
    clearTimeout(runsTimer);
    const id = epoch;
    try {
      const list = await api('/api/backtests');
      if (id !== epoch) return;
      runs = list;
      setText($('runs-error'), '');
    } catch (e) {
      if (id !== epoch) return;
      setText($('runs-error'), tr`Riwayat tes belum termuat. ${explainLoad(e)} Halaman ini mencoba lagi sendiri.`);
      runsTimer = setTimeout(() => { if (awake()) loadRuns(); }, RETRY_MS);
      drawRuns();
      return;
    }
    compared = compared.filter((one) => runs.some((run) => run.id === one));
    const active = runs.find((run) => !ended(run)) ?? null;
    if (active) {
      setRunning(active);
      schedulePoll();
    } else if (running) poll(); // It ended in the meantime.
    if (isOpen() && shown === null && runs.length) openRun(active?.id ?? runs[0].id);
    drawRuns();
    drawResult();
  }

  function setRunning(run) {
    if (run?.id !== running?.id) {
      stopping = false;
      setText($('run-error'), '');
    }
    running = run;
    runningAt = performance.now();
    drawRunning();
    drawStart();
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => { if (!document.hidden) poll(); }, POLL_MS);
  }

  let pollJob = 0;
  let pollFailed = false;

  async function poll() {
    clearTimeout(pollTimer);
    if (!running) return;
    const id = epoch;
    const job = ++pollJob;
    let run;
    try {
      run = await api(`/api/backtests/${running.id}`);
    } catch (e) {
      if (id !== epoch || job !== pollJob) return;
      if (e.status === 404) {
        setRunning(null);
        return loadRuns();
      }
      pollFailed = true;
      setText($('run-error'), tr('Kemajuan tes belum terbaca. Halaman ini mencoba lagi sendiri.'));
      return schedulePoll();
    }
    if (id !== epoch || job !== pollJob) return;
    if (pollFailed) setText($('run-error'), '');
    pollFailed = false;
    if (!ended(run)) {
      setRunning(run);
      return schedulePoll();
    }
    setRunning(null);
    if (!isOpen()) finished = run.state;
    drawOpener();
    runs = runs?.map((old) => (old.id === run.id ? run : old)) ?? null;
    if (shown === run.id) setDetail(run);
    drawRuns();
  }

  function drawRunning() {
    drawOpener();
    $('run-bar').hidden = !running;
    if (!running) return;
    const { state: now, progress, request } = running;
    const known = now === 'running' && progress !== null;
    setText($('run-name'), `${request.program.name}, ${request.symbol} ${request.tf}`);
    setText($('run-state'), stopping ? tr('sedang berhenti') : known ? tr('sedang berjalan') : now === 'running' ? tr('menunggu MT5 mengunduh data harga') : tr('sedang disiapkan'));
    const elapsed = running.elapsed_ms + performance.now() - runningAt;
    setText($('run-time'), `${known ? `${Math.floor(progress * 100)}%, ` : ''}${duration(elapsed)}`);
    if (known) $('run-progress').value = progress;
    else $('run-progress').removeAttribute('value');
    $('run-stop').disabled = stopping;
  }

  setInterval(() => {
    if (running && awake()) drawRunning();
  }, 1000);

  $('run-stop').onclick = async () => {
    const id = epoch;
    stopping = true;
    setText($('run-error'), '');
    drawRunning();
    try {
      await api(`/api/backtests/${running.id}/stop`, { method: 'POST' });
    } catch (e) {
      if (id !== epoch || !running) return;
      // 409 and 404: it has just ended.
      if (e.status !== 409 && e.status !== 404) {
        stopping = false;
        setText($('run-error'), tr`Tes belum berhenti. ${explainLoad(e)} Coba hentikan lagi.`);
      }
    }
    if (id === epoch) poll();
  };

  // ---- The result ----

  function openRun(id, go) {
    if (shown !== id) {
      shown = id;
      detail = null;
      page = 0;
      loadDetail();
    }
    if (go) showTab(go);
    drawResult();
  }

  async function loadDetail() {
    const id = epoch;
    const wanted = shown;
    $('result-retry').hidden = true;
    let run;
    try {
      run = await api(`/api/backtests/${wanted}`, { timeout: START_TIMEOUT_MS });
    } catch (e) {
      if (id !== epoch || wanted !== shown) return;
      if (e.status === 404) setText($('result-state'), tr('Tes ini sudah terhapus dari server. Pilih tes lain di Riwayat tes.'));
      else {
        setText($('result-state'), tr`Hasil tes belum termuat. ${explainLoad(e)}`);
        $('result-retry').hidden = false;
      }
      return;
    }
    if (id !== epoch || wanted !== shown) return;
    setDetail(run);
  }

  $('result-retry').onclick = () => {
    setText($('result-state'), tr('Memuat hasil tes.'));
    loadDetail();
  };

  function setDetail(run) {
    detail = run;
    page = 0;
    drawResult();
  }

  const percent = (value) => `${value.toFixed(2)}%`;
  const drawdown = (amount, share) => (isNumber(amount) ? `${money(amount)}${isNumber(share) ? ` (${percent(share)})` : ''}` : null);
  const ratio = (value) => (!isNumber(value) ? null : Math.abs(value) > 1e9 ? '∞' : money(value));
  const amount = (value) => (isNumber(value) ? signed(value) : null);
  const count = (value) => (isNumber(value) ? money(value).slice(0, -3) : null);
  const won = (part, all) => (isNumber(part) && all > 0 ? tr`${percent((part / all) * 100)} (${part} dari ${all})` : null);

  // The names of the terminal, so that a trader finds them again.
  const MAIN = [
    ['Profit Factor', (t) => ratio(t.profit_factor)],
    ['Win rate', (t) => won(t.profit_trades, t.trades)],
    [tr('Drawdown saldo maksimal'), (t) => drawdown(t.max_drawdown_balance, t.drawdown_percent_balance)],
    [tr('Drawdown equity maksimal'), (t) => drawdown(t.max_drawdown_equity, t.drawdown_percent_equity)],
    [tr('Jumlah trade'), (t) => count(t.trades)],
    ['Expected Payoff', (t) => amount(t.expected_payoff)],
    ['Sharpe Ratio', (t) => ratio(t.sharpe_ratio)],
    [tr('Kualitas histori'), (t) => (t.history_quality ? String(t.history_quality) : null)],
  ];
  const MORE = [
    ['Gross Profit', (t) => amount(t.gross_profit)],
    ['Gross Loss', (t) => (isNumber(t.gross_loss) ? money(-Math.abs(t.gross_loss)) : null)],
    ['Recovery Factor', (t) => ratio(t.recovery_factor)],
    [tr('Drawdown saldo relatif'), (t) => drawdown(t.rel_drawdown_balance, t.rel_drawdown_percent_balance)],
    [tr('Drawdown equity relatif'), (t) => drawdown(t.rel_drawdown_equity, t.rel_drawdown_percent_equity)],
    [tr('Saldo terendah'), (t) => (isNumber(t.balance_min) ? money(t.balance_min) : null)],
    [tr('Equity terendah'), (t) => (isNumber(t.equity_min) ? money(t.equity_min) : null)],
    [tr('Margin level terendah'), (t) => (isNumber(t.margin_level) ? percent(t.margin_level) : null)],
    [tr('Trade Buy'), (t) => count(t.long_trades)],
    [tr('Trade Buy untung'), (t) => won(t.win_long_trades, t.long_trades)],
    [tr('Trade Sell'), (t) => count(t.short_trades)],
    [tr('Trade Sell untung'), (t) => won(t.win_short_trades, t.short_trades)],
    [tr('Profit terbesar satu trade'), (t) => amount(t.max_profit)],
    [tr('Rugi terbesar satu trade'), (t) => (isNumber(t.max_loss) ? money(-Math.abs(t.max_loss)) : null)],
    [tr('Untung beruntun terpanjang'), (t) => (isNumber(t.max_consecutive_profit_trades) ? tr`${t.max_consecutive_profit_trades} trade` : null)],
    [tr('Rugi beruntun terpanjang'), (t) => (isNumber(t.max_consecutive_loss_trades) ? tr`${t.max_consecutive_loss_trades} trade` : null)],
    [tr('Jumlah deal'), (t) => count(t.deals)],
    [tr('Candle dalam tes'), (t) => count(t.generated_bars)],
    [tr('Tick dalam tes'), (t) => count(t.generated_ticks)],
  ];

  const modelName = (id) => MODELS.find(([name]) => name === id)?.[1] ?? id;

  function drawResult() {
    const run = detail ?? runs?.find((one) => one.id === shown) ?? null;
    $('result-head').hidden = !run;
    $('result-done').hidden = !detail || detail.state !== 'done';
    $('result-live').hidden = $('result-done').hidden;
    $('result-csv').hidden = $('result-done').hidden || detail.deals.length === 0;
    const failed = run && ended(run) && run.state !== 'done';
    $('result-ended').hidden = !failed;
    const text = run === null ? (runs === null ? tr('Memuat hasil tes.') : runs.length ? tr('Memuat hasil tes.') : tr('Belum ada tes. Pilih EA dan setelannya, lalu klik Jalankan tes.'))
      : !ended(run) ? tr('Tes masih berjalan. Angkanya muncul di sini setelah selesai.')
      : run.state === 'done' && !detail ? tr('Memuat hasil tes.') : '';
    if (text || detail || failed) setNote($('result-state'), text);
    if (!run) return;

    const { request } = run;
    setText($('result-name'), `${request.program.name}, ${request.symbol} ${request.tf}`);
    setText($('result-facts'), `${period(request)}, model ${modelName(request.model)}, deposit ${money(request.deposit)} ${request.currency}, leverage 1:${request.leverage}`);
    if (failed) {
      const [why, original] = explainEnd(run);
      const head = { failed: tr('Tes gagal, jadi belum ada hasil.'), stopped: tr('Tes dihentikan, jadi belum ada hasil.'), lost: tr('Tes terputus, jadi belum ada hasil.') }[run.state];
      $('result-ended').replaceChildren(el('b', head), el('p', why));
      if (original) $('result-ended').append(el('p', tr`Pesan MT5: ${original}`, 'note'));
      return;
    }
    if ($('result-done').hidden) return;

    const { totals, notes } = detail;
    const texts = notes.map(explainNote);
    if (totals.trades === 0) texts.unshift(tr('EA ini tidak membuka posisi selama tes. Hasilnya tetap sah. Coba periode lebih panjang, atau periksa input, simbol, dan timeframe-nya. File indikator atau script juga selalu berakhir tanpa trade.'));
    $('result-notes').hidden = texts.length === 0;
    $('result-notes').replaceChildren(...texts.map((line) => el('li', line)));

    const share = (totals.profit / request.deposit) * 100;
    $('result-profit').replaceChildren(
      el('span', tr('Profit bersih'), 'note'),
      el('b', `${signed(totals.profit)} ${request.currency}`, tone(totals.profit)),
      el('span', tr`${share > 0 ? '+' : ''}${percent(share).replace('-', '−')} dari deposit`, 'note'),
    );
    definitions($('result-main'), MAIN.map(([name, read]) => [name, read(totals)]));
    $('result-more').hidden = !definitions($('result-more').querySelector('dl'), MORE.map(([name, read]) => [name, read(totals)]));
    definitions($('result-used').querySelector('dl'), [
      [tr('Simbol'), request.symbol], ['Timeframe', request.tf], [tr('Model harga'), modelName(request.model)], [tr('Periode'), period(request)],
      ['Deposit', `${money(request.deposit)} ${request.currency}`], ['Leverage', `1:${request.leverage}`],
      ...Object.entries(request.inputs).map(([name, value]) => [name, value === '' ? tr('kosong') : value, request.changed.includes(name)]),
    ]);
    drawCurve();
    drawDeals();
  }

  // ---- The balance curve ----

  let chart = null;
  let line;
  let depositLine;

  function drawCurve() {
    const { balance_curve: curve, request, totals } = detail;
    $('curve').hidden = totals.trades === 0 || curve.length < 2;
    if ($('curve').hidden) return;
    if (!chart) {
      chart = createChart($('curve-chart'), {
        autoSize: true,
        layout: { attributionLogo: false, fontSize: 11, background: { color: 'transparent' } },
        localization: { locale: LOCALE, priceFormatter: money },
        timeScale: {
          timeVisible: true,
          secondsVisible: false,
          tickMarkFormatter: (time, type) => (type === TickMarkType.Time ? iso(time * 1000).slice(11, 16) : null),
        },
        crosshair: { mode: 0 },
        // The wheel and a finger scroll the page.
        handleScroll: { mouseWheel: false, vertTouchDrag: false },
        handleScale: { mouseWheel: false },
      });
      line = chart.addSeries(LineSeries, { lineType: LineType.WithSteps, lineWidth: 2, priceLineVisible: false });
      paint();
    }
    // Several deals can share a second, the chart takes one value: the last.
    const points = new Map(curve.map(([ms, balance]) => [Math.floor(ms / 1000), balance]));
    line.setData([...points].sort(([a], [b]) => a - b).map(([time, value]) => ({ time, value })));
    if (depositLine) line.removePriceLine(depositLine);
    depositLine = line.createPriceLine({ price: request.deposit, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false, title: 'Deposit', color: 'gray' });
    paint();
    chart.timeScale().fitContent();
    setText($('curve-title'), tr`Saldo setelah setiap deal (${request.currency})`);
    let low = Infinity;
    let high = -Infinity;
    for (const [, balance] of curve) {
      low = Math.min(low, balance);
      high = Math.max(high, balance);
    }
    $('curve-chart').setAttribute('aria-label', tr`Grafik saldo. Awal ${money(curve[0][1])}, akhir ${money(curve.at(-1)[1])}, terendah ${money(low)}, tertinggi ${money(high)} ${request.currency}.`);
  }

  function paint() {
    if (!chart) return;
    const css = getComputedStyle(document.documentElement);
    const [border, muted, up] = ['line', 'muted', 'up'].map((name) => css.getPropertyValue(`--${name}`).trim());
    chart.applyOptions({
      layout: { textColor: muted },
      grid: { vertLines: { color: border }, horzLines: { color: border } },
      rightPriceScale: { borderColor: border },
      timeScale: { borderColor: border },
    });
    line.applyOptions({ color: up });
    depositLine?.applyOptions({ color: muted });
  }

  document.addEventListener('mt5d-theme', paint);

  // ---- Deals ----

  const DIRECTIONS = { in: tr('buka'), out: tr('tutup'), 'in/out': tr('balik'), 'out by': tr('tutup lawan') };

  function dealCells(d) {
    const trade = d.direction !== '';
    const time = iso(d.ms);
    return [
      [`${dateText(time.slice(0, 10))} ${time.slice(11, 19)}`], [String(d.deal), 'n'], [d.s || NONE],
      d.type === 'buy' ? ['▲ Buy', 'up'] : d.type === 'sell' ? ['▼ Sell', 'down'] : [d.type === 'balance' ? 'Deposit' : d.type],
      [DIRECTIONS[d.direction] ?? (d.direction || NONE)], [trade ? volume(d.vol) : NONE, 'n'], [trade ? price(d.s, d.price) : NONE, 'n'],
      [signed(d.commission), 'n'], [signed(d.swap), 'n'], [signed(d.profit), `n ${trade ? tone(d.profit) : ''}`], [money(d.balance), 'n'], [d.comment],
    ];
  }

  function drawDeals() {
    const { deals } = detail;
    const pages = Math.max(1, Math.ceil(deals.length / PAGE));
    page = Math.min(Math.max(page, 0), pages - 1);
    const first = page * PAGE;
    const rows = deals.slice(first, first + PAGE);
    $('deals').hidden = deals.length === 0;
    $('deals-rows').replaceChildren(...rows.map((deal) => {
      const row = el('tr');
      row.append(...dealCells(deal).map(([text, className = '']) => el('td', text, className)));
      return row;
    }));
    setText($('deals-range'), tr`${count(first + 1)} sampai ${count(first + rows.length)} dari ${count(deals.length)}`);
    $('deals-pages').hidden = pages === 1;
    for (const button of $('deals-pages').children) button.disabled = ['first', 'back'].includes(button.value) ? page === 0 : page === pages - 1;
  }

  for (const button of $('deals-pages').children) {
    button.onclick = () => {
      page = { first: 0, back: page - 1, next: page + 1, last: Infinity }[button.value];
      drawDeals();
      // A disabled button would drop the focus.
      if (button.disabled) [...$('deals-pages').children].find((other) => !other.disabled)?.focus();
    };
  }

  $('result-csv').onclick = () => {
    const { deals, request } = detail;
    const rows = deals.map((d) => [
      csvText(iso(d.ms).slice(0, 19).replace('T', ' ')), d.deal, csvText(d.s), csvText(d.type), csvText(d.direction), d.vol, d.price, d.order,
      d.commission, d.swap, d.profit, d.balance, csvText(d.comment),
    ].join(','));
    const head = tr('Waktu server,Deal,Simbol,Tipe,Arah,Volume,Harga,Order,Komisi,Swap,Profit,Saldo,Komentar');
    const url = URL.createObjectURL(new Blob([`﻿${[head, ...rows].join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' }));
    const link = el('a');
    link.href = url;
    link.download = `${['backtest', request.program.name, request.symbol, request.tf, request.from, request.to].join('-').replace(/[^\p{L}\p{N}_.]+/gu, '-')}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };

  // ---- Repeat ----

  function repeat({ request: { program, symbol, tf, model, from, to, deposit, leverage, inputs } }) {
    setup.restore({ program, symbol, tf, model, months: null, from, to, deposit: String(deposit), leverage: String(leverage), inputs });
  }

  $('result-live').onclick = () => runLive(detail.request);
  $('result-repeat').onclick = () => repeat(detail ?? runs.find((run) => run.id === shown));

  // ---- The list of tests ----

  function drawRuns() {
    const list = runs ?? [];
    $('runs-rows').parentElement.hidden = $('runs-note').hidden = list.length === 0;
    setNote($('runs-empty'), list.length || $('runs-error').textContent ? '' : runs ? tr('Belum ada tes. Hasil tes pertamamu muncul di sini.') : tr('Memuat riwayat tes.'));
    $('runs-rows').replaceChildren(...list.map(runRow));
    drawCompare();
  }

  function runRow(run) {
    const { id, state: now, request, totals, created_ms: created } = run;
    const title = `${request.program.name} ${request.symbol} ${request.tf}, ${moment(created)}`;
    const row = el('tr');
    row.setAttribute('role', 'row');
    row.toggleAttribute('data-current', id === shown);
    const cells = ['', '', request.symbol, request.tf, period(request), '', moment(created), ''].map((text) => el('td', text));
    cells.forEach((cell) => cell.setAttribute('role', 'cell'));
    if (now === 'done') {
      const box = el('input');
      box.type = 'checkbox';
      box.checked = compared.includes(id);
      box.disabled = !box.checked && compared.length === 2;
      box.setAttribute('aria-label', tr`Bandingkan ${title}`);
      box.onchange = () => {
        compared = box.checked ? [...compared, id] : compared.filter((one) => one !== id);
        drawRuns();
        [...$('runs-rows').children][list().indexOf(run)]?.querySelector('input')?.focus();
      };
      cells[0].append(box);
    }
    const name = textButton(request.program.name, tr`Buka hasil ${title}`, () => {
      openRun(id, 'result');
      drawRuns();
    });
    cells[1].append(name);
    cells[5].className = `n ${now === 'done' ? tone(totals.profit) : 'note'}`;
    cells[5].textContent = now === 'done' ? `${signed(totals.profit)} ${request.currency}` : STATES[now] ?? tr('berjalan');
    cells[6].className = 'n';
    cells[7].append(textButton(tr('Ulangi'), tr`Ulangi ${title}`, () => repeat(run)));
    if (ended(run)) cells[7].append(textButton(tr('Hapus'), tr`Hapus ${title}`, () => removeRun(run, title)));
    row.append(...cells);
    return row;
  }

  const list = () => runs ?? [];

  async function removeRun(run, title) {
    const id = epoch;
    if (!await question(tr('Hapus hasil tes ini?'), tr`${title}. Angka dan daftar deal-nya hilang dari server untuk seterusnya.`, tr('Hapus hasil'))) return;
    try {
      await api(`/api/backtests/${run.id}`, { method: 'DELETE' });
    } catch (e) {
      if (id !== epoch) return;
      if (e.status !== 404) {
        setText($('runs-error'), tr`Hasil tes belum terhapus. ${e.status === 409 ? tr('Tes ini masih berjalan. Hentikan dulu.') : explainLoad(e)}`);
        return;
      }
    }
    if (id !== epoch) return;
    if (shown === run.id) {
      shown = null;
      detail = null;
    }
    await loadRuns();
    $('tester-runs').focus({ preventScroll: true });
  }

  function drawCompare() {
    const box = $('compare');
    const pair = compared.map((id) => list().find((run) => run.id === id)).filter(Boolean);
    box.hidden = pair.length < 2;
    if (box.hidden) return;
    const table = el('table');
    const head = el('tr');
    head.append(...[tr('Angka'), ...pair.map(({ request, created_ms: at }) => `${request.program.name}, ${moment(at)}`)].map((text, i) => {
      const cell = el('th', text, i ? 'n' : '');
      cell.scope = 'col';
      return cell;
    }));
    const rows = [
      [tr('Simbol'), ({ request }) => `${request.symbol} ${request.tf}`],
      [tr('Periode'), ({ request }) => period(request)],
      [tr('Model harga'), ({ request }) => modelName(request.model)],
      ['Deposit', ({ request }) => `${money(request.deposit)} ${request.currency}`],
      [tr('Profit bersih'), ({ totals, request }) => `${signed(totals.profit)} ${request.currency}`],
      ...MAIN.map(([name, read]) => [name, ({ totals }) => read(totals)]),
    ].map(([name, read]) => [name, ...pair.map(read)]).filter(([, a, b]) => a !== null || b !== null);
    const body = el('tbody');
    body.append(...rows.map(([name, ...values]) => {
      const row = el('tr');
      const label = el('th', name);
      label.scope = 'row';
      row.append(label, ...values.map((value) => el('td', value ?? NONE, 'n')));
      return row;
    }));
    const top = el('thead');
    top.append(head);
    table.append(top, body);
    const title = el('div', '', 'head');
    title.append(el('h3', tr('Perbandingan dua tes')), textButton(tr('Tutup perbandingan'), '', () => {
      compared = [];
      drawRuns();
      $('tester-runs').focus({ preventScroll: true });
    }));
    box.replaceChildren(title, table);
  }

  // ---- From app.js ----

  /** Forgets everything of this login. */
  function reset() {
    epoch++;
    for (const timer of [runsTimer, pollTimer]) clearTimeout(timer);
    runs = running = finished = shown = detail = null;
    starting = stopping = false;
    compared = [];
    drawRunning();
    drawRuns();
    drawResult();
    showTab('setup');
  }

  showTab('setup');
  drawRuns();

  return { changed: wake, reset };
}
