"""Engine modes: Offline, Auto switch, Online — with a simulated phone engine and simulated Google."""
import http.server, threading, functools, sys, os
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(__file__))

WEB = os.path.join(os.path.dirname(__file__), '..', 'web')
PORT = 8766
h = functools.partial(http.server.SimpleHTTPRequestHandler, directory=WEB); h.log_message = lambda *a: None
srv = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), h); threading.Thread(target=srv.serve_forever, daemon=True).start()

NATIVE = r"""
(() => {
  window.__off = { loads: 0, calls: [], n: 0 };
  window.OfflineAsr = {
    load() { window.__off.loads++; setTimeout(() => window.ezOffline.onReady(true, ''), 300); },
    transcribe(id, b64) {
      const samples = atob(b64).length / 2;
      window.__off.calls.push(samples);
      const n = ++window.__off.n;
      setTimeout(() => window.ezOffline.onResult(id, 'ഫോണിലെ വാക്യം ' + n), 150);
    },
  };
  window.__wsLog = { sockets: 0, setups: 0 };
  class FakeWS {
    constructor(url) { this.readyState = 0; window.__wsLog.sockets++; window.__lastWS = this;
      setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 30); }
    send(raw) { const m = JSON.parse(raw);
      if (m.setup) { window.__wsLog.setups++;
        if (window.__googleDown) { setTimeout(() => this.close(1011, 'unavailable'), 30); return; }
        setTimeout(() => this._msg({ setupComplete: {} }), 40); } }
    _msg(o) { this.onmessage && this.onmessage({ data: new TextEncoder().encode(JSON.stringify(o)).buffer }); }
    close(code, reason) { if (this.readyState === 3) return; this.readyState = 3; this.onclose && this.onclose({ code: code || 1000, reason: reason || '' }); }
  }
  window.WebSocket = FakeWS;
  window.__fetches = [];
  const rf = window.fetch.bind(window);
  window.fetch = async (u, i) => { if (String(u).includes('generativelanguage')) { window.__fetches.push(String(u));
      return new Response(JSON.stringify({ steps: [{ content: [{ text: 'ഗൂഗിൾ' }] }] }), { status: 200 }); } return rf(u, i); };
})();
"""

res = []
def check(n, c, x=''):
    res.append(bool(c)); print(('PASS ' if c else 'FAIL ') + n + ('' if c or not x else '  -> ' + str(x)))

# feed a synthetic utterance straight into the offline engine: 1.5 s "speech" then 1 s quiet
SPEAK = """(async () => { const off = window.__ez.off; const t0 = Date.now();
  for (let i = 0; i < 25; i++) { const pcm = new Int16Array(1600).fill(i < 15 ? 3000 : 0);
    off.push(pcm, i < 15 ? 0.09 : 0.001, t0 + i * 100); await new Promise(r => setTimeout(r, 20)); } })()"""

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'])
    def fresh(mode, key='AQ.k'):
        ctx = b.new_context(viewport={'width': 400, 'height': 820}); ctx.grant_permissions(['microphone'])
        ctx.add_init_script(NATIVE)
        ctx.add_init_script(f"localStorage.setItem('ez_mode','{mode}'); localStorage.setItem('ez_key','{key}');")
        pg = ctx.new_page(); errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
        pg.goto(f'http://127.0.0.1:{PORT}/index.html'); return ctx, pg, errs

    # --- Offline mode: no key needed, nothing sent to Google
    ctx, pg, errs = fresh('offline', key='')
    check('offline: model warmed up at launch', pg.evaluate('window.__off.loads') == 1)
    pg.click('#startBtn')
    pg.wait_for_function("document.getElementById('status').textContent.includes('offline')", timeout=5000)
    check('offline: status says offline', True)
    pg.evaluate(SPEAK)
    pg.wait_for_function("document.getElementById('history').innerText.includes('ഫോണിലെ വാക്യം')", timeout=8000)
    check('offline: phone engine text appears in transcript', True)
    calls = pg.evaluate('window.__off.calls')
    check('offline: piece includes 0.5 s lead-in before speech', any(c >= 1600 * 15 for c in calls), calls)
    check('offline: no Google connection or upload', pg.evaluate('window.__wsLog.sockets') == 0 and pg.evaluate('window.__fetches.length') == 0)
    pg.click('#startBtn'); check('offline: no page errors', not errs, errs); ctx.close()

    # --- Auto: Google down -> phone engine takes over -> Google back -> switches back
    ctx, pg, errs = fresh('auto')
    pg.evaluate('window.__googleDown = true')
    pg.click('#startBtn')
    pg.wait_for_function('window.__ez.offActive === true', timeout=15000)
    check('auto: phone engine takes over when Google is unreachable', True)
    check('auto: status explains why', 'offline' in pg.inner_text('#status'), pg.inner_text('#status'))
    pg.evaluate(SPEAK)
    pg.wait_for_function("document.getElementById('history').innerText.includes('ഫോണിലെ വാക്യം')", timeout=8000)
    check('auto: transcript keeps going offline', True)
    pg.evaluate('window.__googleDown = false')
    pg.wait_for_function('window.__ez.offActive === false', timeout=30000)
    check('auto: switches back to Google when it returns', pg.inner_text('#status') == 'Listening', pg.inner_text('#status'))
    check('auto: offline stretch marked as covered (no double recovery)', pg.evaluate('window.__ez.offCovered.length') >= 1 and pg.evaluate('window.__ez.offCovered[0].t1') < 1e15)

    # --- Auto: a missed piece goes to the phone engine first, not Google
    before = pg.evaluate('window.__off.calls.length'); f0 = pg.evaluate('window.__fetches.length')
    pg.evaluate("window.__ez.lt.lastFinalAt = Date.now() - 6000; window.__ez.lt.refresh()")
    pg.wait_for_function(f'window.__off.calls.length > {before}', timeout=15000)
    pg.wait_for_function("document.querySelector('#history .rec')", timeout=8000)
    check('auto: missed piece recovered by phone engine', pg.evaluate('window.__fetches.length') == f0)
    pg.click('#startBtn'); check('auto: no page errors', not errs, errs); ctx.close()

    # --- Online: phone engine never used
    ctx, pg, errs = fresh('online')
    check('online: offline model not loaded', pg.evaluate('window.__off.loads') == 0)
    pg.click('#startBtn')
    pg.wait_for_function("document.getElementById('status').textContent === 'Listening'", timeout=5000)
    pg.wait_for_timeout(6000)  # let some (fake-mic) speech build up
    pg.evaluate("window.__ez.lt.lastFinalAt = Date.now() - 6000; window.__ez.lt.refresh()")
    pg.wait_for_function('window.__fetches.length > 0', timeout=15000)
    check('online: missed piece goes to Google, not the phone', pg.evaluate('window.__off.calls.length') == 0)
    pg.click('#startBtn'); check('online: no page errors', not errs, errs); ctx.close()
    b.close()
srv.shutdown()
print(f'\n{sum(res)}/{len(res)} passed'); sys.exit(0 if all(res) else 1)
