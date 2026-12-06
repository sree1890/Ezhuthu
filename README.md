# Ezhuthu (എഴുത്ത്) — live Malayalam transcript for Android

Listens to a Malayalam conversation, shows the transcript live (green on black), and saves it as a
Word (.docx) or text (.txt) file in Download/Ezhuthu. Same Google key as WhatchuSayin.

- Engine: Google `gemini-3.5-transcribe-live` (falls back to `-preview`), Malayalam `ml-IN`,
  Malayalam script only by default (option to write English words in English letters). Free tier on your AI Studio key.
- Screen: full timestamped transcript on top (scrollable), newest 3 sentences big at the bottom.
- Google ends a live session at 10 minutes; the app switches to a fresh one at 9 minutes without a gap,
  and reconnects by itself if the connection drops (keeps ~15 s of audio meanwhile).
- CLEAR keeps the old transcript in "Last 5 sessions" (☰). The current transcript survives an app restart.

## Engines (☰ Settings → Engine)
- **Auto switch** (default): Google live transcription; the phone's own engine takes over when there's no internet
  or the free limit is hit, and transcribes missed pieces first (Google's file transcriber is the backup).
- **Online**: Google only. **Offline**: phone only — no key, no limits, nothing leaves the phone.
- Offline engine: AI4Bharat IndicConformer (Malayalam, int8, MIT licence) run by sherpa-onnx (Apache-2.0),
  set up the way the Uktam app does it (github.com/ashb155/uktam, GPL-3.0). The model is fetched at build time.

## Folders
- `web/` — the app screen and engine (HTML/JS). `test/test.py` — 26 browser checks with a fake mic and fake Google service.
- `androidapp/` — Gradle Android project (Kotlin): WebView shell, offline engine bridge, save/share, icons, `signing.jks`
  (password `ezhuthu`; keep it, updates must use the same key).
- `.github/workflows/build-apk.yml` — builds `Ezhuthu.apk` on GitHub with the official Android SDK tools.
  Push this folder to a GitHub repo; the APK appears under Actions → the run → Artifacts.
