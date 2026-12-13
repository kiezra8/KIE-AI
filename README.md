# KIE AI

A free, fast, ChatGPT-style AI chat app. Built with React + Vite and hosted free on Cloudflare Pages.

- 💬 Streaming answers with formatting, code blocks and copy buttons
- ⚡ Fast: Groq answers first; if its free limit runs out, KIE switches to Gemini (then OpenRouter, Mistral) automatically
- 🔒 Your chats are saved **only on your device** (in the browser's storage), never on a server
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
