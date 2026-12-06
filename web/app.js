// Ezhuthu UI: live Malayalam transcript, split screen, sessions, save to .docx / .txt.
(function () {
  'use strict';
  const VERSION = '2.0.0';
  const $ = (id) => document.getElementById(id);
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
  };
  const K = { key: 'ez_key', manglish: 'ez_manglish', times: 'ez_times', fs: 'ez_fs', vocab: 'ez_vocab', mode: 'ez_mode', sessions: 'ez_sessions', current: 'ez_current' };

  const historyEl = $('history'), liveEl = $('live'), statusEl = $('status'), jumpBtn = $('jump');
  const startBtn = $('startBtn');

  // ---------- settings ----------
  const settings = {
    key: LS.get(K.key, ''),
    manglish: LS.get(K.manglish, '0') === '1',
    mode: LS.get(K.mode, 'auto'), // auto | online | offline
    times: LS.get(K.times, '1') === '1',
    fs: Number(LS.get(K.fs, '30')) || 30,
    vocab: LS.get(K.vocab, ''),
  };
  function applySettings() {
    document.documentElement.style.setProperty('--fs', settings.fs + 'px');
    document.documentElement.style.setProperty('--hs', Math.max(15, Math.round(settings.fs * 0.55)) + 'px');
    renderHistory();
  }

  // ---------- session state ----------
  function newSession() { return { id: Date.now(), started: Date.now(), ended: null, lines: [] }; }
  let session = (() => { try { const s = JSON.parse(LS.get(K.current, 'null')); if (s && Array.isArray(s.lines)) return s; } catch (e) {} return newSession(); })();
  let saveTimer = null;
  function persistCurrent() { clearTimeout(saveTimer); saveTimer = setTimeout(() => LS.set(K.current, JSON.stringify(session)), 300); }
  function loadSessions() { try { const a = JSON.parse(LS.get(K.sessions, '[]')); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function storeSessions(a) { LS.set(K.sessions, JSON.stringify(a.slice(0, 5))); }

  // ---------- segmenter ----------
  let pending = '', interim = '', utterStart = 0, commitTimer = null;
  const recent = []; // last committed sentences for the live area
  const SENT_END = /[.?!।॥]["')\]]?$/;

  function join(a, b) {
    if (!a) return b.replace(/^\s+/, '');
    if (!b) return a;
    if (/\s$/.test(a) || /^\s/.test(b) || /^[.,?!:;)\]।]/.test(b)) return a + b;
    return a + ' ' + b;
  }
  const norm = (s) => s.replace(/\s+/g, ' ').trim();

  function splitSentences(text) {
    const parts = norm(text).split(/(?<=[.?!।॥])\s+(?=\S)/);
    return parts.map((p) => p.trim()).filter(Boolean);
  }

  function fmtTime(ms) {
    const d = new Date(ms);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }

  function onInterim(t) {
    if (!t) return;
    if (!utterStart) utterStart = Date.now();
    interim = t;
    renderLive();
  }

  function onFinal(t) {
    if (!t || !t.trim()) return;
    if (!utterStart) utterStart = Date.now();
    pending = join(pending, t);
    interim = '';
    clearTimeout(commitTimer);
    commitTimer = setTimeout(commit, SENT_END.test(pending.trim()) ? 500 : 1600);
    renderLive();
  }

  function commit() {
    clearTimeout(commitTimer);
    const text = pending.trim();
    if (!text) { utterStart = 0; return; }
    const time = utterStart || Date.now();
    for (const s of splitSentences(text)) {
      const line = { t: time, text: s };
      session.lines.push(line);
      recent.push(s);
      appendHistoryLine(line);
    }
    while (recent.length > 3) recent.shift();
    pending = '';
    utterStart = interim ? Date.now() : 0;
    persistCurrent();
    renderLive();
  }

  // ---------- rendering ----------
  let followLive = true;
  historyEl.addEventListener('scroll', () => {
    const atBottom = historyEl.scrollHeight - historyEl.scrollTop - historyEl.clientHeight < 40;
    followLive = atBottom;
    jumpBtn.style.display = atBottom ? 'none' : 'block';
  });
  jumpBtn.onclick = () => { followLive = true; historyEl.scrollTop = historyEl.scrollHeight; jumpBtn.style.display = 'none'; };

  function lineEl(l) {
    const p = document.createElement('p');
    p.className = 'line';
    if (settings.times) { const t = document.createElement('span'); t.className = 't'; t.textContent = fmtTime(l.t); p.appendChild(t); }
    if (l.rec) { const r = document.createElement('span'); r.className = 'rec'; r.textContent = '↺ '; r.title = 'Recovered'; p.appendChild(r); }
    p.appendChild(document.createTextNode(l.text));
    return p;
  }
  function renderHistory() {
    historyEl.innerHTML = '';
    if (!session.lines.length) {
      historyEl.innerHTML = '<div class="empty">Tap START and speak Malayalam. The full transcript builds up here with times.</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    session.lines.forEach((l) => frag.appendChild(lineEl(l)));
    historyEl.appendChild(frag);
    historyEl.scrollTop = historyEl.scrollHeight;
  }
  function appendHistoryLine(l) {
    const empty = historyEl.querySelector('.empty');
    if (empty) empty.remove();
    historyEl.appendChild(lineEl(l));
    if (followLive) historyEl.scrollTop = historyEl.scrollHeight;
  }
  function currentText() {
    if (!interim) return pending;
    if (pending && norm(interim).startsWith(norm(pending))) return interim; // interim already includes it
    return join(pending, interim);
  }
  function renderLive() {
    liveEl.innerHTML = '';
    const cur = currentText().trim();
    const keep = cur ? recent.slice(-2) : recent.slice(-3);
    for (const s of keep) { const d = document.createElement('div'); d.className = 'done'; d.textContent = s; liveEl.appendChild(d); }
    if (cur) { const d = document.createElement('div'); d.className = 'interim'; d.textContent = cur; liveEl.appendChild(d); }
  }

  let toastTimer = null;
  function toast(msg, ms = 2600) {
    const t = $('toast'); t.textContent = msg; t.style.display = 'block';
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.style.display = 'none'), ms);
  }
  function setStatus(kind, msg) {
    statusEl.textContent = msg;
    statusEl.className = kind === 'error' ? 'err' : kind === 'live' ? 'live' : '';
  }

  // ---------- start / pause ----------
  let mic = null, lt = null, listening = false, watchdog = null, restarting = false;
  let off = null, offActive = false, googleDownSince = 0, googleUpSince = 0;
  const offCovered = []; // time ranges the offline engine transcribed while Google was down
  if (settings.mode !== 'online') EzOffline.load(); // warm up so it is instant when needed

  function startOffline(reason) {
    if (offActive || !EzOffline.available()) return false;
    offActive = true;
    off = new EzOffline.OfflineTranscriber({ onInterim, onFinal, onTurnEnd: commit, onStatus: (k, m) => setStatus(k, reason ? m + ' – ' + reason : m) });
    off.start();
    offCovered.push({ t0: Date.now(), t1: Infinity });
    if (lt) lt.noBuffer = true;
    return true;
  }
  function stopOffline() {
    if (!offActive) return;
    offActive = false;
    if (off) { off.stop(); off = null; }
    const c = offCovered[offCovered.length - 1]; if (c && c.t1 === Infinity) c.t1 = Date.now();
    if (lt) lt.noBuffer = false;
  }
  const audio = new Ezhuthu.TempAudio();
  audio.clear(); // nothing is kept between app launches

  // ---------- recovery of missed stretches ----------
  const gapQueue = [];
  let recovering = false;
  async function onGap(t0, t1, why) {
    t0 = Math.max(t0 - 1000, t1 - 90000); // a little lead-in; at most 90 s per piece
    t1 = t1 + 500;
    await new Promise((r) => setTimeout(r, 1200)); // let the end of the piece arrive
    for (const c of offCovered) {               // trim parts the offline engine already wrote
      if (c.t0 <= t0 && c.t1 >= t1) return;
      if (c.t0 <= t0 && c.t1 > t0) t0 = c.t1;
      if (c.t0 < t1 && c.t1 >= t1) t1 = c.t0;
    }
    if (t1 - t0 < 800) return;
    if (!(await audio.hasSpeech(t0, t1))) return;
    const last = gapQueue[gapQueue.length - 1];
    if (last && t0 <= last.t1) { last.t1 = Math.max(last.t1, t1); return; }
    gapQueue.push({ t0, t1, why, tries: 0, sid: session.id, wav: null, at: Date.now() });
    setTimeout(runRecovery, 2000);
  }
  async function runRecovery() {
    if (recovering || !gapQueue.length) return;
    recovering = true;
    const g = gapQueue[0];
    if (!g.wav) g.wav = await audio.wav(g.t0, g.t1);
    if (g.wav && !g.offlineTried && settings.mode !== 'online' && EzOffline.available()) {
      g.offlineTried = true;
      try {
        const text = (await EzOffline.transcribeWav(g.wav)).trim();
        gapQueue.shift();
        if (text && g.sid === session.id) insertRecovered(g.t0 + 1000, text);
        recovering = false;
        if (gapQueue.length) setTimeout(runRecovery, 300);
        maybeDelete();
        return;
      } catch (e) { /* fall through to Google */ }
    }
    if (settings.mode === 'offline' || !settings.key) { gapQueue.shift(); recovering = false; maybeDelete(); return; }
    try {
      const vocab = settings.vocab.split(/\n|,/).map((s) => s.trim()).filter(Boolean);
      const text = g.wav ? await Ezhuthu.recoverText(settings.key.trim(), g.wav, {
        languageCodes: settings.manglish ? ['ml-IN', 'en-IN'] : ['ml-IN'], vocab, mixEnglish: settings.manglish }) : '';
      gapQueue.shift();
      if (text && g.sid === session.id) insertRecovered(g.t0 + 1000, text);
    } catch (e) {
      // e.g. Google's free limit: keep trying for up to an hour, using the saved audio
      g.tries++;
      if (Date.now() - g.at > 60 * 60 * 1000) gapQueue.shift();
      else { recovering = false; setTimeout(runRecovery, Math.min(30000, 6000 * g.tries)); maybeDelete(); return; }
    }
    recovering = false;
    if (gapQueue.length) setTimeout(runRecovery, 800);
    maybeDelete();
  }

  // Delete the temporary audio once the transcript is complete: paused and nothing left to recover.
  let deleteTimer = null;
  function maybeDelete() {
    clearTimeout(deleteTimer);
    deleteTimer = setTimeout(() => {
      if (!listening && !gapQueue.length && !recovering) audio.clear();
    }, 5000);
  }
  function insertRecovered(t, text) {
    const parts = splitSentences(text);
    if (!parts.length) return;
    let i = session.lines.length;
    while (i > 0 && session.lines[i - 1].t > t) i--;
    const add = parts.map((p) => ({ t, text: p, rec: true }));
    session.lines.splice(i, 0, ...add);
    persistCurrent();
    renderHistory();
    toast('↺ Recovered ' + add.length + ' missed line' + (add.length > 1 ? 's' : ''));
  }

  const levelEl = document.getElementById('level');

  function makeMic() {
    let n = 0;
    const m = new Ezhuthu.Mic((b64, pcm, level, t) => {
      audio.push(pcm, level, t);
      if (lt) lt.sendAudio(b64);
      if (off && offActive) off.push(pcm, level, t);
      if (levelEl && (n++ & 1) === 0) levelEl.style.width = Math.min(100, Math.round(m.level * 600)) + '%';
    });
    m.onTrouble = () => { if (listening) restartMic('mic interrupted'); };
    return m;
  }

  async function restartMic(why) {
    if (restarting || !listening) return;
    restarting = true;
    setStatus('connecting', 'Mic restarting…');
    try { if (mic) mic.stop(); } catch (e) {}
    mic = makeMic();
    try {
      await mic.start();
      if (lt && lt.connected) setStatus('live', 'Listening');
    } catch (e) {
      setStatus('error', 'Microphone busy (another app?) – retrying');
    }
    restarting = false;
  }

  // Every 2 s: keep the mic alive, and refresh Google if it goes quiet while people are talking.
  function tick() {
    if (!listening) return;
    if (mic && levelEl) levelEl.style.width = Math.min(100, Math.round(mic.level * 600)) + '%';
    if (mic && !restarting && !mic.healthy()) { restartMic('mic silent'); return; }
    if (settings.mode === 'auto' && EzOffline.available()) {
      const now = Date.now();
      const up = lt && lt.connected;
      if (up) { googleDownSince = 0; if (!googleUpSince) googleUpSince = now; }
      else { googleUpSince = 0; if (!googleDownSince) googleDownSince = now; }
      if (!offActive && (!lt || now - googleDownSince > 5000) && !up) startOffline('no internet / Google limit');
      if (offActive && up && now - googleUpSince > 3000) { stopOffline(); setStatus('live', 'Listening'); }
    }
    if (lt && mic && lt.connected) {
      const now = Date.now();
      const talkingRecently = now - mic.lastSpeechAt < 4000;
      if (talkingRecently && now - lt.lastTextAt > 15000) {
        setStatus('connecting', 'Refreshing connection…');
        lt.refresh();
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && listening) setTimeout(tick, 300);
  });

  async function start() {
    const canOffline = EzOffline.available();
    if (settings.mode === 'offline' && !canOffline) { toast('The offline engine is not in this build'); return; }
    if (settings.mode !== 'offline' && !settings.key && !canOffline) { toast('Paste your Google key in ☰ Settings first'); openSheet('menuSheet'); return; }
    listening = true;
    googleDownSince = googleUpSince = 0;
    startBtn.textContent = 'PAUSE';
    if (!session.lines.length) session.started = Date.now();
    const vocab = settings.vocab.split(/\n|,/).map((s) => s.trim()).filter(Boolean);
    const useGoogle = settings.mode !== 'offline' && !!settings.key;
    if (!useGoogle) startOffline(settings.mode === 'offline' ? '' : 'no Google key');
    if (useGoogle) lt = new Ezhuthu.LiveTranscriber({
      key: settings.key.trim(),
      languageCodes: settings.manglish ? ['ml-IN', 'en-IN'] : ['ml-IN'],
      vocab,
      onInterim, onFinal, onTurnEnd: commit, onGap,
      onLost: () => { interim = ''; commit(); renderLive(); },
      onStatus: (k, m) => { if (offActive && k !== 'live') return; setStatus(k, m); },
      onFatal: () => {
        if (!listening) return;
        if (settings.mode === 'auto' && EzOffline.available()) { const l = lt; lt = null; l.stop(); startOffline('Google unavailable'); }
        else pause(true);
      },
    });
    if (lt) lt.start();
    mic = makeMic();
    clearInterval(watchdog);
    watchdog = setInterval(tick, 2000);
    try {
      await mic.start();
    } catch (e) {
      setStatus('error', 'Microphone blocked');
      toast('Allow the microphone for Ezhuthu, then tap START again.', 4000);
      pause(true);
    }
  }

  function pause(keepStatus) {
    listening = false;
    clearInterval(watchdog);
    if (levelEl) levelEl.style.width = '0%';
    startBtn.textContent = 'START';
    if (mic) { mic.stop(); mic = null; }
    if (lt) { const l = lt; lt = null; l.stop(); }
    stopOffline();
    setTimeout(commit, 2600); // let the last words arrive
    maybeDelete();
    if (!keepStatus) setStatus('', 'Paused');
  }

  startBtn.onclick = () => (listening ? pause() : start());

  // ---------- clear / sessions ----------
  function archiveCurrent() {
    commit();
    if (!session.lines.length) return false;
    session.ended = Date.now();
    const all = loadSessions();
    all.unshift(session);
    storeSessions(all);
    return true;
  }

  $('clearBtn').onclick = () => {
    const saved = archiveCurrent();
    session = newSession();
    recent.length = 0; pending = ''; interim = ''; utterStart = 0;
    audio.clear(); gapQueue.length = 0;
    LS.set(K.current, JSON.stringify(session));
    renderHistory(); renderLive();
    toast(saved ? 'Cleared. The old transcript is kept in ☰ Last 5 sessions.' : 'Cleared');
  };

  function sessionLabel(s) {
    const d = new Date(s.started);
    return d.toLocaleDateString([], { day: '2-digit', month: 'short', year: 'numeric' }) + ' ' + fmtTime(s.started).slice(0, 5) +
      ' · ' + s.lines.length + ' lines';
  }

  function renderSessions() {
    const box = $('sessions'); box.innerHTML = '';
    const all = loadSessions();
    if (!all.length) { box.innerHTML = '<div class="hint">No saved sessions yet. CLEAR keeps the transcript here.</div>'; return; }
    all.forEach((s, i) => {
      const d = document.createElement('div'); d.className = 'sess';
      d.innerHTML = '<div class="meta"></div><div class="prev"></div><div class="btns"><button data-a="docx">.docx</button><button data-a="txt">.txt</button><button data-a="open">Open</button><button data-a="del">Delete</button></div>';
      d.querySelector('.meta').textContent = sessionLabel(s);
      d.querySelector('.prev').textContent = s.lines.slice(0, 3).map((l) => l.text).join(' ');
      d.querySelectorAll('button').forEach((b) => (b.onclick = () => {
        const a = b.dataset.a;
        if (a === 'docx' || a === 'txt') saveSession(s, a, defaultName(s));
        else if (a === 'del') { const x = loadSessions(); x.splice(i, 1); storeSessions(x); renderSessions(); }
        else if (a === 'open') {
          if (listening) pause();
          archiveCurrent();
          const x = loadSessions().filter((y) => y.id !== s.id);
          storeSessions(x);
          session = s; recent.length = 0; persistCurrent(); renderHistory(); renderLive(); closeSheets();
          toast('Session opened. START continues adding to it.');
        }
      }));
      box.appendChild(d);
    });
  }

  // ---------- saving ----------
  function pad(n) { return String(n).padStart(2, '0'); }
  function defaultName(s) {
    const d = new Date(s.started || Date.now());
    return `Ezhuthu_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  }
  function cleanName(n) { return (n || 'Ezhuthu').replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'Ezhuthu'; }

  function subtitleFor(s) {
    const d = new Date(s.started);
    return 'Malayalam transcript · ' + d.toLocaleDateString([], { weekday: 'short', day: '2-digit', month: 'long', year: 'numeric' }) +
      ' · started ' + fmtTime(s.started) + ' · ' + s.lines.length + ' lines';
  }

  function buildTxt(s) {
    let out = 'Ezhuthu transcript\n' + subtitleFor(s) + '\n\n';
    for (const l of s.lines) out += (settings.times ? '[' + fmtTime(l.t) + '] ' : '') + l.text + '\n';
    return out;
  }

  function bytesToB64(bytes) {
    let s = ''; const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(s);
  }

  function deliver(name, mime, bytes) {
    if (window.AndroidBridge && window.AndroidBridge.saveFile) {
      const r = window.AndroidBridge.saveFile(name, mime, bytesToB64(bytes));
      toast(r || ('Saved ' + name), 4000);
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], { type: mime }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('Saved ' + name);
  }

  function saveSession(s, fmt, baseName) {
    if (!s.lines.length) { toast('Nothing to save yet'); return; }
    const base = cleanName(baseName);
    if (fmt === 'txt') {
      deliver(base + '.txt', 'text/plain', new TextEncoder().encode('﻿' + buildTxt(s)));
    } else {
      const bytes = Docx.buildDocx({
        title: 'Ezhuthu transcript', subtitle: subtitleFor(s), showTimes: settings.times,
        lines: s.lines.map((l) => ({ time: fmtTime(l.t), text: l.text })),
      });
      deliver(base + '.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes);
    }
  }

  $('saveBtn').onclick = () => {
    commit();
    $('fileName').value = defaultName(session);
    $('saveInfo').textContent = session.lines.length ? session.lines.length + ' lines in this transcript.' : 'Nothing transcribed yet.';
    openSheet('saveSheet');
  };
  $('saveDocx').onclick = () => saveSession(session, 'docx', $('fileName').value);
  $('saveTxt').onclick = () => saveSession(session, 'txt', $('fileName').value);
  $('shareTxt').onclick = () => {
    if (!session.lines.length) { toast('Nothing to share yet'); return; }
    const text = buildTxt(session);
    if (window.AndroidBridge && window.AndroidBridge.shareText) window.AndroidBridge.shareText(text, cleanName($('fileName').value));
    else if (navigator.share) navigator.share({ title: 'Ezhuthu transcript', text }).catch(() => {});
    else { navigator.clipboard && navigator.clipboard.writeText(text); toast('Copied to clipboard'); }
  };

  // ---------- sheets ----------
  function openSheet(id) { $(id).classList.add('open'); if (id === 'menuSheet') { renderSessions(); fillSettings(); } }
  function closeSheets() { document.querySelectorAll('.sheet').forEach((s) => s.classList.remove('open')); }
  document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeSheets));
  $('menuBtn').onclick = () => openSheet('menuSheet');
  window.ezBack = () => { const open = document.querySelector('.sheet.open'); if (open) { closeSheets(); return true; } return false; };

  function fillSettings() {
    $('apiKey').value = settings.key;
    $('manglish').checked = settings.manglish;
    $('mode').value = settings.mode;
    $('offState').textContent = !EzOffline.available() ? 'Offline engine: not available in this build.'
      : 'Offline engine: ' + ({ none: 'not loaded yet', loading: 'loading…', ready: 'ready', failed: 'failed to load' })[EzOffline.state] + '.';
    $('times').checked = settings.times;
    $('fs').value = settings.fs; $('fsVal').textContent = settings.fs + 'px';
    $('vocab').value = settings.vocab;
    $('ver').textContent = 'Ezhuthu ' + VERSION + ' · engine ' + Ezhuthu.MODELS[0];
  }
  $('fs').oninput = () => { $('fsVal').textContent = $('fs').value + 'px'; document.documentElement.style.setProperty('--fs', $('fs').value + 'px'); };
  $('saveSettings').onclick = () => {
    settings.key = $('apiKey').value.trim();
    settings.manglish = $('manglish').checked;
    settings.mode = $('mode').value; LS.set(K.mode, settings.mode);
    if (settings.mode !== 'online') EzOffline.load();
    settings.times = $('times').checked;
    settings.fs = Number($('fs').value) || 30;
    settings.vocab = $('vocab').value;
    LS.set(K.key, settings.key); LS.set(K.manglish, settings.manglish ? '1' : '0'); LS.set(K.times, settings.times ? '1' : '0');
    LS.set(K.fs, String(settings.fs)); LS.set(K.vocab, settings.vocab);
    applySettings(); closeSheets();
    toast(listening ? 'Saved. Pause and START again to use new settings.' : 'Settings saved');
  };

  // ---------- boot ----------
  applySettings();
  renderLive();
  if (!settings.key) setStatus('', 'Add key in ☰');

  // test hooks
  window.__ez = { get off() { return off; }, get offActive() { return offActive; }, offCovered, audio, gapQueue, get mic() { return mic; }, get lt() { return lt; }, tick, onInterim, onFinal, commit, get session() { return session; }, buildTxt, saveSession, settings };
})();
