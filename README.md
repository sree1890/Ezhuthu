# Ezhuthu (എഴുത്ത്) — live Malayalam transcript for Android

Listens to a Malayalam conversation, shows the transcript live (green on black), and saves it as a
Word (.docx) or text (.txt) file in Download/Ezhuthu. Same Google key as WhatchuSayin.

- Engine: Google `gemini-3.5-transcribe-live` (falls back to `-preview`), Malayalam `ml-IN`,
  Malayalam script only by default (option to write English words in English letters). Free tier on your AI Studio key.
- Screen: full timestamped transcript on top (scrollable), newest 3 sentences big at the bottom.
- Google ends a live session at 10 minutes; the app switches to a fresh one at 9 minutes without a gap,
  and reconnects by itself if the connection drops (keeps ~15 s of audio meanwhile).
- CLEAR keeps the old transcript in "Last 5 sessions" (☰). The current transcript survives an app restart.

## Folders
- `web/` — the app screen and engine (HTML/JS). `test/test.py` — 26 browser checks with a fake mic and fake Google service.
- `android/` — Java shell (WebView, mic permission, save to Downloads, share), manifest, icons, `signing.jks`
  (password `ezhuthu`; keep it, updates must use the same key).
- `.github/workflows/build-apk.yml` — builds `Ezhuthu.apk` on GitHub with the official Android SDK tools.
  Push this folder to a GitHub repo; the APK appears under Actions → the run → Artifacts.
