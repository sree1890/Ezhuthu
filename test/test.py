"""Headless Chrome test for Ezhuthu with a fake microphone and a simulated Google live service."""
import http.server, threading, functools, sys, os, zipfile, io, json, time
from playwright.sync_api import sync_playwright

WEB = os.path.join(os.path.dirname(__file__), '..', 'web')
PORT = 8765
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=WEB)
handler.log_message = lambda *a: None
srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()

MOCK = r"""
(() => {
  const SCRIPT = [
    // [afterChunks, type, text]
    [8,  'interim', 'നമസ്കാരം'],
    [12, 'interim', 'നമസ്കാരം എല്ലാവർക്കും'],
    [16, 'final',   'നമസ്കാരം എല്ലാവർക്കും.'],
    [22, 'interim', 'ഇന്നത്തെ'],
    [26, 'final',   'ഇന്നത്തെ മീറ്റിംഗ്'],
    [30, 'final',   ' പത്തു മണിക്ക് തുടങ്ങും. സൈറ്റ് പുരോഗതി നോക്കാം?'],
  ];
  window.__wsLog = { setups: [], audio: 0, sockets: 0, ends: 0 };
  class FakeWS {
    constructor(url) {
      this.url = url; this.readyState = 0; window.__wsLog.sockets++;
      this.chunks = 0; this.step = 0; window.__lastWS = this;
      this.badKey = /key=BAD/.test(url);
      setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 30);
    }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.setup) {
        window.__wsLog.setups.push(m.setup);
        if (this.badKey) { setTimeout(() => this._close(1007, 'API key not valid. Please pass a valid API key.'), 20); return; }
        setTimeout(() => this._msg({ setupComplete: {} }), 40);
        return;
      }
      if (m.realtimeInput && m.realtimeInput.audioStreamEnd) { window.__wsLog.ends++; return; }
      if (m.realtimeInput && m.realtimeInput.audio) {
        window.__wsLog.audio++;
        if (m.realtimeInput.audio.mimeType !== 'audio/pcm;rate=16000') window.__wsLog.badMime = true;
        if (atob(m.realtimeInput.audio.data).length !== 3200) window.__wsLog.badSize = atob(m.realtimeInput.audio.data).length;
        this.chunks++;
        const s = SCRIPT[this.step];
        if (window.__mockActive !== false && s && this.chunks >= s[0]) {
          this.step++;
          const sc = s[1] === 'interim' ? { interimInputTranscription: { text: s[2] } } : { inputTranscription: { text: s[2] } };
          this._msg({ serverContent: sc });
        }
      }
    }
    goAway() { this._msg({ goAway: { timeLeft: '5s' } }); }
    _msg(o) { const d = new TextEncoder().encode(JSON.stringify(o)).buffer; this.onmessage && this.onmessage({ data: d }); }
    _close(code, reason) { if (this.readyState === 3) return; this.readyState = 3; this.onclose && this.onclose({ code, reason }); }
    close(code, reason) { this._close(code || 1000, reason || ''); }
  }
  window.WebSocket = FakeWS;
  window.__recov = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    if (String(url).includes('generativelanguage')) {
      const body = JSON.parse(init.body);
      window.__recov.push({ url: String(url), body });
      if (window.__failAll > 0) { if (!String(url).includes('interactions')) window.__failAll--; return new Response('{}', { status: 429 }); }
      if (String(url).includes('interactions') && window.__interactionsFail) return new Response('{}', { status: 400 });
      const txt = 'വിട്ടുപോയ വാക്കുകൾ തിരികെ കിട്ടി.';
      const j = String(url).includes('interactions')
        ? { steps: [{ type: 'model_output', content: [{ type: 'text', text: txt }] }] }
        : { candidates: [{ content: { parts: [{ text: 'ജെമിനി വഴി കിട്ടി.' }] } }] };
      return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(url, init);
  };
})();
"""

results = []
def check(name, cond, extra=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + (('  -> ' + str(extra)) if extra and not cond else ''))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=[
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'])
    ctx = b.new_context(viewport={'width': 400, 'height': 820}, accept_downloads=True)
    ctx.grant_permissions(['microphone'])
    ctx.add_init_script(MOCK)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'http://127.0.0.1:{PORT}/index.html')

    page.evaluate('window.__ez.audio.mem.keepMs = 3000')  # force recovery to read from phone storage
    # 1. No key -> settings opens
    page.click('#startBtn')
    check('no key opens settings', page.is_visible('#menuSheet'))
    page.fill('#apiKey', 'AQ.testkey123')
    page.click('#saveSettings')

    # 2. Start listening
    page.click('#startBtn')
    page.wait_for_function('window.__wsLog.setups.length >= 1', timeout=5000)
    setup = page.evaluate('window.__wsLog.setups[0]')
    check('model is gemini-3.5-transcribe-live', setup['model'] == 'models/gemini-3.5-transcribe-live', setup)
    check('Malayalam-only by default', setup['inputAudioTranscription']['languageCodes'] == ['ml-IN'], setup)
    check('text-only response', setup['generationConfig']['responseModalities'] == ['TEXT'])
    page.wait_for_function("document.getElementById('status').textContent === 'Listening'", timeout=5000)
    check('status shows Listening', True)

    # interim shows in live area
    page.wait_for_function("document.querySelector('#live .interim') && document.querySelector('#live .interim').textContent.includes('എല്ലാവർക്കും')", timeout=8000)
    check('interim text shows live at bottom', True)
    check('audio chunks are 100ms 16k PCM', not page.evaluate('window.__wsLog.badSize || window.__wsLog.badMime'), page.evaluate('[window.__wsLog.badSize, window.__wsLog.badMime]'))

    # finals merged + split into sentences in history
    page.wait_for_function("document.querySelectorAll('#history .line').length >= 3", timeout=12000)
    lines = page.eval_on_selector_all('#history .line', 'els => els.map(e => e.textContent)')
    check('first sentence in history with time', lines[0].endswith('നമസ്കാരം എല്ലാവർക്കും.') and ':' in lines[0][:9], lines)
    check('fragments merged with a space', any('മീറ്റിംഗ് പത്തു മണിക്ക് തുടങ്ങും.' in l for l in lines), lines)
    check('question split as own line', lines[-1].endswith('സൈറ്റ് പുരോഗതി നോക്കാം?'), lines)
    check('no duplicated words', not any('എല്ലാവർക്കും എല്ലാവർക്കും' in l for l in lines), lines)
    live = page.eval_on_selector_all('#live div', 'els => els.map(e => e.textContent)')
    check('live area keeps up to 3 recent sentences', 1 <= len(live) <= 3, live)

    # 3. Session rotation (goAway) keeps audio flowing on a new socket
    socks_before = page.evaluate('window.__wsLog.sockets')
    page.evaluate('window.__mockActive = false; window.__lastWS.goAway()')
    page.wait_for_function(f'window.__wsLog.sockets > {socks_before}', timeout=5000)
    a0 = page.evaluate('window.__wsLog.audio')
    page.wait_for_timeout(1500)
    check('rotation opens new socket and audio continues', page.evaluate('window.__wsLog.audio') > a0 + 5)
    check('old socket told audio ended', page.evaluate('window.__wsLog.ends') >= 1)

    # 4. Unexpected drop -> reconnect
    socks_before = page.evaluate('window.__wsLog.sockets')
    page.evaluate("window.__lastWS._close(1011, 'internal error')")
    page.wait_for_function(f'window.__wsLog.sockets > {socks_before}', timeout=6000)
    page.wait_for_function("document.getElementById('status').textContent === 'Listening'", timeout=6000)
    check('reconnects after a dropped connection', True)

    # 4b. Mic track killed (another app took the mic) -> mic restarts by itself
    page.evaluate("window.__ez.mic.stream.getAudioTracks()[0].stop()")
    page.wait_for_timeout(5000)
    check('mic restarts after being cut off', page.evaluate('window.__ez.mic.healthy()'))
    a1 = page.evaluate('window.__wsLog.audio'); page.wait_for_timeout(1500)
    check('audio flows again after mic restart', page.evaluate('window.__wsLog.audio') > a1 + 5)

    # 4c. Google goes quiet while someone is talking -> fresh connection
    page.evaluate('window.__mockActive = false')
    s2 = page.evaluate('window.__wsLog.sockets')
    speaking = page.evaluate('window.__ez.mic.level')
    page.wait_for_function(f'window.__wsLog.sockets > {s2}', timeout=25000)
    check('refreshes connection when Google stops sending text', True, speaking)
    # 4d. the stalled stretch is re-transcribed and inserted, marked as recovered
    page.wait_for_function("window.__recov.length >= 1", timeout=15000)
    r0 = page.evaluate('window.__recov[0]')
    check('missed audio sent to file transcriber', 'interactions' in r0['url'] and r0['body']['model'] == 'gemini-3.5-transcribe'
          and r0['body']['input'][0]['mime_type'] == 'audio/wav', r0['url'])
    check('recovery asks for Malayalam only', r0['body']['generation_config']['transcription_config']['language_codes'] == ['ml-IN'])
    wavlen = page.evaluate("atob(window.__recov[0].body.input[0].data).length")
    check('recovery audio is a real WAV piece (>1 s), read back from phone storage', wavlen > 44 + 32000, wavlen)
    check('audio is kept on the phone while recording', page.evaluate('window.__ez.audio.count()') > 0)
    page.wait_for_function("document.querySelector('#history .rec')", timeout=8000)
    check('recovered line inserted with ↺ mark', 'വിട്ടുപോയ വാക്കുകൾ തിരികെ കിട്ടി.' in page.inner_text('#history'))
    hist = page.eval_on_selector_all('#history .line', 'els => els.map(e => e.textContent)')
    check('recovered line placed in time order', [l for l in hist if 'വിട്ടുപോയ' in l] and hist.index([l for l in hist if 'വിട്ടുപോയ' in l][0]) >= 3, hist)

    # 4e. if the file transcriber refuses, falls back to Gemini Flash
    page.evaluate('window.__interactionsFail = true; window.__recov = []')
    page.evaluate("window.__ez.lt.lastFinalAt = Date.now() - 6000; window.__ez.lt.refresh()")
    page.wait_for_function("window.__recov.some(r => r.url.includes('generateContent'))", timeout=15000)
    check('falls back to Gemini Flash for recovery', True)
    page.wait_for_function("document.getElementById('history').innerText.includes('ജെമിനി വഴി കിട്ടി.')", timeout=8000)
    check('fallback text inserted', True)
    page.evaluate('window.__interactionsFail = false')

    mx = page.evaluate("new Promise(r => { let m = 0; const i = setInterval(() => { m = Math.max(m, parseFloat(document.getElementById('level').style.width) || 0); }, 50); setTimeout(() => { clearInterval(i); r(m); }, 3000); })")
    check('level bar moves with sound', mx > 0, mx)

    # 4f. Google limit: recovery keeps retrying with the saved audio until it works
    page.evaluate("window.__failAll = 2; window.__recov = []")
    page.evaluate("window.__ez.lt.lastFinalAt = Date.now() - 6000; window.__ez.lt.refresh()")
    page.wait_for_function("window.__recov.length >= 6", timeout=40000)
    page.wait_for_function("window.__ez.gapQueue.length === 0", timeout=20000)
    check('recovery retries after Google limit and succeeds', page.evaluate('window.__failAll') == 0)

    # 5. Pause, save .docx and .txt
    page.click('#startBtn')
    page.wait_for_timeout(3000)
    check('pause shows START', page.inner_text('#startBtn') == 'START')
    page.click('#saveBtn')
    with page.expect_download() as dl:
        page.click('#saveDocx')
    d = dl.value
    path = d.path()
    check('docx file name', d.suggested_filename.startswith('Ezhuthu_') and d.suggested_filename.endswith('.docx'), d.suggested_filename)
    z = zipfile.ZipFile(path)
    doc = z.read('word/document.xml').decode('utf-8')
    check('docx is valid zip with Malayalam text', z.testzip() is None and 'നമസ്കാരം എല്ലാവർക്കും.' in doc)
    open('/home/claude/ezhuthu/test/sample.docx', 'wb').write(open(path, 'rb').read())
    with page.expect_download() as dl2:
        page.click('#saveTxt')
    txt = open(dl2.value.path(), encoding='utf-8-sig').read()
    check('txt has times and text', '] നമസ്കാരം എല്ലാവർക്കും.' in txt and txt.startswith('Ezhuthu transcript'), txt[:200])
    page.click('#saveSheet [data-close]')
    page.wait_for_timeout(4000)
    check('temporary audio deleted once paused and complete', page.evaluate('window.__ez.audio.count()') == 0)

    # 6. Clear -> goes to last sessions; persists after reload
    page.click('#clearBtn')
    check('clear empties transcript', page.locator('#history .line').count() == 0)
    page.reload()
    page.click('#menuBtn')
    n = page.locator('#sessions .sess').count()
    check('cleared session kept in last sessions after reload', n == 1, n)
    page.click('#menuSheet [data-close]')

    # 7. Only 5 sessions kept
    for i in range(6):
        page.evaluate(f"window.__ez.onFinal('വാക്യം {i}.'); window.__ez.commit()")
        page.click('#clearBtn')
    page.click('#menuBtn')
    check('only last 5 sessions kept', page.locator('#sessions .sess').count() == 5)
    page.click('#menuSheet [data-close]')

    # 8. Transcript survives app restart
    page.evaluate("window.__ez.onFinal('ഇത് നിലനിൽക്കണം.'); window.__ez.commit()")
    page.wait_for_timeout(500)
    page.reload()
    check('current transcript restored after restart', 'ഇത് നിലനിൽക്കണം.' in page.inner_text('#history'))

    # 9. Malayalam-only setting
    page.click('#menuBtn'); page.check('#manglish'); page.click('#saveSettings')
    page.evaluate('window.__wsLog.setups = []')
    page.click('#startBtn')
    page.wait_for_function('window.__wsLog.setups.length >= 1', timeout=5000)
    check('English-letters option sends ml-IN + en-IN', page.evaluate('window.__wsLog.setups[0].inputAudioTranscription.languageCodes') == ['ml-IN','en-IN'])
    page.click('#startBtn')

    # 10. Bad key -> clear error, stops
    page.click('#menuBtn'); page.fill('#apiKey', 'BAD'); page.click('#saveSettings')
    page.click('#startBtn')
    page.wait_for_function("document.getElementById('status').textContent.includes('rejected the key')", timeout=6000)
    check('bad key shows clear error and stops', page.inner_text('#startBtn') == 'START')

    page.screenshot(path='/home/claude/ezhuthu/test/screen.png')
    check('no page errors', not errors, errors)
    b.close()

srv.shutdown()
failed = [n for n, ok in results if not ok]
print(f'\n{len(results) - len(failed)}/{len(results)} passed')
sys.exit(1 if failed else 0)
