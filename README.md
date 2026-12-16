# KIE AI

A free, fast, ChatGPT-style AI chat app. Built with React + Vite and hosted free on Cloudflare Pages.

- 💬 Streaming answers with formatting, code blocks and copy buttons
- ⚡ Fast: Groq answers first; if its free limit runs out, KIE switches to Gemini (then OpenRouter, Mistral) automatically
- 🔒 Your chats are saved **on your device** (in the browser's storage). They go to a server only if you turn on Supabase backup
- 🎙️ Voice: tap the voice button to talk hands-free (KIE answers out loud), or 🎤 to dictate
- 🧠 Personal: tell KIE about yourself (Settings → You). It also remembers facts from your chats and looks at earlier chats when relevant
- ☁️ Optional backup & sync with Supabase (Settings → Backup), private to your account
- 📱 Installable app (PWA) for phone and PC. It opens even offline, with all your saved chats

## Put it online (Cloudflare Pages)

You need [Node.js](https://nodejs.org) (LTS) installed once.

1. Copy `.env.example` to `.env` and paste at least one free key (Groq and/or Gemini).
2. Double-click **`deploy.bat`**. The first time, a browser opens: log in to Cloudflare (free) and click **Allow**.
   It builds the app, stores your keys as encrypted Cloudflare secrets, and uploads it.
3. Open **https://kie-ai.pages.dev** (the exact address is printed at the end).

Run `deploy.bat` again whenever you change the app.

**Using GitHub instead?** In Cloudflare: **Workers & Pages → your project → Settings → Build**:
framework preset **None** (or Vite), build command **`npm run build`**, build output directory **`dist`**.
Add `GROQ_API_KEY` and `GEMINI_API_KEY` under **Settings → Variables and Secrets** (type: Secret), then redeploy.

## Supabase backup (one-time setup)

1. Supabase dashboard → **SQL Editor** → **New query** → paste everything from [`supabase.sql`](supabase.sql) → **Run**.
2. **Authentication → URL Configuration** → set **Site URL** to `https://kie-ai.pages.dev` (so the email confirmation link opens the app).
3. In the app: **Settings → Backup → Create account**, confirm the email, then **Sign in**.

The project address and public anon key are in `src/sync.js`. Row Level Security means each account can only read its own data.

## Install it on your phone

Open your address in Chrome → **⋮ menu → Add to Home screen** (or **Install app**). On iPhone: Safari → Share → **Add to Home Screen**.

## Private app (optional)

Anyone with your link uses *your* free AI quota. To require a password, add `CLOUD_ACCESS_CODE=your-password` to `.env` and run `deploy.bat` again. The app asks for it once per device.

## Change things

| What | Where |
|---|---|
| Colors | `src/styles.css` (the `--green…` values at the top) |
| AI personality | `SYSTEM` in `src/api.js` |
| Start-screen suggestions | `SUGGESTIONS` in `src/App.jsx` |
| Models / provider order | `PROVIDERS` in `functions/api/[[path]].js` |

Run it on your PC while editing: `npm install`, then `npm run build` and `npx wrangler pages dev dist` (uses keys from a `.dev.vars` file with the same format as `.env`).

## Files

```
src/            the app (React)
public/         logo, icons, PWA manifest, offline service worker
functions/api/  the backend on Cloudflare: keeps your API keys secret and streams answers
deploy.bat      build + publish to Cloudflare Pages
```

## KIE Pilot (Windows)

`desktop/KiePilot.cs` is a small Windows program that lets KIE use the PC by voice or text. It reads the active window through Windows UI Automation, asks `/api/chat` (`task: "pilot"`) for the next step, and uses the mouse and keyboard. The safety rules are in `class Gate`. After changing it, rebuild `public/KIE-Pilot.exe` (people download it from Settings → Phone & PC):

```
powershell -ExecutionPolicy Bypass -File desktop\build.ps1
```

It also answers to a name ("Jarvis" unless the user changes it): `class Wake` listens with Windows' own speech recognizer, and only a sentence that seems to start with the name goes to `/api/transcribe`. `t.exe wake` tests this with Windows' voices.

On phones, KIE answers with links (`tel:`, `sms:`, WhatsApp, maps, calendar) that `src/actions.jsx` shows as buttons.

Add `-Test -Out some\folder\t.exe` for a console version: `t.exe gate` checks the safety rules, `t.exe run "..."` does a job and prints each step.
