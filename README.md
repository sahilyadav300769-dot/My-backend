# NEXORA AI

A free, mobile-first AI chat app (Hindi, English and Hinglish) with voice, photo questions, themes and backup.
Built by Sahil Yadav. Chats are stored only on the user's own device (IndexedDB); nothing is kept on a server.

## How it works
- `index.html`, `style.css`, `app.js`: the app (no framework, no tracking).
- `sw.js`, `manifest.webmanifest`, icons: lets the app be installed and open offline (AI answers still need internet).
- `api/chat.js`: a small Vercel serverless function that talks to the AI provider. The AI keys are never in this repository.
- `vercel.json`: region (Mumbai) and security headers (Content-Security-Policy and more).

## Setup (Vercel)
1. Put all files in the root of this repo (`chat.js` inside the `api` folder).
2. In Vercel > Project > Settings > Environment Variables add `GEMINI_API_KEY` (required).
   Optional: `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_MODEL`, `RATE_PER_MINUTE`, `RATE_PER_DAY`.
3. Redeploy after changing a variable.

## Safety notes
- Never put an API key in any file of this repository. Keys live only in Vercel Environment Variables.
- Free AI tiers have limits shared by everyone using the app; the server also limits requests per person.
- Photos you attach are sent to the AI provider to be read. Do not send private photos you would not share.
