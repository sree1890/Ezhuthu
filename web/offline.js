// Offline Malayalam engine (IndicConformer via sherpa-onnx, runs on the phone).
// The page talks to the native side through window.OfflineAsr; results come back through window.ezOffline.
(function (global) {
  'use strict';

  const pending = new Map();
  let nextId = 1;
  let readyState = 'none'; // none | loading | ready | failed
  let readyWaiters = [];
  let failMsg = '';

  global.ezOffline = {
    onReady(ok, msg) {
      readyState = ok ? 'ready' : 'failed';
      failMsg = msg || '';
      const w = readyWaiters; readyWaiters = [];
      w.forEach((f) => f(ok));
    },
    onResult(id, text, err) {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (err) p.reject(new Error(err)); else p.resolve(text || '');
    },
  };

  function bridge() { return global.OfflineAsr || null; }
  function available() { return !!bridge(); }

  /** Loads the model once; resolves true when ready. */
  function load() {
    if (!available()) return Promise.resolve(false);
    if (readyState === 'ready') return Promise.resolve(true);
    if (readyState === 'failed') return Promise.resolve(false);
    const p = new Promise((res) => readyWaiters.push(res));
    if (readyState === 'none') { readyState = 'loading'; bridge().load(); }
    return p;
  }

  function b64FromBytes(bytes) {
    let s = ''; const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(s);
  }

  /** Transcribes 16 kHz mono PCM16 (Int16Array). */
  async function transcribe(pcm) {
    if (!(await load())) throw new Error('offline engine not available');
    const id = nextId++;
    const b64 = b64FromBytes(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      bridge().transcribe(id, b64);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout')); } }, 60000);
    });
  }

  /** WAV bytes (from TempAudio.wav) -> text. */
  function transcribeWav(wav) {
    const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.byteLength));
    return transcribe(pcm);
  }

  // ---------- live transcription by speech segments ----------
  // Cuts the microphone stream at pauses, decodes each piece on the phone,
  // and shows a preview of the piece being spoken every ~1.5 s.
  class OfflineTranscriber {
    constructor(o) {
      this.o = o; // { onInterim, onFinal, onTurnEnd, onStatus }
      this.running = false;
      this.pre = [];          // last chunks before speech (lead-in)
      this.seg = null;        // current speech segment: { chunks, t0, silence }
      this.noise = 0.006;     // running noise floor
      this.queue = [];
      this.busy = false;
      this.lastPreviewAt = 0;
      this.lastTextAt = 0;
      this.connected = false;
    }

    async start() {
      this.running = true;
      this.o.onStatus && this.o.onStatus('connecting', 'Loading offline engine…');
      const ok = await load();
      if (!this.running) return ok;
      this.connected = ok;
      if (ok) this.o.onStatus && this.o.onStatus('live', 'Listening (offline)');
      else this.o.onStatus && this.o.onStatus('error', 'Offline engine failed: ' + (failMsg || 'not available'));
      return ok;
    }

    /** Feed one 100 ms chunk. */
    push(pcm, level, t) {
      if (!this.running) return;
      const speechThr = Math.max(0.012, this.noise * 3);
      if (!this.seg) {
        if (level < speechThr) this.noise = this.noise * 0.95 + level * 0.05;
        this.pre.push({ pcm, level, t });
        if (this.pre.length > 5) this.pre.shift(); // 0.5 s lead-in
        const lastTwo = this.pre.slice(-2);
        if (lastTwo.length === 2 && lastTwo.every((c) => c.level >= speechThr)) {
          this.seg = { chunks: this.pre.slice(), t0: this.pre[0].t, silence: 0 };
          this.pre = [];
        }
        return;
      }
      const s = this.seg;
      s.chunks.push({ pcm, level, t });
      s.silence = level < speechThr ? s.silence + 1 : 0;
      const long = s.chunks.length >= 120;             // 12 s max per piece
      if (s.silence >= 7 || long) {                    // 0.7 s pause ends a piece
        this.seg = null;
        this._enqueue(s, true);
      } else if (t - this.lastPreviewAt > 1500 && !this.busy && s.chunks.length >= 8) {
        this.lastPreviewAt = t;
        this._enqueue(s, false);
      }
    }

    _enqueue(seg, final) {
      if (!final) { if (!this.queue.length) this._decode(seg, false); return; }
      this.queue.push(seg);
      this._next();
    }

    async _next() {
      if (this.busy || !this.queue.length) return;
      const seg = this.queue.shift();
      await this._decode(seg, true);
      this._next();
    }

    async _decode(seg, final) {
      if (this.busy) return;
      this.busy = true;
      try {
        const n = seg.chunks.reduce((a, c) => a + c.pcm.length, 0);
        const pcm = new Int16Array(n); let o = 0;
        for (const c of seg.chunks) { pcm.set(c.pcm, o); o += c.pcm.length; }
        const text = (await transcribe(pcm)).trim();
        if (text) this.lastTextAt = Date.now();
        if (final) {
          if (text) this.o.onFinal(text, seg.t0);
          this.o.onTurnEnd && this.o.onTurnEnd();
        } else if (text && this.running) {
          this.o.onInterim(text);
        }
      } catch (e) {
        this.o.onStatus && this.o.onStatus('error', 'Offline engine error');
      }
      this.busy = false;
      if (final === false) this._next();
    }

    /** Finish the piece being spoken, then stop. */
    stop() {
      if (this.seg) { const s = this.seg; this.seg = null; this._enqueue(s, true); }
      this.running = false;
      this.connected = false;
      this.pre = [];
    }
  }

  global.EzOffline = { available, load, transcribe, transcribeWav, OfflineTranscriber, get state() { return readyState; } };
})(typeof window !== 'undefined' ? window : globalThis);
