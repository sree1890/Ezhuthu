"""Checks the offline Malayalam model: real speech clips (FLEURS) and a synthetic clip, timed."""
import sys, os, time, subprocess, io
import numpy as np, soundfile as sf, requests, sherpa_onnx

d = sys.argv[1]
t = time.time()
rec = sherpa_onnx.OfflineRecognizer.from_nemo_ctc(
    model=os.path.join(d, 'model.int8.onnx'), tokens=os.path.join(d, 'tokens.txt'),
    num_threads=4, sample_rate=16000, feature_dim=80)
print(f'model loaded in {time.time() - t:.1f}s')

def to16k(path):
    out = path + '.16k.wav'
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', path, '-ar', '16000', '-ac', '1', out], check=True)
    a, sr = sf.read(out, dtype='float32')
    return a

PAD = np.zeros(int(16000 * float(os.environ.get('PAD_S', '0'))), dtype='float32')
def run(name, audio, ref=None):
    audio = np.concatenate([PAD, audio, PAD])
    s = rec.create_stream()
    s.accept_waveform(16000, audio)
    t = time.time(); rec.decode_stream(s); dt = time.time() - t
    print(f'--- {name}: {len(audio)/16000:.1f}s audio decoded in {dt:.2f}s')
    if ref: print('REF:', ref)
    print('OUT:', s.result.text)

# 1. Real Malayalam speech from public datasets (via the Hugging Face dataset viewer)
got = 0
CANDIDATES = [('thennal/IMaSC', None, 'train'), ('smcproject/MSC', None, 'train'), ('thennal/msc', None, 'train'),
              ('ai4bharat/kathbath', 'malayalam', 'valid'), ('kavyamanohar/ml-sentences', None, 'train'),
              ('google/fleurs', 'ml_in', 'validation')]
for ds, cfg, split in CANDIDATES:
    if got >= 3: break
    try:
        if cfg is None:
            info = requests.get('https://datasets-server.huggingface.co/splits', params={'dataset': ds}, timeout=60).json()
            sp = info.get('splits') or []
            if not sp: print(ds, 'no splits:', str(info)[:150]); continue
            cfg, split = sp[0]['config'], sp[0]['split']
        r = requests.get('https://datasets-server.huggingface.co/rows', params={
            'dataset': ds, 'config': cfg, 'split': split, 'offset': 5, 'length': 3}, timeout=90)
        j = r.json(); rows = j.get('rows', [])
        if not rows: print(ds, 'no rows:', str(j)[:150]); continue
        for i, row in enumerate(rows):
            rowd = row['row']
            aud = next((v for k, v in rowd.items() if isinstance(v, list) and v and isinstance(v[0], dict) and 'src' in v[0]), None)
            if not aud: print(ds, 'no audio column', list(rowd)); break
            ref = next((rowd[k] for k in ('transcription', 'text', 'sentence', 'transcript', 'raw_transcription') if k in rowd), None)
            p = f'/tmp/clip_{got}'
            open(p, 'wb').write(requests.get(aud[0]['src'], timeout=60).content)
            run(f'{ds} #{i}', to16k(p), ref)
            got += 1
    except Exception as e:
        print('fetch failed:', ds, e)

# 2. Synthetic Malayalam (espeak-ng) as a fallback check
txt = 'നമസ്കാരം. ഇന്നത്തെ മീറ്റിംഗ് പത്തു മണിക്ക് തുടങ്ങും.'
subprocess.run(['espeak-ng', '-v', 'ml', '-s', '140', '-w', '/tmp/tts.wav', txt], check=True)
run('espeak-ng Malayalam', to16k('/tmp/tts.wav'), txt)

# 3. Silence should give (almost) nothing
run('silence', np.zeros(16000 * 3, dtype='float32'))
print('real clips tested:', got)
