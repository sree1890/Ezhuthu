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

def run(name, audio, ref=None):
    s = rec.create_stream()
    s.accept_waveform(16000, audio)
    t = time.time(); rec.decode_stream(s); dt = time.time() - t
    print(f'--- {name}: {len(audio)/16000:.1f}s audio decoded in {dt:.2f}s')
    if ref: print('REF:', ref)
    print('OUT:', s.result.text)

# 1. Real Malayalam speech from Google FLEURS (via the Hugging Face dataset viewer)
got = 0
for ds, cfg in [('google/fleurs', 'ml_in'), ('Shubhamk/fleurs-ml', 'default')]:
    try:
        r = requests.get('https://datasets-server.huggingface.co/rows', params={
            'dataset': ds, 'config': cfg, 'split': 'test', 'offset': 0, 'length': 3}, timeout=60)
        rows = r.json().get('rows', [])
        for i, row in enumerate(rows):
            rowd = row['row']
            aud = rowd.get('audio')
            src = aud[0]['src'] if isinstance(aud, list) else (aud or {}).get('src')
            if not src: continue
            p = f'/tmp/fleurs{i}'
            open(p, 'wb').write(requests.get(src, timeout=60).content)
            run(f'FLEURS {i}', to16k(p), rowd.get('transcription') or rowd.get('raw_transcription'))
            got += 1
        if got: break
        print(ds, 'gave no rows:', str(r.json())[:200])
    except Exception as e:
        print('FLEURS fetch failed:', ds, e)

# 2. Synthetic Malayalam (espeak-ng) as a fallback check
txt = 'നമസ്കാരം. ഇന്നത്തെ മീറ്റിംഗ് പത്തു മണിക്ക് തുടങ്ങും.'
subprocess.run(['espeak-ng', '-v', 'ml', '-s', '140', '-w', '/tmp/tts.wav', txt], check=True)
run('espeak-ng Malayalam', to16k('/tmp/tts.wav'), txt)

# 3. Silence should give (almost) nothing
run('silence', np.zeros(16000 * 3, dtype='float32'))
print('real clips tested:', got)
