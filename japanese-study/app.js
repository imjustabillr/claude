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
  const VERSION = '1.2';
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
    let correct = 0, incorrect = 0;
    for (const c of list.cards) {
      const r = p.results[c.id];
      if (r === 'correct') correct++;
      else if (r === 'incorrect') incorrect++;
    }
    return { correct, incorrect, unanswered: list.cards.length - correct - incorrect, total: list.cards.length };
  }

  // Active pass with card ids that still exist in the file.
  function activePass(list, p) {
    if (!p.pass) return null;
    const ids = new Set(list.cards.map(c => c.id));
    const queue = p.pass.queue.filter(id => ids.has(id));
    const index = Math.min(p.pass.index, queue.length);
    if (index >= queue.length) return null;
    return { queue, index, retry: !!p.pass.retry };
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

  /* ---------- modal & popup ---------- */
  function openModal(bodyNodes, actions) {
    modalBody.replaceChildren(...bodyNodes);
    modalActions.replaceChildren(...actions.map(a =>
      h('button', { class: a.class || '', onclick: () => { if (a.keepOpen) a.run(); else { closeModal(); a.run && a.run(); } } }, a.label)));
    modalBackdrop.hidden = false;
    const primary = modalActions.querySelector('button.primary') || modalActions.lastElementChild;
    if (primary) primary.focus();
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
      let text, none = false;
      if (ri >= 0) {
        const lk = ranges[ri].lookup;
        tokens.filter(t => Number(t.dataset.r) === ri).forEach(t => t.classList.add('hl'));
        if (lk.kana) text = lk.kana;
        else { text = 'Not said in Japanese'; none = true; }
      } else {
        span.classList.add('hl');
        text = 'No lookup for this word';
        none = true;
      }
      popup.textContent = text;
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
    return h('span', { class: 'counts' + (large ? ' large' : ''), title: 'correct / incorrect / unanswered' },
      h('span', { class: 'c-correct' }, c.correct, large && h('span', { class: 'lbl' }, 'correct')),
      h('span', { class: 'c-incorrect' }, c.incorrect, large && h('span', { class: 'lbl' }, 'incorrect')),
      h('span', { class: 'c-unanswered' }, c.unanswered, large && h('span', { class: 'lbl' }, 'unanswered')));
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
    app.replaceChildren(box);
  }

  function viewLists() {
    const lists = [...state.lists.values()].sort((a, b) =>
      a.title.localeCompare(b.title, undefined, { numeric: true }));
    const active = [], archived = [];
    for (const l of lists) (getProgress(l.id).archived ? archived : active).push(l);

    const row = (l) => {
      const p = getProgress(l.id);
      const meta = [l.kind && l.kind[0].toUpperCase() + l.kind.slice(1), `${l.cards.length} cards`, l.created].filter(Boolean).join(' · ');
      return h('div', { class: 'list-row' + (p.archived ? ' archived' : '') },
        h('a', { class: 'title', href: '#/list/' + encodeURIComponent(l.id) }, l.title, h('span', { class: 'meta' }, meta)),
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
    app.replaceChildren(...nodes.filter(Boolean));
  }

  function viewList(list) {
    const p = getProgress(list.id);
    const c = counts(list, p);
    const pass = activePass(list, p);
    const startLabel = pass ? `Continue quiz (card ${pass.index + 1} of ${pass.queue.length})` : 'Start quiz';

    app.replaceChildren(
      h('p', null, h('a', { href: '#/' }, '← All lists')),
      h('h1', null, list.title),
      countsEl(c, true),
      h('h2', null, 'Sentences'),
      h('ol', { class: 'sentences' }, list.cards.map((card, i) => {
        const r = p.results[card.id];
        return h('li', null,
          h('span', { class: 'num' }, i + 1),
          h('span', { class: 'mark ' + (r || '') }, r === 'correct' ? '✓' : r === 'incorrect' ? '✗' : ''),
          h('span', null, card.english));
      })),
      h('div', { class: 'row-actions' },
        h('button', { class: 'primary big', onclick: () => startQuiz(list) }, startLabel),
        h('button', { class: 'big', disabled: c.unanswered === c.total && !p.pass, onclick: () => confirmReset(list) }, 'Reset questions')),
      !FOLDER_MODE && h('p', { style: 'margin-top:32px' },
        h('button', { class: 'link small', onclick: () => confirmRemove(list) }, 'Remove this list from this device')));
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
      const wrong = list.cards.filter(c => p.results[c.id] === 'incorrect').map(c => c.id);
      if (unanswered.length) p.pass = { queue: unanswered, index: 0, retry: false };
      else if (wrong.length) p.pass = { queue: wrong, index: 0, retry: true };
      else p.pass = null; // everything correct: quiz view shows the perfect-score screen
      saveProgress(list.id, p);
    }
    const target = '#/quiz/' + encodeURIComponent(list.id);
    if (location.hash === target) render(); else location.hash = target;
  }

  function perfectScreen(list) {
    app.replaceChildren(h('div', { class: 'card centered' },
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
    app.replaceChildren(h('div', { class: 'card centered' },
      h('div', { class: 'big-icon' }, '✓'),
      h('h1', null, 'Pass finished'),
      h('p', null, `This pass: ${s.correct} correct, ${s.incorrect} incorrect.`),
      countsEl(c, true),
      h('div', { class: 'row-actions' },
        h('button', { onclick: () => { location.hash = '#/list/' + encodeURIComponent(list.id); } }, 'Back to list'),
        h('button', { class: 'primary', onclick: () => startQuiz(list) },
          `Go over the ${c.incorrect} I got wrong`))));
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
    const bd = card.breakdown || {};

    const cardEl = h('div', { class: 'card' },
      h('div', { class: 'types' },
        pass.retry && h('span', { class: 'pass-tag' }, 'Second look'),
        card.types.map(t => h('span', { class: 'chip' }, t))),
      renderEnglish(card.english, card.lookups),
      !state.revealed && h('p', { class: 'tip' }, TOUCH ? 'Tap a word to see its kana.' : 'Right-click a word to see its kana.'),
      !state.revealed && h('div', { class: 'card-actions' },
        h('button', { class: 'primary big', onclick: reveal }, 'Show answer'),
        card.hints.length > 0 && h('button', { class: 'big', onclick: () => showHints(card) },
          card.hints.length > 1 ? `Hint (${card.hints.length})` : 'Hint')),
      state.revealed && h('div', { class: 'answer' },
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
        h('div', { class: 'mark-actions' },
          h('button', { class: 'incorrect', onclick: () => mark('incorrect') }, '✗ Incorrect'),
          h('button', { class: 'correct', onclick: () => mark('correct') }, '✓ Correct'))));

    app.replaceChildren(
      h('div', { class: 'quiz-top' },
        h('a', { href: '#/list/' + encodeURIComponent(list.id) }, '← ' + list.title),
        h('span', { class: 'muted small' }, `Card ${pass.index + 1} of ${pass.queue.length}`)),
      h('div', { class: 'progress-bar' }, h('div', { style: `width:${(pass.index / pass.queue.length) * 100}%` })),
      cardEl,
      h('div', { class: 'keys' }, state.revealed
        ? [h('kbd', null, '1'), ' incorrect   ', h('kbd', null, '2'), ' correct']
        : [h('kbd', null, 'Space'), ' show answer   ', card.hints.length > 0 && [h('kbd', null, 'H'), ' hint']]));

    function reveal() { state.revealed = true; hidePopup(); viewQuiz(list); window.scrollTo(0, 0); }

    function mark(result) {
      const p = getProgress(list.id);
      const pass = activePass(list, p);
      if (!pass) return;
      p.results[card.id] = result;
      const index = pass.index + 1;
      if (index >= pass.queue.length) {
        const passResults = pass.queue.map(id => p.results[id]);
        state.passDone = {
          correct: passResults.filter(r => r === 'correct').length,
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
      else if (!state.revealed && (e.key === 'h' || e.key === 'H') && card.hints.length) showHints(card);
      else if (state.revealed && e.key === '1') mark('incorrect');
      else if (state.revealed && e.key === '2') mark('correct');
    };
  }

  function showHints(card) {
    let shown = 1;
    const draw = () => {
      const body = [h('h3', null, card.hints.length > 1 ? `Hint ${shown} of ${card.hints.length}` : 'Hint'),
        h('ol', { style: 'padding-left:20px;margin:0' }, card.hints.slice(0, shown).map(t => h('li', { style: 'margin-bottom:8px' }, t)))];
      const actions = [];
      if (shown < card.hints.length) actions.push({ label: 'Another hint', keepOpen: true, run: () => { shown++; draw(); } });
      actions.push({ label: 'Close', class: 'primary' });
      openModal(body, actions);
    };
    draw();
  }

  /* ---------- keyboard ---------- */
  let quizKeys = null;
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { hidePopup(); closeModal(); return; }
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
    render();
  }

  // Offline support and home-screen install (only works when served over https/localhost).
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  init();
})();
