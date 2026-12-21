'use strict';
const __m = {};
__m.markdown = (() => {
// Small, safe Markdown renderer (no libraries). All text is HTML-escaped first,
// only a fixed set of tags is produced, and links are limited to http(s)/mailto.
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(text) {
  const codes = [];
  let t = text.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  t = esc(t);
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  t = t.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g,
    (_, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`);
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
}

function codeBlock(code, lang) {
  return `<div class="code"><div class="code-head"><span>${esc(lang || 'code')}</span>` +
    `<button type="button" class="copy-code" aria-label="Copy code">Copy</button></div>` +
    `<pre><code>${esc(code)}</code></pre></div>`;
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const FENCE_RE = /^\s*(```|~~~)\s*([\w+#.-]*)\s*$/;
const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function buildList(items) {
  let pos = 0;
  function level(ind) {
    const start = pos;
    const tag = items[pos].ord ? 'ol' : 'ul';
    let html = `<${tag}>`;
    while (pos < items.length && items[pos].ind >= ind && (items[pos].ind > ind || items[pos].ord === items[start].ord)) {
      if (items[pos].ind > ind) { html += level(items[pos].ind); continue; }
      html += '<li>' + inline(items[pos].text); pos++;
      if (pos < items.length && items[pos].ind > ind) html += level(items[pos].ind);
      html += '</li>';
    }
    return html + `</${tag}>`;
  }
  let html = '';
  while (pos < items.length) html += level(items[pos].ind);
  return html;
}

function splitRow(row) {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

const startsBlock = (line, next) =>
  FENCE_RE.test(line) || /^#{1,6}\s/.test(line) || HR_RE.test(line) || /^\s*>/.test(line) || LIST_RE.test(line) ||
  (line.includes('|') && next !== undefined && TABLE_SEP.test(next));

function renderMarkdown(src) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = line.match(FENCE_RE))) {            // fenced code (unclosed fence = still streaming)
      const buf = []; i++;
      while (i < lines.length && !lines[i].trim().startsWith(m[1])) buf.push(lines[i++]);
      i++;
      out.push(codeBlock(buf.join('\n'), m[2]));
      continue;
    }
    if (!line.trim()) { i++; continue; }
    if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      const n = Math.min(m[1].length + 1, 6);
      out.push(`<h${n}>${inline(m[2])}</h${n}>`); i++; continue;
    }
    if (HR_RE.test(line)) { out.push('<hr>'); i++; continue; }
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${renderMarkdown(buf.join('\n'))}</blockquote>`); continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = splitRow(line); i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitRow(lines[i++]));
      out.push('<div class="table-wrap"><table><thead><tr>' + head.map((h) => `<th>${inline(h)}</th>`).join('') +
        '</tr></thead><tbody>' + rows.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') +
        '</tbody></table></div>');
      continue;
    }
    if (LIST_RE.test(line)) {
      const items = [];
      while (i < lines.length) {
        let mm = lines[i].match(LIST_RE);
        if (!mm && !lines[i].trim()) {            // blank line inside a list is fine if the list continues
          let j = i; while (j < lines.length && !lines[j].trim()) j++;
          if (j < lines.length && LIST_RE.test(lines[j])) { i = j; mm = lines[i].match(LIST_RE); }
        }
        if (!mm) break;
        items.push({ ind: mm[1].replace(/\t/g, '    ').length, ord: /\d/.test(mm[2]), text: mm[3] });
        i++;
      }
      out.push(buildList(items)); continue;
    }
    const buf = [];                               // paragraph
    while (i < lines.length && lines[i].trim() && (buf.length === 0 || !startsBlock(lines[i], lines[i + 1]))) buf.push(lines[i++]);
    out.push(`<p>${buf.map(inline).join('<br>')}</p>`);
  }
  return out.join('\n');
}

return { renderMarkdown };
})();

__m.db = (() => {
// Local-only storage in IndexedDB. Nothing here ever leaves the device.
// Stores: chats {id,title,createdAt,updatedAt}, messages {id,chatId,role,content,ts,images?}, prefs {key,value}
const DB_NAME = 'nexora', DB_VERSION = 1;
let dbp = null;

const isSupported = () => { try { return typeof indexedDB !== 'undefined' && indexedDB !== null; } catch { return false; } };

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    if (!isSupported()) return reject(new Error('IndexedDB is not available'));
    let r;
    try { r = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { return reject(e); }
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('chats', { keyPath: 'id' }).createIndex('updatedAt', 'updatedAt');
      d.createObjectStore('messages', { keyPath: 'id', autoIncrement: true }).createIndex('chatId', 'chatId');
      d.createObjectStore('prefs', { keyPath: 'key' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('Database blocked by another tab'));
  });
  dbp.catch(() => { dbp = null; });          // allow a retry later
  return dbp;
}

const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

async function run(stores, mode, fn) {
  const db = await open();
  const t = db.transaction(stores, mode);
  const done = new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Transaction aborted')); });
  let out;
  try { out = await fn(t); } catch (e) { try { t.abort(); } catch { /* already finished */ } done.catch(() => {}); throw e; }
  await done;
  return out;
}

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const cleanTitle = (s) => (String(s).replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat');

async function init() {
  await open();
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch { /* best effort */ }
}

async function createChat(title) {
  const now = Date.now();
  const chat = { id: uid(), title: cleanTitle(title), createdAt: now, updatedAt: now };
  await run(['chats'], 'readwrite', (t) => wrap(t.objectStore('chats').add(chat)));
  return chat;
}

async function listChats() {
  const all = await run(['chats'], 'readonly', (t) => wrap(t.objectStore('chats').getAll()));
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

const getChat = (id) => run(['chats'], 'readonly', (t) => wrap(t.objectStore('chats').get(id)));

async function renameChat(id, title) {
  return run(['chats'], 'readwrite', async (t) => {
    const s = t.objectStore('chats'); const c = await wrap(s.get(id)); if (!c) return null;
    c.title = cleanTitle(title); await wrap(s.put(c)); return c;
  });
}

async function addMessage(chatId, { role, content, ts = Date.now(), images }) {
  if (role !== 'user' && role !== 'assistant') throw new Error('Invalid role');
  return run(['chats', 'messages'], 'readwrite', async (t) => {
    const cs = t.objectStore('chats'); const c = await wrap(cs.get(chatId));
    if (!c) throw new Error('Chat not found');
    await wrap(t.objectStore('messages').add({ chatId, role, content: String(content), ts, ...(images && images.length ? { images } : {}) }));
    c.updatedAt = Date.now(); await wrap(cs.put(c)); return c;
  });
}

async function getMessages(chatId) {
  const rows = await run(['messages'], 'readonly', (t) => wrap(t.objectStore('messages').index('chatId').getAll(chatId)));
  return rows.sort((a, b) => a.id - b.id);
}

async function deleteChat(id) {
  return run(['chats', 'messages'], 'readwrite', async (t) => {
    const keys = await wrap(t.objectStore('messages').index('chatId').getAllKeys(id));
    for (const k of keys) await wrap(t.objectStore('messages').delete(k));
    await wrap(t.objectStore('chats').delete(id));
  });
}

const deleteAllChats = () => run(['chats', 'messages'], 'readwrite', async (t) => {
  await wrap(t.objectStore('chats').clear()); await wrap(t.objectStore('messages').clear());
});

// Search chat titles and message text (case-insensitive). Runs entirely on-device.
async function searchChats(query) {
  const q = query.trim().toLowerCase(); if (!q) return listChats();
  const [chats, msgs] = await run(['chats', 'messages'], 'readonly', async (t) =>
    [await wrap(t.objectStore('chats').getAll()), await wrap(t.objectStore('messages').getAll())]);
  const hit = new Set(msgs.filter((m) => m.content.toLowerCase().includes(q)).map((m) => m.chatId));
  return chats.filter((c) => c.title.toLowerCase().includes(q) || hit.has(c.id)).sort((a, b) => b.updatedAt - a.updatedAt);
}

async function getPref(key, fallback = null) {
  const r = await run(['prefs'], 'readonly', (t) => wrap(t.objectStore('prefs').get(key)));
  return r ? r.value : fallback;
}
const setPref = (key, value) => run(['prefs'], 'readwrite', (t) => wrap(t.objectStore('prefs').put({ key, value })));

// Used by "Regenerate": removes the newest message only if it has the given role.
async function deleteLastMessage(chatId, role) {
  return run(['messages', 'chats'], 'readwrite', async (t) => {
    const rows = (await wrap(t.objectStore('messages').index('chatId').getAll(chatId))).sort((a, b) => a.id - b.id);
    const last = rows[rows.length - 1];
    if (last && last.role === role) { await wrap(t.objectStore('messages').delete(last.id)); return true; }
    return false;
  });
}

// ---- Backup (Phase 9) ----
// Everything as plain data: [{id,title,createdAt,updatedAt,messages:[{role,content,ts,images?}]}]
async function exportAll() {
  const [chats, msgs] = await run(['chats', 'messages'], 'readonly', async (t) =>
    [await wrap(t.objectStore('chats').getAll()), await wrap(t.objectStore('messages').getAll())]);
  const by = new Map();
  for (const m of msgs.sort((a, b) => a.id - b.id)) {
    if (!by.has(m.chatId)) by.set(m.chatId, []);
    by.get(m.chatId).push({ role: m.role, content: m.content, ts: m.ts, ...(m.images && m.images.length ? { images: m.images } : {}) });
  }
  return chats.sort((a, b) => a.createdAt - b.createdAt).map((c) => ({ id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messages: by.get(c.id) || [] }));
}

// Adds chats that are not on this device yet. A chat whose id already exists is left untouched (never overwritten).
// One transaction: if anything fails (e.g. storage full) nothing at all is added.
const importChats = (chats) => run(['chats', 'messages'], 'readwrite', async (t) => {
  const cs = t.objectStore('chats'), ms = t.objectStore('messages');
  let added = 0, skipped = 0, messages = 0;
  for (const c of chats) {
    if (await wrap(cs.get(c.id))) { skipped++; continue; }
    await wrap(cs.add({ id: c.id, title: cleanTitle(c.title), createdAt: c.createdAt, updatedAt: c.updatedAt }));
    for (const m of c.messages) { await wrap(ms.add({ chatId: c.id, role: m.role, content: String(m.content), ts: m.ts, ...(m.images && m.images.length ? { images: m.images } : {}) })); messages++; }
    added++;
  }
  return { added, skipped, messages };
});

return { isSupported, cleanTitle, init, createChat, listChats, getChat, renameChat, addMessage, getMessages, deleteChat, deleteAllChats, searchChats, getPref, setPref, deleteLastMessage, exportAll, importChats };
})();

__m.chat = (() => {
// Chat view: message bubbles, streaming updates, copy / regenerate / stop.
// It does not talk to any AI itself. Phase 5 plugs the backend in through the callbacks.
const { renderMarkdown } = __m.markdown;

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0'; document.body.appendChild(ta);
    ta.select(); let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove(); return ok;
  }
}

function createChat({ scroller, list, logo = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+CjxkZWZzPgo8bGluZWFyR3JhZGllbnQgaWQ9ImciIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj4KPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjYTg1NWY3Ii8+PHN0b3Agb2Zmc2V0PSIuNTUiIHN0b3AtY29sb3I9IiMzYjgyZjYiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMyMmQzZWUiLz4KPC9saW5lYXJHcmFkaWVudD4KPC9kZWZzPgo8cmVjdCB3aWR0aD0iNjQiIGhlaWdodD0iNjQiIHJ4PSIxNiIgZmlsbD0iIzBhMGExOCIvPgo8Y2lyY2xlIGN4PSIzMiIgY3k9IjMyIiByPSIyMiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSJ1cmwoI2cpIiBzdHJva2Utd2lkdGg9IjIiIG9wYWNpdHk9Ii41Ii8+CjxwYXRoIGQ9Ik0xOSA0NlYxOGwyNiAyOFYxOCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSJ1cmwoI2cpIiBzdHJva2Utd2lkdGg9IjYiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPgo8Y2lyY2xlIGN4PSI0NSIgY3k9IjE4IiByPSIzIiBmaWxsPSIjMjJkM2VlIi8+Cjwvc3ZnPgo=', onRegenerate = () => {}, onRetry = () => {}, onCopied = () => {}, onMessage = () => {}, onSpeak = null }) {
  const messages = [];            // {role, content, ts}  (saved to IndexedDB in Phase 4)
  let busy = false;
  let bulk = false;               // true while a saved chat is being re-drawn: no scrolling/measuring per message (that made long chats take seconds)

  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  const toBottom = () => { if (!bulk) scroller.scrollTop = scroller.scrollHeight; };

  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }

  function addUser(text, { silent = false, ts = Date.now(), images = [] } = {}) {
    const art = el('article', 'msg user');
    const bubble = el('div', 'bubble');
    for (const src of images) {                           // only our own data:image/ URLs are ever shown
      if (typeof src !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(src)) continue;
      const im = el('img', 'uimg'); im.src = src; im.alt = 'Image you sent'; bubble.appendChild(im);
    }
    if (text) bubble.appendChild(document.createTextNode(text));   // text node: never parsed as HTML
    art.appendChild(bubble);
    list.appendChild(art);
    const rec = { role: 'user', content: text, ts };
    if (images.length) rec.images = images;
    messages.push(rec);
    if (!silent) onMessage(rec);
    toBottom();
    return art;
  }

  function addNotice(text) {
    const n = el('div', 'notice', text); n.setAttribute('role', 'status');
    list.appendChild(n); toBottom(); return n;
  }

  function startAssistant() {
    if (!bulk) list.querySelectorAll('.act-regen, .msg.error').forEach((b) => b.remove());   // only the latest answer can be regenerated
    const art = el('article', 'msg ai streaming');
    const img = el('img', 'avatar'); img.src = logo; img.alt = ''; img.width = 28; img.height = 28;
    const bubble = el('div', 'bubble');
    const md = el('div', 'md');
    md.innerHTML = '<span class="dots" aria-label="Thinking"><i></i><i></i><i></i></span>';
    const actions = el('div', 'actions'); actions.hidden = true;
    bubble.append(md, actions); art.append(img, bubble); list.appendChild(art);
    let text = '', raf = 0, finished = false;
    const record = { role: 'assistant', content: '', ts: Date.now() };
    toBottom();

    function paint() {
      raf = 0; const stick = nearBottom();
      md.innerHTML = text ? renderMarkdown(text) : md.innerHTML;
      if (stick) toBottom();
    }
    function mkBtn(cls, label, onClick) { const b = el('button', 'act ' + cls, label); b.type = 'button'; b.addEventListener('click', onClick); return b; }

    return {
      element: art,
      set(t) { text = t; if (!raf) raf = requestAnimationFrame(paint); },
      get text() { return text; },
      done({ regenerate = true, silent = false, ts } = {}) {
        if (finished) return; finished = true;
        cancelAnimationFrame(raf); md.innerHTML = renderMarkdown(text);
        art.classList.remove('streaming');
        record.content = text; if (ts) record.ts = ts; messages.push(record); if (!silent) onMessage(record);
        const copy = mkBtn('act-copy', 'Copy', async () => {
          const ok = await copyText(text); copy.textContent = ok ? 'Copied' : 'Copy failed';
          setTimeout(() => (copy.textContent = 'Copy'), 1500); onCopied(ok);
        });
        actions.appendChild(copy);
        if (onSpeak) {                              // read aloud: which buttons show depends on art.dataset.speak (CSS)
          const say = (a) => () => onSpeak(a, { element: art, text });
          actions.append(mkBtn('act-listen', 'Listen', say('listen')), mkBtn('act-pause', 'Pause', say('pause')),
            mkBtn('act-resume', 'Resume', say('resume')), mkBtn('act-stop', 'Stop', say('stop')));
        }
        if (regenerate) actions.appendChild(mkBtn('act-regen', 'Regenerate', () => onRegenerate()));
        actions.hidden = false; toBottom();
      },
      stopped() {                                   // user pressed stop: keep what has arrived
        if (text) this.done({ regenerate: true });
        else { art.remove(); }
      },
      fail(msg, { actions: extra = [] } = {}) {      // error: show clearly, offer retry (+ e.g. switch provider)
        cancelAnimationFrame(raf); finished = true; art.classList.remove('streaming'); art.classList.add('error');
        md.innerHTML = ''; md.appendChild(el('p', '', msg));
        actions.appendChild(mkBtn('act-retry', 'Try again', () => { art.remove(); onRetry(); }));
        for (const a of extra) actions.appendChild(mkBtn('act-switch', a.label, () => { art.remove(); a.onClick(); }));
        actions.hidden = false; toBottom();
      },
    };
  }

  // Copy button inside code blocks (event delegation)
  list.addEventListener('click', async (e) => {
    const b = e.target.closest('.copy-code'); if (!b) return;
    const code = b.closest('.code').querySelector('code').textContent;
    const ok = await copyText(code); b.textContent = ok ? 'Copied' : 'Failed';
    setTimeout(() => (b.textContent = 'Copy'), 1500);
  });

  return {
    addUser, addNotice, startAssistant,
    clear() { list.innerHTML = ''; messages.length = 0; busy = false; },
    // Show saved messages again (does not re-save them)
    restore(saved) {
      list.innerHTML = ''; messages.length = 0; busy = false;
      const lastAi = saved.map((m) => m.role).lastIndexOf('assistant');
      bulk = true;
      try {
        saved.forEach((m, i) => {
          if (m.role === 'user') addUser(m.content, { silent: true, ts: m.ts, images: m.images || [] });
          else { const h = startAssistant(); h.set(m.content); h.done({ regenerate: i === saved.length - 1 && i === lastAi, silent: true, ts: m.ts }); }
        });
      } finally { bulk = false; }
      toBottom();
    },
    removeLastAssistant() { const a = [...list.querySelectorAll('.msg.ai')].pop(); if (a) a.remove(); const i = messages.map((m) => m.role).lastIndexOf('assistant'); if (i > -1) messages.splice(i, 1); },
    get messages() { return messages; },
    get busy() { return busy; }, set busy(v) { busy = !!v; },
    get isEmpty() { return list.children.length === 0; },
  };
}

return { copyText, createChat };
})();

__m.history = (() => {
// Sidebar chat list: open, rename, delete, search. All text is inserted with textContent (no HTML injection).
function confirmBox({ title, message, yes = 'Delete' }) {
  const box = document.getElementById('confirm');
  box.querySelector('#cfTitle').textContent = title;
  box.querySelector('#cfMsg').textContent = message;
  const y = box.querySelector('#cfYes'), n = box.querySelector('#cfNo');
  y.textContent = yes; box.hidden = false; n.focus();
  return new Promise((resolve) => {
    const finish = (v) => { box.hidden = true; y.onclick = n.onclick = box.onclick = null; document.removeEventListener('keydown', onKey, true); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(false); } };
    document.addEventListener('keydown', onKey, true);
    y.onclick = () => finish(true); n.onclick = () => finish(false);
    box.onclick = (e) => { if (e.target === box) finish(false); };
  });
}

function createHistory({ listEl, searchEl, deleteAllEl, db, onOpen, onDeleted, onDeletedAll, onError }) {
  let activeId = null, query = '', seq = 0, unavailableMsg = '';

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const fmt = (ts) => new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  function paint(chats) {
    listEl.innerHTML = '';
    deleteAllEl.hidden = !!unavailableMsg || (chats.length === 0 && !query);
    if (!chats.length) {
      listEl.appendChild(el('p', 'empty', unavailableMsg || (query ? 'No chats match your search.' : 'No chats yet. Your conversations will appear here and stay on this device.')));
      return;
    }
    for (const c of chats) {
      const row = el('div', 'chat-item' + (c.id === activeId ? ' active' : '')); row.dataset.id = c.id;
      const open = el('button', 'ci-open', c.title); open.type = 'button'; open.title = `${c.title}\n${fmt(c.updatedAt)}`;
      const ren = el('button', 'ci-btn ci-rename', '\u270E'); ren.type = 'button'; ren.setAttribute('aria-label', 'Rename chat');
      const del = el('button', 'ci-btn ci-del', '\u{1F5D1}'); del.type = 'button'; del.setAttribute('aria-label', 'Delete chat');
      open.addEventListener('click', () => onOpen(c.id));
      ren.addEventListener('click', () => startRename(row, c, open));
      del.addEventListener('click', async () => {
        const ok = await confirmBox({ title: 'Delete this chat?', message: `"${c.title}" will be removed from this device. This cannot be undone.` });
        if (!ok) return;
        try { await db.deleteChat(c.id); } catch (e) { onError(e); return; }
        if (c.id === activeId) activeId = null;
        onDeleted(c.id); refresh();
      });
      row.append(open, ren, del); listEl.appendChild(row);
    }
  }

  function startRename(row, chat, openBtn) {
    const input = el('input', 'ci-edit'); input.type = 'text'; input.maxLength = 60; input.value = chat.title;
    input.setAttribute('aria-label', 'Chat name');
    row.replaceChild(input, openBtn); input.focus(); input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true;
      if (save && input.value.trim() && input.value.trim() !== chat.title) {
        try { await db.renameChat(chat.id, input.value); } catch (e) { onError(e); }
      }
      refresh();
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.stopPropagation(); finish(false); } });
    input.addEventListener('blur', () => finish(true));
  }

  async function refresh() {
    if (unavailableMsg) return paint([]);
    const mine = ++seq;
    try {
      const chats = query ? await db.searchChats(query) : await db.listChats();
      if (mine === seq) paint(chats);                 // ignore stale results
    } catch (e) { onError(e); }
  }

  let timer;
  searchEl.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { query = searchEl.value.trim(); refresh(); }, 180); });

  deleteAllEl.addEventListener('click', async () => {
    const ok = await confirmBox({ title: 'Delete ALL chats?', message: 'Every chat on this device will be permanently deleted. Export a backup first if you want to keep them.', yes: 'Delete all' });
    if (!ok) return;
    try { await db.deleteAllChats(); } catch (e) { onError(e); return; }
    activeId = null; onDeletedAll(); refresh();
  });

  return {
    refresh,
    setActive(id) { activeId = id; listEl.querySelectorAll('.chat-item').forEach((r) => r.classList.toggle('active', r.dataset.id === id)); },
    setUnavailable(msg) { unavailableMsg = msg; refresh(); },
  };
}

return { confirmBox, createHistory };
})();

__m.orb = (() => {
// Orb controller. Other modules (voice in Phase 7, chat in Phase 5) will call setState()/setLevel().
const LABELS = { idle: 'Ready', listening: 'Listening...', processing: 'Thinking...', speaking: 'Speaking...' };
const STATES = Object.keys(LABELS);

const orb = document.getElementById('orb');
const status = document.getElementById('orbStatus');
let tapEl;

function setState(state) {
  if (!LABELS[state]) return;
  orb.dataset.state = state;
  status.textContent = LABELS[state];
  if (state !== 'listening') setLevel(0);
}
const getState = () => orb.dataset.state;

// level: 0..1 microphone volume; Phase 7 will feed real audio levels here.
function setLevel(v) { orb.style.setProperty('--level', Math.max(0, Math.min(1, v)).toFixed(2)); }

function ripple() {
  if (!tapEl) { tapEl = document.createElement('span'); tapEl.className = 'tap'; orb.appendChild(tapEl); }
  tapEl.classList.remove('go'); void tapEl.offsetWidth; tapEl.classList.add('go');
}

// Orb leans slightly toward the pointer (cheap, only on devices with a fine pointer).
if (matchMedia('(pointer:fine)').matches) {
  addEventListener('pointermove', (e) => {
    const r = orb.getBoundingClientRect();
    const dx = (e.clientX - (r.left + r.width / 2)) / innerWidth;
    const dy = (e.clientY - (r.top + r.height / 2)) / innerHeight;
    orb.style.setProperty('--tx', (dx * 2).toFixed(2));
    orb.style.setProperty('--ty', (dy * 2).toFixed(2));
  }, { passive: true });
}

// Pause animations when the tab is hidden to save battery.
document.addEventListener('visibilitychange', () => {
  orb.style.animationPlayState = document.hidden ? 'paused' : 'running';
});

return { STATES, setState, getState, setLevel, ripple };
})();

__m.api = (() => {
// Talks to our own backend (/api/chat). No API keys ever exist in the browser.
class ApiError extends Error {
  constructor(info) { super(info.message || 'Something went wrong.'); this.name = 'ApiError'; Object.assign(this, info); }
}
const H = { 'x-nexora-client': '1' };

async function getProviders() {
  try {
    const r = await fetch('/api/chat', { headers: H });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j.providers) ? j : null;
  } catch { return null; }
}

// Streams the answer; calls onText(chunk) for each piece. Resolves with { truncated }.
async function streamChat({ messages, provider, language, detected, signal, onText }) {
  let resp;
  try {
    resp = await fetch('/api/chat', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ messages, provider, language, detected }), signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError({ code: 'network', message: navigator.onLine ? 'Could not reach the server. Please try again.' : 'You are offline. AI answers need an internet connection.' });
  }
  if (!resp.ok) {
    let info = null; try { info = (await resp.json()).error; } catch { /* not JSON */ }
    if (!info) info = resp.status === 404
      ? { code: 'no_backend', message: 'The AI backend was not found. It must be deployed together with this page (see the deploy guide).' }
      : { code: 'server', message: `Server error (${resp.status}). Please try again.` };
    throw new ApiError(info);
  }
  const reader = resp.body.getReader(), dec = new TextDecoder();
  let buf = '', finished = false, truncated = false;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i).split('\n').find((l) => l.startsWith('data:')); buf = buf.slice(i + 2);
        if (!line) continue;
        let d; try { d = JSON.parse(line.slice(5)); } catch { continue; }
        if (typeof d.t === 'string') onText(d.t);
        else if (d.error) throw new ApiError(d.error);
        else if (d.done) { finished = true; truncated = !!d.truncated; }
      }
    }
  } catch (e) {
    if (e instanceof ApiError || (e && e.name === 'AbortError')) throw e;
    throw new ApiError({ code: 'interrupted', message: 'The connection was interrupted.' });
  }
  if (!finished) throw new ApiError({ code: 'interrupted', message: 'The connection was interrupted before the answer finished.' });
  return { truncated };
}

return { ApiError, getProviders, streamChat };
})();

__m.lang = (() => {
// Language detection (runs on the device, nothing is sent anywhere for this) + the list of languages.
// The backend has the same ids in its allowlist (api/chat.js); a test keeps both lists in sync.
const LANGUAGES = [
  { id: 'auto', label: 'Auto-detect' }, { id: 'en', label: 'English' }, { id: 'hi', label: '\u0939\u093F\u0928\u094D\u0926\u0940 (Hindi)' },
  { id: 'hinglish', label: 'Hinglish' }, { id: 'bn', label: '\u09AC\u09BE\u0982\u09B2\u09BE (Bengali)' }, { id: 'mr', label: '\u092E\u0930\u093E\u0920\u0940 (Marathi)' },
  { id: 'ta', label: '\u0BA4\u0BAE\u0BBF\u0BB4\u0BCD (Tamil)' }, { id: 'te', label: '\u0C24\u0C46\u0C32\u0C41\u0C17\u0C41 (Telugu)' },
  { id: 'gu', label: '\u0A97\u0AC1\u0A9C\u0AB0\u0ABE\u0AA4\u0AC0 (Gujarati)' }, { id: 'kn', label: '\u0C95\u0CA8\u0CCD\u0CA8\u0CA1 (Kannada)' },
  { id: 'pa', label: '\u0A2A\u0A70\u0A1C\u0A3E\u0A2C\u0A40 (Punjabi)' }, { id: 'ur', label: '\u0627\u0631\u062F\u0648 (Urdu)' },
];
const langLabel = (id) => (LANGUAGES.find((l) => l.id === id) || { label: id }).label.replace(/^.*\((.*)\)$/, '$1');

// Script ranges for non-Latin languages. Devanagari is reported as Hindi (Marathi uses the same script).
const SCRIPTS = [
  ['hi', /[\u0900-\u097F]/g], ['bn', /[\u0980-\u09FF]/g], ['pa', /[\u0A00-\u0A7F]/g], ['gu', /[\u0A80-\u0AFF]/g],
  ['ta', /[\u0B80-\u0BFF]/g], ['te', /[\u0C00-\u0C7F]/g], ['kn', /[\u0C80-\u0CFF]/g], ['ur', /[\u0600-\u06FF\u0750-\u077F]/g],
];

// Hindi words written in English letters. Words that are also normal English (to, me, main, par, so, do, the, is...) are left out on purpose.
// STRONG words are almost never English, so one of them is enough. WEAK words need a second hit (or a very short message).
const STRONG = new Set(('hai hain hoon hoga hogi honge nahi nahin nhi kya kaise kaisa kaisi kyun kyu kab kaun kahan kitna kitne kitni ' +
  'mujhe mera meri mere tumhe tumhara tumhari aapko aapka aapki aapke humein hamara hamari karo karna karne karta karti kijiye karein ' +
  'batao bataiye samjhao samjhaiye samjha samjhe chahiye chahta chahti bhai yaar dost shayari matlab shukriya dhanyavad namaste ' +
  'accha achha theek thik bahut bohot lekin magar toh kuch sawal jawab abhi jaldi').split(/\s+/));
const WEAK = new Set(('hu ho tha thi raha rahi rahe tum aap hum unka unki iska iski uska uski ko ka ki ke se mein ye yeh woh wo yahan wahan ' +
  'koi sab sabhi aur bhi sirf bas likho likhna likhte likh bata jao jaao jaana jana aana aao aaya gaya gayi diya liya lo dena lena ek ' +
  'milega milta mil kaam paisa paise ghar log din raat kal aaj pehle pahle baad phir fir wala wali wale nai nayi naya purana sahi galat dhire').split(/\s+/));

function detectLanguage(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const letters = (t.match(/\p{L}/gu) || []).length;
  if (!letters) return null;                                    // only numbers / symbols / emoji
  let best = null, bestN = 0;
  for (const [id, re] of SCRIPTS) { const n = (t.match(re) || []).length; if (n > bestN) { best = id; bestN = n; } }
  if (best && bestN / letters >= 0.3) return best;              // mostly non-Latin script
  const words = t.toLowerCase().match(/[a-z]+/g) || [];
  if (!words.length) return best;
  const strong = new Set(words.filter((w) => STRONG.has(w))).size, weak = new Set(words.filter((w) => WEAK.has(w))).size;
  if (strong >= 1 || weak >= 2 || (weak >= 1 && words.length <= 3)) return 'hinglish';
  return 'en';
}

return { LANGUAGES, langLabel, detectLanguage };
})();

__m.voice = (() => {
// Voice: speech-to-text (mic) and text-to-speech (read aloud) using the browser's own engines.
// Nothing here is faked: if the browser has no support, canListen / canSpeak are false and the UI says so.
// NOTE: in Chrome the speech recogniser sends the audio to Google's servers, so it needs internet.
const { detectLanguage } = __m.lang;

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const canListen = !!SR;
const canSpeak = !!window.speechSynthesis && typeof window.SpeechSynthesisUtterance === 'function';

// Language ids (same ids as lang.js) -> BCP-47 tags.
const TTS_TAGS = { en: 'en-IN', hi: 'hi-IN', hinglish: 'en-IN', bn: 'bn-IN', mr: 'mr-IN', ta: 'ta-IN', te: 'te-IN', gu: 'gu-IN', kn: 'kn-IN', pa: 'pa-IN', ur: 'ur-PK' };
const ttsTag = (id) => TTS_TAGS[id] || 'en-IN';
const recogTag = (id) => (id === 'hinglish' ? 'hi-IN' : TTS_TAGS[id] || 'hi-IN');   // Roman-Hindi speech is recognised as Hindi

// ---------------- Speech to text ----------------
let rec = null;
const isListening = () => !!rec;

const ERRORS = {
  'not-allowed': 'Microphone permission is blocked. In Chrome tap the lock icon next to the address, open Permissions, allow Microphone, then try again.',
  'service-not-allowed': 'Microphone permission is blocked. In Chrome tap the lock icon next to the address, open Permissions, allow Microphone, then try again.',
  'no-speech': "I didn't hear anything. Tap the mic and speak again.",
  'audio-capture': 'No microphone was found, or another app is using it.',
  network: 'Voice recognition needs an internet connection. Please check your network.',
  'language-not-supported': 'This browser cannot recognise that language by voice. Choose another Preferred language in Settings.',
  'start-failed': 'Could not start the microphone. Please try again.',
};
const describeError = (code) => ERRORS[code] || `Voice input stopped (${code}).`;

// onText(finalText, interimText) while talking; onEnd({text, error}) once, when listening has finished.
function startListening({ lang, onText, onEnd }) {
  if (!SR) { onEnd({ text: '', error: 'start-failed' }); return; }
  let fin = '', interim = '', error = null, ended = false;
  const finish = () => { if (ended) return; ended = true; rec = null; onEnd({ text: (fin + interim).trim(), error }); };
  try {
    const r = new SR();
    r.lang = lang; r.interimResults = true; r.continuous = false; r.maxAlternatives = 1;
    r.onresult = (e) => {
      fin = ''; interim = '';
      for (let i = 0; i < e.results.length; i++) { const res = e.results[i]; if (res.isFinal) fin += res[0].transcript; else interim += res[0].transcript; }
      onText(fin, interim);
    };
    r.onerror = (e) => { if (e.error !== 'aborted') error = e.error; };
    r.onend = finish;
    rec = r; r.start();
  } catch { rec = null; error = 'start-failed'; finish(); }
}
function stopListening() { if (rec) try { rec.stop(); } catch { /* already stopped */ } }     // keeps what was heard
function abortListening() { if (rec) try { rec.abort(); } catch { /* already stopped */ } }  // drops the session

// ---------------- Text to speech ----------------
const cfg = { rate: 1, voiceURI: 'auto' };
const getVoices = () => (canSpeak ? speechSynthesis.getVoices() : []);
function onVoicesChanged(cb) {
  if (!canSpeak) return;
  speechSynthesis.addEventListener('voiceschanged', cb);
  setTimeout(cb, 800);                       // some Android builds never fire the event
}

const norm = (t) => String(t || '').replace('_', '-').toLowerCase();
function findVoice(tag) {
  const vs = getVoices(); if (!vs.length) return null;
  if (cfg.voiceURI !== 'auto') { const chosen = vs.find((v) => v.voiceURI === cfg.voiceURI); if (chosen) return chosen; }
  const t = norm(tag), base = t.split('-')[0];
  return vs.find((v) => norm(v.lang) === t) || vs.find((v) => norm(v.lang).split('-')[0] === base) || null;
}

// Turn markdown into text that sounds natural when read out.
function cleanForSpeech(md) {
  return String(md)
    .replace(/```[\s\S]*?```/g, ' (code block skipped). ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' link ')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, '')
    .replace(/\|/g, ', ')
    .replace(/(\*\*|__|\*|_|~~)/g, '')
    .replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '. ').replace(/\n/g, ' ')
    .trim();
}

// Short pieces: long utterances get cut off by some Chrome versions, and it lets pause/resume work everywhere.
function chunkText(text, max = 180) {
  const parts = text.match(/[^.!?।\n]+[.!?।]*\s*/g) || [];
  const out = []; let cur = '';
  const push = (s) => { s = s.trim(); if (s) out.push(s); };
  for (const p of parts) {
    if (p.length > max) {                    // very long sentence: split on commas / spaces
      push(cur); cur = '';
      let rest = p;
      while (rest.length > max) {
        let cut = rest.lastIndexOf(',', max); if (cut < max / 2) cut = rest.lastIndexOf(' ', max); if (cut < 1) cut = max;
        push(rest.slice(0, cut + 1)); rest = rest.slice(cut + 1);
      }
      cur = rest;
    } else if ((cur + p).length > max) { push(cur); cur = p; }
    else cur += p;
  }
  push(cur);
  return out;
}

let cur = null;      // {chunks, idx, tag, voice, tok, state, onState, onError, u}
const isSpeaking = () => !!cur;

function playFrom(s) {
  if (cur !== s) return;
  if (s.idx >= s.chunks.length) { cur = null; s.onState('idle'); return; }
  const tok = ++s.tok;
  const u = new SpeechSynthesisUtterance(s.chunks[s.idx]);
  s.u = u;                                    // keep a reference: Chrome can garbage-collect it mid-speech
  u.lang = s.voice ? s.voice.lang : s.tag;
  if (s.voice) u.voice = s.voice;
  u.rate = cfg.rate;
  u.onend = () => { if (cur !== s || s.tok !== tok) return; s.idx++; playFrom(s); };
  u.onerror = (e) => {
    if (cur !== s || s.tok !== tok || e.error === 'interrupted' || e.error === 'canceled') return;
    cur = null; s.onState('idle');
    s.onError(e.error === 'not-allowed' ? 'The browser blocked speech. Tap Listen again.'
      : e.error === 'language-unavailable' ? 'No voice for this language is installed. Add one in Android Settings > Text-to-speech.'
      : 'Could not read this aloud on this device.');
  };
  speechSynthesis.speak(u);
}

// Start reading `text` (markdown). langId is a lang.js id; onState gets 'speaking' | 'paused' | 'idle'.
function speak(text, { langId, onState = () => {}, onError = () => {} } = {}) {
  stop();
  if (!canSpeak) { onError('Reading aloud is not supported in this browser.'); return false; }
  const chunks = chunkText(cleanForSpeech(text));
  if (!chunks.length) { onError('There is nothing to read aloud.'); return false; }
  const id = langId || detectLanguage(text) || 'en', tag = ttsTag(id), voice = findVoice(tag);
  if (!voice && getVoices().length && cfg.voiceURI === 'auto') onError(`No ${tag} voice found on this device, so the default voice is used. You can add one in Android Settings > Text-to-speech.`);
  const s = { chunks, idx: 0, tag, voice, tok: 0, state: 'speaking', onState, onError, u: null };
  cur = s; onState('speaking');
  setTimeout(() => playFrom(s), 60);          // cancel() then speak() immediately can drop the first utterance
  return true;
}
function pause() {                      // cancel + remember the sentence: works on Android where pause() is unreliable
  const s = cur; if (!s || s.state !== 'speaking') return;
  s.tok++; s.state = 'paused'; speechSynthesis.cancel(); s.onState('paused');
}
function resume() {
  const s = cur; if (!s || s.state !== 'paused') return;
  s.state = 'speaking'; s.onState('speaking'); setTimeout(() => playFrom(s), 60);
}
function stop() {
  const s = cur; if (!s) { if (canSpeak) speechSynthesis.cancel(); return; }
  cur = null; s.tok++; speechSynthesis.cancel(); s.onState('idle');
}

return { canListen, canSpeak, ttsTag, recogTag, isListening, describeError, startListening, stopListening, abortListening, cfg, getVoices, onVoicesChanged, findVoice, cleanForSpeech, chunkText, isSpeaking, speak, pause, resume, stop };
})();

__m.image = (() => {
// Image picking: checks the file, shrinks it on the phone, returns a JPEG data URL ready to send.
// Shrinking keeps uploads small (fast, and inside the free limits) and drops photo metadata such as GPS location.
const ACCEPT = 'image/jpeg,image/png,image/webp';
const MAX_FILE_BYTES = 12 * 1024 * 1024;     // the original file the user picks
const MAX_DATAURL_CHARS = 1300000;           // what we actually send (server limit is 1.4 million)
const STEPS = [[1280, 0.82], [1280, 0.7], [1024, 0.65], [800, 0.6], [640, 0.55]];

class ImageError extends Error { constructor(m) { super(m); this.name = 'ImageError'; } }

// Real type from the first bytes, not from the file name.
async function sniffType(file) {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

async function decode(file) {
  if (typeof createImageBitmap === 'function') {
    try { const bmp = await createImageBitmap(file); return { src: bmp, w: bmp.width, h: bmp.height, free: () => bmp.close && bmp.close() }; } catch { /* fall back below */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('decode')); i.src = url; });
    return { src: img, w: img.naturalWidth, h: img.naturalHeight, free: () => {} };
  } finally { URL.revokeObjectURL(url); }
}

async function prepareImage(file) {
  if (!file) throw new ImageError('No image was selected.');
  if (!file.size) throw new ImageError('That file is empty.');
  if (file.size > MAX_FILE_BYTES) throw new ImageError(`That image is too big (${(file.size / 1048576).toFixed(1)} MB). Please pick one under 12 MB.`);
  const type = await sniffType(file);
  if (!type) throw new ImageError('Only JPG, PNG and WebP images are supported (HEIC, GIF and other formats are not).');
  let d;
  try { d = await decode(file); } catch { throw new ImageError('This image could not be opened. It may be damaged.'); }
  if (!d.w || !d.h) throw new ImageError('This image could not be opened. It may be damaged.');
  try {
    for (const [side, q] of STEPS) {
      const k = Math.min(1, side / Math.max(d.w, d.h));
      const w = Math.max(1, Math.round(d.w * k)), h = Math.max(1, Math.round(d.h * k));
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(d.src, 0, 0, w, h);   // white behind transparent PNGs
      const dataUrl = c.toDataURL('image/jpeg', q);
      if (!dataUrl.startsWith('data:image/jpeg') || dataUrl.length < 100) throw new ImageError('This browser could not prepare the image.');
      if (dataUrl.length <= MAX_DATAURL_CHARS) return { dataUrl, mime: 'image/jpeg', w, h, bytes: Math.round(dataUrl.length * 0.75), name: file.name || 'image', origType: type, origBytes: file.size };
    }
    throw new ImageError('This image is too detailed to send. Try a smaller picture or a screenshot.');
  } finally { d.free(); }
}

return { ACCEPT, MAX_FILE_BYTES, MAX_DATAURL_CHARS, ImageError, sniffType, prepareImage };
})();

__m.theme = (() => {
// Colour themes. The choice is remembered in localStorage (read by a tiny script in <head> so the page never flashes the wrong colours)
// and in IndexedDB prefs. "auto" follows the phone's light/dark setting.
const THEMES = [
  { id: 'cyber', label: 'Cyber (dark)' },
  { id: 'ocean', label: 'Ocean (dark)' },
  { id: 'light', label: 'Light' },
  { id: 'auto', label: 'Auto (match phone)' },
];
const BAR = { cyber: '#07070f', ocean: '#05111a', light: '#f3f4ff' };    // browser address-bar colour
const mq = window.matchMedia ? matchMedia('(prefers-color-scheme: light)') : null;
let choice = 'cyber';
try { const s = localStorage.getItem('nexora-theme'); if (THEMES.some((t) => t.id === s)) choice = s; } catch { /* storage blocked */ }

const getTheme = () => choice;
function applyTheme(id) {
  choice = THEMES.some((t) => t.id === id) ? id : 'cyber';
  const real = choice === 'auto' ? (mq && mq.matches ? 'light' : 'cyber') : choice;
  document.documentElement.setAttribute('data-theme', real);
  const meta = document.querySelector('meta[name="theme-color"]'); if (meta) meta.setAttribute('content', BAR[real]);
  try { localStorage.setItem('nexora-theme', choice); } catch { /* storage blocked */ }
  return real;
}
if (mq && mq.addEventListener) mq.addEventListener('change', () => { if (choice === 'auto') applyTheme('auto'); });

return { THEMES, getTheme, applyTheme };
})();

__m.backup = (() => {
// Backup file format + strict validation. A backup is a plain JSON file the user keeps; importing it must never be able to
// run code, overwrite existing chats, or smuggle in odd data. Everything is checked field by field and rebuilt from scratch.
const BACKUP_APP = 'nexora-ai';
const BACKUP_FORMAT = 1;
class BackupError extends Error { constructor(m) { super(m); this.name = 'BackupError'; } }
const MAX_BACKUP_BYTES = 120 * 1024 * 1024;
const L = { chats: 2000, msgsPerChat: 5000, msgsTotal: 50000, content: 100000, title: 60, imageChars: 2000000, imagesPerMsg: 3 };
const IMG = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;       // no SVG, no remote URLs
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const num = (x, fallback) => (typeof x === 'number' && Number.isFinite(x) && x > 0 && x < 4102444800000 ? Math.floor(x) : fallback);

function parseBackup(text) {
  if (typeof text !== 'string' || text.length > MAX_BACKUP_BYTES) throw new BackupError('That file is too large to be a NEXORA AI backup.');
  let data;
  try { data = JSON.parse(text); } catch { throw new BackupError('That file is not a valid backup (it is not readable JSON).'); }
  if (!isObj(data) || data.app !== BACKUP_APP) throw new BackupError('That is not a NEXORA AI backup file.');
  if (data.format !== BACKUP_FORMAT) throw new BackupError('This backup was made by a different version and cannot be read.');
  if (!Array.isArray(data.chats)) throw new BackupError('The backup file is damaged (no chat list).');
  if (data.chats.length > L.chats) throw new BackupError(`The backup has too many chats (max ${L.chats}).`);
  const now = Date.now(), seen = new Set(), chats = [], counts = { chats: 0, messages: 0, images: 0, duplicatesInFile: 0 };
  data.chats.forEach((c, ci) => {
    const where = `chat ${ci + 1}`;
    if (!isObj(c) || typeof c.id !== 'string' || !ID.test(c.id)) throw new BackupError(`The backup file is damaged (${where} has an invalid id).`);
    if (!Array.isArray(c.messages)) throw new BackupError(`The backup file is damaged (${where} has no messages list).`);
    if (c.messages.length > L.msgsPerChat) throw new BackupError(`${where} has too many messages.`);
    if (seen.has(c.id)) { counts.duplicatesInFile++; return; }
    seen.add(c.id);
    const messages = [];
    c.messages.forEach((m, mi) => {
      if (!isObj(m) || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') throw new BackupError(`The backup file is damaged (message ${mi + 1} in ${where}).`);
      const content = m.content.replace(/\u0000/g, '');
      if (content.length > L.content) throw new BackupError(`A message in ${where} is too long.`);
      let images;
      if (m.images !== undefined) {
        if (!Array.isArray(m.images) || m.role !== 'user' || m.images.length > L.imagesPerMsg) throw new BackupError(`The backup file is damaged (images in ${where}).`);
        for (const im of m.images) if (typeof im !== 'string' || im.length > L.imageChars || !IMG.test(im)) throw new BackupError(`The backup contains an image that is not a safe JPG, PNG or WebP (${where}).`);
        if (m.images.length) images = m.images.slice();
      }
      if (!content.trim() && !images) return;                      // nothing to show: drop
      messages.push(images ? { role: m.role, content, ts: num(m.ts, now), images } : { role: m.role, content, ts: num(m.ts, now) });
      counts.messages++; if (images) counts.images += images.length;
      if (counts.messages > L.msgsTotal) throw new BackupError(`The backup has too many messages (max ${L.msgsTotal}).`);
    });
    const title = (typeof c.title === 'string' ? c.title : '').replace(/\s+/g, ' ').trim().slice(0, L.title) || 'Imported chat';
    const createdAt = num(c.createdAt, now), updatedAt = num(c.updatedAt, createdAt);
    chats.push({ id: c.id, title, createdAt, updatedAt, messages });
    counts.chats++;
  });
  return { chats, counts };
}

return { BACKUP_APP, BACKUP_FORMAT, BackupError, MAX_BACKUP_BYTES, parseBackup };
})();

__m.pwa = (() => {
// Phase 10: installable app (PWA) + offline shell. Nothing here touches chats, keys or the AI API.
let deferred = null;           // the browser's "install" prompt, kept until the user taps Install
let listener = () => {};

const isStandalone = () => {
  try { return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; } catch (e) { return false; }
};

// 'installed' (running as an app) | 'ready' (browser can show its install prompt now) | 'manual' (use the browser menu)
const installState = () => (isStandalone() ? 'installed' : deferred ? 'ready' : 'manual');

function initPwa(onChange) {
  listener = onChange;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; listener(installState()); });
  window.addEventListener('appinstalled', () => { deferred = null; listener('installed'); });
  try { matchMedia('(display-mode: standalone)').addEventListener('change', () => listener(installState())); } catch (e) { /* old browser */ }
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    const reg = () => navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => console.warn('Offline mode not available:', e && e.message));
    if (document.readyState === 'complete') reg(); else window.addEventListener('load', reg, { once: true });
  }
  listener(installState());
}

async function promptInstall() {
  if (!deferred) return 'unavailable';
  const e = deferred; deferred = null;       // a prompt can only be used once
  try { await e.prompt(); const r = await e.userChoice; return r && r.outcome === 'accepted' ? 'accepted' : 'dismissed'; }
  catch (err) { return 'unavailable'; }
  finally { listener(installState()); }
}

return { isStandalone, installState, initPwa, promptInstall };
})();

__m.app = (() => {
// UI behaviour + chat flow + voice + image attachments.
const { setState, ripple } = __m.orb;
const { createChat } = __m.chat;
const db = __m.db;
const { createHistory, confirmBox } = __m.history;
const { streamChat, getProviders, ApiError } = __m.api;
const { LANGUAGES, detectLanguage, langLabel } = __m.lang;
const voice = __m.voice;
const { prepareImage, ImageError } = __m.image;
const { THEMES, applyTheme, getTheme } = __m.theme;
const { initPwa, promptInstall, installState } = __m.pwa;
const { parseBackup, BackupError, BACKUP_APP, BACKUP_FORMAT, MAX_BACKUP_BYTES } = __m.backup;
const $ = (id) => document.getElementById(id);

const sidebar = $('sidebar'), scrim = $('scrim'), settings = $('settings'), input = $('input');

function openDrawer() { sidebar.classList.add('open'); scrim.hidden = false; }
function closeDrawer() { sidebar.classList.remove('open'); scrim.hidden = true; }
function openSettings() { closeDrawer(); settings.hidden = false; scrim.hidden = false; $('closeSettings').focus(); }
function closeSettings() { settings.hidden = true; if (!sidebar.classList.contains('open')) scrim.hidden = true; }

$('openDrawer').addEventListener('click', openDrawer);
$('closeDrawer').addEventListener('click', closeDrawer);
scrim.addEventListener('click', () => { closeDrawer(); closeSettings(); });
$('openSettings').addEventListener('click', openSettings);
$('openSettingsTop').addEventListener('click', openSettings);
$('closeSettings').addEventListener('click', closeSettings);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSettings(); closeDrawer(); } });

let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 2200);
}

// Auto-growing textarea
input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; });


// Animation preview buttons (only visual; they do not fake voice or AI)
$('preview').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-s]'); if (!b) return;
  setState(b.dataset.s);
  $('preview').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
});

// Suggestion chips fill the input (they do not send anything)
$('chips').addEventListener('click', (e) => {
  const c = e.target.closest('.chip'); if (!c) return;
  input.value = c.textContent; input.dispatchEvent(new Event('input')); input.focus();
});


// ---- Chat view ----
let currentChatId = null, saveQueue = Promise.resolve(), dbOk = false;
let micLangReady = false;
let aborter = null, provider = '', langPref = 'auto', providerList = null;

const chat = createChat({
  scroller: $('chat'), list: $('messages'),
  onRegenerate: () => regenerate(),
  onRetry: () => generate(),                    // after an error the user message is still last, so just ask again
  onMessage: (rec) => save(rec),
  onSpeak: voice.canSpeak ? (action, { element, text }) => {
    if (action === 'listen') speakText(text, element);
    else if (action === 'pause') voice.pause();
    else if (action === 'resume') voice.resume();
    else voice.stop();
  } : null,
});

// ---- Local storage (IndexedDB) ----
const history = createHistory({
  listEl: $('chatList'), searchEl: $('chatSearch'), deleteAllEl: $('deleteAll'), db,
  onOpen: openChat,
  onDeleted: (id) => { if (id === currentChatId) newChat(); },
  onDeletedAll: () => newChat(),
  onError: (e) => { console.error(e); toast('Storage problem: could not complete that action.'); },
});

function save(rec) {                           // serialised so messages keep their order
  saveQueue = saveQueue.then(async () => {
    await dbReady; if (!dbOk) return;
    if (!currentChatId) currentChatId = (await db.createChat(rec.content || 'Photo')).id;
    await db.addMessage(currentChatId, rec);
    history.setActive(currentChatId); await history.refresh();
  }).catch((e) => { console.error(e); toast('Could not save this message on your device.'); });
}

async function openChat(id) {
  try {
    await saveQueue;
    const msgs = await db.getMessages(id);
    stopSpeak(); currentChatId = id; chat.restore(msgs); showChat(true); setState('idle');
    history.setActive(id); closeDrawer();
  } catch (e) { console.error(e); toast('Could not open that chat.'); }
}

function newChat() { stopSpeak(); currentChatId = null; chat.clear(); showChat(false); setState('idle'); history.setActive(null); }

const dbReady = db.init().then(() => { dbOk = true; return history.refresh(); }).catch((e) => {
  console.warn('Storage unavailable:', e);
  history.setUnavailable('Saving is not available in this browser (private mode?). Chats will be lost when you close this page.');
});
function showChat(on) { $('chat').hidden = !on; $('home').hidden = on; }

function setBusy(b) {
  chat.busy = b;
  const s = $('sendBtn');
  s.classList.toggle('stop', b);
  s.innerHTML = b ? '&#9632;' : '&#10148;';
  s.setAttribute('aria-label', b ? 'Stop generating' : 'Send');
}

// ---- Real AI generation: streams the answer from our own backend (/api/chat) ----
async function generate() {
  // Pictures are heavy: only the 2 newest images are re-sent, older ones are replaced by a short note.
  let imgBudget = 2; const msgs = [];
  for (const m of chat.messages.slice(-30).reverse()) {
    const o = { role: m.role, content: m.content };
    if (m.images && m.images.length) {
      if (imgBudget > 0) { o.images = m.images; imgBudget--; }
      else o.content = (o.content ? o.content + '\n' : '') + '(An earlier image was attached here, but it is not included now.)';
    }
    msgs.unshift(o);
  }
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  const detected = detectLanguage(lastUser && lastUser.content) || undefined;
  if (detected) lastLangId = detected;
  const h = chat.startAssistant();
  const ac = new AbortController(); aborter = ac;
  setBusy(true); setState('processing');
  let text = '', spokenEl = null;
  try {
    const { truncated } = await streamChat({ messages: msgs, provider: provider || undefined, language: langPref, detected, signal: ac.signal, onText: (t) => { text += t; h.set(text); } });
    if (!text.trim()) throw new ApiError({ code: 'empty', message: 'The AI returned an empty answer. Please try again.' });
    h.done();
    if (truncated) chat.addNotice('The answer was cut short by the length limit. Ask me to continue.');
    spokenEl = h.element;
  } catch (e) {
    if (e && e.name === 'AbortError') h.stopped();                      // Stop pressed: keep what has arrived
    else if (text.trim()) { h.done(); chat.addNotice(`${e.message || 'The answer stopped early.'} Showing the part that arrived.`); }
    else {
      const actions = e.canSwitch ? (e.alternatives || []).map((p) => ({ label: `Use ${p.label}`, onClick: () => selectProvider(p.id, true) })) : [];   // for image errors the server only lists providers that can read images
      h.fail(e.message || 'Something went wrong.', { actions });
    }
  } finally { aborter = null; setBusy(false); setState('idle'); }
  if (spokenEl && autoSpeak && voice.canSpeak) speakText(text, spokenEl);   // after 'idle' so the orb can show 'speaking'
}

async function regenerate() {
  stopSpeak();
  const last = chat.messages[chat.messages.length - 1];
  if (last && last.role === 'assistant') {
    chat.removeLastAssistant();
    saveQueue = saveQueue.then(async () => { await dbReady; if (dbOk && currentChatId) await db.deleteLastMessage(currentChatId, 'assistant'); }).catch(console.error);
    await saveQueue;
  }
  const now = chat.messages[chat.messages.length - 1];
  if (now && now.role === 'user') generate();
}

// ---- Provider choice (remembered on this device) ----
const providerSelect = $('providerSelect');
function selectProvider(id, retry = false) {
  provider = id; providerSelect.value = id;
  dbReady.then(() => db.setPref('provider', id)).catch(() => {});
  if (retry) generate();
}
providerSelect.addEventListener('change', () => selectProvider(providerSelect.value));
(async () => {
  const info = await getProviders();
  if (!info || !info.providers.length) return;      // backend missing or not set up: sending a message explains it
  providerList = info.providers;
  providerSelect.innerHTML = '';
  for (const p of info.providers) { const o = document.createElement('option'); o.value = p.id; o.textContent = p.label; providerSelect.appendChild(o); }
  let saved = null; try { await dbReady; if (dbOk) saved = await db.getPref('provider'); } catch { /* storage off */ }
  provider = info.providers.some((p) => p.id === saved) ? saved : info.default;
  providerSelect.value = provider;
  providerSelect.disabled = info.providers.length < 2;
  $('providerHint').textContent = info.providers.length < 2 ? 'Only one provider is set up' : 'Switch if one runs out of free quota';
  $('providerRow').hidden = false;
})();

// ---- Language: preferred language setting + live "detected" note under the message box ----
const langSelect = $('langSelect'), noteEl = document.querySelector('.note'), defaultNote = noteEl.textContent;
for (const l of LANGUAGES) { const o = document.createElement('option'); o.value = l.id; o.textContent = l.label; langSelect.appendChild(o); }
function updateNote() {
  const d = detectLanguage(input.value);
  if (langPref !== 'auto') noteEl.textContent = `Replying in: ${langLabel(langPref)} (set in Settings)`;
  else noteEl.textContent = d ? `Detected: ${langLabel(d)}` : defaultNote;
}
function applyLangHint() {
  $('langHint').textContent = langPref === 'auto' ? 'Auto: replies in the language you write; mic listens in English unless you tap EN/HI on the mic' : `Replies and the mic both use ${langLabel(langPref)}`;
  updateNote();
  if (typeof refreshMicChip === 'function' && micLangReady) refreshMicChip();
}
langSelect.addEventListener('change', () => {
  langPref = langSelect.value; applyLangHint();
  dbReady.then(() => db.setPref('language', langPref)).catch(() => {});
});
input.addEventListener('input', updateNote);
dbReady.then(async () => {
  if (!dbOk) return;
  const saved = await db.getPref('language', 'auto');
  if (LANGUAGES.some((l) => l.id === saved)) { langPref = saved; langSelect.value = saved; applyLangHint(); }
}).catch(() => {});
langSelect.value = langPref;

// ---- Settings (Phase 9): theme, backup export / import, clear history ----
const themeSel = $('themeSelect');
for (const t of THEMES) { const o = document.createElement('option'); o.value = t.id; o.textContent = t.label; themeSel.appendChild(o); }
themeSel.value = getTheme();
themeSel.addEventListener('change', () => { applyTheme(themeSel.value); dbReady.then(() => db.setPref('theme', themeSel.value)).catch(() => {}); });
dbReady.then(async () => {
  if (!dbOk) return;
  const t = await db.getPref('theme', null);
  if (t && THEMES.some((x) => x.id === t) && t !== getTheme()) { applyTheme(t); themeSel.value = t; }
}).catch(() => {});

function downloadText(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15000);
}
const storageOk = async () => { await dbReady; if (!dbOk) toast('Saving is not available in this browser, so there are no chats to back up or restore.'); return dbOk; };

$('exportBackup').addEventListener('click', async () => {
  if (!(await storageOk())) return;
  try {
    await saveQueue;                                                 // include the message that is being saved right now
    const chats = await db.exportAll();
    if (!chats.length) { toast('There are no chats to export yet.'); return; }
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    const json = JSON.stringify({ app: BACKUP_APP, format: BACKUP_FORMAT, exportedAt: d.toISOString(), chats });
    downloadText(`nexora-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`, json);
    toast(`Backup created: ${chats.length} chat${chats.length === 1 ? '' : 's'}, about ${(json.length / 1048576).toFixed(1)} MB. Keep the file private.`);
  } catch (e) { console.error(e); toast('Could not create the backup.'); }
});

$('importBackup').addEventListener('click', () => { $('importFile').click(); });
$('importFile').addEventListener('change', async () => {
  const f = $('importFile').files && $('importFile').files[0]; $('importFile').value = '';
  if (!f || !(await storageOk())) return;
  if (f.size > MAX_BACKUP_BYTES) { toast('That file is too large to be a NEXORA AI backup.'); return; }
  let parsed;
  try { parsed = parseBackup(await f.text()); }
  catch (e) { if (!(e instanceof BackupError)) console.error(e); toast(e instanceof BackupError ? e.message : 'Could not read that file.'); return; }
  if (!parsed.chats.length) { toast('That backup has no chats in it.'); return; }
  const { chats, messages } = parsed.counts;
  const ok = await confirmBox({ title: 'Import this backup?', message: `The file has ${chats} chat${chats === 1 ? '' : 's'} (${messages} messages). Chats that are already on this device stay exactly as they are and are not overwritten.`, yes: 'Import' });
  if (!ok) return;
  try {
    const r = await db.importChats(parsed.chats); await history.refresh();
    toast(r.added ? `Imported ${r.added} chat${r.added === 1 ? '' : 's'}${r.skipped ? `. ${r.skipped} were already here.` : '.'}` : 'Nothing new: all those chats are already on this device.');
  } catch (e) { console.error(e); toast('Import failed, so nothing was changed. The device may be out of storage space.'); }
});

$('clearHistory').addEventListener('click', async () => {
  if (!(await storageOk())) return;
  try { await saveQueue; if (!(await db.listChats()).length) { toast('There are no chats to clear.'); return; } }
  catch (e) { console.error(e); toast('Storage problem: could not check your chats.'); return; }
  $('deleteAll').click();                                            // same confirmation and clean-up as the sidebar button
});

// ---- Image attachment (Phase 8): pick from gallery, check, shrink, preview, remove ----
const imgFile = $('imgFile'), attachEl = $('attach');
let attached = null, preparing = false;
function showAttach(state, info) {                       // state: 'busy' | 'ready' | 'error' | 'none'
  attachEl.hidden = state === 'none';
  attachEl.classList.toggle('busy', state === 'busy'); attachEl.classList.toggle('error', state === 'error');
  if (state === 'none') return;
  $('attachName').textContent = info.name; $('attachMeta').textContent = info.meta;
  if (info.thumb) $('attachThumb').src = info.thumb; else $('attachThumb').removeAttribute('src');
}
function clearAttach() { attached = null; preparing = false; imgFile.value = ''; showAttach('none'); }
const visionProviders = () => (providerList || []).filter((p) => p.vision);
$('imgBtn').addEventListener('click', () => {
  if (chat.busy) { toast('Wait for the answer to finish, or press Stop.'); return; }
  imgFile.click();
});
imgFile.addEventListener('change', async () => {
  const file = imgFile.files && imgFile.files[0]; imgFile.value = '';
  if (!file) return;
  attached = null; preparing = true;
  showAttach('busy', { name: file.name || 'image', meta: 'Preparing image...' });
  try {
    const img = await prepareImage(file);
    if (!preparing) return;                               // removed while preparing
    attached = img; preparing = false;
    showAttach('ready', { name: img.name, meta: `${img.w}x${img.h}, ${(img.bytes / 1024).toFixed(0)} KB. Sent to the AI so it can read it.`, thumb: img.dataUrl });
    const cur = (providerList || []).find((p) => p.id === provider);
    if (providerList && cur && !cur.vision) {
      const v = visionProviders();
      toast(v.length ? `${cur.label} can't read images. Switch to ${v[0].label} in Settings.` : "No image-capable AI is set up on the server yet, so images can't be read.");
    }
  } catch (e) {
    preparing = false; attached = null;
    const msg = e instanceof ImageError ? e.message : 'Could not use that image. Please try another one.';
    if (!(e instanceof ImageError)) console.error(e);
    showAttach('error', { name: file.name || 'image', meta: msg }); toast(msg);
  }
});
$('attachRemove').addEventListener('click', clearAttach);

// ---- Voice (Phase 7): mic input + read-aloud ----
let autoSend = false, autoSpeak = false, lastLangId = null;
// Mic language: the browser cannot detect the spoken language by itself, so the mic uses ONE language at a time: English (en-IN) by default, Hindi (hi-IN) when you tap the EN/HI chip. The choice is remembered on this phone.
// (Speaking English into a Hindi mic writes it in Devanagari, and then the AI answers in Hindi: that was the old default.)
const MIC_KEY = 'nexora-mic';
let micPick = (() => { try { const v = localStorage.getItem(MIC_KEY); return v === 'hi' || v === 'en' ? v : null; } catch (e) { return null; } })();
const micFlexible = () => langPref === 'auto' || langPref === 'en' || langPref === 'hinglish';   // other fixed languages (Tamil, Bengali...) decide the mic themselves
const micBtn = $('micBtn');
const idleIfFree = () => { if (!chat.busy && !voice.isListening() && !voice.isSpeaking()) setState('idle'); };
function setMic(on) {
  micBtn.classList.toggle('rec', on); micBtn.setAttribute('aria-pressed', String(on));
  micBtn.setAttribute('aria-label', on ? 'Stop listening' : 'Microphone'); micBtn.title = on ? 'Tap to stop' : 'Speak';
}
const micLang = $('micLang');
const micId = () => (micFlexible() ? (micPick || 'en') : langPref);
function refreshMicChip() {
  if (!micLang) return;
  const id = micId(), code = voice.recogTag(id).split('-')[0].toUpperCase();
  micLang.textContent = code;
  const flex = micFlexible();
  micLang.disabled = !flex;
  micLang.title = flex ? `Mic listens in ${langLabel(id)}. Tap to switch English / Hindi` : `Mic listens in ${langLabel(id)} (your Preferred language)`;
  micLang.setAttribute('aria-label', micLang.title);
}
function cycleMicLang() {
  if (voice.isListening()) { toast('Stop the mic first, then change the language.'); return; }
  if (!micFlexible()) return;
  micPick = micId() === 'en' ? 'hi' : 'en';
  try { localStorage.setItem(MIC_KEY, micPick); } catch (e) { /* private mode: works for this visit only */ }
  refreshMicChip(); toast(micPick === 'hi' ? 'Mic will listen in Hindi (Hindi script)' : 'Mic will listen in English');
}
micLangReady = true; refreshMicChip();
if (micLang) { if (voice.canListen) micLang.addEventListener('click', cycleMicLang); else micLang.hidden = true; }
function toggleMic() {
  if (!voice.canListen) { toast("Voice input isn't supported in this browser. Please open NEXORA AI in Chrome."); return; }
  if (voice.isListening()) { voice.stopListening(); return; }
  if (chat.busy) { toast('Wait for the answer to finish, or press Stop.'); return; }
  stopSpeak();
  const base = input.value.trim(), sep = base ? ' ' : '';
  const id = micId();
  setMic(true); setState('listening');
  voice.startListening({
    lang: voice.recogTag(id),
    onText: (fin, interim) => { input.value = base + sep + fin + interim; input.dispatchEvent(new Event('input')); },
    onEnd: ({ text, error }) => {
      setMic(false); if (!chat.busy) setState('idle');
      if (error && error !== 'no-speech') toast(voice.describeError(error));
      else if (!text) toast(voice.describeError('no-speech'));
      if (text && !error && autoSend && !chat.busy) $('composer').requestSubmit();
    },
  });
}
micBtn.addEventListener('click', toggleMic);
$('orb').addEventListener('click', () => { ripple(); toggleMic(); });
if (!voice.canListen) $('orb').setAttribute('aria-label', 'AI orb. Voice input is not supported in this browser');

// Read aloud: one thing speaks at a time; the message's buttons follow its state.
function setSpeakState(el, s) { if (el) { if (s === 'idle') delete el.dataset.speak; else el.dataset.speak = s; } }
function stopSpeak() { voice.stop(); }
function speakText(text, el) {
  const id = langPref !== 'auto' ? langPref : (detectLanguage(text) || 'en');
  voice.speak(text, {
    langId: id,
    onState: (s) => {
      setSpeakState(el, s);
      if (s === 'speaking') setState('speaking');
      else if (s === 'paused') { if (!chat.busy && !voice.isListening()) setState('idle'); }   // paused is not speaking
      else idleIfFree();
    },
    onError: (m) => toast(m),
  });
}

// settings controls
const voiceSel = $('voiceSelect'), rateSel = $('rateSelect');
const savePref = (k, v) => dbReady.then(() => db.setPref(k, v)).catch(() => {});
for (const r of [0.75, 1, 1.25, 1.5, 2]) { const o = document.createElement('option'); o.value = String(r); o.textContent = r === 1 ? 'Normal (1x)' : `${r}x`; rateSel.appendChild(o); }
rateSel.value = '1';
function fillVoices() {
  if (!voice.canSpeak) return;
  const vs = voice.getVoices();
  const keep = voice.cfg.voiceURI;
  voiceSel.innerHTML = '';
  const a = document.createElement('option'); a.value = 'auto'; a.textContent = 'Auto (matches the answer language)'; voiceSel.appendChild(a);
  const rank = (v) => (/^(hi|en)/i.test(v.lang) ? 0 : 1);
  [...vs].sort((x, y) => rank(x) - rank(y) || x.lang.localeCompare(y.lang) || x.name.localeCompare(y.name)).forEach((v) => {
    const o = document.createElement('option'); o.value = v.voiceURI; o.textContent = `${v.name} (${v.lang})`; voiceSel.appendChild(o);
  });
  voiceSel.value = [...voiceSel.options].some((o) => o.value === keep) ? keep : 'auto';
  $('voiceHint').textContent = vs.length ? "Auto picks a voice for the answer's language" : 'No voices found on this device yet';
}
if (voice.canSpeak) { fillVoices(); voice.onVoicesChanged(fillVoices); }
else {
  for (const id of ['voiceSelect', 'rateSelect', 'testVoice', 'autoSpeak']) $(id).disabled = true;
  $('voiceHint').textContent = 'Reading aloud is not supported in this browser'; $('asHint').textContent = 'Not supported in this browser';
}
if (!voice.canListen) { $('autoSend').disabled = true; }

$('autoSend').addEventListener('change', (e) => { autoSend = e.target.checked; savePref('autoSend', autoSend); });
$('autoSpeak').addEventListener('change', (e) => { autoSpeak = e.target.checked; savePref('autoSpeak', autoSpeak); });
voiceSel.addEventListener('change', () => { voice.cfg.voiceURI = voiceSel.value; savePref('voiceURI', voiceSel.value); });
rateSel.addEventListener('change', () => { voice.cfg.rate = Number(rateSel.value) || 1; savePref('rate', voice.cfg.rate); });
const SAMPLES = { en: 'Hello, I am NEXORA AI. This is how I sound.', hi: 'नमस्ते, मैं नेक्सोरा एआई हूँ। मेरी आवाज़ ऐसी सुनाई देती है।', hinglish: 'Namaste, main NEXORA AI hoon. Meri awaaz aisi sunai deti hai.' };
$('testVoice').addEventListener('click', () => {
  if (voice.isSpeaking()) { stopSpeak(); return; }
  speakText(SAMPLES[langPref] ? SAMPLES[langPref] : (langPref === 'auto' ? SAMPLES.hinglish : SAMPLES.en), null);
});
dbReady.then(async () => {
  if (!dbOk) return;
  refreshMicChip();
  autoSend = (await db.getPref('autoSend', false)) === true; $('autoSend').checked = autoSend;
  autoSpeak = (await db.getPref('autoSpeak', false)) === true && voice.canSpeak; $('autoSpeak').checked = autoSpeak;
  const rate = Number(await db.getPref('rate', 1)); if ([0.75, 1, 1.25, 1.5, 2].includes(rate)) { voice.cfg.rate = rate; rateSel.value = String(rate); }
  const uri = await db.getPref('voiceURI', 'auto'); voice.cfg.voiceURI = uri; fillVoices();
}).catch(() => {});

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  if (chat.busy) { if (aborter) aborter.abort(); return; }              // Stop generating
  const text = input.value.trim();
  if (preparing) { toast('The image is still being prepared. One moment.'); return; }
  if (!text && !attached) return;
  if (attached && providerList) {
    const cur = providerList.find((p) => p.id === provider);
    if (cur && !cur.vision) {
      const v = visionProviders();
      toast(v.length ? `${cur.label} can't read images. Choose ${v[0].label} in Settings, or remove the image.` : "No image-capable AI is set up on the server yet. Remove the image to send text only.");
      return;
    }
  }
  if (text.length > 8000) { toast('Message is too long (max 8000 characters).'); return; }
  if (voice.isListening()) voice.abortListening();
  stopSpeak();
  input.value = ''; input.style.height = 'auto'; updateNote();
  const images = attached ? [attached.dataUrl] : [];
  clearAttach();
  showChat(true); chat.addUser(text, { images }); generate();
});
// Enter sends on desktop; on phones Enter adds a new line (use the send button)
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && matchMedia('(pointer:fine)').matches && !e.isComposing) {
    e.preventDefault(); $('composer').requestSubmit();
  }
});
$('newChatBtn').addEventListener('click', () => { closeDrawer(); newChat(); input.focus(); });
$('chatSearch').addEventListener('input', () => {});


// ---- Install app + offline (Phase 10) ----
const installBtn = $('installApp'), installHint = $('installHint');
function showInstall(state) {
  if (state === 'installed') { installHint.textContent = 'NEXORA is running as an installed app.'; installBtn.hidden = true; return; }
  installBtn.hidden = false;
  if (state === 'ready') { installHint.textContent = 'Add NEXORA to your home screen like a normal app.'; installBtn.textContent = 'Install'; }
  else { installHint.textContent = 'In Chrome: menu (three dots) > Install app, or Add to Home screen.'; installBtn.textContent = 'How?'; }
}
installBtn.addEventListener('click', async () => {
  if (installState() !== 'ready') { toast('Chrome menu (three dots) > Install app, or Add to Home screen.'); return; }
  const r = await promptInstall();
  if (r === 'dismissed') toast('Install cancelled. You can install later from Settings.');
  else if (r === 'unavailable') toast('Use the Chrome menu > Install app.');
});
initPwa(showInstall);
window.addEventListener('offline', () => toast('You are offline. Chats still open; AI answers need internet.'));
window.addEventListener('online', () => toast('Back online.'));

return { setBusy };
})();
