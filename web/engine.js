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
        this.onChunk(b64FromBytes(new Uint8Array(pcm.buffer)));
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
    }

    /** Start a fresh connection without a gap (used when Google stops sending text). */
    refresh() {
      if (this.running && !this.pending) { this.lastTextAt = Date.now(); this._open('rotate'); }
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
      } else if (this.running) {
        this.buffer.push(b64);
        if (this.buffer.length > MAX_BUFFER_CHUNKS) this.buffer.shift();
      }
    }

    _flush(s) {
      const b = this.buffer; this.buffer = [];
      for (const c of b) s.ws.send(JSON.stringify({ realtimeInput: { audio: { data: c, mimeType: 'audio/pcm;rate=16000' } } }));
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
})(typeof window !== 'undefined' ? window : globalThis);
