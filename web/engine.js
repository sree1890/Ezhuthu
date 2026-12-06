// Ezhuthu engine: microphone capture (16 kHz PCM) + Google live transcription over WebSocket.
(function (global) {
  'use strict';

  const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  const WS_FALLBACK = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent';
  const MODELS = ['gemini-3.5-transcribe-live', 'gemini-3.5-transcribe-live-preview'];
  const ROTATE_MS = 9 * 60 * 1000;      // Google ends a live session at 10 min; switch over before that
  const SETUP_TIMEOUT_MS = 12000;
  const MAX_BUFFER_CHUNKS = 150;         // ~15 s of audio kept while reconnecting

  // ---------- helpers ----------
  function b64FromBytes(bytes) {
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(s);
  }

  function floatToPcm16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const v = Math.max(-1, Math.min(1, f32[i]));
      out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    return out;
  }

  // Linear resampler for devices that refuse a 16 kHz AudioContext.
  function makeResampler(fromRate, toRate) {
    if (fromRate === toRate) return (x) => x;
    const ratio = fromRate / toRate;
    let carry = new Float32Array(0);
    let pos = 0;
    return (input) => {
      const buf = new Float32Array(carry.length + input.length);
      buf.set(carry); buf.set(input, carry.length);
      const out = [];
      while (pos + 1 < buf.length) {
        const i = Math.floor(pos), f = pos - i;
        out.push(buf[i] * (1 - f) + buf[i + 1] * f);
        pos += ratio;
      }
      const keep = Math.floor(pos);
      carry = buf.slice(keep);
      pos -= keep;
      return Float32Array.from(out);
    };
  }

  // ---------- microphone ----------
  class Mic {
    constructor(onChunk) {
      this.onChunk = onChunk; // receives base64 PCM16 @16k, 100 ms
      this.ctx = null; this.stream = null; this.node = null; this.src = null;
      this.acc = new Float32Array(0);
      this.level = 0;
      this.lastChunkAt = 0;
      this.lastSpeechAt = 0;
      this.onTrouble = null; // called when the mic track ends or is taken by another app
    }

    /** True if the mic is producing audio right now. */
    healthy() {
      const t = this.stream && this.stream.getAudioTracks()[0];
      return !!(this.ctx && this.ctx.state === 'running' && t && t.readyState === 'live' && !t.muted &&
        Date.now() - this.lastChunkAt < 2500);
    }

    async start() {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const AC = global.AudioContext || global.webkitAudioContext;
      try { this.ctx = new AC({ sampleRate: 16000 }); } catch (e) { this.ctx = new AC(); }
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      this.ctx.onstatechange = () => {
        if (this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed') this.ctx.resume().catch(() => {});
      };
      const track = this.stream.getAudioTracks()[0];
      if (track) {
        track.onended = () => this.onTrouble && this.onTrouble('ended');
        track.onmute = () => this.onTrouble && this.onTrouble('muted');
      }
      this.lastChunkAt = Date.now();
      const resample = makeResampler(this.ctx.sampleRate, 16000);
      this.src = this.ctx.createMediaStreamSource(this.stream);

      const feed = (f32) => this._push(resample(f32));
      let usedWorklet = false;
      if (this.ctx.audioWorklet) {
        try {
          await this.ctx.audioWorklet.addModule('pcm-worklet.js');
          this.node = new AudioWorkletNode(this.ctx, 'pcm-tap');
          this.node.port.onmessage = (e) => feed(e.data);
          this.src.connect(this.node);
          usedWorklet = true;
        } catch (e) { /* fall back below */ }
      }
      if (!usedWorklet) {
        this.node = this.ctx.createScriptProcessor(4096, 1, 1);
        this.node.onaudioprocess = (e) => feed(new Float32Array(e.inputBuffer.getChannelData(0)));
        this.src.connect(this.node);
        this.node.connect(this.ctx.destination); // required for ScriptProcessor to run; outputs silence
      }
    }

    _push(f32) {
      const buf = new Float32Array(this.acc.length + f32.length);
      buf.set(this.acc); buf.set(f32, this.acc.length);
      const CH = 1600; // 100 ms at 16 kHz
      let off = 0;
      while (buf.length - off >= CH) {
        const piece = buf.subarray(off, off + CH);
        let sum = 0;
        for (let i = 0; i < piece.length; i++) sum += piece[i] * piece[i];
        this.level = Math.sqrt(sum / piece.length);
        this.lastChunkAt = Date.now();
        if (this.level > 0.015) this.lastSpeechAt = this.lastChunkAt;
        const pcm = floatToPcm16(piece);
        this.onChunk(b64FromBytes(new Uint8Array(pcm.buffer)), pcm, this.level, this.lastChunkAt);
        off += CH;
      }
      this.acc = buf.slice(off);
    }

    stop() {
      try { this.src && this.src.disconnect(); } catch (e) {}
      try { this.node && this.node.disconnect(); } catch (e) {}
      try { this.stream && this.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
      try { this.ctx && this.ctx.close(); } catch (e) {}
      this.ctx = this.stream = this.node = this.src = null;
      this.acc = new Float32Array(0);
    }
  }

  // ---------- live transcription connection manager ----------
  class LiveTranscriber {
    /**
     * opts: { key, languageCodes, vocab, onInterim(text), onFinal(text), onTurnEnd(), onStatus(kind, msg) }
     */
    constructor(opts) {
      this.o = opts;
      this.active = null;     // the socket audio goes to
      this.pending = null;    // a socket being set up (rotation / reconnect)
      this.running = false;
      this.buffer = [];
      this.modelIdx = Number(global.localStorage && localStorage.getItem('ez_model_idx')) || 0;
      if (!(this.modelIdx >= 0 && this.modelIdx < MODELS.length)) this.modelIdx = 0;
      this.urlIdx = 0;
      this.retries = 0;
      this.rotateTimer = null;
      this.setupFailures = 0;
      this.lastTextAt = 0;
      this.lastFinalAt = 0;
      this.dropStart = 0;
      this.dropEnd = 0;
      this.lostAt = 0;
    }

    /** Report a stretch of audio that may not have been transcribed. */
    _gap(t0, t1, why) {
      if (t1 - t0 < 400) return;
      this.o.onGap && this.o.onGap(t0, t1, why);
    }

    /** Start a fresh connection without a gap (used when Google stops sending text). */
    refresh() {
      if (this.running && !this.pending) {
        const now = Date.now();
        this._gap(Math.max(this.lastFinalAt, now - 60000), now, 'stalled');
        this.lastFinalAt = now;
        this.lastTextAt = now;
        this._open('rotate');
      }
    }

    get connected() { return !!(this.active && this.active.ready); }

    start() {
      this.running = true;
      this.retries = 0;
      this._open('start');
    }

    sendAudio(b64) {
      const s = this.active;
      if (s && s.ready && s.ws.readyState === 1) {
        if (this.buffer.length) this._flush(s);
        s.ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } } }));
      } else if (this.running && !this.noBuffer) {
        this.buffer.push({ b64, t: Date.now() });
        if (this.buffer.length > MAX_BUFFER_CHUNKS) {
          const d = this.buffer.shift();
          if (!this.dropStart) this.dropStart = d.t;
          this.dropEnd = d.t + 100;
        }
      }
    }

    _flush(s) {
      const b = this.buffer; this.buffer = [];
      for (const c of b) s.ws.send(JSON.stringify({ realtimeInput: { audio: { data: c.b64, mimeType: 'audio/pcm;rate=16000' } } }));
    }

    async stop() {
      this.running = false;
      clearTimeout(this.rotateTimer);
      const socks = [this.active, this.pending].filter(Boolean);
      this.active = this.pending = null;
      for (const s of socks) this._retire(s, 2500);
      this.buffer = [];
    }

    _retire(s, waitMs) {
      s.retired = true;
      try { if (s.ws.readyState === 1) s.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) {}
      setTimeout(() => { try { s.ws.close(1000, 'done'); } catch (e) {} }, waitMs);
    }

    _setupMessage() {
      const iat = { languageCodes: this.o.languageCodes || ['ml-IN'] };
      if (this.o.vocab && this.o.vocab.length) iat.customVocabulary = this.o.vocab.slice(0, 1000);
      return {
        setup: {
          model: 'models/' + MODELS[this.modelIdx],
          generationConfig: { responseModalities: ['TEXT'] },
          inputAudioTranscription: iat,
        },
      };
    }

    _open(reason) {
      if (!this.running) return;
      const url = (this.urlIdx === 0 ? WS_BASE : WS_FALLBACK) + '?key=' + encodeURIComponent(this.o.key);
      let ws;
      try { ws = new WebSocket(url); } catch (e) { this._status('error', 'Could not open connection'); return; }
      ws.binaryType = 'arraybuffer';
      const s = { ws, ready: false, retired: false, reason, opened: Date.now() };
      this.pending = s;
      if (!this.active) this._status('connecting', reason === 'start' ? 'Connecting…' : 'Reconnecting…');

      s.setupTimer = setTimeout(() => {
        if (!s.ready) { try { ws.close(4000, 'setup timeout'); } catch (e) {} }
      }, SETUP_TIMEOUT_MS);

      ws.onopen = () => ws.send(JSON.stringify(this._setupMessage()));

      ws.onmessage = async (ev) => {
        let txt = ev.data;
        if (txt instanceof ArrayBuffer) txt = new TextDecoder().decode(txt);
        else if (typeof Blob !== 'undefined' && txt instanceof Blob) txt = await txt.text();
        let msg;
        try { msg = JSON.parse(txt); } catch (e) { return; }
        this._onMessage(s, msg);
      };

      ws.onerror = () => {};
      ws.onclose = (ev) => this._onClose(s, ev);
    }

    _onMessage(s, msg) {
      if (msg.setupComplete !== undefined) {
        clearTimeout(s.setupTimer);
        s.ready = true;
        this.setupFailures = 0;
        this.retries = 0;
        this.lastTextAt = Date.now();
        try { localStorage.setItem('ez_model_idx', String(this.modelIdx)); } catch (e) {}
        const old = this.active;
        if (!old && this.lostAt) {
          // Words after the last finished line on the dead connection, plus any audio that overflowed the buffer.
          const start = Math.max(this.lastFinalAt || this.lostAt, this.lostAt - 30000);
          const end = this.dropStart ? Math.max(this.dropEnd, this.lostAt) : this.lostAt;
          this._gap(start, end, 'dropped');
          this.o.onLost && this.o.onLost();
          this.lostAt = this.dropStart = this.dropEnd = 0;
          this.lastFinalAt = Date.now();
        }
        this.active = s;
        if (this.pending === s) this.pending = null;
        if (old && old !== s) this._retire(old, 4000);
        this._flush(s);
        this._status('live', 'Listening');
        clearTimeout(this.rotateTimer);
        this.rotateTimer = setTimeout(() => this._open('rotate'), ROTATE_MS);
        return;
      }
      if (msg.goAway) { if (s === this.active && this.running && !this.pending) this._open('rotate'); return; }

      const sc = msg.serverContent;
      if (!sc) return;
      if (sc.interimInputTranscription && typeof sc.interimInputTranscription.text === 'string') {
        this.lastTextAt = Date.now();
        if (!s.retired || s === this.active) this.o.onInterim(sc.interimInputTranscription.text);
      }
      if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
        this.lastTextAt = Date.now();
        if (sc.inputTranscription.text.trim()) this.lastFinalAt = this.lastTextAt;
        this.o.onFinal(sc.inputTranscription.text);
      }
      if (sc.turnComplete || sc.generationComplete) this.o.onTurnEnd && this.o.onTurnEnd();
    }

    _onClose(s, ev) {
      clearTimeout(s.setupTimer);
      const wasActive = s === this.active;
      if (s === this.pending) this.pending = null;
      if (wasActive) this.active = null;
      if (s.retired || !this.running) return;
      if (wasActive && s.ready && !this.lostAt) this.lostAt = Date.now();

      const reason = (ev && ev.reason) || '';
      if (!s.ready) {
        // Failed before setup finished: bad key, unknown model, or wrong API version.
        if (/api key|API_KEY|permission|unauthori[sz]ed|invalid.*key/i.test(reason)) {
          this.running = false;
          this._status('error', 'Google rejected the key. Check it in ☰ Settings.');
          this.o.onFatal && this.o.onFatal();
          return;
        }
        this.setupFailures++;
        if (/model|not found|not supported|unsupported/i.test(reason) || this.setupFailures % 2 === 0) {
          this.modelIdx = (this.modelIdx + 1) % MODELS.length;
          if (this.modelIdx === 0) this.urlIdx = (this.urlIdx + 1) % 2;
        }
        if (this.setupFailures >= MODELS.length * 4) {
          this.running = false;
          this._status('error', 'Could not reach Google' + (reason ? ': ' + reason : '') + '.');
          this.o.onFatal && this.o.onFatal();
          return;
        }
      }
      if (/quota|exhausted|rate/i.test(reason)) this._status('error', 'Google free limit reached; retrying…');
      // Reconnect if nothing else is already taking over.
      if (this.active && !this.pending && !s.ready) {
        setTimeout(() => { if (this.running && !this.pending) this._open('rotate'); }, 3000);
      }
      if (!this.active && !this.pending) {
        const delay = Math.min(10000, 600 * Math.pow(2, this.retries++));
        if (!/quota|exhausted|rate/i.test(reason)) this._status('connecting', 'Reconnecting…');
        setTimeout(() => { if (this.running && !this.active && !this.pending) this._open('reconnect'); }, delay);
      }
    }

    _status(kind, msg) { this.o.onStatus && this.o.onStatus(kind, msg); }
  }

  global.Ezhuthu = { Mic, LiveTranscriber, MODELS, makeResampler, floatToPcm16 };

  // ---------- recent audio store (last 10 minutes, in memory only) ----------
  class AudioStore {
    constructor(keepMs = 10 * 60 * 1000) { this.keepMs = keepMs; this.chunks = []; }
    push(pcm, level, t) {
      this.chunks.push({ pcm, level, t });
      const cut = t - this.keepMs;
      while (this.chunks.length && this.chunks[0].t < cut) this.chunks.shift();
    }
    clear() { this.chunks = []; }
    /** Chunks whose 100 ms window overlaps [t0, t1]. */
    slice(t0, t1) { return this.chunks.filter((c) => c.t >= t0 && c.t - 100 <= t1); }
    hasSpeech(t0, t1, minMs = 500) {
      return this.slice(t0, t1).filter((c) => c.level > 0.015).length * 100 >= minMs;
    }
    wav(t0, t1) {
      const parts = this.slice(t0, t1);
      const n = parts.reduce((a, c) => a + c.pcm.length, 0);
      if (!n) return null;
      const buf = new ArrayBuffer(44 + n * 2);
      const v = new DataView(buf);
      const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
      w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      w(36, 'data'); v.setUint32(40, n * 2, true);
      let off = 44;
      for (const c of parts) { new Int16Array(buf, off, c.pcm.length).set(c.pcm); off += c.pcm.length * 2; }
      return new Uint8Array(buf);
    }
  }

  // ---------- re-transcribes missed pieces with Google's file transcriber ----------
  const PROMPT_ML = 'Transcribe this Malayalam speech exactly. Write everything in Malayalam script only, ' +
    'including any English words spoken. Output only the transcript text, nothing else. If there is no speech, output nothing.';
  const PROMPT_MIX = 'Transcribe this Malayalam speech exactly in Malayalam script; write English words in English letters. ' +
    'Output only the transcript text, nothing else. If there is no speech, output nothing.';

  function pickText(j) {
    if (!j) return '';
    if (typeof j.output_text === 'string') return j.output_text;
    if (typeof j.outputText === 'string') return j.outputText;
    let out = '';
    for (const st of j.steps || []) for (const c of st.content || []) if (typeof c.text === 'string') out += c.text;
    for (const o of j.outputs || []) if (typeof o.text === 'string') out += o.text;
    const parts = j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
    for (const p of parts || []) if (typeof p.text === 'string' && !p.thought) out += p.text;
    return out;
  }

  async function recoverText(key, wavBytes, opts) {
    const data = b64FromBytes(wavBytes);
    const H = { 'Content-Type': 'application/json', 'x-goog-api-key': key };
    const tc = { language_codes: opts.languageCodes };
    if (opts.vocab && opts.vocab.length) tc.custom_vocabulary = opts.vocab.slice(0, 1000);
    const tries = [
      () => fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST', headers: H, body: JSON.stringify({
          model: 'gemini-3.5-transcribe',
          input: [{ type: 'audio', data, mime_type: 'audio/wav' }],
          generation_config: { transcription_config: tc },
        }) }),
      () => fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent', {
        method: 'POST', headers: H, body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: opts.mixEnglish ? PROMPT_MIX : PROMPT_ML }, { inlineData: { mimeType: 'audio/wav', data } }] }],
          generationConfig: { temperature: 0 },
        }) }),
    ];
    let lastErr = '';
    for (const t of tries) {
      try {
        const r = await t();
        if (!r.ok) { lastErr = r.status + ''; continue; }
        const text = pickText(await r.json()).trim();
        return text;
      } catch (e) { lastErr = String(e); }
    }
    throw new Error(lastErr || 'failed');
  }

  global.Ezhuthu.AudioStore = AudioStore;
  global.Ezhuthu.recoverText = recoverText;
  global.Ezhuthu.pickText = pickText;

  // ---------- temporary audio: last 2 min in memory, the rest on the phone (IndexedDB) ----------
  // Kept only while transcription is in progress; the app deletes it when the transcript is complete.
  class TempAudio {
    constructor(opts = {}) {
      this.mem = new AudioStore(opts.memMs || 2 * 60 * 1000);
      this.keepMs = opts.keepMs || 2 * 60 * 60 * 1000; // up to 2 hours
      this.batch = []; this.db = null; this.firstT = 0;
      this.ready = this._open();
    }
    _open() {
      return new Promise((res) => {
        try {
          const rq = indexedDB.open('ez_temp_audio', 1);
          rq.onupgradeneeded = () => { const os = rq.result.createObjectStore('b', { keyPath: 't0' }); };
          rq.onsuccess = () => { this.db = rq.result; res(); };
          rq.onerror = () => res();
        } catch (e) { res(); }
      });
    }
    push(pcm, level, t) {
      this.mem.push(pcm, level, t);
      if (!this.firstT) this.firstT = t;
      this.batch.push({ pcm, level, t });
      if (this.batch.length >= 50) this._flush(); // 5 s per record
    }
    _flush() {
      if (!this.batch.length || !this.db) { this.batch = this.db ? [] : this.batch.slice(-50); return; }
      const b = this.batch; this.batch = [];
      const n = b.reduce((a, c) => a + c.pcm.length, 0);
      const pcm = new Int16Array(n); let o = 0;
      for (const c of b) { pcm.set(c.pcm, o); o += c.pcm.length; }
      const rec = { t0: b[0].t, t1: b[b.length - 1].t, ts: b.map((c) => c.t), levels: b.map((c) => c.level), pcm: pcm.buffer };
      try {
        const tx = this.db.transaction('b', 'readwrite');
        tx.objectStore('b').put(rec);
        tx.objectStore('b').delete(IDBKeyRange.upperBound(rec.t1 - this.keepMs));
      } catch (e) {}
    }
    async _chunksFromDisk(t0, t1) {
      await this.ready;
      if (!this.db) return [];
      this._flush();
      return new Promise((res) => {
        const out = [];
        try {
          const tx = this.db.transaction('b', 'readonly');
          const rq = tx.objectStore('b').openCursor(IDBKeyRange.bound(t0 - 6000, t1));
          rq.onsuccess = () => {
            const c = rq.result;
            if (!c) { res(out); return; }
            const r = c.value, all = new Int16Array(r.pcm);
            const per = all.length / r.ts.length;
            r.ts.forEach((t, i) => { if (t >= t0 && t - 100 <= t1) out.push({ t, level: r.levels[i], pcm: all.slice(i * per, (i + 1) * per) }); });
            c.continue();
          };
          rq.onerror = () => res(out);
        } catch (e) { res(out); }
      });
    }
    async _chunks(t0, t1) {
      const m = this.mem.chunks;
      if (m.length && m[0].t <= t0) return this.mem.slice(t0, t1);
      const disk = await this._chunksFromDisk(t0, t1);
      const seen = new Set(disk.map((c) => c.t));
      for (const c of this.mem.slice(t0, t1)) if (!seen.has(c.t)) disk.push(c);
      return disk.sort((a, b) => a.t - b.t);
    }
    async hasSpeech(t0, t1, minMs = 500) {
      return (await this._chunks(t0, t1)).filter((c) => c.level > 0.015).length * 100 >= minMs;
    }
    async wav(t0, t1) {
      const tmp = new AudioStore(Infinity);
      tmp.chunks = await this._chunks(t0, t1);
      return tmp.wav(t0, t1);
    }
    /** Delete everything (memory and phone storage). */
    async clear() {
      this.mem.clear(); this.batch = []; this.firstT = 0;
      await this.ready;
      if (!this.db) return;
      await new Promise((res) => {
        try { const tx = this.db.transaction('b', 'readwrite'); tx.objectStore('b').clear(); tx.oncomplete = res; tx.onerror = res; }
        catch (e) { res(); }
      });
    }
    async count() {
      await this.ready; if (!this.db) return 0;
      return new Promise((res) => { try { const rq = this.db.transaction('b').objectStore('b').count(); rq.onsuccess = () => res(rq.result); rq.onerror = () => res(0); } catch (e) { res(0); } });
    }
  }
  global.Ezhuthu.TempAudio = TempAudio;
})(typeof window !== 'undefined' ? window : globalThis);
