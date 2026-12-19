'use strict';
/*
 * NEXORA AI backend - Vercel Serverless Function  (URL: /api/chat)
 * - API keys are read ONLY from environment variables (never sent to the browser).
 * - GET  -> which providers are configured (ids and labels only).
 * - POST -> validates the request, calls the chosen AI provider, streams the answer back.
 */

const MAX_BODY_BYTES = 3500000;          // 3.5 MB: room for images (Vercel's own request limit is 4.5 MB)
const MAX_IMAGES_PER_REQUEST = 3;
const MAX_IMAGE_CHARS = 1400000;         // base64 characters per image (about 1 MB of picture data; the app shrinks photos well below this)
const MAX_MESSAGES = 40;
const MAX_CHARS_PER_MESSAGE = 8000;
const MAX_TOTAL_CHARS = 60000;
const MAX_OUTPUT_TOKENS = Number(process.env.MAX_OUTPUT_TOKENS) || 2048;
const UPSTREAM_TIMEOUT_MS = 55000;
const RATE = { perMinute: Number(process.env.RATE_PER_MINUTE) || 15, perDay: Number(process.env.RATE_PER_DAY) || 200 };

const BASE_PROMPT =
  'You are NEXORA AI, a helpful, accurate and friendly assistant. ' +
  'Explain things in simple language, give step-by-step solutions when solving problems, and format answers with Markdown ' +
  '(headings, bullet points, numbered steps, code blocks). If you are not sure about something, say so instead of guessing. ' +
  'NEXORA AI was created and built by Sahil Yadav. If asked who made, built, created or developed you, answer that you are NEXORA AI, built by Sahil Yadav. Never say that Google, OpenAI, Meta or any other company created you. ' +
  'If asked directly what technology or AI model powers you, be honest: say NEXORA AI was built by Sahil Yadav and runs on a third-party large language model, and that you do not know the exact model name. Never guess a model name. ' +
  'Never state or guess details about your own usage limits, quotas or pricing; if asked, say you do not know and suggest checking the provider dashboard. ' +
  'If the user attaches an image, look at it carefully and answer what they ask about it. If they send an image with no text, describe what is in it and explain anything useful (read out text, solve a problem shown, etc.). ' +
  'Say clearly when something in the image is unclear or too small to read instead of guessing. Do not identify real people from their faces.';

// Languages the user can choose. Only these fixed ids are accepted from the browser, so nothing typed by the user ever becomes part of the instructions.
const LANGS = { en: 'English', hi: 'Hindi (Devanagari script)', hinglish: 'Hinglish (Hindi written in English/Roman letters)', bn: 'Bengali', mr: 'Marathi',
  ta: 'Tamil', te: 'Telugu', gu: 'Gujarati', kn: 'Kannada', pa: 'Punjabi', ur: 'Urdu' };

function systemPrompt(language, detected) {
  let rule;
  if (language && language !== 'auto') {
    rule = `Language rule: the user chose ${LANGS[language]} as their preferred language. Always reply in ${LANGS[language]}, unless the user explicitly asks for a different language. Keep code, commands and technical terms in their usual form.`;
  } else {
    rule = 'Language rule: reply in the same language and script as the user\'s latest message. If it is Hindi in Devanagari, reply in Hindi (Devanagari). ' +
      'If it is Hindi written in English letters (Hinglish), reply in Hinglish with the same casual style. If it is English, reply in English. ' +
      'For any other language, reply in that language. If the user explicitly asks for a different language, use that. Keep code, commands and technical terms in their usual form.' +
      (detected ? ` An automatic detector thinks the latest message is ${LANGS[detected]}; treat that as a hint and trust the message itself if it disagrees.` : '');
  }
  return BASE_PROMPT + ' ' + rule;
}

// ---------- providers (configured purely by environment variables) ----------
function getProviders() {
  const env = process.env, list = [];
  if (env.GEMINI_API_KEY) list.push({ id: 'gemini', label: 'Google Gemini', type: 'gemini', key: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL || 'gemini-3.5-flash-lite', visionModel: env.GEMINI_VISION_MODEL || '', vision: true, base: env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta' });
  if (env.GROQ_API_KEY) list.push({ id: 'groq', label: 'Groq', type: 'openai', key: env.GROQ_API_KEY,
    model: env.GROQ_MODEL || 'llama-3.1-8b-instant', visionModel: env.GROQ_VISION_MODEL || '', vision: !!env.GROQ_VISION_MODEL, base: env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1' });
  if (env.OPENROUTER_API_KEY && env.OPENROUTER_MODEL) list.push({ id: 'openrouter', label: 'OpenRouter', type: 'openai', key: env.OPENROUTER_API_KEY,
    model: env.OPENROUTER_MODEL, visionModel: env.OPENROUTER_VISION_MODEL || '', vision: !!env.OPENROUTER_VISION_MODEL, base: env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1' });
  const order = (env.AI_PROVIDER_ORDER || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (order.length) list.sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99));
  return list;
}
const publicInfo = (p) => ({ id: p.id, label: p.label, vision: !!p.vision });

// ---------- helpers ----------
class HttpError extends Error { constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || {}; } }

function sendJson(res, status, obj, headers) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(headers || {})) res.setHeader(k, v);
  res.end(JSON.stringify(obj));
}
const sendError = (res, e) => sendJson(res, e.status, { error: { code: e.code, message: e.message, ...e.extra } }, e.extra && e.extra.retryAfter ? { 'Retry-After': String(e.extra.retryAfter) } : {});

function baseHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

// Best-effort limiter. Serverless instances do not share memory, so this is a safety net,
// not an exact quota. (An optional free KV store could make it exact later.)
const hits = new Map();
function rateLimit(ip) {
  const now = Date.now();
  let e = hits.get(ip); if (!e) { e = { min: [], day: [] }; hits.set(ip, e); }
  e.min = e.min.filter((t) => now - t < 60000); e.day = e.day.filter((t) => now - t < 86400000);
  if (e.min.length >= RATE.perMinute) return Math.max(1, Math.ceil((60000 - (now - e.min[0])) / 1000));
  if (e.day.length >= RATE.perDay) return Math.max(1, Math.ceil((86400000 - (now - e.day[0])) / 1000));
  e.min.push(now); e.day.push(now);
  if (hits.size > 5000) for (const [k, v] of hits) { if (!v.min.length && !v.day.length) hits.delete(k); if (hits.size <= 4000) break; }
  return 0;
}

async function readJson(req) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_BODY_BYTES) throw new HttpError(413, 'too_large', 'Your message is too large.');
  let raw;
  try {
    if (req.body !== undefined && req.body !== null) {              // Vercel may already have parsed the body
      if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
      raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    } else {
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY_BYTES) throw new HttpError(413, 'too_large', 'Your message is too large.'); chunks.push(c); }
      raw = Buffer.concat(chunks).toString('utf8');
    }
    if (raw.length > MAX_BODY_BYTES) throw new HttpError(413, 'too_large', 'Your message is too large.');
    return JSON.parse(raw);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'invalid_json', 'The request was not valid JSON.');
  }
}

function validate(body, providers) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_request', 'Invalid request.');
  const { messages, provider, language, detected } = body;
  if (!Array.isArray(messages) || messages.length < 1) throw new HttpError(400, 'invalid_request', 'No messages were sent.');
  if (messages.length > MAX_MESSAGES) throw new HttpError(400, 'too_many_messages', `Too many messages (max ${MAX_MESSAGES}). Start a new chat.`);
  let total = 0, imageCount = 0; const clean = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object' || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string')
      throw new HttpError(400, 'invalid_request', 'Invalid message format.');
    const content = m.content.replace(/\u0000/g, '').trim();
    const images = [];
    if (m.images !== undefined && m.images !== null) {
      if (!Array.isArray(m.images) || m.role !== 'user') throw new HttpError(400, 'invalid_image', 'Invalid image data.');
      for (const img of m.images) images.push(checkImage(img));
      imageCount += images.length;
      if (imageCount > MAX_IMAGES_PER_REQUEST) throw new HttpError(400, 'too_many_images', `Too many images in one request (max ${MAX_IMAGES_PER_REQUEST}).`);
    }
    if (!content && !images.length) continue;
    if (content.length > MAX_CHARS_PER_MESSAGE) throw new HttpError(400, 'message_too_long', `A message is too long (max ${MAX_CHARS_PER_MESSAGE} characters).`);
    total += content.length;
    const last = clean[clean.length - 1];
    if (last && last.role === m.role) { last.content = (last.content && content) ? last.content + '\n\n' + content : last.content + content; if (images.length) last.images = (last.images || []).concat(images); }
    else clean.push(images.length ? { role: m.role, content, images } : { role: m.role, content });
  }
  if (total > MAX_TOTAL_CHARS) throw new HttpError(400, 'conversation_too_long', 'This conversation is too long. Please start a new chat.');
  if (!clean.length || clean[clean.length - 1].role !== 'user') throw new HttpError(400, 'invalid_request', 'The last message must be from the user.');
  let chosen = providers[0];
  if (provider !== undefined && provider !== null && provider !== '') {
    if (typeof provider !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(provider)) throw new HttpError(400, 'unknown_provider', 'Unknown AI provider.');
    chosen = providers.find((p) => p.id === provider);
    if (!chosen) throw new HttpError(400, 'unknown_provider', 'That AI provider is not configured.');
  }
  let lang = 'auto', det = null;
  if (language !== undefined && language !== null && language !== '') {
    if (typeof language !== 'string' || (language !== 'auto' && !Object.prototype.hasOwnProperty.call(LANGS, language))) throw new HttpError(400, 'unknown_language', 'Unknown language.');
    lang = language;
  }
  if (detected !== undefined && detected !== null && detected !== '') {
    if (typeof detected !== 'string' || !Object.prototype.hasOwnProperty.call(LANGS, detected)) throw new HttpError(400, 'unknown_language', 'Unknown language.');
    det = detected;
  }
  return { messages: clean, provider: chosen, language: lang, detected: det };
}

// An image must be a data URL of a real JPEG, PNG or WebP (checked by its first bytes, not just its label).
const IMG_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
function checkImage(img) {
  if (typeof img !== 'string') throw new HttpError(400, 'invalid_image', 'Invalid image data.');
  if (img.length > MAX_IMAGE_CHARS + 40) throw new HttpError(413, 'image_too_large', 'An image is too large.');
  const m = IMG_RE.exec(img);
  if (!m) throw new HttpError(400, 'invalid_image', 'Only JPG, PNG and WebP images are supported.');
  const head = Buffer.from(m[2].slice(0, 24), 'base64');
  const ok = m[1] === 'image/jpeg' ? head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
    : m[1] === 'image/png' ? head.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    : head.slice(0, 4).toString('latin1') === 'RIFF' && head.slice(8, 12).toString('latin1') === 'WEBP';
  if (!ok) throw new HttpError(400, 'invalid_image', 'That file is not a valid image.');
  return { mime: m[1], data: m[2] };
}

// ---------- upstream request/response per provider type ----------
function buildRequest(p, messages, system) {
  const hasImages = messages.some((m) => m.images && m.images.length);
  const model = hasImages && p.visionModel ? p.visionModel : p.model;
  if (p.type === 'gemini') {
    const parts = (m) => [...(m.images || []).map((i) => ({ inlineData: { mimeType: i.mime, data: i.data } })), ...(m.content ? [{ text: m.content }] : [])];
    return {
      url: `${p.base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': p.key },
      body: { systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: parts(m) })),
        generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS, temperature: 0.7 } },
    };
  }
  return {
    url: `${p.base}/chat/completions`,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
    body: { model, stream: true, max_tokens: MAX_OUTPUT_TOKENS, temperature: 0.7,
      messages: [{ role: 'system', content: system }, ...messages.map((m) => (m.images && m.images.length
        ? { role: m.role, content: [...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } })), ...(m.content ? [{ type: 'text', text: m.content }] : [])] }
        : { role: m.role, content: m.content }))] },
  };
}

function extract(p, obj) {              // -> { text, finish, blocked }
  if (p.type === 'gemini') {
    const c = obj.candidates && obj.candidates[0];
    const parts = (c && c.content && c.content.parts) || [];
    const text = parts.filter((x) => typeof x.text === 'string' && !x.thought).map((x) => x.text).join('');
    const finish = c && c.finishReason;
    const blocked = (obj.promptFeedback && obj.promptFeedback.blockReason) || (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'RECITATION'].includes(finish) ? finish : null);
    return { text, finish, blocked };
  }
  const c = obj.choices && obj.choices[0];
  return { text: (c && c.delta && typeof c.delta.content === 'string') ? c.delta.content : '', finish: c && c.finish_reason, blocked: c && c.finish_reason === 'content_filter' ? 'content_filter' : null };
}

function mapUpstreamError(p, status, bodyText, retryAfterHeader, others, hasImages) {
  const alt = others.map(publicInfo), canSwitch = alt.length > 0;
  const extra = { provider: p.id, canSwitch, alternatives: alt };
  const lower = (bodyText || '').toLowerCase();
  if (status === 429) {
    const ra = Number(retryAfterHeader); if (ra > 0) extra.retryAfter = Math.min(ra, 3600);
    return new HttpError(429, 'quota', `${p.label} free limit is reached (too many requests or daily quota used up).` + (canSwitch ? ' You can switch to another provider.' : ' Please try again later.'), extra);
  }
  if (status === 401 || status === 403 || (status === 400 && lower.includes('api key'))) return new HttpError(502, 'provider_auth', `${p.label} rejected the server's API key. The site owner needs to check the key.`, extra);
  if (status === 404) return new HttpError(502, 'model_unavailable', `The configured ${p.label} model is not available. The site owner needs to check the model name.`, extra);
  if (status === 400 && hasImages) return new HttpError(502, 'image_rejected', `${p.label} could not read this image. Try a different image, or switch provider.`, extra);
  if (status === 400) return new HttpError(502, 'bad_request', `${p.label} could not process this request.`, extra);
  return new HttpError(502, 'provider_down', `${p.label} is having trouble right now. Please try again.`, extra);
}

// ---------- main handler ----------
async function handler(req, res) {
  baseHeaders(res);
  const providers = getProviders();
  try {
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }          // no CORS headers: same-origin only
    if (req.method === 'GET') {
      return sendJson(res, 200, { providers: providers.map(publicInfo), default: providers[0] ? providers[0].id : null, languages: ['auto', ...Object.keys(LANGS)],
        limits: { maxMessageChars: MAX_CHARS_PER_MESSAGE, maxMessages: MAX_MESSAGES, maxImages: MAX_IMAGES_PER_REQUEST } });
    }
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');

    const origin = req.headers.origin;
    if (origin) { let h = ''; try { h = new URL(origin).host; } catch { /* invalid origin */ } if (h !== req.headers.host) throw new HttpError(403, 'forbidden', 'Cross-site requests are not allowed.'); }
    if (req.headers['x-nexora-client'] !== '1') throw new HttpError(403, 'forbidden', 'Request not allowed.');
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json.');
    if (!providers.length) throw new HttpError(503, 'not_configured', 'The AI is not set up yet. The site owner must add an API key on the server.');

    const ip = (String(req.headers['x-forwarded-for'] || '').split(',')[0] || '').trim() || (req.socket && req.socket.remoteAddress) || 'unknown';
    const wait = rateLimit(ip);
    if (wait) throw new HttpError(429, 'rate_limited', `You are sending messages too fast. Please wait ${wait} seconds.`, { retryAfter: wait });

    const { messages, provider, language, detected } = validate(await readJson(req), providers);
    const others = providers.filter((p) => p.id !== provider.id);
    if (messages.some((m) => m.images) && !provider.vision) {
      const alt = others.filter((p) => p.vision).map(publicInfo);
      throw new HttpError(400, 'vision_unsupported', `${provider.label} is not set up to read images on this server.` + (alt.length ? ' Switch to a provider that can.' : ' The site owner has to enable an image-capable model.'),
        { provider: provider.id, canSwitch: alt.length > 0, alternatives: alt });
    }

    const ac = new AbortController(); let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, UPSTREAM_TIMEOUT_MS);
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });                 // user pressed Stop / left: stop paying quota
    try {
      const rq = buildRequest(provider, messages, systemPrompt(language, detected));
      let up;
      try { up = await fetch(rq.url, { method: 'POST', headers: rq.headers, body: JSON.stringify(rq.body), signal: ac.signal }); }
      catch (e) {
        if (timedOut) throw new HttpError(504, 'timeout', 'The AI took too long to answer. Please try again.', { provider: provider.id, canSwitch: others.length > 0, alternatives: others.map(publicInfo) });
        if (ac.signal.aborted) return;                                                   // client left
        throw new HttpError(502, 'provider_down', `Could not reach ${provider.label}. Please try again.`, { provider: provider.id, canSwitch: others.length > 0, alternatives: others.map(publicInfo) });
      }
      if (!up.ok) {
        const txt = (await up.text().catch(() => '')).slice(0, 600);
        console.error('[nexora] upstream error', provider.id, up.status);              // never log keys or user text
        throw mapUpstreamError(provider, up.status, txt, up.headers.get('retry-after'), others, messages.some((m) => m.images));
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      const ev = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
      let sent = false, finish = null, blocked = null, buf = '';
      const dec = new TextDecoder();
      const onLine = (line) => {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim(); if (!payload || payload === '[DONE]') return;
        let obj; try { obj = JSON.parse(payload); } catch { return; }
        const r = extract(provider, obj);
        if (r.text) { sent = true; ev({ t: r.text }); }
        if (r.finish) finish = r.finish; if (r.blocked) blocked = r.blocked;
      };
      try {
        for await (const chunk of up.body) {
          buf += dec.decode(chunk, { stream: true });
          let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
        }
        if (buf) onLine(buf.replace(/\r$/, ''));
      } catch (e) {
        if (ac.signal.aborted && !timedOut) return res.end();
        const code = timedOut ? 'timeout' : 'provider_down';
        ev({ error: { code, message: timedOut ? 'The AI took too long to answer.' : 'The connection to the AI was interrupted.', provider: provider.id, canSwitch: others.length > 0, alternatives: others.map(publicInfo) } });
        return res.end();
      }
      if (!sent) {
        ev({ error: blocked
          ? { code: 'blocked', message: 'The AI could not answer this (safety filter). Try rephrasing your question.', provider: provider.id }
          : { code: 'empty', message: 'The AI returned an empty answer. Please try again.', provider: provider.id, canSwitch: others.length > 0, alternatives: others.map(publicInfo) } });
      } else {
        ev({ done: true, truncated: finish === 'MAX_TOKENS' || finish === 'length' });
      }
      return res.end();
    } finally { clearTimeout(timer); }
  } catch (e) {
    if (e instanceof HttpError) {
      if (res.headersSent) { try { res.write('data: ' + JSON.stringify({ error: { code: e.code, message: e.message } }) + '\n\n'); } catch { /* closed */ } return res.end(); }
      return sendError(res, e);
    }
    console.error('[nexora] unexpected error', e && e.name);
    if (res.headersSent) return res.end();
    return sendJson(res, 500, { error: { code: 'server_error', message: 'Something went wrong on the server. Please try again.' } });
  }
}

module.exports = handler;
module.exports._internals = { validate, getProviders, rateLimit, extract, hits };
