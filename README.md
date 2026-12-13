# KIE AI

Your own customizable AI assistant: chat like ChatGPT, talk to it hands-free, have it recognize your voice, and let it control your Android phone. It runs for free on cloud APIs, so your PC's RAM is barely used.

## What it can do

| Feature | How it works | Cost |
|---|---|---|
| 💬 Chat (streaming, history, Markdown, images) | Gemini → Groq → OpenRouter → Mistral, with automatic fallback | Free tiers |
| 🤖 Custom AIs | Each AI has its own name, icon, personality, preferred model and **knowledge files** (PDF/TXT/MD) | Free |
| 🎤 Voice input | Groq Whisper (cloud), with Gemini as fallback | Free tier |
| 🔊 Spoken replies | Your browser's built-in voices | Free |
| 🎧 Hands-free + wake word | Say “Hey KIE, …”. Follow-ups within 15 s don't need the wake word | Free |
| 🔐 Voice ID | A small model (26 MB) that only responds to *your* voice. Runs on the PC, or right on your phone in the Cloudflare/Android app | Free |
| 📱 Phone control | An AI agent reads the screen and taps, types, swipes and opens apps: from the **KIE Android app** on its own, or from the PC over ADB. Risky steps ask you first | Free |

## 1. Setup (once)

1. Double-click **`start.bat`**. On the first run it sets everything up: the Python packages, the voice model and Google's `adb` tool.
2. Get at least one free API key. **Gemini** and **Groq** are recommended, since together they cover chat, images and voice:
   - Gemini: https://aistudio.google.com/apikey
   - Groq: https://console.groq.com/keys
   - OpenRouter (optional): https://openrouter.ai/keys
   - Mistral (optional): https://console.mistral.ai/api-keys
3. Paste the keys into the **`.env`** file, or into the app under **Settings → API keys**.

## 2. Start it

Run **`start.bat`**. KIE opens in your PC's browser automatically, and the window prints two links:

```
On this PC:     http://localhost:8000/#token=...
On your phone:  https://192.168.x.x:8443/#token=...
```

**On your PC:** to install KIE as a desktop app, click the **install icon** at the right of Chrome's or Edge's address bar (or use the **⬇ Install KIE app** button in the sidebar). It then gets its own window, a Start-menu entry with the KIE logo, and offline mode. The `localhost` address can only be reached from your PC itself.

**On your phone:** open the second link. The first time, the browser warns *"connection not private"*: tap **Advanced → Proceed**. The page is using a self-signed certificate made by your own PC, so this is expected. HTTPS is needed so your phone lets the page use the microphone.

The `token` in the link is the app's password, so don't share it. The app remembers it after the first visit.

On Android Chrome, choose **⋮ → Add to Home screen** to put the app on your home screen.

## 3. Create your own AIs

Go to **Settings → My AIs → Create a new AI**. Give it a name, an icon, a personality and instructions, then upload files you want it to know about. Switch between your AIs from the dropdown at the top.

**Bring your own key:** keys entered in Settings stay in that browser and are used before the server's keys. If you share KIE with other people, each person can use their own free key, so you don't all share one quota.

## 4. Voice

- **🎤 button:** tap to talk, then tap again to send.
- **🎧 button:** hands-free mode. Say *"Hey KIE, what's the weather like in Nairobi?"*. Say *"stop"* to interrupt. You can change the wake word in Settings → Voice.
- **Voice ID:** go to Settings → Voice, record 3–5 samples, use **Test my voice**, then turn on **Voice lock**. If it rejects you, lower the strictness; if it accepts other people, raise it.
  > Voice ID is a filter to ignore other people, **not a security lock**. A recording or AI clone of your voice can fool it.

## 5. Phone control (Android)

There are two ways. **The KIE Android app needs no PC at all** and is the recommended one.

### A. KIE Android app: works on its own, no PC

1. On your phone, open **https://github.com/kiezra8/KIE-AI/releases/tag/android-latest** and download **KIE.apk**. Open it and allow *Install unknown apps* for your browser when Android asks.
2. Open KIE. It loads your Cloudflare app (`https://kie-ai.pages.dev`), so chat, your AIs, knowledge files and voice ID all work right away.
3. Go to **Settings → Phone → Turn on phone control**. This opens Android's Accessibility settings: choose **KIE phone control** and switch it on.
   - On Android 13+, if the switch is greyed out ("Restricted setting"): go to **Settings → Apps → KIE → ⋮ → Allow restricted settings**, then try again.
4. Switch the mode next to the text box to **📱 Phone** and say or type what you want. KIE steps aside, does the task, and shows a small bar at the top with a **Stop** button. Risky steps pop up a confirm card first.

Everything happens on the phone: the screen is read by the accessibility service, and the AI runs through your Cloudflare app. Your PC can stay off.
To point the app at a different address, change `KIE_URL` under GitHub → Settings → Variables → Actions and rebuild.

> The APK is built automatically by GitHub Actions every time you push a change to the `android/` folder (Actions tab → *Android APK*). You can also start it by hand there with **Run workflow**.

### B. From the PC over ADB

**Connect your phone (one time):**
1. On the phone, go to Settings → About phone and tap **Build number** 7 times.
2. Go to Developer options.
   - **USB:** turn on *USB debugging*, plug in the cable, and tap *Allow* on the phone.
   - **Wi-Fi (Android 11+):** turn on *Wireless debugging* and tap *Pair device with pairing code*. Enter the address and code in KIE under **Settings → Phone → Pair**, then **Connect** using the address on the main Wireless debugging screen.
3. **Settings → Phone → 📷 Screenshot** confirms that it works.

**Use it:** switch the mode next to the text box to **📱 Phone**, or to **✨ Auto**, which sends commands like "open…", "call…" or "set an alarm…" to the phone and everything else to chat. Then type or say what you want:
- "Open WhatsApp and read my last message from Mum"
- "Set an alarm for 6:30"
- "Open YouTube and search for lofi beats"
- "Turn on Wi-Fi"

**Safety:** by default, KIE asks before any step that sends, pays, deletes, calls or installs something. In hands-free mode you can answer "yes" or "no" by voice. You can change this in Settings → Phone, but keeping it on is recommended.

**Limits:**
- ADB can't type emoji or non-English letters.
- Banking apps can block screenshots.
- Wireless debugging switches off when the phone restarts or changes Wi-Fi network. Reconnect it in Settings → Phone.
- With method B your PC has to be on, because it's the one sending commands. Method A doesn't need it.

## 6. Using it away from home (optional, free)

To get a real HTTPS address that works anywhere, with no certificate warning and full app install:
1. Start `start.bat`, then double-click **`tunnel.bat`**. The first time, it downloads Cloudflare's free `cloudflared`.
2. It prints a link like `https://something.trycloudflare.com`. Open it as `https://something.trycloudflare.com/#token=YOUR_TOKEN` on any device.

The address changes every time you run `tunnel.bat`. Anyone with that link *and* your token can use KIE and control your phone, so keep the token private and close the tunnel window when you're not using it.

## 7. Cloudflare version: works straight away, no PC needed

`deploy.bat` publishes KIE to Cloudflare Pages for free. Anyone opening the link can chat straight away, on any phone or PC, and doesn't need your computer to be on.

```
your-app.pages.dev
  ├─ the app (web/)                     → chats, your AIs and knowledge files are stored in each user's browser
  └─ cloud backend (functions/api/)     → calls Groq / Gemini with your keys, kept secret at Cloudflare
```

**Publish it:** double-click **`deploy.bat`**. The first time, a browser window opens: log in to Cloudflare (it's free) and click **Allow**. The script creates the project, uploads your API keys from `.env` as encrypted Cloudflare secrets, and uploads the app. It prints your address at the end (e.g. `https://kie-ai.pages.dev`). Run it again whenever you change the app.

> **Don't** use Cloudflare's "Upload assets" drag-and-drop or a framework preset. Drag-and-drop can't run the cloud backend, so the app would have no AI.
> If you prefer GitHub: **Workers & Pages → Create → Pages → Connect to Git**, framework preset **None**, build command *(empty)*, build output directory **`web`**. Then add `GEMINI_API_KEY` and `GROQ_API_KEY` under **Settings → Variables and Secrets** (type: Secret) and redeploy.

**What works in the Cloudflare version:** chat with streaming, custom AIs, knowledge files (TXT/MD/PDF), images, voice input, spoken replies, hands-free mode, install as an app, and offline mode.
**Voice ID** also works here: it runs inside your browser or the Android app, and your voiceprint never leaves the device (the 26 MB model downloads once, then is cached).
**Phone control** without a PC: use the KIE Android app (section 5A).

**Who can use it:** anyone with the link, using *your* free AI quota. To restrict it, add `CLOUD_ACCESS_CODE=some-password` to `.env` and run `deploy.bat` again; people will then be asked for that code once.

## Installing as an app (PWA) and offline mode

Open KIE in Chrome on your phone. Tap **⬇ Install KIE app** in the menu, or use **⋮ → Install app**. It installs with the KIE logo, opens full-screen, and **starts even with no internet**.

Installing needs a trusted HTTPS address: the Cloudflare Pages site or the tunnel link. On the `https://192.168…` address it can only be added as a shortcut, because the certificate isn't trusted.

**Offline**, the app keeps working on the phone by itself:
- Every time it's online, it saves a copy of your AIs, knowledge files and recent chats on the phone.
- When the server or the internet can't be reached, the **📴 Offline** badge appears. Questions are answered by **searching your knowledge files and past answers on the phone** (no AI model runs offline, so answers are excerpts rather than freshly written text).
- Voice input uses the phone's own speech recognition. To make it work without internet, download your language in Android **Settings → Google → Voice → Offline speech recognition**. Spoken replies use the phone's built-in voice.
- Chats you have while offline are uploaded to your history automatically when you reconnect.
- Phone control and voice ID need the server (your PC), so they pause while you're offline.

If the PC is reachable but the internet is down, or every free AI quota is used up, the server answers the same way from your files and past chats.

## Pushing to GitHub

`.gitignore` already keeps your private files out of the repository: `.env` (your API keys and token), `data/` (your chats, voiceprint and certificate), `models/`, `tools/` and `.venv/`. Anyone who clones the repository runs `start.bat` and adds their own keys.

```
gh auth login                      # one time, opens your browser
gh repo create kie-ai --private --source . --push
```

## Where your data is stored

| What | Where | Leaves your PC? |
|---|---|---|
| API keys, access token | `.env` on your PC | Only when calling that provider |
| Keys entered in the app | Your browser's local storage | Sent to your PC's server with each request |
| Chats, custom AIs, knowledge files, settings | `data/kie.db` (SQLite) on your PC | Recent messages and matching file excerpts are sent to the AI provider that answers |
| Voiceprint | `data/kie.db` as numbers (no audio is kept) | Never |
| Your voice recordings | Not saved | Each one is sent to Groq or Gemini for transcription, then discarded by KIE |
| Phone screen contents | Not saved | Sent to the AI provider during a phone task |

To back up, copy the `data/` folder. To delete everything, delete `data/`.

## What happens when free limits run out?

A provider that hits its limit replies with an `HTTP 429` error. KIE pauses that key for as long as the provider asks (usually a minute) and switches to the next provider straight away. **You're never charged** unless you attach a payment method to a provider yourself. If every provider is exhausted, you'll see a message saying so; wait a minute, or for the daily reset.

Privacy: on free tiers, some providers (for example Google's Gemini free tier) may use your prompts to improve their products. Don't send sensitive information.

## Files

```
start.bat / setup.ps1   start / one-time setup
.env                    your API keys and options (private)
server/                 Python backend (FastAPI)
  app.py                web API
  llm.py                providers + fallback
  voice.py              speech-to-text + voice ID
  phone.py              ADB phone control + AI agent
  rag.py                knowledge-file search
web/                    the app (HTML/CSS/JS, installable as an app)
data/                   your chats, AIs, voiceprint, certificate (private)
```
