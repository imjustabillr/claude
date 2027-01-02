/* Japanese Study App: version 1 (quiz, no AI).
   On computers (Chrome/Edge) it reads list files (*.json, format "japanese-study-list")
   from a folder the user picks. On phones, where browsers can't open a folder, the user
   adds list files once and the app keeps copies in this browser (IndexedDB).
   Progress lives in this browser's localStorage, separate from the list files. */
(() => {
  'use strict';

  const PROGRESS_KEY = 'jsa.progress.v1';
  const DB_NAME = 'jsa';
  const DB_STORE = 'handles';
  const LIST_STORE = 'lists';
  const FOLDER_KEY = 'folder';
  // Phones always add lists file by file: newer Android Chrome has a folder picker,
  // but Google Drive (and most phone storage) refuses folder access ("Can't use this folder").
  // A touch-only screen counts as a phone too (catches Chrome's "Desktop site" setting).
  // The user can override the choice with the link on the start page (saved in MODE_KEY).
  const VERSION = '1.15';
  const NOTES_FILE = 'Grammar Summary.md';
  const MODE_KEY = 'jsa.mode';
  const TOUCH = matchMedia('(hover: none) and (pointer: coarse)').matches;
  const IS_PHONE = TOUCH || navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  const HAS_PICKER = 'showDirectoryPicker' in window;
  const MODE_CHOICE = localStorage.getItem(MODE_KEY);
  const FOLDER_MODE = HAS_PICKER && (MODE_CHOICE ? MODE_CHOICE === 'folder' : !IS_PHONE);
  function switchMode(mode) { localStorage.setItem(MODE_KEY, mode); location.hash = '#/'; location.reload(); }
  const MAX_DEPTH = 3;

  const app = document.getElementById('app');
  const folderStatus = document.getElementById('folder-status');
  const popup = document.getElementById('popup');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const modalBody = document.getElementById('modal-body');
  const modalActions = document.getElementById('modal-actions');

  const state = {
    folder: null,          // FileSystemDirectoryHandle
    lists: new Map(),      // id -> list object
    skipped: [],           // { name, reason }
    loaded: false,
    showArchived: false,
    revealed: false,       // quiz: answer side showing
    passDone: null,        // quiz: summary of a just-finished pass
  };

  /* ---------- small DOM helper ---------- */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  // Drop the false/null left by "condition && element" so they never show up as text.
  const clean = nodes => [nodes].flat(Infinity).filter(n => n != null && n !== false);
  const show = (...nodes) => app.replaceChildren(...clean(nodes));

  /* ---------- progress storage ---------- */
  function loadAllProgress() {
    try { return JSON.parse(localStorage.getItem(PROGRESS_KEY)) || {}; }
    catch { return {}; }
  }
  function getProgress(listId) {
    const all = loadAllProgress();
    const p = all[listId] || {};
    return { results: p.results || {}, archived: !!p.archived, pass: p.pass || null };
  }
  function saveProgress(listId, p) {
    const all = loadAllProgress();
    all[listId] = p;
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
  }

  function counts(list, p) {
    let correct = 0, hint = 0, incorrect = 0;
    for (const c of list.cards) {
      const r = p.results[c.id];
      if (r === 'correct') correct++;
      else if (r === 'hint') hint++;
      else if (r === 'incorrect') incorrect++;
    }
    return { correct, hint, incorrect, unanswered: list.cards.length - correct - hint - incorrect, total: list.cards.length };
  }

  // Active pass with card ids that still exist in the file.
  function activePass(list, p) {
    if (!p.pass) return null;
    const ids = new Set(list.cards.map(c => c.id));
    const queue = p.pass.queue.filter(id => ids.has(id));
    const index = Math.min(p.pass.index, queue.length);
    if (index >= queue.length) return null;
    return { queue, index, retry: !!p.pass.retry, hinted: p.pass.hinted || null };
  }

  /* ---------- IndexedDB: folder handle (computer) and saved lists (phone) ---------- */
  function idb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
        if (!db.objectStoreNames.contains(LIST_STORE)) db.createObjectStore(LIST_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGet(key, store = DB_STORE) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const req = db.transaction(store).objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGetAll(store) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const req = db.transaction(store).objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbWrite(store, fn) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      fn(tx.objectStore(store));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  const idbSet = (key, value, store = DB_STORE) => idbWrite(store, s => s.put(value, key));
  const idbDelete = (key, store = DB_STORE) => idbWrite(store, s => s.delete(key));

  /* ---------- reading list files ---------- */
  function validateList(data) {
    if (!data || typeof data !== 'object') return 'not a JSON object';
    if (data.format !== 'japanese-study-list') return 'format is not "japanese-study-list"';
    if (!data.id) return 'missing "id"';
    if (!Array.isArray(data.cards)) return 'missing "cards"';
    for (const [i, c] of data.cards.entries()) {
      if (c.id == null) return `card ${i + 1} has no "id"`;
      if (typeof c.english !== 'string') return `card ${c.id} has no "english"`;
    }
    const ids = data.cards.map(c => String(c.id));
    if (new Set(ids).size !== ids.length) return 'two cards share the same "id"';
    return null;
  }

  function normalizeList(data, fileName) {
    return {
      id: String(data.id),
      title: data.title || data.id,
      kind: data.kind || '',
      created: data.created || '',
      fileName,
      cards: data.cards.map(c => ({
        id: String(c.id),
        types: Array.isArray(c.types) ? c.types : [],
        english: c.english,
        kana: c.kana || '',
        romaji: c.romaji || '',
        lookups: Array.isArray(c.lookups) ? c.lookups : [],
        hints: Array.isArray(c.hints) ? c.hints.filter(Boolean) : [],
        patterns: Array.isArray(c.patterns) ? c.patterns.filter(Boolean).map(String) : null, // null = use categories
        breakdown: c.breakdown || {},
      })),
    };
  }

  async function addFile(name, text, lists, skipped) {
    let data;
    try { data = JSON.parse(text); }
    catch { skipped.push({ name, reason: 'not valid JSON' }); return; }
    if (data && data.format !== 'japanese-study-list') return; // some other JSON file; ignore quietly
    const err = validateList(data);
    if (err) { skipped.push({ name, reason: err }); return; }
    const list = normalizeList(data, name);
    if (lists.has(list.id)) {
      skipped.push({ name, reason: `same id as ${lists.get(list.id).fileName}` });
      return;
    }
    lists.set(list.id, list);
  }

  async function readFolder(dir, lists, skipped, prefix = '', depth = 0) {
    for await (const entry of dir.values()) {
      const path = prefix + entry.name;
      if (entry.kind === 'file' && entry.name.toLowerCase().endsWith('.json')) {
        state.scanned++;
        try {
          const file = await entry.getFile();
          await addFile(path, await file.text(), lists, skipped);
        } catch (e) {
          skipped.push({ name: path, reason: 'could not be read (' + (e.message || e.name) + ')' });
        }
      } else if (entry.kind === 'directory' && depth < MAX_DEPTH && !entry.name.startsWith('.')) {
        await readFolder(entry, lists, skipped, path + '/', depth + 1);
      }
    }
  }

  async function reloadFolder() {
    if (!state.folder) return;
    const lists = new Map();
    const skipped = [];
    state.scanned = 0;
    await readFolder(state.folder, lists, skipped);
    state.lists = lists;
    state.skipped = skipped;
    state.loaded = true;
    folderStatus.textContent = 'Folder: ' + state.folder.name;
  }

  async function pickFolder() {
    let handle;
    try {
      handle = await window.showDirectoryPicker({ id: 'jsa-lists', mode: 'read' });
    } catch (e) {
      if (e.name === 'AbortError') return;
      return alertModal('Could not open that folder',
        `${e.name}: ${e.message || e}`);
    }
    try {
      state.folder = handle;
      await reloadFolder();
    } catch (e) {
      return alertModal('Could not read that folder', `${e.name}: ${e.message || e}`);
    }
    // Remembering the folder is a bonus; never let it block loading.
    try { await idbSet(FOLDER_KEY, handle); state.notRemembered = false; }
    catch { state.notRemembered = true; }
    render();
  }

  async function reconnectFolder(handle) {
    const perm = await handle.requestPermission({ mode: 'read' });
    if (perm === 'granted') {
      state.folder = handle;
      await reloadFolder();
      render();
    }
  }

  /* ---------- saved lists (phones and other browsers without folder access) ---------- */
  async function reloadSaved() {
    const lists = new Map();
    const skipped = [];
    const saved = await idbGetAll(LIST_STORE);
    for (const rec of saved) await addFile(rec.name, rec.text, lists, skipped);
    Object.assign(state, { lists, skipped, loaded: true });
    folderStatus.textContent = lists.size ? `${lists.size} list(s) on this device` : '';
  }

  function chooseListFiles() {
    // No "accept" filter: Android's picker greys out .json files from some sources.
    const input = h('input', { type: 'file', multiple: true, hidden: true,
      onchange: e => { addListFiles([...e.target.files]); input.remove(); } });
    document.body.append(input);
    input.click();
  }

  async function addListFiles(files) {
    const added = [], updated = [], problems = [];
    for (const f of files) {
      let text, data;
      try { text = await f.text(); data = JSON.parse(text); }
      catch { problems.push(`${f.name}: not a JSON file`); continue; }
      const err = validateList(data);
      if (err) { problems.push(`${f.name}: ${err}`); continue; }
      const id = String(data.id);
      const existing = await idbGet(id, LIST_STORE).catch(() => null);
      await idbSet(id, { name: f.name, text, added: new Date().toISOString() }, LIST_STORE);
      (existing ? updated : added).push(data.title || id);
    }
    await reloadSaved();
    if (location.hash !== '#/' && location.hash !== '') location.hash = '#/'; else render();
    const body = [h('h3', null, added.length || updated.length ? 'Lists added' : 'Nothing added')];
    if (added.length) body.push(h('p', null, 'Added: ' + added.join(', ')));
    if (updated.length) body.push(h('p', null, 'Updated (your progress is kept): ' + updated.join(', ')));
    if (problems.length) body.push(h('p', null, 'Skipped:'), h('ul', null, problems.map(p => h('li', null, p))));
    openModal(body, [{ label: 'OK', class: 'primary' }]);
  }

  function confirmRemove(list) {
    confirmModal('Remove this list?', `“${list.title}” will be removed from this device. Your progress is kept, so adding the file again picks up where you left off.`, 'Remove', async () => {
      await idbDelete(list.id, LIST_STORE);
      await reloadSaved();
      location.hash = '#/';
    });
  }

  /* ---------- grammar notes (Grammar Summary.md) ---------- */
  // Computer: read from the chosen lists folder (works even when opened from file://).
  // Phone / website: load the copy published next to the app.
  async function findInFolder(dir, nameLower, depth = 0) {
    for await (const entry of dir.values()) {
      if (entry.kind === 'file' && entry.name.toLowerCase() === nameLower) return entry;
    }
    if (depth >= MAX_DEPTH) return null;
    for await (const entry of dir.values()) {
      if (entry.kind === 'directory' && !entry.name.startsWith('.')) {
        const found = await findInFolder(entry, nameLower, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  // Returns the file's text (read fresh each time, so edits show up), or null if not found.
  async function loadNotesText() {
    if (state.folder) {
      const entry = await findInFolder(state.folder, NOTES_FILE.toLowerCase()).catch(() => null);
      if (entry) return (await entry.getFile()).text();
    }
    if (/^https?:$/.test(location.protocol)) {
      try {
        const res = await fetch(encodeURI(NOTES_FILE), { cache: 'no-cache' });
        if (res.ok) return res.text();
      } catch { /* offline and not cached */ }
    }
    return null;
  }

  function notesMissingMessage() {
    if (FOLDER_MODE && !state.folder) return 'Choose your practice lists folder first. The notes are read from Grammar Summary.md in that folder.';
    if (FOLDER_MODE) return `Couldn’t find “${NOTES_FILE}” in your lists folder “${state.folder.name}”. Put the file in that folder and open Notes again.`;
    return `Couldn’t load “${NOTES_FILE}”. It needs to be published with the app, and the phone needs to be online the first time.`;
  }

  /* ---------- a small markdown renderer (headings, bold, lists, tables) ---------- */
  const escapeHtml = t => t.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const JA_RUN = /[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff01-\uff9f]+/g;

  function inlineMd(text) {
    return escapeHtml(text)
      .replace(/&lt;br\s*\/?&gt;/gi, '<br>') // line break inside a table cell
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(?!\s)(.+?)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(JA_RUN, m => `<span class="ja" lang="ja">${m}</span>`);
  }

  const splitRow = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  const isTableSep = line => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
  const isListItem = line => /^\s*([-*+]|\d+[.)])\s+/.test(line);
  const isHeading = line => /^#{1,6}\s/.test(line);
  // A line that is only bold text works as a small heading ("**Position**").
  const boldHeading = line => { const m = line.match(/^\s*\*\*([^*]+)\*\*\s*$/); return m ? m[1].trim() : null; };

  function renderMarkdown(md) {
    const lines = md.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let m;
      if (!line.trim()) { i++; continue; }
      if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
        const n = m[1].length;
        out.push(`<h${n}>${inlineMd(m[2].replace(/\s+#+\s*$/, ''))}</h${n}>`); i++; continue;
      }
      if (boldHeading(line) !== null) { out.push(`<h4>${inlineMd(boldHeading(line))}</h4>`); i++; continue; }
      if (line.trim().startsWith('|') && isTableSep(lines[i + 1] || '')) {
        const head = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(splitRow(lines[i++]));
        out.push('<table><thead><tr>' + head.map(c => `<th>${inlineMd(c)}</th>`).join('') + '</tr></thead><tbody>' +
          rows.map(r => '<tr>' + head.map((_, k) => `<td>${inlineMd(r[k] || '')}</td>`).join('') + '</tr>').join('') +
          '</tbody></table>');
        continue;
      }
      if (isListItem(line)) {
        const tag = /^\s*\d+[.)]\s+/.test(line) ? 'ol' : 'ul';
        const items = [];
        while (i < lines.length && isListItem(lines[i])) items.push(lines[i++].replace(/^\s*([-*+]|\d+[.)])\s+/, ''));
        out.push(`<${tag}>` + items.map(t => `<li>${inlineMd(t)}</li>`).join('') + `</${tag}>`);
        continue;
      }
      // Paragraph: keep the file's line breaks (the cheat sheet puts one pattern per line).
      const para = [];
      while (i < lines.length && lines[i].trim() && !isHeading(lines[i]) && boldHeading(lines[i]) === null &&
             !isListItem(lines[i]) && !(lines[i].trim().startsWith('|') && isTableSep(lines[i + 1] || ''))) {
        para.push(inlineMd(lines[i++].trim()));
      }
      out.push(`<p>${para.join('<br>')}</p>`);
    }
    return out.join('\n');
  }

  /* ---------- grammar sections used as hints ---------- */
  // Card type (start of the name, ignoring anything in parentheses) -> section headings.
  const PATTERN_SECTIONS = [
    ['Present', ['Verbs (polite)', 'A is B (Present / Past)']],
    ['Past', ['Verbs (polite)', 'A is B (Present / Past)']],
    ['Action at a Location', ['Action at a location']],
    ['Time', ['Time of an event']],
    ['Goal of Movement', ['Goal of movement']],
    ['Frequency Adverbs', ['Frequency']],
    ['Position', ['Position']],
    ['There Is', ['There is / there will be']],
    ['There Will Be', ['There is / there will be']],
    ['Duration', ['Duration']],
    ['Quantity', ['Quantity']],
    ['Two Connected Nouns', ['Two connected nouns']],
    ['Adjectives', ['Adjectives']],
    ['Like - Dislike', ['Like / dislike']],
    ['Plan of Action', ['Plan of action']],
  ];
  const norm = t => String(t).replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const normHeading = t => String(t).replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

  function sectionTitlesFor(types) {
    const titles = [];
    for (const type of types) {
      const t = norm(type);
      for (const [key, secs] of PATTERN_SECTIONS) {
        const k = norm(key);
        if (t === k || t.startsWith(k + ' ')) for (const s of secs) if (!titles.includes(s)) titles.push(s);
      }
    }
    return titles;
  }

  // Splits the file by heading text. "## Heading" runs to the next heading of the same or higher
  // level; a bold-only line ("**Position**") runs to the next heading of any kind.
  function parseSections(md) {
    const lines = md.replace(/\r\n?/g, '\n').split('\n');
    const heads = [];
    lines.forEach((line, i) => {
      const m = line.match(/^(#{1,6})\s+(.*)$/);
      if (m) heads.push({ i, level: m[1].length, title: m[2].replace(/\s+#+\s*$/, '') });
      else if (boldHeading(line) !== null) heads.push({ i, level: 7, title: boldHeading(line) });
    });
    const sections = new Map();
    heads.forEach((hd, n) => {
      const next = heads.slice(n + 1).find(x => x.level <= hd.level);
      const key = normHeading(hd.title);
      if (!sections.has(key)) sections.set(key, lines.slice(hd.i, next ? next.i : lines.length).join('\n').trim());
    });
    return sections;
  }

  // Latest copy of the notes for hints; re-read whenever a card or the hint popup opens.
  async function refreshNotes() {
    try {
      const text = await loadNotesText();
      if (text !== state.notesText) { state.notesText = text; state.notesSections = text ? parseSections(text) : new Map(); return true; }
    } catch { /* keep what we have */ }
    return false;
  }
  // The card's own "patterns" list (exact heading text, in order); without one, its categories.
  function patternsFor(card, warn = false) {
    const sections = state.notesSections;
    if (!sections) return [];
    const titles = card.patterns ?? sectionTitlesFor(card.types);
    const found = [];
    for (const t of titles) {
      const sec = sections.get(normHeading(t));
      if (sec) { if (!found.includes(sec)) found.push(sec); }
      else if (warn && card.patterns) console.warn(`Card ${card.id}: pattern “${t}” doesn’t match a heading in ${NOTES_FILE}; skipped.`);
    }
    return found;
  }

  /* ---------- notes window ---------- */
  const notesBackdrop = document.getElementById('notes-backdrop');
  const notesBody = document.getElementById('notes-body');
  async function openNotes() {
    hidePopup();
    notesBody.className = 'md';
    notesBody.replaceChildren(h('p', { class: 'md-missing' }, 'Loading…'));
    notesBackdrop.hidden = false;
    notesBackdrop.querySelector('.notes-modal').scrollTop = 0;
    document.getElementById('notes-close').focus();
    let text = null;
    try { text = await loadNotesText(); } catch { /* shown as missing below */ }
    if (text == null) notesBody.replaceChildren(h('p', { class: 'md-missing' }, notesMissingMessage()));
    else notesBody.innerHTML = renderMarkdown(text); // safe: renderMarkdown escapes the file's text
  }
  function closeNotes() { notesBackdrop.hidden = true; }
  document.getElementById('notes-btn').addEventListener('click', e => { e.stopPropagation(); openNotes(); });
  document.getElementById('notes-close').addEventListener('click', closeNotes);
  notesBackdrop.addEventListener('click', e => { if (e.target === notesBackdrop) closeNotes(); });

  /* ---------- modal & popup ---------- */
  function openModal(bodyNodes, actions, opts = {}) {
    modalBackdrop.querySelector('.modal').classList.toggle('wide', !!opts.wide);
    modalBody.replaceChildren(...clean(bodyNodes));
    modalActions.replaceChildren(...actions.map(a =>
      h('button', { class: a.class || '', onclick: () => { if (a.keepOpen) a.run(); else { closeModal(); a.run && a.run(); } } }, a.label)));
    modalBackdrop.hidden = false;
    const primary = modalActions.querySelector('button.primary') || modalActions.lastElementChild;
    if (primary) primary.focus({ preventScroll: true });
    modalBackdrop.querySelector('.modal').scrollTop = 0;
  }
  function closeModal() { modalBackdrop.hidden = true; }
  modalBackdrop.addEventListener('click', e => { if (e.target === modalBackdrop) closeModal(); });

  function alertModal(title, text) {
    openModal([h('h3', null, title), h('p', null, text)], [{ label: 'OK', class: 'primary' }]);
  }
  function confirmModal(title, text, okLabel, onOk) {
    openModal([h('h3', null, title), h('p', null, text)], [
      { label: 'Cancel' },
      { label: okLabel, class: 'primary', run: onOk },
    ]);
  }

  function hidePopup() {
    popup.hidden = true;
    document.querySelectorAll('.english .w.hl').forEach(el => el.classList.remove('hl'));
  }
  document.addEventListener('click', hidePopup);
  window.addEventListener('scroll', hidePopup, { passive: true });
  window.addEventListener('resize', hidePopup);

  /* ---------- matching lookups to words in the English sentence ---------- */
  const WORD_RE = /[A-Za-z0-9À-ɏ]+(?:['’][A-Za-z]+)*/g;
  const isWordChar = ch => !!ch && /[A-Za-z0-9À-ɏ]/.test(ch);

  // Each lookup claims the first not-yet-claimed occurrence of its text (lookups are
  // listed in sentence order, so repeated words like two "at"s match in order).
  function lookupRanges(english, lookups) {
    const lower = english.toLowerCase();
    const ranges = [];
    let cursor = 0;
    const overlaps = (s, e) => ranges.some(r => s < r.end && e > r.start);
    const findFrom = (needle, from) => {
      let i = lower.indexOf(needle, from);
      while (i !== -1) {
        const end = i + needle.length;
        if (!isWordChar(lower[i - 1]) && !isWordChar(lower[end]) && !overlaps(i, end)) return i;
        i = lower.indexOf(needle, i + 1);
      }
      return -1;
    };
    for (const lk of lookups) {
      const needle = String(lk.text || '').toLowerCase().trim();
      if (!needle) continue;
      let i = findFrom(needle, cursor);
      if (i === -1) i = findFrom(needle, 0); // tolerate lookups listed out of order
      if (i === -1) continue;
      ranges.push({ start: i, end: i + needle.length, lookup: lk });
      cursor = i + needle.length;
    }
    return ranges;
  }

  // Verb or adjective type for the word popup, taken from pos:
  // "verb (godan)" -> godan, "な-adjective" -> な-adjective. Otherwise null.
  // These conjugate like いい (よくない), even if a list labels them い-adjective.
  const II_ADJECTIVES = ['いい', 'かっこいい'];
  function wordType(lk) {
    const pos = lk.pos || '';
    const verb = /^verb \((godan|ichidan|irregular)\)/i.exec(pos);
    if (verb) return verb[1].toLowerCase();
    const adj = /^(いい|い|な)-adjective/.exec(pos);
    if (!adj) return null;
    return (adj[1] === 'い' && II_ADJECTIVES.includes(lk.kana) ? 'いい' : adj[1]) + '-adjective';
  }

  function renderEnglish(english, lookups) {
    const ranges = lookupRanges(english, lookups);
    const p = h('p', { class: 'english' });
    const tokens = [];
    let last = 0;
    for (const m of english.matchAll(WORD_RE)) {
      if (m.index > last) p.append(english.slice(last, m.index));
      const start = m.index, end = start + m[0].length;
      const ri = ranges.findIndex(r => start < r.end && end > r.start);
      const span = h('span', { class: 'w' + (ri >= 0 ? ' has' : '') }, m[0]);
      span.dataset.r = ri;
      tokens.push(span);
      p.append(span);
      last = end;
    }
    if (last < english.length) p.append(english.slice(last));

    // Computer: right-click a word. Phone: tap it (a long-press also works).
    const onWord = e => {
      const span = e.target.closest('.w');
      if (!span) return;
      if (e.type === 'click' && !(TOUCH || e.pointerType === 'touch')) return;
      e.preventDefault();
      e.stopPropagation();
      const wasShowing = !popup.hidden && span.classList.contains('hl');
      hidePopup();
      if (wasShowing && e.type === 'click') return; // second tap on the same word closes it
      const ri = Number(span.dataset.r);
      let text, type = null, none = false;
      if (ri >= 0) {
        const lk = ranges[ri].lookup;
        tokens.filter(t => Number(t.dataset.r) === ri).forEach(t => t.classList.add('hl'));
        if (lk.kana) {
          text = lk.kana;
          type = wordType(lk);
        }
        else { text = 'Not said in Japanese'; none = true; }
      } else {
        span.classList.add('hl');
        text = 'No lookup for this word';
        none = true;
      }
      popup.replaceChildren(...clean([text, type && h('span', { class: 'word-type' }, ` (${type})`)]));
      popup.className = 'popup' + (none ? ' none' : '');
      popup.hidden = false;
      const rect = span.getBoundingClientRect();
      const pw = popup.offsetWidth, ph = popup.offsetHeight;
      let left = rect.left + window.scrollX + rect.width / 2 - pw / 2;
      left = Math.max(8, Math.min(left, window.scrollX + document.documentElement.clientWidth - pw - 8));
      let top = rect.top + window.scrollY - ph - 8;
      if (top < window.scrollY + 4) top = rect.bottom + window.scrollY + 8;
      popup.style.left = left + 'px';
      popup.style.top = top + 'px';
    };
    p.addEventListener('contextmenu', onWord);
    p.addEventListener('click', onWord);
    return p;
  }

  /* ---------- views ---------- */
  function countsEl(c, large) {
    return h('span', { class: 'counts' + (large ? ' large' : ''), title: 'correct / hint(s) / incorrect / remain' },
      h('span', { class: 'c-correct' }, c.correct, large && h('span', { class: 'lbl' }, 'correct')),
      h('span', { class: 'c-hint' }, c.hint, large && h('span', { class: 'lbl' }, 'hint(s)')),
      h('span', { class: 'c-incorrect' }, c.incorrect, large && h('span', { class: 'lbl' }, 'incorrect')),
      h('span', { class: 'c-unanswered' }, c.unanswered, large && h('span', { class: 'lbl' }, 'remain')));
  }

  function skippedNotice() {
    if (!state.skipped.length) return null;
    return h('div', { class: 'notice warn small' },
      h('strong', null, 'Some files were skipped:'),
      h('ul', null, state.skipped.map(s => h('li', null, `${s.name}: ${s.reason}`))));
  }

  async function viewSetup() {
    const saved = await idbGet(FOLDER_KEY).catch(() => null);
    const box = h('div', { class: 'notice' });
    const folderTip = h('p', { class: 'small muted' },
      'The folder window shows only folders, not your .json files. That’s normal: open the folder that holds your lists and click “Select Folder”.');
    if (saved) {
      box.append(
        h('h1', null, 'Welcome back'),
        h('p', null, `Allow the app to read your practice lists folder “${saved.name}” again.`),
        h('div', { class: 'row-actions' },
          h('button', { class: 'primary big', onclick: () => reconnectFolder(saved) }, `Open “${saved.name}”`),
          h('button', { onclick: pickFolder }, 'Choose a different folder')),
        h('p', { class: 'small muted' }, 'Tip: when Chrome or Edge asks, choose “Allow on every visit” to skip this step next time.'));
    } else {
      box.append(
        h('h1', null, 'Choose your practice lists folder'),
        h('p', null, 'Pick the folder that holds your list files, ideally the Google Drive folder “Japanese Practice Lists” synced by Google Drive for desktop. New lists added there show up automatically.'),
        h('div', { class: 'row-actions' },
          h('button', { class: 'primary big', onclick: pickFolder }, 'Choose folder')),
        folderTip,
        h('p', { class: 'small', style: 'margin-bottom:0' },
          h('button', { class: 'link small', style: 'padding:0', onclick: () => switchMode('files') }, 'On a phone? Add list files instead')));
    }
    show(box);
  }

  function viewLists() {
    const lists = [...state.lists.values()].sort((a, b) =>
      a.title.localeCompare(b.title, undefined, { numeric: true }));
    const active = [], archived = [];
    for (const l of lists) (getProgress(l.id).archived ? archived : active).push(l);

    const row = (l) => {
      const p = getProgress(l.id);
      const meta = [l.kind && l.kind[0].toUpperCase() + l.kind.slice(1), `${l.cards.length} cards`].filter(Boolean).join(' · ');
      // Line 1: title (full width). Line 2: kind · cards. Line 3: date. Counts and Archive sit beside lines 2–3.
      return h('div', { class: 'list-row' + (p.archived ? ' archived' : '') },
        h('a', { class: 'title', href: '#/list/' + encodeURIComponent(l.id) },
          h('span', { class: 'name' }, l.title),
          h('span', { class: 'meta' }, meta),
          l.created && h('span', { class: 'meta date' }, l.created)),
        countsEl(counts(l, p)),
        h('button', { class: 'link small', title: p.archived ? 'Show this list again' : 'Hide this list (progress is kept)', onclick: () => {
          p.archived = !p.archived; saveProgress(l.id, p); render();
        } }, p.archived ? 'Unarchive' : 'Archive'));
    };

    const nodes = [
      h('div', { class: 'toolbar' },
        h('h1', { style: 'margin:0' }, 'Practice lists'),
        h('span', { class: 'spacer' }),
        FOLDER_MODE && state.folder && h('button', { onclick: async () => { await reloadFolder(); render(); } }, 'Refresh'),
        FOLDER_MODE && h('button', { onclick: pickFolder }, 'Change folder'),
        !FOLDER_MODE && lists.length > 0 && h('button', { class: 'primary', onclick: chooseListFiles }, 'Add lists')),
      state.notRemembered && h('div', { class: 'notice warn small' }, 'This browser couldn’t remember the folder, so you’ll pick it again next visit.'),
      skippedNotice(),
    ];
    if (!lists.length && !FOLDER_MODE) {
      nodes.push(h('div', { class: 'notice' },
        h('p', { style: 'margin-top:0' }, 'Add your practice list files (.json). The app keeps a copy on this device, so you only add each list once.'),
        h('div', { class: 'row-actions', style: 'margin-top:12px' },
          h('button', { class: 'primary big', onclick: chooseListFiles }, 'Add lists')),
        h('p', { class: 'small muted', style: 'margin-bottom:0' },
          'To pick from Google Drive: in the file picker, tap ☰ (top left) and choose Drive, then open “Japanese Practice Lists”. Press and hold a file to select several.'),
        HAS_PICKER && !IS_PHONE && h('p', { class: 'small', style: 'margin-bottom:0' },
          h('button', { class: 'link small', style: 'padding:0', onclick: () => switchMode('folder') }, 'On a computer? Choose a folder instead'))));
    } else if (!lists.length) {
      nodes.push(h('div', { class: 'notice' },
        h('p', { style: 'margin-top:0' }, `No practice lists found. ${state.scanned || 0} .json file(s) were found in the folder.`),
        h('p', { class: 'small muted', style: 'margin-bottom:0' }, 'Practice lists are .json files containing "format": "japanese-study-list". Make sure you picked the folder that holds them (folders inside it are searched too).')));
    } else {
      nodes.push(active.length
        ? h('div', { class: 'list-rows' }, active.map(row))
        : h('div', { class: 'notice' }, 'All lists are archived.'));
      if (archived.length) {
        nodes.push(h('div', { class: 'toolbar' },
          h('button', { class: 'link', onclick: () => { state.showArchived = !state.showArchived; render(); } },
            (state.showArchived ? 'Hide archived' : 'Show archived') + ` (${archived.length})`)));
        if (state.showArchived) nodes.push(h('div', { class: 'list-rows' }, archived.map(row)));
      }
    }
    show(...nodes.filter(Boolean));
  }

  function viewList(list) {
    const p = getProgress(list.id);
    const c = counts(list, p);
    const pass = activePass(list, p);
    const startLabel = pass ? `Continue quiz (card ${pass.index + 1} of ${pass.queue.length})` : 'Start quiz';

    show(
      h('p', null, h('a', { href: '#/' }, '← All lists')),
      h('h1', null, list.title),
      countsEl(c, true),
      h('h2', null, 'Sentences'),
      h('ol', { class: 'sentences' }, list.cards.map((card, i) => {
        const r = p.results[card.id];
        const open = () => showSentence(card);
        return h('li', { class: 'clickable', role: 'button', tabindex: '0', title: 'Show the answer',
            onclick: e => { e.stopPropagation(); open(); },
            onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } },
          h('span', { class: 'num' }, i + 1),
          h('span', { class: 'mark ' + (r || '') }, { correct: '✓', hint: '–', incorrect: '✗' }[r] || ''),
          h('span', null, card.english));
      })),
      h('div', { class: 'row-actions' },
        h('button', { class: 'primary big', onclick: () => startQuiz(list) }, startLabel),
        h('button', { class: 'big', disabled: c.unanswered === c.total && !p.pass, onclick: () => confirmReset(list) }, 'Reset questions')),
      !FOLDER_MODE && h('p', { style: 'margin-top:32px' },
        h('button', { class: 'link small', onclick: () => confirmRemove(list) }, 'Remove this list from this device')));
  }

  // Kana, romaji and the breakdown: the answer side of a card.
  function answerDetails(card) {
    const bd = card.breakdown || {};
    return [
      h('p', { class: 'kana', lang: 'ja' }, card.kana),
      h('p', { class: 'romaji' }, card.romaji),
      Array.isArray(bd.rows) && bd.rows.length > 0 && [
        h('h2', null, 'Words'),
        h('div', { class: 'table-wrap' }, h('table', { class: 'breakdown' },
          h('thead', null, h('tr', null, h('th', null, 'Japanese'), h('th', null, 'Romaji'), h('th', null, 'Meaning'), h('th', null, 'Role'))),
          h('tbody', null, bd.rows.map(r => h('tr', null,
            h('td', { class: 'ja', lang: 'ja' }, r.ja || ''), h('td', null, r.romaji || ''),
            h('td', null, r.meaning || ''), h('td', null, r.role || ''))))))],
      bd.explanation && [h('h2', null, 'Explanation'), h('p', null, bd.explanation)],
      Array.isArray(bd.points) && bd.points.length > 0 && [h('h2', null, 'Worth noticing'), h('ul', null, bd.points.map(x => h('li', null, x)))],
      Array.isArray(bd.notLearned) && bd.notLearned.length > 0 && [h('h2', null, 'Not learned yet'), h('ul', null, bd.notLearned.map(x => h('li', null, typeof x === 'string' ? x : JSON.stringify(x))))],
    ];
  }

  // List page: the answer for one sentence, to read only (no quiz buttons). Uses the notes window.
  function showSentence(card) {
    hidePopup();
    notesBody.className = 'sentence-view';
    notesBody.replaceChildren(...clean([
      h('div', { class: 'types' }, card.types.map(t => h('span', { class: 'chip' }, t))),
      h('p', { class: 'english' }, card.english),
      h('div', { class: 'answer' }, answerDetails(card)),
    ]));
    notesBackdrop.hidden = false;
    notesBackdrop.querySelector('.notes-modal').scrollTop = 0;
    document.getElementById('notes-close').focus();
  }

  function confirmReset(list, after) {
    confirmModal('Reset questions?', `All ${list.cards.length} sentences in “${list.title}” go back to unanswered.`, 'Reset', () => {
      const p = getProgress(list.id);
      p.results = {};
      p.pass = null;
      saveProgress(list.id, p);
      if (after) after(); else render();
    });
  }

  function startQuiz(list) {
    const p = getProgress(list.id);
    state.revealed = false;
    state.passDone = null;
    if (!activePass(list, p)) {
      const unanswered = list.cards.filter(c => !p.results[c.id]).map(c => c.id);
      // Second pass: cards answered wrong or with the hint open.
      const wrong = list.cards.filter(c => p.results[c.id] === 'incorrect' || p.results[c.id] === 'hint').map(c => c.id);
      if (unanswered.length) p.pass = { queue: unanswered, index: 0, retry: false };
      else if (wrong.length) p.pass = { queue: wrong, index: 0, retry: true };
      else p.pass = null; // everything correct: quiz view shows the perfect-score screen
      saveProgress(list.id, p);
    }
    const target = '#/quiz/' + encodeURIComponent(list.id);
    if (location.hash === target) render(); else location.hash = target;
  }

  function perfectScreen(list) {
    show(h('div', { class: 'card centered' },
      h('div', { class: 'big-icon' }, '🎉'),
      h('h1', null, 'Perfect score!'),
      h('p', { class: 'muted' }, `Every sentence in “${list.title}” is correct.`),
      h('div', { class: 'row-actions' },
        h('button', { onclick: () => { location.hash = '#/'; } }, 'Back to lists'),
        h('button', { class: 'primary', onclick: () => {
          const p = getProgress(list.id);
          p.results = {}; p.pass = null; saveProgress(list.id, p);
          startQuiz(list);
        } }, 'Reset and start again'))));
  }

  function passDoneScreen(list) {
    const c = counts(list, getProgress(list.id));
    const s = state.passDone;
    show(h('div', { class: 'card centered' },
      h('div', { class: 'big-icon' }, '✓'),
      h('h1', null, 'Pass finished'),
      h('p', null, `This pass: ${s.correct} correct, ${s.hint} with a hint, ${s.incorrect} incorrect.`),
      countsEl(c, true),
      h('div', { class: 'row-actions' },
        h('button', { onclick: () => { location.hash = '#/list/' + encodeURIComponent(list.id); } }, 'Back to list'),
        h('button', { class: 'primary', onclick: () => startQuiz(list) },
          `Go over the ${c.incorrect + c.hint} wrong or hinted`))));
  }

  function viewQuiz(list) {
    hidePopup();
    if (state.passDone) {
      const c = counts(list, getProgress(list.id));
      if (c.correct === c.total) { state.passDone = null; return perfectScreen(list); }
      return passDoneScreen(list);
    }
    const p = getProgress(list.id);
    const pass = activePass(list, p);
    if (!pass) {
      const c = counts(list, p);
      if (c.correct === c.total) return perfectScreen(list);
      // No pass running (e.g. page reloaded on a finished pass): back to the list page.
      location.replace('#/list/' + encodeURIComponent(list.id));
      return;
    }
    const card = list.cards.find(c => c.id === pass.queue[pass.index]);
    const hasHint = card.hints.length > 0 || patternsFor(card).length > 0;
    const hinted = pass.hinted === card.id; // hint opened: no Correct/Incorrect choice
    const isLast = pass.index === pass.queue.length - 1;

    const cardEl = h('div', { class: 'card' },
      h('div', { class: 'types' },
        pass.retry && h('span', { class: 'pass-tag' }, 'Second look'),
        card.types.map(t => h('span', { class: 'chip' }, t))),
      renderEnglish(card.english, card.lookups),
      !state.revealed && h('p', { class: 'tip' }, TOUCH ? 'Tap a word to see its kana.' : 'Right-click a word to see its kana.'),
      !state.revealed && h('div', { class: 'card-actions' },
        h('button', { class: 'primary big', onclick: reveal }, 'Show answer'),
        hasHint && h('button', { class: 'big', onclick: () => showHints(card, list) }, 'Hint')),
      state.revealed && h('div', { class: 'answer' },
        answerDetails(card),
        hinted
          ? h('div', { class: 'mark-actions' },
              h('button', { class: 'primary', onclick: () => mark('hint') }, isLast ? 'Finish quiz' : 'Next question'))
          : h('div', { class: 'mark-actions' },
              h('button', { class: 'incorrect', onclick: () => mark('incorrect') }, '✗ Incorrect'),
              h('button', { class: 'correct', onclick: () => mark('correct') }, '✓ Correct'))));

    show(
      h('div', { class: 'quiz-top' },
        h('a', { href: '#/list/' + encodeURIComponent(list.id) }, '← ' + list.title),
        h('span', { class: 'muted small' }, `Card ${pass.index + 1} of ${pass.queue.length}`)),
      h('div', { class: 'progress-bar' }, h('div', { style: `width:${(pass.index / pass.queue.length) * 100}%` })),
      cardEl);

    // Pick up edits to Grammar Summary.md; redraw if this card's Hint button changes.
    refreshNotes().then(changed => {
      const stillHere = location.hash === '#/quiz/' + encodeURIComponent(list.id) && !state.passDone &&
        activePass(list, getProgress(list.id))?.queue[activePass(list, getProgress(list.id)).index] === card.id;
      if (changed && stillHere && hasHint !== (card.hints.length > 0 || patternsFor(card).length > 0)) viewQuiz(list);
    });

    function reveal() { state.revealed = true; hidePopup(); viewQuiz(list); window.scrollTo(0, 0); }

    function mark(result) {
      const p = getProgress(list.id);
      const pass = activePass(list, p);
      if (!pass) return;
      // Opening the hint on this card turns either answer into "hint used".
      p.results[card.id] = pass.hinted === card.id ? 'hint' : result;
      const index = pass.index + 1;
      if (index >= pass.queue.length) {
        const passResults = pass.queue.map(id => p.results[id]);
        state.passDone = {
          correct: passResults.filter(r => r === 'correct').length,
          hint: passResults.filter(r => r === 'hint').length,
          incorrect: passResults.filter(r => r === 'incorrect').length,
        };
        p.pass = null;
      } else {
        p.pass = { queue: pass.queue, index, retry: pass.retry };
      }
      saveProgress(list.id, p);
      state.revealed = false;
      viewQuiz(list);
      window.scrollTo(0, 0);
    }

    quizKeys = (e) => {
      if (!modalBackdrop.hidden || e.ctrlKey || e.metaKey || e.altKey) return;
      if (!state.revealed && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); reveal(); }
      else if (!state.revealed && (e.key === 'h' || e.key === 'H') && hasHint) showHints(card, list);
      else if (state.revealed && hinted && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); mark('hint'); }
      else if (state.revealed && !hinted && e.key === '1') mark('incorrect');
      else if (state.revealed && !hinted && e.key === '2') mark('correct');
    };
  }

  async function showHints(card, list) {
    await refreshNotes(); // so edits to the notes show up
    const patterns = patternsFor(card, true);
    const body = [h('h3', null, 'Hint')];
    if (card.hints.length) body.push(h('ol', { class: 'hint-list' }, card.hints.map(t => h('li', null, t))));
    if (patterns.length) {
      const md = h('div', { class: 'md hint-pattern' });
      md.innerHTML = patterns.map(renderMarkdown).join('\n'); // safe: renderMarkdown escapes the file's text
      body.push(h('h2', { class: 'pattern-heading' }, 'Pattern'), md);
    }
    if (!card.hints.length && !patterns.length) body.push(h('p', { class: 'muted' }, 'No hint for this card.'));
    openModal(body, [{ label: 'Close', class: 'primary' }], { wide: patterns.length > 0 });
    // Opening the hint marks this card "hint used" when it's answered (kept across reloads).
    const p = getProgress(list.id);
    if (p.pass && p.pass.queue[p.pass.index] === card.id) { p.pass.hinted = card.id; saveProgress(list.id, p); }
  }

  /* ---------- keyboard ---------- */
  let quizKeys = null;
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { hidePopup(); if (!notesBackdrop.hidden) closeNotes(); else closeModal(); return; }
    if (!notesBackdrop.hidden) return; // don't answer quiz cards while reading notes
    if (location.hash.startsWith('#/quiz/') && quizKeys) quizKeys(e);
  });

  /* ---------- routing ---------- */
  function render() {
    hidePopup();
    document.getElementById('version').textContent = 'Version ' + VERSION;
    quizKeys = null;
    if (!state.loaded) return viewSetup();
    const [, route, rawId] = location.hash.match(/^#\/(list|quiz)\/(.+)$/) || [];
    const list = rawId && state.lists.get(decodeURIComponent(rawId));
    if (route && !list) { location.replace('#/'); return; }
    if (route === 'list') { state.passDone = null; return viewList(list); }
    if (route === 'quiz') return viewQuiz(list);
    state.passDone = null;
    return viewLists();
  }

  window.addEventListener('hashchange', async () => {
    state.revealed = false;
    // Re-read the folder when going back to the lists page so new files appear.
    if ((location.hash === '' || location.hash === '#/') && state.folder) {
      try { await reloadFolder(); } catch { /* keep what we have */ }
    }
    render();
  });

  async function init() {
    if (!FOLDER_MODE) {
      try { await reloadSaved(); }
      catch (e) { state.loaded = true; alertModal('Could not open saved lists', `${e.name}: ${e.message || e}`); }
    } else {
      try {
        const saved = await idbGet(FOLDER_KEY);
        if (saved && (await saved.queryPermission({ mode: 'read' })) === 'granted') {
          state.folder = saved;
          await reloadFolder();
        }
      } catch { /* fall through to setup */ }
    }
    await refreshNotes(); // so the first card already knows whether it has a Pattern hint
    render();
  }

  // Offline support and home-screen install (only works when served over https/localhost).
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  init();
})();
