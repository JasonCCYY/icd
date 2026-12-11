'use strict';

// ─── Abbreviation map ────────────────────────────────────────────────────────
const ABBR = [
  { pattern: /\ba\/w\b/gi,  expand: 'abrasion' },
  { pattern: /\baw\b/gi,    expand: 'abrasion' },
  { pattern: /\bspo\b/gi,   expand: 'spondylosis' },
  { pattern: /\bspr\b/gi,   expand: 'sprain' },
  { pattern: /\bten\b/gi,   expand: 'tendinitis' },
  { pattern: /\bcon\b/gi,   expand: 'contusion' },
  { pattern: /\bfr\b/gi,    expand: 'fracture' },
  { pattern: /\brc\b/gi,    expand: 'rotator cuff' },
  { pattern: /\brt\b/gi,    expand: 'right' },
  { pattern: /\blt\b/gi,    expand: 'left' },
  { pattern: /\bL-/gi,      expand: 'lumbar ' },
  { pattern: /\bC-/gi,      expand: 'cervical ' },
  { pattern: /\bl\b/gi,     expand: 'lumbar' },
  { pattern: /\bc\b/gi,     expand: 'cervical' },
];

const ABBR_DISPLAY = [
  ['rt / Rt', 'right'],      ['lt / Lt', 'left'],
  ['a/w / aw', 'abrasion'],  ['con', 'contusion'],
  ['fr', 'fracture'],        ['spr', 'sprain'],
  ['spo', 'spondylosis'],    ['ten', 'tendinitis'],
  ['L- / l', 'lumbar'],      ['C- / c', 'cervical'],
  ['rc', 'rotator cuff'],
];

// ─── DOM refs ────────────────────────────────────────────────────────────────
const searchInput = document.getElementById('search-input');
const clearBtn    = document.getElementById('clear-btn');
const abbrHint    = document.getElementById('abbr-hint');
const statusEl    = document.getElementById('status');
const resultsList = document.getElementById('results-list');
const toastEl     = document.getElementById('toast');
const resultsArea = document.getElementById('results-area');

// ─── Abbreviation toggle panel ───────────────────────────────────────────────
function renderAbbrPanel() {
  const wrap = document.createElement('div');
  wrap.id = 'abbr-wrap';
  const btn = document.createElement('button');
  btn.id = 'abbr-toggle';
  btn.textContent = '縮寫對照 ▾';
  const panel = document.createElement('div');
  panel.id = 'abbr-panel';
  panel.hidden = true;
  const grid = ABBR_DISPLAY.map(([k, v]) =>
    `<span><span class="abbr-tag">${k}</span> → ${v}</span>`
  ).join('');
  panel.innerHTML = `<div class="abbr-grid">${grid}</div>`;
  btn.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    btn.textContent = panel.hidden ? '縮寫對照 ▾' : '縮寫對照 ▴';
  });
  wrap.appendChild(btn);
  wrap.appendChild(panel);
  resultsArea.parentNode.insertBefore(wrap, resultsArea);
}
renderAbbrPanel();

// ─── Chinese lookup (local zh.json, 健保署 2023 官方中文版) ───────────────────
let zhMap = null;
let zhPromise = null;

// 第一次搜尋才下載並解析（約 5 MB），不拖慢啟動
function ensureZh() {
  if (!zhPromise) {
    zhPromise = fetch('zh.json')
      .then(r => r.json())
      .then(data => { zhMap = data; })
      .catch(() => { zhPromise = null; });
  }
  return zhPromise;
}

function getZhName(code) {
  if (!zhMap) return null;
  // NLM returns codes with dot (M47.26); zh.json keys have no dot (M4726)
  return zhMap[code.replace(/\./g, '')] || null;
}

// ─── ICD code auto-format (m4726 → M47.26) ───────────────────────────────────
function maybeFormatCode(q) {
  const m = q.trim().match(/^([A-Za-z])(\d{2})([A-Za-z0-9]+)$/);
  if (m) return `${m[1].toUpperCase()}${m[2]}.${m[3].toUpperCase()}`;
  return q;
}

// ─── Expand abbreviations ────────────────────────────────────────────────────
function expandAbbr(raw) {
  let q = raw.trim();
  const applied = [];
  for (const { pattern, expand } of ABBR) {
    const next = q.replace(pattern, expand);
    if (next !== q) { applied.push(expand); q = next; }
  }
  q = q.replace(/\s+/g, ' ').trim();
  return { expanded: q, applied };
}

// ─── API search (NIH NLM) ────────────────────────────────────────────────────
const API_BASE = 'https://clinicaltables.nlm.nih.gov/api/icd10cm/v3/search';
let abortController = null;

// ─── 診斷碼 Sheet data ───────────────────────────────────────────────────────
let diagSheetData = null; // [{name, code}]

async function loadDiagData() {
  if (diagSheetData) return diagSheetData;
  // 不重試：Sheet 載入失敗時不讓搜尋卡住
  diagSheetData = await loadSheet('診斷碼', 'diag_sheet', 0);
  return diagSheetData;
}

// Sheet 名稱是你自己的簡寫（如 Lt clavicle），所以用「輸入原文」和「縮寫展開後」各比對一次
function searchDiagSheet(...queries) {
  if (!diagSheetData) return [];
  const tokenSets = queries
    .map(q => q.toLowerCase().split(/\s+/).filter(Boolean))
    .filter(t => t.length);
  return diagSheetData.filter(r => {
    const name = r.name.toLowerCase();
    return tokenSets.some(tokens => tokens.every(t => name.includes(t)));
  });
}

const lookupCache = new Map();

async function lookupCodeInfo(code) {
  // Look up a specific ICD code via NLM API to get English + Chinese names
  const key = code.replace(/\./g, '');
  if (lookupCache.has(key)) return lookupCache.get(key);
  const url = `${API_BASE}?terms=${encodeURIComponent(code)}&sf=code,name&df=code,name&maxList=5`;
  try {
    const resp = await fetch(url);
    const data = await resp.json();
    const items = data[3] || [];
    // Find exact code match
    const match = items.find(([c]) => c.replace(/\./g,'') === key);
    if (match) {
      const info = { code: match[0], name: match[1] };
      lookupCache.set(key, info);
      return info;
    }
  } catch(e) {}
  return null;
}

async function searchSheetResults(query, raw, onResults) {
  await loadDiagData();
  const matches = searchDiagSheet(raw, query).slice(0, 5);
  if (matches.length) onResults(matches.map(r => ({ code: r.code, name: r.code, sheetName: r.name })));
  return Promise.all(matches.map(async r => {
    const info = await lookupCodeInfo(r.code);
    if (!info) return { code: r.code, name: r.code, sheetName: r.name };
    return { code: info.code, name: info.name, sheetName: r.name };
  }));
}

async function searchICD(query) {
  if (abortController) abortController.abort();
  abortController = new AbortController();
  const url = `${API_BASE}?terms=${encodeURIComponent(query)}&sf=code,name&df=code,name&maxList=30`;
  const resp = await fetch(url, { signal: abortController.signal });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  const items = data[3] || [];
  const results = items.map(([code, name]) => ({ code, name }));
  results.sort((a, b) => {
    const ai = /initial/i.test(a.name) ? 0 : 1;
    const bi = /initial/i.test(b.name) ? 0 : 1;
    return ai - bi;
  });
  return results;
}

// ─── Render results ───────────────────────────────────────────────────────────
function renderResults(items) {
  resultsList.innerHTML = '';
  if (!items.length) {
    resultsList.innerHTML = '<li class="no-results">查無結果</li>';
    return;
  }
  for (const { code, name, sheetName } of items) {
    const zh = getZhName(code);
    const li = document.createElement('li');
    li.className = 'result-item' + (sheetName ? ' result-sheet' : '');
    li.innerHTML = `
      <div class="result-inner">
        <span class="code-badge">${escHtml(code)}</span>
        <span class="result-text-wrap">
          <span class="result-en">${escHtml(name)}</span>
          ${zh ? `<span class="result-zh">${escHtml(zh)}</span>` : ''}
          ${sheetName ? `<span class="result-sheet-name">${escHtml(sheetName)}</span>` : ''}
        </span>
      </div>`;
    li.addEventListener('click', () => copyCode(li, code));
    resultsList.appendChild(li);
  }
}

function escHtml(s) {
  return s.replace(/[&<>"']/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ─── Copy code (strip dots) ───────────────────────────────────────────────────
let toastTimer = null;

function copyCode(li, code) {
  const clean = code.replace(/\./g, '');
  navigator.clipboard.writeText(clean).then(() => flashCopy(li, clean))
    .catch(() => {
      const ta = document.createElement('textarea');
      ta.value = clean;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.focus(); ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      flashCopy(li, clean);
    });
}

function flashCopy(li, clean) {
  li.classList.add('copied');
  showToast(`已複製 ${clean}`);
  setTimeout(() => li.classList.remove('copied'), 1200);
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
}

// ─── App 內確認視窗（取代瀏覽器原生 confirm）──────────────────────────────────
function appConfirm(message) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    overlay.innerHTML =
      '<div class="confirm-box"><div class="confirm-msg"></div>' +
      '<div class="confirm-btns"><button class="confirm-cancel">取消</button>' +
      '<button class="confirm-ok">確認</button></div></div>';
    overlay.querySelector('.confirm-msg').textContent = message;
    const onKey = e => { if (e.key === 'Escape') done(false); };
    const done = v => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(v);
    };
    overlay.querySelector('.confirm-ok').addEventListener('click', () => done(true));
    overlay.querySelector('.confirm-cancel').addEventListener('click', () => done(false));
    overlay.addEventListener('click', e => { if (e.target === overlay) done(false); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    overlay.querySelector('.confirm-ok').focus();
  });
}

// ─── Search handler ───────────────────────────────────────────────────────────
let debounceTimer = null;

function handleInput() {
  clearTimeout(debounceTimer);
  const seq = ++searchSeq;
  abortController?.abort();
  const raw = searchInput.value;
  clearBtn.classList.toggle('visible', raw.length > 0);

  if (!raw.trim()) {
    abbrHint.textContent = '';
    statusEl.textContent = '';
    resultsList.innerHTML = '';
    return;
  }

  const formatted = maybeFormatCode(raw.trim());
  let query, hint;
  if (formatted !== raw.trim()) {
    query = formatted;
    hint = `代碼：${formatted}`;
  } else {
    const { expanded, applied } = expandAbbr(raw);
    query = expanded;
    hint = applied.length ? `搜索：${expanded}` : '';
  }

  abbrHint.innerHTML = hint ? `${hint} <button id="g-search-btn">G搜尋</button>` : '';
  if (hint) {
    document.getElementById('g-search-btn').addEventListener('click', () => {
      window.open(`https://www.google.com/search?q=${encodeURIComponent(query + ' icd 10')}`, '_blank');
    });
  }
  debounceTimer = setTimeout(() => doSearch(query, raw.trim(), seq), 300);
}

let searchSeq = 0;

async function doSearch(query, raw, seq) {
  if (seq !== searchSeq) return;
  statusEl.innerHTML = '<span class="spinner"></span>搜索中…';
  resultsList.innerHTML = '';
  let apiItems = [];
  let sheetResults = [];
  let pending = 2;
  const update = () => {
    if (seq !== searchSeq) return;
    const sheetCodes = new Set(sheetResults.map(r => r.code.replace(/\./g, '')));
    const all = [...sheetResults, ...(apiItems || []).filter(r => !sheetCodes.has(r.code.replace(/\./g, '')))];
    if (!all.length && pending) return;
    if (!all.length && apiItems === null) {
      statusEl.textContent = '網路錯誤，請稍後再試';
      return;
    }
    const notes = [];
    if (apiItems === null) notes.push('NLM 搜尋失敗');
    if (!pending && !diagSheetData) notes.push('Sheet 診斷碼未載入');
    statusEl.textContent = (all.length ? `找到 ${all.length} 筆結果` : '') +
      (notes.length ? `（${notes.join('、')}）` : '') +
      (pending ? '，載入更多結果…' : '');
    renderResults(all);
  };

  const api = searchICD(query).then(items => { apiItems = items; }, () => { apiItems = null; });
  const sheet = searchSheetResults(query, raw, items => {
    sheetResults = items;
    update();
  }).then(items => { sheetResults = items; }, () => {});
  const finish = () => {
    pending--;
    update();
  };
  const dictionary = ensureZh();
  dictionary.then(() => {
    if (zhMap && (apiItems?.length || sheetResults.length)) update();
  });
  await Promise.all([api.then(finish), sheet.then(finish)]);
}

// ─── Tab navigation ───────────────────────────────────────────────────────────
const headerSubTabsMap = { soap: 'soap-top-tabs', cert: 'cert-top-tabs', ops: 'ops-top-tabs' };

function updateHeaderForPage(page) {
  const hasSubTabs = page in headerSubTabsMap;
  document.getElementById('header-title').style.display = hasSubTabs ? 'none' : '';
  Object.values(headerSubTabsMap).forEach(id => {
    document.getElementById(id).style.display = 'none';
  });
  if (hasSubTabs) document.getElementById(headerSubTabsMap[page]).style.display = 'flex';
}
// updateHeaderForPage called at end of file after all listeners are registered

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`page-${btn.dataset.page}`).classList.add('active');
    document.getElementById('header-title').textContent = btn.dataset.title;
    updateHeaderForPage(btn.dataset.page);
    if (btn.dataset.page === 'icd') loadDiagData();
    if (btn.dataset.page === 'ops') loadOpsData();
  });
});

searchInput.addEventListener('input', handleInput);

clearBtn.addEventListener('click', () => {
  searchInput.value = '';
  handleInput();
  searchInput.focus();
});

// ─── 手術碼 page ──────────────────────────────────────────────────────────────
// Apps Script Web App URL（部署後填入）
const OPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbxCaJs3M9JxP6gm2jsSGD2mQn03y1Vdf2zmb1JSvCfJKxLm21HiUNnq--JaEevTeQno4Q/exec';
const OPS_TOKEN      = 'cycicd-ops-X7m3K9pQ';

const opsSearchInput = document.getElementById('ops-search-input');
const opsClearBtn    = document.getElementById('ops-clear-btn');
const opsShowAllBtn  = document.getElementById('ops-show-all-btn');
const opsStatusEl    = document.getElementById('ops-status');
const opsResultsEl   = document.getElementById('ops-results');

document.querySelectorAll('.ops-tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.ops-tab-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const tab = btn.dataset.opsTab;
    document.getElementById('ops-tab-ops').hidden   = tab !== 'ops';
    document.getElementById('ops-tab-notes').hidden = tab !== 'notes';
    if (tab === 'notes') loadNotes();
  });
});

let opsData = null; // parsed rows

// ─── 備註 tab ─────────────────────────────────────────────────────────────────
let notesData = null;
let notesLoaded = false;

const isQuickKey = t => /^(常用|常見)/.test(t);

async function ensureNotesData() {
  if (notesData) return notesData;
  notesData = await loadSheet('備註', 'notes');
  return notesData;
}

function bindNoteCopy(el, text) {
  let timer = null;
  el.addEventListener('click', () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      navigator.clipboard.writeText(text).catch(() => {});
      showToast(`已複製`);
      el.classList.add('notes-row-flash');
      setTimeout(() => el.classList.remove('notes-row-flash'), 500);
    }, 220);
  });
  el.addEventListener('dblclick', e => {
    e.stopPropagation();
    if (timer) { clearTimeout(timer); timer = null; }
    navigator.clipboard.writeText(text).catch(() => {});
    showToast(`已複製`);
  });
}

function renderQuickCards(container) {
  Object.keys(notesData || {}).filter(isQuickKey).forEach(key => {
    const card = document.createElement('div');
    card.className = 'notes-card';
    const title = document.createElement('div');
    title.className = 'notes-card-title';
    title.textContent = key.replace(/^(常用|常見)[-－—]?\s*/, '') || key;
    card.appendChild(title);
    (notesData[key] || []).forEach(text => {
      const chip = document.createElement('div');
      chip.className = 'notes-chip';
      chip.textContent = text;
      bindNoteCopy(chip, text);
      card.appendChild(chip);
    });
    container.appendChild(card);
  });
}

async function loadNotes() {
  const typeBtns = document.getElementById('notes-type-btns');
  const listEl   = document.getElementById('notes-list');
  if (notesLoaded) return;
  typeBtns.innerHTML = '<span style="color:#aaa;font-size:.85rem">載入中…</span>';
  await ensureNotesData();
  if (!notesData) {
    typeBtns.innerHTML = '<span style="color:#d93025;font-size:.85rem">載入失敗</span>';
    return;
  }
  notesLoaded = true;

  // Render type buttons
  typeBtns.innerHTML = '';
  let activeType = null;
  const QUICK_TAB = '常用';
  const types = Object.keys(notesData).filter(t => !isQuickKey(t));
  if (Object.keys(notesData).some(isQuickKey)) types.push(QUICK_TAB);

  function showType(type) {
    activeType = type;
    typeBtns.querySelectorAll('.soap-type-chip').forEach(b =>
      b.classList.toggle('active', b.textContent === type));
    listEl.innerHTML = '';
    if (type === QUICK_TAB) { renderQuickCards(listEl); return; }
    (notesData[type] || []).forEach(text => {
      const row = document.createElement('div');
      row.className = 'notes-row';
      row.textContent = text;
      bindNoteCopy(row, text);
      listEl.appendChild(row);
    });
  }

  types.forEach(type => {
    const btn = document.createElement('button');
    btn.className = 'soap-type-chip';
    btn.textContent = type;
    btn.addEventListener('click', () => showType(type));
    typeBtns.appendChild(btn);
  });

  if (types.length) showType(types[0]);
}

// ─── Sheet 資料載入（統一）─────────────────────────────────────────────────────
// 有快取就先用，快取超過 LS_FRESH_MS 則背景更新；沒快取才等網路。
const LS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const LS_FRESH_MS   = 10 * 60 * 1000;

// 按「重新整理」後的這次載入，要求 Apps Script 略過它的伺服器端快取
const FORCE_FRESH = (() => {
  try {
    const f = sessionStorage.getItem('icd_fresh') === '1';
    sessionStorage.removeItem('icd_fresh');
    return f;
  } catch(e) { return false; }
})();

function lsRead(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const { ts, data } = JSON.parse(raw);
    if (Date.now() - ts > LS_MAX_AGE_MS) { localStorage.removeItem(key); return null; }
    return { ts, data };
  } catch(e) { return null; }
}

function lsSet(key, data) {
  try { localStorage.setItem(key, JSON.stringify({ ts: Date.now(), data })); } catch(e) {}
}

async function fetchWithRetry(url, retries = 2, delay = 1500) {
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = await fetch(url);
      const json = await resp.json();
      if (json.status === 'ok') return json.data;
    } catch(e) {}
    if (i < retries) await new Promise(r => setTimeout(r, delay));
  }
  return null;
}

const sheetMem      = {};
const sheetInflight = {};
// 背景更新完成後，同步更新各頁面持有的資料變數
const sheetSinks = {
  ops:        d => { opsData = d; },
  diag_sheet: d => { diagSheetData = d; },
  notes:      d => { notesData = d; },
  pt:         d => { ptData = d; },
};

function refreshSheet(sheet, key, retries) {
  if (sheetInflight[key]) return sheetInflight[key];
  const url = `${OPS_SCRIPT_URL}?token=${encodeURIComponent(OPS_TOKEN)}&sheet=${encodeURIComponent(sheet)}${FORCE_FRESH ? '&fresh=1' : ''}`;
  const p = fetchWithRetry(url, retries).then(data => {
    if (data) {
      sheetMem[key] = data;
      lsSet(key, data);
      if (sheetSinks[key]) sheetSinks[key](data);
    }
    return data;
  }).finally(() => { delete sheetInflight[key]; });
  sheetInflight[key] = p;
  return p;
}

function loadSheet(sheet, key, retries = 2) {
  if (sheetMem[key]) return Promise.resolve(sheetMem[key]);
  const entry = lsRead(key);
  if (entry) {
    sheetMem[key] = entry.data;
    if (Date.now() - entry.ts > LS_FRESH_MS) refreshSheet(sheet, key, retries);
    return Promise.resolve(entry.data);
  }
  return refreshSheet(sheet, key, retries);
}

async function loadOpsData() {
  if (opsData) return opsData;
  if (!lsRead('ops')) opsStatusEl.innerHTML = '<span class="spinner"></span>載入手術碼資料…';
  const data = await loadSheet('手術碼', 'ops');
  if (data) {
    opsData = data;
    opsStatusEl.textContent = '';
    return opsData;
  }
  opsStatusEl.textContent = '載入失敗，請按右上角重新整理';
  return [];
}


function opsSearch(query) {
  if (!opsData) return [];
  const q = query.toLowerCase().trim();
  if (!q) return opsData;
  return opsData.filter(r =>
    r.name.toLowerCase().includes(q) ||
    r.code.includes(q) ||
    r.part.toLowerCase().includes(q) ||
    r.side.toLowerCase().includes(q) ||
    r.proc.toLowerCase().includes(q)
  );
}

function renderOpsResults(items) {
  opsResultsEl.innerHTML = '';
  if (!items.length) {
    opsResultsEl.innerHTML = '<div class="no-results">查無結果</div>';
    return;
  }

  // Group by name+code
  const groups = new Map();
  for (const r of items) {
    const key = `${r.name}||${r.code}`;
    if (!groups.has(key)) groups.set(key, { name: r.name, code: r.code, rows: [] });
    groups.get(key).rows.push(r);
  }

  for (const [, g] of groups) {
    const card = document.createElement('div');
    card.className = 'ops-card';

    const header = document.createElement('div');
    header.className = 'ops-card-header';
    header.innerHTML = `
      <span class="ops-code-badge" title="點擊複製">${escHtml(g.code)}</span>
      <span class="ops-name">${escHtml(g.name)}</span>`;
    const codeBadge = header.querySelector('.ops-code-badge');
    codeBadge.addEventListener('click', e => {
      e.stopPropagation();
      copyText(g.code, codeBadge);
    });
    card.appendChild(header);

    const body = document.createElement('div');
    body.className = 'ops-card-body';
    for (const r of g.rows) {
      const row = document.createElement('div');
      row.className = 'ops-row';
      const sideLabel = r.side ? `<span class="ops-side ops-side-${r.side.toUpperCase()}">${escHtml(r.side)}</span>` : '';
      const procHtml = r.proc
        ? `<span class="ops-proc" title="點擊複製">${escHtml(r.proc)}</span>`
        : '<span class="ops-proc-empty">—</span>';
      row.innerHTML = `
        <span class="ops-part">${escHtml(r.part)}</span>
        ${sideLabel}
        <span class="ops-arrow">→</span>
        ${procHtml}`;
      if (r.proc) {
        row.querySelector('.ops-proc').addEventListener('click', function() {
          copyText(r.proc, this);
        });
      }
      body.appendChild(row);
    }
    card.appendChild(body);
    opsResultsEl.appendChild(card);
  }
}

function copyText(text, el) {
  const clean = text.replace(/\./g, '');
  navigator.clipboard.writeText(clean).catch(() => {
    const ta = document.createElement('textarea');
    ta.value = clean; ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    document.execCommand('copy'); document.body.removeChild(ta);
  });
  el.classList.add('copied-flash');
  showToast(`已複製 ${clean}`);
  setTimeout(() => el.classList.remove('copied-flash'), 900);
}

let opsDebounce = null;
opsSearchInput.addEventListener('input', () => {
  const q = opsSearchInput.value;
  opsQuickBtn.classList.remove('active');
  opsClearBtn.classList.toggle('visible', q.length > 0);
  clearTimeout(opsDebounce);
  opsDebounce = setTimeout(async () => {
    await loadOpsData();
    const results = opsSearch(q);
    opsStatusEl.textContent = q.trim() && results.length ? `找到 ${results.length} 筆` : '';
    renderOpsResults(results);
  }, 250);
});

opsClearBtn.addEventListener('click', () => {
  opsSearchInput.value = '';
  opsQuickBtn.classList.remove('active');
  opsClearBtn.classList.remove('visible');
  opsResultsEl.innerHTML = '';
  opsStatusEl.textContent = '';
  opsSearchInput.focus();
});

const opsQuickBtn = document.getElementById('ops-quick-btn');

opsQuickBtn.addEventListener('click', async () => {
  opsSearchInput.value = '';
  opsClearBtn.classList.remove('visible');
  opsStatusEl.textContent = '';
  opsResultsEl.innerHTML = '';
  opsQuickBtn.classList.add('active');
  await ensureNotesData();
  if (!notesData) { opsStatusEl.textContent = '載入失敗'; return; }
  const before = opsResultsEl.children.length;
  renderQuickCards(opsResultsEl);
  if (opsResultsEl.children.length === before) opsResultsEl.innerHTML = '<div class="no-results">尚無常用項目</div>';
});

opsShowAllBtn.addEventListener('click', async () => {
  opsQuickBtn.classList.remove('active');
  await loadOpsData();
  opsSearchInput.value = '';
  opsClearBtn.classList.remove('visible');
  const results = opsSearch('');
  opsStatusEl.textContent = `共 ${results.length} 筆`;
  renderOpsResults(results);
});

// ─── SOAP page ────────────────────────────────────────────────────────────────
function addChipEvents(chip, onSingleClick, copyText, copy = text => navigator.clipboard.writeText(text)) {
  let timer = null;
  chip.addEventListener('click', () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; onSingleClick(); }, 220);
  });
  chip.addEventListener('dblclick', async e => {
    e.stopPropagation();
    if (timer) { clearTimeout(timer); timer = null; }
    const text = typeof copyText === 'function' ? copyText() : copyText;
    try {
      if (await copy(text) === false) return;
      const label = text.length > 14 ? text.slice(0, 14) + '…' : text;
      showToast(`已複製：${label}`);
    } catch {
      showToast('複製失敗');
    }
  });
}

const soapTabBtns   = document.querySelectorAll('.soap-tab-btn');
const soapTypeBtns  = document.getElementById('soap-type-btns');
const soapPicker    = document.getElementById('soap-picker');
const soapTextarea  = document.getElementById('soap-textarea');
const soapCopyBtn   = document.getElementById('soap-copy-btn');
const soapRestoreBtn= document.getElementById('soap-restore-btn');

let soapLastVal = '';

function getDefaultSoapSheet() {
  const now  = new Date();
  const day  = now.getDay();                         // 0=Sun 1=Mon … 5=Fri 6=Sat
  if (day === 6) return 'SOAP中正';

  const mins = now.getHours() * 60 + now.getMinutes();
  // Mon(1) & Fri(5): 08:20–12:00
  if ((day === 1 || day === 5) && mins >= 500 && mins < 720) return 'SOAP門診';
  // Wed(3) & Thu(4): 15:00–18:00
  if ((day === 3 || day === 4) && mins >= 900 && mins < 1080) return 'SOAP門診';
  // Mon(1) evening: 18:30–21:30
  if (day === 1 && mins >= 1110 && mins < 1290) return 'SOAP門診';
  return 'SOAP中正';
}

let soapSheet = getDefaultSoapSheet();
let soapSide    = null;      // 'Lt' | 'Rt' | null

function detectSide(sLine) {
  if (/\bLt\b/.test(sLine)) return 'Lt';
  if (/\bRt\b/.test(sLine)) return 'Rt';
  return null;
}

const TRAUMA_SIDE_TYPES = /^(Trauma|knee|shoulder|hip)$/i;

function isSideType() {
  const t = document.querySelector('.soap-type-chip.active')?.textContent || '';
  return TRAUMA_SIDE_TYPES.test(t);
}

const SOAP_SIDE_CODE = /[（(\[［]\s*(左側?|右側?|雙側?|Left|Right|Lt|Rt|Bil|Both)\s*[）)\]］]\s*([A-Z]\d[A-Z0-9](?:\.?[A-Z0-9]{1,4})?)\b/gi;
const SOAP_FILL_SLOT = /\{\{[^{}\r\n]+\}\}/g;

function explicitSoapDxSides(text) {
  return [...text.matchAll(SOAP_SIDE_CODE)].map(([, label, code]) => [
    code.replace(/\./g, '').toUpperCase(),
    /^(?:左側?|left|lt)$/i.test(label) ? 'Lt' : /^(?:右側?|right|rt)$/i.test(label) ? 'Rt' : 'Both',
  ]);
}

function selectSoapFillSlot(from = 0) {
  const slot = [...soapTextarea.value.matchAll(SOAP_FILL_SLOT)].find(match => match.index >= from);
  if (!slot) return false;
  soapTextarea.focus();
  soapTextarea.setSelectionRange(slot.index, slot.index + slot[0].length);
  return true;
}

soapTextarea.addEventListener('keydown', e => {
  if (e.key === 'Tab' && !e.shiftKey && selectSoapFillSlot(soapTextarea.selectionEnd)) e.preventDefault();
});

function soapDxSideWarning(subject, diagnoses, sources) {
  const left = /\b(?:Lt|Left)\b|左側/i.test(subject);
  const right = /\b(?:Rt|Right)\b|右側/i.test(subject);
  if (left === right || /\b(?:Both|Bil|Bilateral)\b/i.test(subject)) return '';
  const wanted = left ? 'Lt' : 'Rt';
  const diagnosisCodes = diagnoses.replace(/[（(\[［][^）)\]］]*[）)\]］]/g, '');
  const selected = new Set((diagnosisCodes.match(/\b[A-Z]\d[A-Z0-9](?:\.?[A-Z0-9]{1,4})?\b/gi) || [])
    .map(code => code.replace(/\./g, '').toUpperCase()));
  const sides = new Map();
  for (const [code, side] of explicitSoapDxSides([diagnoses, ...sources].join('\n'))) {
    if (!sides.has(code)) sides.set(code, new Set());
    sides.get(code).add(side);
  }
  const mismatches = [...selected].filter(code => {
    const marked = sides.get(code);
    return marked?.size === 1 && !marked.has(wanted) && !marked.has('Both');
  });
  if (!mismatches.length) return '';
  return `主訴為${left ? '左' : '右'}側，診斷碼 ${mismatches.join('、')} 標記為${left ? '右' : '左'}側。仍要複製嗎？`;
}

async function copyCheckedSoap(text, subject, diagnoses = '', extraSources = []) {
  if (text.match(SOAP_FILL_SLOT)) {
    selectSoapFillSlot();
    showToast('請先完成 SOAP 填空');
    return false;
  }
  const sources = [...document.querySelectorAll('#soap-dx-chips .soap-chip')]
    .map(chip => chip.dataset.origText || '');
  const warning = soapDxSideWarning(subject, diagnoses, [...sources, ...extraSources]);
  if (warning && !(await appConfirm(warning))) return false;
  await navigator.clipboard.writeText(text);
  return true;
}

function convertDxCode(text, side) {
  if (!side || !isSideType() || explicitSoapDxSides(text).length) return text;
  // Match ICD codes ending in 1XA, 2XA, 1A, 2A, or plain 1, 2
  if (side === 'Rt') return text.replace(/([A-Z]\d+)2(XA|A|\b)/g, '$11$2');
  if (side === 'Lt') return text.replace(/([A-Z]\d+)1(XA|A|\b)/g, '$12$2');
  return text;
}

function soapDxChipLabel(text) {
  const type = document.querySelector('.soap-type-chip.active')?.textContent || '';
  const isTrauma = /^Trauma$/i.test(type);
  const labels = [...text.matchAll(/\[([^\]]*)\]|[（(]([^）)]*)[）)]/g)]
    .map(([, square, round]) => (square ?? (isTrauma ? round : '')).trim())
    .filter(Boolean);
  return labels.join(' / ') || (isTrauma ? '診斷碼' : text);
}

function applyDxSide(forceSide) {
  if (!isSideType()) return;
  const side = forceSide !== undefined ? forceSide : detectSide(soapLines().S);
  if (side === soapSide && forceSide === undefined) return;
  soapSide = side;
  // Update dx chips
  document.querySelectorAll('#soap-dx-chips .soap-chip').forEach(chip => {
    const orig = chip.dataset.origText;
    if (!orig) return;
    chip.textContent = soapDxChipLabel(convertDxCode(orig, side));
  });
  // Update dx lines already in textarea
  const explicitCodes = new Set([...document.querySelectorAll('#soap-dx-chips .soap-chip')]
    .flatMap(chip => explicitSoapDxSides(chip.dataset.origText || '').map(([code]) => code)));
  const tv = soapTextarea.value;
  soapTextarea.value = tv.replace(/^([A-Z]\d+[12].*)$/gm, line => {
    const code = line.split(/\s/)[0].replace(/\./g, '');
    return explicitCodes.has(code) ? line : convertDxCode(line, side);
  });
}

// helpers
function todayStr() {
  const d = new Date();
  const roc = d.getFullYear() - 1911;
  const mm  = String(d.getMonth()+1).padStart(2,'0');
  const dd  = String(d.getDate()).padStart(2,'0');
  return `${roc}${mm}${dd}`;
}
function todayRocFull() {
  const d = new Date();
  const roc = d.getFullYear() - 1911;
  const mm  = String(d.getMonth()+1).padStart(2,'0');
  const dd  = String(d.getDate()).padStart(2,'0');
  return { roc, mm, dd };
}
function fillCertDate(text) {
  const { mm, dd } = todayRocFull();
  if (/年月日至月日/.test(text)) {
    // 年月日至月日: only fill the 至月日 part
    return text.replace(/(?<!年)月日/g, `${mm}月${dd}日`);
  }
  // 年月日 alone: fill month+day after the 年
  return text.replace(/年月日/g, `年${mm}月${dd}日`);
}

let soapXrLabel = 'XR';

function soapIs中正() { return soapSheet === 'SOAP中正'; }

function soapLines() {
  const text = soapTextarea.value;
  const parse = {};
  if (soapIs中正()) {
    // First line: date + S content (no "S:" label)
    const firstLine = text.split('\n')[0] || '';
    const dateM = firstLine.match(/^\d{7}\s*(.*)/);
    parse.S = dateM ? dateM[1].trim() : firstLine.trim();
  } else {
    const m = text.match(/^(?:CC|S):(.*)$/m);
    parse.S = m ? m[1].trim() : '';
  }
  for (const key of ['PE','P']) {
    const m = text.match(new RegExp(`^${key}:(.*)$`, 'm'));
    parse[key] = m ? m[1].trim() : '';
  }
  const xrMatch = text.match(new RegExp(`^${soapXrLabel}:(.*)$`, 'm'));
  parse.XR = xrMatch ? xrMatch[1].trim() : '';
  return parse;
}

function buildSoapText(lines) {
  const sLine = soapIs中正()
    ? `${todayStr()} ${lines.S || ''}`
    : `CC: ${lines.S || ''}`;
  return normalizeSoapWordSpacing(`${sLine}\nPE: ${lines.PE||''}\n${soapXrLabel}: ${lines.XR||''}\nP: ${lines.P||''}`);
}

function updateSoapSubject(lines) {
  const pattern = soapIs中正() ? /^\d{7}[^\r\n]*/ : /^(?:CC|S):[^\r\n]*/m;
  const rebuilt = buildSoapText(lines);
  const current = soapTextarea.value;
  soapTextarea.value = pattern.test(current)
    ? current.replace(pattern, () => rebuilt.split('\n', 1)[0])
    : rebuilt;
}

function soapDefaultText(type) {
  if (soapIs中正()) {
    const d = { 'Trauma': `${todayStr()} pain after` };
    return `${d[type] || `${todayStr()} `}\nPE: \n${soapXrLabel}: \nP: `;
  }
  const d = { 'Trauma': 'CC: pain after' };
  return `${d[type] || 'CC: '}\nPE: \n${soapXrLabel}: \nP: `;
}

function normalizeSoapWordSpacing(text) {
  return text.replace(/([\p{L}\p{N}])[^\S\r\n\u2028\u2029]+(?=[\p{L}\p{N}])/gu, '$1 ');
}

function filterSoapText(text) {
  return normalizeSoapWordSpacing(text).split('\n')
    .filter(line => {
      const labelM = line.match(/^[A-Z]+:\s*(.*)$/);
      if (labelM) return labelM[1].trim() !== '';
      const dateM = line.match(/^\d{7}\s*(.*)$/);
      if (dateM) return dateM[1].trim() !== '';
      return line.trim() !== '';
    })
    .join('\n');
}

function appendToLine(key, value) {
  const lines = soapLines();
  const cur = lines[key];
  lines[key] = cur ? `${cur}, ${value}` : value;
  soapTextarea.value = buildSoapText(lines);
}


// Load SOAP data
function loadSoapData(sheet) {
  return loadSheet(sheet, `soap_${sheet}`);
}

// Render type buttons
let injectionPending = false;
let dismissInjectionMenu;

document.addEventListener('pointerdown', e => {
  if (!e.target.closest('.soap-injection')) dismissInjectionMenu?.();
}, true);

async function sendInjection(name, category) {
  try {
    const resp = await fetch(OPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: OPS_TOKEN, action: 'injection', category, name }),
    });
    const json = await resp.json();
    return json.status === 'ok';
  } catch (e) {
    return false;
  }
}

function createSoapMenu(trigger, index, opensOnClick = true) {
  const wrapper = document.createElement('div');
  wrapper.className = 'soap-injection';
  const container = document.createElement('div');
  container.className = 'soap-injection-options';
  container.id = `soap-options-${index}`;
  const wasFocused = document.activeElement === trigger;
  if (trigger.parentNode === soapTypeBtns) soapTypeBtns.insertBefore(wrapper, trigger);
  else soapTypeBtns.appendChild(wrapper);
  wrapper.append(trigger, container);
  if (wasFocused) trigger.focus();
  trigger.setAttribute('aria-controls', container.id);
  const setOpen = open => {
    container.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (open) {
      if (dismissInjectionMenu !== close) dismissInjectionMenu?.();
      dismissInjectionMenu = close;
      container.style.left = '0px';
      const overflow = container.getBoundingClientRect().right - document.documentElement.clientWidth + 8;
      if (overflow > 0) container.style.left = `-${overflow}px`;
    } else if (dismissInjectionMenu === close) {
      dismissInjectionMenu = undefined;
    }
  };
  const close = () => setOpen(false);
  close();
  wrapper.addEventListener('pointerenter', e => {
    if (e.pointerType === 'mouse' && !trigger.disabled) setOpen(true);
  });
  wrapper.addEventListener('pointerleave', e => {
    if (e.pointerType !== 'mouse' || container.hidden) return;
    if (container.contains(document.activeElement)) trigger.focus();
    setOpen(false);
  });
  if (opensOnClick) {
    trigger.addEventListener('click', e => {
      setOpen(e.pointerType === 'mouse' ? true : container.hidden);
    });
  } else {
    let press;
    let longPressed = false;
    const cancelPress = () => {
      if (!press) return;
      clearTimeout(press.timer);
      press = undefined;
    };
    trigger.addEventListener('pointerdown', e => {
      if (!e.isPrimary) return;
      cancelPress();
      longPressed = false;
      if (e.pointerType !== 'touch') return;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, timer: setTimeout(() => {
        longPressed = trigger.isConnected;
        if (longPressed) setOpen(true);
      }, 500) };
    });
    trigger.addEventListener('pointermove', e => {
      if (press?.id === e.pointerId && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancelPress();
    });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      trigger.addEventListener(event, e => {
        if (press?.id === e.pointerId) cancelPress();
      });
    }
    trigger.addEventListener('contextmenu', e => {
      if (press || longPressed || e.pointerType === 'touch') e.preventDefault();
    });
    trigger.addEventListener('click', e => {
      if (!longPressed || e.detail === 0) return;
      longPressed = false;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
  }
  trigger.addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' || e.altKey || !container.firstElementChild) return;
    e.preventDefault();
    setOpen(true);
    container.firstElementChild.focus();
  });
  wrapper.addEventListener('focusout', e => {
    if (!wrapper.contains(e.relatedTarget)) setOpen(false);
  });
  wrapper.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || container.hidden) return;
    trigger.focus();
    setOpen(false);
  });
  return { wrapper, container, close };
}

function renderInjectionMenu(trigger, typeData, sheet, index) {
  const { wrapper, container, close } = createSoapMenu(trigger, index);
  const category = sheet === 'SOAP中正' ? 'mat' : 'clinic';
  (typeData.S || []).forEach(item => {
    if (item.trim() === '---') return;
    const chip = document.createElement('button');
    chip.className = 'soap-chip';
    chip.textContent = item;
    const run = async times => {
      if (injectionPending || !wrapper.isConnected || sheet !== soapSheet) return;
      injectionPending = true;
      trigger.focus();
      close();
      chip.disabled = true;
      try {
        if (!(await appConfirm(times > 1 ? `確認新增 X${times}？` : '確認新增？'))) return;
        let ok = true;
        for (let i = 0; i < times; i++) ok = (await sendInjection(item, category)) && ok;
        showToast(ok ? '已完成' : '失敗');
      } finally {
        injectionPending = false;
        chip.disabled = false;
      }
    };
    let timer = null;
    chip.addEventListener('click', () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; run(1); }, 220);
    });
    chip.addEventListener('dblclick', e => {
      e.stopPropagation();
      if (timer) { clearTimeout(timer); timer = null; }
      return run(2);
    });
    container.appendChild(chip);
  });
  trigger.disabled = !container.children.length;
}

function copySoapTemplate(template, label) {
  const xrVal = (template.XR?.[0] || '').replace(/^A:\s*/, '');
  const lines = { S: template.S?.[0] || '', PE: template.PE?.[0] || '', XR: xrVal, P: template.P?.[0] || '' };
  let text = buildSoapText(lines);
  if (template.dx?.[0]) text += `\n${template.dx[0]}`;
  soapTextarea.value = text;
  copyCheckedSoap(filterSoapText(text), lines.S, template.dx?.[0]).then(
    copied => { if (copied) showToast(`已複製 ${label}`); },
    () => showToast('複製失敗，可從文字框手動複製')
  );
  soapLastVal = text;
  soapRestoreBtn.disabled = false;
}

function copySoapXrayOption(template, label) {
  const sentence = (template.S?.[0] || template.XR?.[0] || '')
    .replace(/^\s*(?:CC|S|XR|A)\s*[:：]\s*/i, '')
    .trim();
  if (!sentence) return;
  navigator.clipboard.writeText(normalizeSoapWordSpacing(sentence)).then(
    () => showToast(`已複製 ${label}`),
    () => showToast('複製失敗')
  );
}

let soapRenderSeq = 0;

async function renderSoapTypes(sheet) {
  const seq = ++soapRenderSeq;
  dismissInjectionMenu?.();
  soapTypeBtns.innerHTML = '<span style="color:#aaa;font-size:.85rem">載入中…</span>';
  soapPicker.hidden = true;
  const dataRequest = loadSoapData(sheet);
  const menuRequest = loadSheet('SOAP 選單', 'soap_menu', 0);
  const data = await dataRequest;
  if (seq !== soapRenderSeq || sheet !== soapSheet) return;
  soapTypeBtns.innerHTML = '';
  if (!data) {
    soapTypeBtns.innerHTML = '<span style="color:#d93025;font-size:.85rem">載入失敗</span>';
    return;
  }
  const lite = sessionStorage.getItem('icd_mode') === 'lite';
  const typeButtons = [];
  Object.keys(data).forEach((type, index) => {
    if (/^---(?::\d+)?$/.test(type)) {
      const breakRow = document.createElement('div');
      breakRow.className = 'chip-row-break';
      breakRow.setAttribute('aria-hidden', 'true');
      soapTypeBtns.appendChild(breakRow);
      return;
    }
    if (lite && type === '針劑') return;
    const btn = document.createElement('button');
    btn.className = 'soap-type-chip';
    btn.textContent = type;
    const typeData = data[type];
    if (type === '針劑') {
      renderInjectionMenu(btn, typeData, sheet, index);
      return;
    }
    const isSingle = ['S','PE','XR','P','dx'].every(k => (typeData[k] || []).length <= 1);
    const activate = (template, chips = template) => {
      document.querySelectorAll('.soap-type-chip').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      soapXrLabel = (template.XR || []).some(v => v.startsWith('A:')) ? 'A' : 'XR';
      renderSoapPicker(chips, type === 'X光');
    };
    const entry = { btn, type, typeData, isSingle, activate, index, close: null };
    btn.addEventListener('click', () => {
      entry.close?.();
      activate(typeData);
      if (isSingle) copySoapTemplate(typeData, type);
      else soapTextarea.value = soapDefaultText(type);
    });
    typeButtons.push(entry);
    soapTypeBtns.appendChild(btn);
  });

  const menuData = await menuRequest;
  if (seq !== soapRenderSeq || sheet !== soapSheet) return;
  const menus = new Map();
  for (const [key, template] of Object.entries(menuData || {})) {
    const match = key.match(/^([^|]+)\|([^|]+)\|(.+)$/);
    if (!match) continue;
    const [, site, name, label] = match;
    if (site.toLowerCase() !== 'all' && `SOAP${site}` !== sheet) continue;
    const type = name.toLowerCase();
    if (!['S', 'PE', 'XR', 'P', 'dx'].some(field => template[field]?.length)) continue;
    if (!menus.has(type)) menus.set(type, []);
    menus.get(type).push({ label, template });
  }
  for (const entry of typeButtons) {
    const { btn, type, typeData, isSingle, activate, index } = entry;
    const options = menus.get(type.toLowerCase());
    if (!options) continue;
    const { container, close } = createSoapMenu(btn, index, false);
    entry.close = close;
    options.forEach(({ label, template }) => {
      const option = document.createElement('button');
      option.className = 'soap-chip';
      option.textContent = label;
      option.addEventListener('click', () => {
        btn.focus();
        close();
        const copyLabel = `${type} · ${label}`;
        if (type === 'X光') {
          copySoapXrayOption(template, copyLabel);
          return;
        }
        const chips = isSingle ? template : typeData;
        const isSide = /^(Left|Right)$/i.test(label);
        activate(template, isSide ? { ...chips, dx: template.dx } : chips);
        copySoapTemplate(template, copyLabel);
      });
      container.appendChild(option);
    });
  }
  if (sessionStorage.getItem('icd_auth') === '1') {
    const prefetch = async () => {
      const isCurrent = () => seq === soapRenderSeq && sessionStorage.getItem('icd_auth') === '1';
      if (!isCurrent()) return;
      await Promise.all([loadOpsData(), loadCertData(certSheet)]);
      if (isCurrent()) {
        loadSoapData(sheet === 'SOAP中正' ? 'SOAP門診' : 'SOAP中正');
      }
    };
    if ('requestIdleCallback' in window) window.requestIdleCallback(prefetch, { timeout: 1500 });
    else setTimeout(prefetch, 300);
  }
}

// Render chips for selected type
function renderSoapPicker(typeData, isXrType = false) {
  soapPicker.hidden = false;
  const sections = [
    { id: 'soap-s-chips',  key: 'S',  line: 'S'  },
    { id: 'soap-pe-chips', key: 'PE', line: 'PE' },
    { id: 'soap-xr-chips', key: 'XR', line: 'XR' },
    { id: 'soap-p-chips',  key: 'P',  line: 'P'  },
    { id: 'soap-dx-chips', key: 'dx', line: '__dx__' },
  ];
  soapSide = detectSide(soapLines().S); // reset side on re-render
  sections.forEach(({ id, key, line }) => {
    const container = document.getElementById(id);
    const section   = container ? container.closest('.soap-chip-section') : null;
    const items     = typeData[key] || [];
    if (!container) return;
    container.innerHTML = '';
    if (section) section.hidden = items.length === 0;
    items.forEach(item => {
      // Line-break separator
      if (item.trim() === '---') {
        const br = document.createElement('div');
        br.className = 'chip-row-break';
        container.appendChild(br);
        return;
      }
      const chip = document.createElement('button');
      chip.className = 'soap-chip';
      chip.textContent = line === '__dx__' ? soapDxChipLabel(item) : item;
      if (item.trim() === '---') { chip.dataset.sep = '1'; }
      if (line === '__dx__') chip.dataset.origText = item;
      addChipEvents(chip, () => {
        if (line === '__dx__') {
          const effective = convertDxCode(chip.dataset.origText || item, soapSide);
          const dxText = effective.includes(' / ') ? effective : effective.replace(/[（(][^）)]*[）)]\s*/g, '').trim();
          const cur = soapTextarea.value.trimEnd();
          soapTextarea.value = cur ? `${cur}\n${dxText}` : dxText;
        } else if (line === 'S' && /^(Lt|Rt|Both)$/i.test(item)) {
          const lines = soapLines();
          // Remove any existing Lt/Rt/Both before inserting the new one
          const s = lines.S.replace(/\s*\b(Lt|Rt|Both)\b\s*/gi, ' ').trim();
          const BP_RE = /\b(hip|knee|shoulder|elbow|wrist|ankle|foot|hand|chest|finger|thumb|toe|back|neck|spine|arm|leg|thigh|calf|heel)\b/i;
          const bpMatch = s.match(BP_RE);
          if (bpMatch) {
            const bp = bpMatch[0];
            const rest = s.replace(new RegExp(`\\s*\\b${bp}\\b\\s*`), ' ').trim();
            lines.S = `${item} ${bp}${rest ? ' ' + rest : ''}`;
          } else if (s.includes('pain after')) {
            lines.S = s.replace(/^(.*?)(pain after)/, (_, pre, pa) => `${pre}${item} ${pa}`);
          } else {
            lines.S = s ? `${item} ${s}` : item;
          }
          updateSoapSubject(lines);
        } else if (line === 'S') {
          const lines = soapLines();
          const BODY_PARTS = new Set(['hip','knee','shoulder','elbow','wrist','ankle','foot','hand','chest','finger','thumb','toe','back','neck','spine','arm','leg','thigh','calf','heel']);
          const isBodyPart = BODY_PARTS.has(item.trim().toLowerCase());
          const hasLtRt = /\b(Lt|Rt|Both)\b/.test(lines.S);
          const hasAfter = /\bafter\b/.test(lines.S);
          const activeTypeName = document.querySelector('.soap-type-chip.active')?.textContent || '';
          const isTraumaTime = /^Trauma$/i.test(activeTypeName) &&
            /^(?:today|(?:\d+\s+)?(?:days?|wks?|months?)\s+ago)$/i.test(item.trim());
          if (isTraumaTime) {
            const time = item.trim();
            const subject = lines.S.replace(/(?:^|\s+)(?:today|(?:(?:\d+|\{\{(?:天數|週數|月數)\}\})\s+)?(?:days?|wks?|months?)\s+ago)$/i, '');
            lines.S = [subject, time].filter(Boolean).join(' ');
          } else if (/^(Lt|Rt|Both)\b/i.test(item) && /^(shoulder|hip)$/i.test(activeTypeName)) {
            // Shoulder/Hip only: Lt/Rt sentence chip replaces entire S line
            lines.S = item;
          } else if (isBodyPart && hasLtRt) {
            lines.S = lines.S.replace(/\b(Lt|Rt|Both)\b/, `$1 ${item}`);
          } else if (!isBodyPart && hasAfter) {
            lines.S = lines.S.replace(/\bafter\b/, `after ${item}`);
          } else {
            lines.S = lines.S ? lines.S + ' ' + item : item;
          }
          updateSoapSubject(lines);
          if (isTraumaTime) selectSoapFillSlot();
        } else if (line === 'XR') {
          const xrText = item.startsWith('A: ') ? item.slice(3) : item;
          if (isXrType) {
            navigator.clipboard.writeText(xrText).catch(() => {});
            showToast('已複製！');
          } else {
            appendToLine('XR', xrText);
          }
        } else {
          appendToLine(line, item);
        }
        chip.classList.add('soap-chip-used');
        setTimeout(() => chip.classList.remove('soap-chip-used'), 600);
        if (line === 'S') applyDxSide();
      }, line === '__dx__' ? () => {
        const code = convertDxCode(chip.dataset.origText || item, soapSide)
          .replace(/(?:\[[^\]]*\]|［[^］]*］)\s*/g, '')
          .trim();
        return code.includes(' / ') ? code : code.replace(/[（(][^）)]*[）)]\s*/g, '').trim();
      } : item, line === '__dx__'
        ? text => copyCheckedSoap(text, soapLines().S, text, [item])
        : undefined);
      container.appendChild(chip);
    });
  });
  applyDxSide(soapSide);
}

// Tab switch (中正/門診 only — HA handled separately)
soapTabBtns.forEach(btn => {
  if (!btn.dataset.soapSheet) return;
  btn.addEventListener('click', () => {
    soapTabBtns.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    soapSheet = btn.dataset.soapSheet;
    haShowSoap();
    renderSoapTypes(soapSheet);
  });
});

// Editor buttons
document.getElementById('soap-duration-digit').addEventListener('change', e => {
  const select = e.currentTarget;
  const digit = select.value;
  select.value = '';
  if (!/^\d$/.test(digit)) return;
  const lines = soapLines();
  const duration = /(^|[\s(（])(?:(\d+|\{\{(?:天數|週數|月數)\}\})\s+)?(days?|wks?|weeks?|months?)\b/gi;
  const match = [...lines.S.matchAll(duration)].pop();
  if (!match) {
    showToast('主訴需先有 days、wks 或 months');
    return;
  }
  const [original, prefix, number, unit] = match;
  const digits = /^\d+$/.test(number || '') ? number : '';
  lines.S = lines.S.slice(0, match.index) + `${prefix}${digits}${digit} ${unit}` +
    lines.S.slice(match.index + original.length);
  updateSoapSubject(lines);
});

soapCopyBtn.addEventListener('click', async () => {
  const text = soapTextarea.value;
  const activeType = document.querySelector('.soap-type-chip.active')?.textContent || '';
  const diagnoses = text.split('\n').slice(1).filter(line => !/^(?:CC|S|PE|XR|A|P)\s*:/i.test(line)).join('\n');
  try {
    if (!(await copyCheckedSoap(filterSoapText(text), soapLines().S, diagnoses))) return;
    showToast(`已複製 ${activeType || 'SOAP'}`);
  } catch {
    showToast('複製失敗，可從文字框手動複製');
    return;
  }
  if (soapTextarea.value !== text) return;
  soapLastVal = text;
  soapTextarea.value = soapDefaultText(activeType);
  document.querySelectorAll('#soap-chips-area .soap-chip').forEach(c => c.classList.remove('soap-chip-used'));
  soapRestoreBtn.disabled = false;
});

soapRestoreBtn.addEventListener('click', () => {
  soapTextarea.value = soapLastVal;
  soapRestoreBtn.disabled = true;
});

// Load when SOAP tab is activated (always reset HA, show main)
document.querySelectorAll('.tab').forEach(btn => {
  if (btn.dataset.page === 'soap') {
    btn.addEventListener('click', () => {
      haShowSoap();
      // Auto-select sheet based on time schedule
      soapSheet = getDefaultSoapSheet();
      soapTabBtns.forEach(b => b.classList.remove('active'));
      document.querySelector(`.soap-tab-btn[data-soap-sheet="${soapSheet}"]`).classList.add('active');
      renderSoapTypes(soapSheet);
    }, { once: false });
  }
});

// ─── HA Calculator ────────────────────────────────────────────────────────────
const haContent   = document.getElementById('soap-ha-content');
const haMainSoap  = document.getElementById('soap-main-content');
const haYearInput = document.getElementById('ha-year');
const haMMDDInput = document.getElementById('ha-mmdd');

function haShowSoap() {
  haContent.hidden  = true;
  haMainSoap.hidden = false;
}
function haShowHA() {
  haContent.hidden  = false;
  haMainSoap.hidden = true;
  haYearInput.value = haYearInput.value || todayRocFull().roc;
}

// HA button: deselects 中正/門診, shows HA panel
document.getElementById('soap-ha-btn').addEventListener('click', () => {
  soapTabBtns.forEach(b => b.classList.remove('active'));
  document.getElementById('soap-ha-btn').classList.add('active');
  haShowHA();
  loadPt();
});



// Date calculation
const ROC_WEEKDAYS = ['日','一','二','三','四','五','六'];
const WEEKDAY_NAMES = ['週一','週二','週三','週四','週五'];

function calcHA() {
  const year = parseInt(haYearInput.value);
  const raw  = haMMDDInput.value.replace('.','');
  if (!year || raw.replace(/\D/g,'').length < 4) {
    document.getElementById('ha-display').textContent = '';
    document.getElementById('ha-result-180').textContent = '';
    document.getElementById('ha-week').innerHTML = '';
    return;
  }
  const mm = parseInt(raw.slice(0,2)) - 1;
  const dd = parseInt(raw.slice(2,4));
  const base = new Date(year + 1911, mm, dd);
  if (isNaN(base.getTime())) return;

  // Display entered date
  const dispM = String(mm+1).padStart(2,'0');
  const dispD = String(dd).padStart(2,'0');
  document.getElementById('ha-display').textContent = `${year}.${dispM}.${dispD}`;

  // 180 days later
  const d180 = new Date(base);
  d180.setDate(d180.getDate() + 180);
  const r = todayRocFull();
  const y180 = d180.getFullYear() - 1911;
  const m180 = String(d180.getMonth()+1).padStart(2,'0');
  const d180d = String(d180.getDate()).padStart(2,'0');
  document.getElementById('ha-result-180').textContent =
    `180天後：${y180}.${m180}.${d180d} (週${ROC_WEEKDAYS[d180.getDay()]})`;

  // Find Monday on or after d180
  const dow = d180.getDay(); // 0=Sun,1=Mon,...
  const toMon = dow === 1 ? 0 : dow === 0 ? 1 : (8 - dow) % 7;
  const monday = new Date(d180);
  monday.setDate(monday.getDate() + toMon);

  const todayDow = new Date().getDay(); // today's weekday for highlight

  const weekEl = document.getElementById('ha-week');
  weekEl.innerHTML = '';
  for (let i = 0; i < 5; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    const wy = d.getFullYear() - 1911;
    const wm = String(d.getMonth()+1).padStart(2,'0');
    const wd = String(d.getDate()).padStart(2,'0');
    const cell = document.createElement('div');
    const copyStr = `${wy}${wm}${wd}`;
    cell.className = 'ha-day-cell';
    if (i === 0 && todayDow === 1) cell.classList.add('ha-monday-hi');
    cell.innerHTML = `<span class="ha-day-name">${WEEKDAY_NAMES[i]}</span><span class="ha-day-date">${wy}.${wm}.${wd}</span>`;
    let haTimer = null;
    cell.addEventListener('click', () => {
      if (haTimer) return;
      haTimer = setTimeout(() => {
        haTimer = null;
        navigator.clipboard.writeText(copyStr).catch(() => {});
        showToast(`已複製：${copyStr}`);
      }, 220);
    });
    cell.addEventListener('dblclick', e => {
      e.stopPropagation();
      if (haTimer) { clearTimeout(haTimer); haTimer = null; }
      const bilStr = `預Bil HA ${copyStr}`;
      navigator.clipboard.writeText(bilStr).catch(() => {});
      showToast(`已複製：${bilStr}`);
    });
    weekEl.appendChild(cell);
  }
}

haMMDDInput.addEventListener('input', () => {
  const v = haMMDDInput.value.replace(/\D/g,'').slice(0, 4);
  haMMDDInput.value = v;
  if (v.length === 4) calcHA();
  else {
    document.getElementById('ha-display').textContent = '';
    document.getElementById('ha-result-180').textContent = '';
    document.getElementById('ha-week').innerHTML = '';
  }
});
haMMDDInput.addEventListener('blur', () => {
  const v = haMMDDInput.value.replace(/\D/g,'');
  if (v.length >= 2) haMMDDInput.value = v.slice(0,2) + (v.length > 2 ? '.' + v.slice(2) : '');
});
haMMDDInput.addEventListener('focus', () => {
  haMMDDInput.value = haMMDDInput.value.replace(/\D/g,'');
});
haYearInput.addEventListener('input', calcHA);
haYearInput.value = todayRocFull().roc;

// ─── 診斷書 page ──────────────────────────────────────────────────────────────
const certTabBtns   = document.querySelectorAll('[data-cert-sheet]');
const certTypeBtns  = document.getElementById('cert-type-btns');
const certPicker    = document.getElementById('cert-picker');
const certDisChips  = document.getElementById('cert-disease-chips');
const certProcChips = document.getElementById('cert-process-chips');
const certTextarea  = document.getElementById('cert-textarea');
const certCopyBtn   = document.getElementById('cert-copy-btn');
const certRestoreBtn= document.getElementById('cert-restore-btn');

let certSheet   = '診斷書中正';
let certLastVal = '';
function loadCertData(sheet) {
  return loadSheet(sheet, `cert_${sheet}`);
}

async function renderCertTypes(sheet) {
  certTypeBtns.innerHTML = '<span style="color:#aaa;font-size:.85rem">載入中…</span>';
  certPicker.hidden = true;
  const data = await loadCertData(sheet);
  certTypeBtns.innerHTML = '';
  if (!data) {
    certTypeBtns.innerHTML = '<span style="color:#d93025;font-size:.85rem">載入失敗</span>';
    return;
  }
  Object.keys(data).forEach(type => {
    const btn = document.createElement('button');
    btn.className = 'soap-type-chip';
    btn.textContent = type;
    btn.addEventListener('click', () => {
      document.querySelectorAll('#cert-type-btns .soap-type-chip').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      certTextarea.value = '';
      certRestoreBtn.disabled = true;
      const typeData = data[type];
      const diseases  = typeData.disease  || [];
      const processes = typeData.process  || [];
      // Single-row type: auto-build and copy immediately
      if (diseases.length <= 1 && processes.length <= 1 && diseases.length + processes.length > 0) {
        const lines = [];
        if (diseases.length === 1) lines.push(diseases[0] + '(以下空白)');
        else lines.push('');
        if (processes.length === 1) lines.push(fillCertDate(processes[0]));
        const text = lines.join('\n');
        certTextarea.value = text;
        navigator.clipboard.writeText(text.trimStart()).catch(() => {});
        showToast('已複製診斷書');
        certLastVal = text;
        certTextarea.value = '';
        certRestoreBtn.disabled = false;
        certPicker.hidden = true;
        return;
      }
      renderCertPicker(typeData, type);
    });
    certTypeBtns.appendChild(btn);
  });
  // Auto-select 一般
  const defaultBtn = certTypeBtns.querySelector('.soap-type-chip');
  if (defaultBtn) defaultBtn.click();
}

// Strip "(以下空白)" suffix from disease portion
function certStripSuffix(s) {
  return s.replace(/\s*[（(]以下空白[）)]\s*$/, '');
}

function renderCertPicker(typeData, typeName) {
  certPicker.hidden = false;
  const numChips  = document.getElementById('cert-num-chips');
  const disSect   = certDisChips.closest('.soap-chip-section');
  const procSect  = certProcChips.closest('.soap-chip-section');

  const diseases  = typeData.disease  || [];
  const processes = typeData.process  || [];

  numChips.innerHTML      = '';
  certDisChips.innerHTML  = '';
  certProcChips.innerHTML = '';
  disSect.hidden  = diseases.length === 0;
  procSect.hidden = processes.length === 0;

  // Number chips 1.–5. — appended inline with a space on the disease line
  ['1.','2.','3.','4.','5.'].forEach(num => {
    const chip = document.createElement('button');
    chip.className = 'soap-chip';
    chip.textContent = num;
    addChipEvents(chip, () => {
      const lines = certTextarea.value ? certTextarea.value.split('\n') : [''];
      const base = certStripSuffix(lines[0] || '');
      lines[0] = (base ? base + ' ' + num : num) + '(以下空白)';
      certTextarea.value = lines.join('\n');
      chip.classList.add('soap-chip-used');
      setTimeout(() => chip.classList.remove('soap-chip-used'), 600);
    }, num);
    numChips.appendChild(chip);
  });

  diseases.forEach(item => {
    const chip = document.createElement('button');
    chip.className = 'soap-chip';
    chip.textContent = item;
    addChipEvents(chip, () => {
      const lines = certTextarea.value ? certTextarea.value.split('\n') : [''];
      let dis = certStripSuffix(lines[0] || '');
      const isInjury = /[傷折]/.test(item);
      if (isInjury) {
        dis = dis.replace(/(骨折|[扭擦挫]*傷)$/, '') + item;
      } else {
        const m = dis.match(/^(.*?)(骨折|[扭擦挫]*傷)$/);
        dis = m ? m[1] + item + m[2] : dis + item;
      }
      lines[0] = dis + '(以下空白)';
      certTextarea.value = lines.join('\n');
      chip.classList.add('soap-chip-used');
      setTimeout(() => chip.classList.remove('soap-chip-used'), 600);
    }, item);
    certDisChips.appendChild(chip);
  });

  processes.forEach(item => {
    const chip = document.createElement('button');
    chip.className = 'soap-chip';
    chip.textContent = item;
    const procText = fillCertDate(item);
    addChipEvents(chip, () => {
      certInsertProcess(procText);
      chip.classList.add('soap-chip-used');
      setTimeout(() => chip.classList.remove('soap-chip-used'), 600);
    }, procText);
    certProcChips.appendChild(chip);
  });
}

function certInsertProcess(item) {
  const lines = certTextarea.value ? certTextarea.value.split('\n') : [''];
  if (lines.length < 2) lines.push('');
  const proc = lines[1];

  // Special case B: proc has 接受， and item contains 手術 → insert between 接受 and ，
  if (proc.includes('接受，') && item.includes('手術')) {
    lines[1] = proc.replace('接受，', `接受${item}，`);
    certTextarea.value = lines.join('\n');
    return;
  }

  // Special case: proc has 出院， and item is a post-discharge modifier
  const isShuHou = item.includes('術後');
  const isYi     = item.startsWith('宜');
  if (proc.includes('出院，') && (isShuHou || isYi)) {
    const idx    = proc.indexOf('出院，') + '出院，'.length;
    const prefix = proc.slice(0, idx);
    let suffix   = proc.slice(idx);
    // Extract existing modifiers (ends with ，not 。) from suffix
    let shuHou = '';
    let yi     = '';
    suffix = suffix.replace(/術後[^，]*，/, m => { shuHou = m; return ''; });
    suffix = suffix.replace(/宜[^，。\n]+，/, m => { yi = m; return ''; });
    const addComma = s => s && !s.endsWith('，') ? s + '，' : s;
    if (isShuHou) shuHou = addComma(item);
    else          yi     = addComma(item);
    let newProc = prefix + shuHou + yi + suffix;
    // If chip contains 及門診追蹤治療 and suffix has 宜門診追蹤治療。, merge into 及門診追蹤治療。
    newProc = newProc.replace(/及門診追蹤治療，宜門診追蹤治療。/g, '及門診追蹤治療。');
    lines[1] = newProc;
    certTextarea.value = lines.join('\n');
    return;
  }

  if (item.includes('接受治療') || item.includes('接受手術')) {
    lines[1] = item; // main sentence: replace
  } else if (proc.includes('，建議')) {
    lines[1] = proc.replace('，建議', `，${item}，建議`);
  } else if (proc.includes('接受治療，') || proc.includes('接受手術，')) {
    lines[1] = proc.replace(/(接受(?:治療|手術)，)/, `$1${item}，`);
  } else {
    lines[1] = proc ? `${proc}\n${item}` : item;
  }
  certTextarea.value = lines.join('\n');
}

certTabBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    certTabBtns.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    certSheet = btn.dataset.certSheet;
    renderCertTypes(certSheet);
  });
});

certCopyBtn.addEventListener('click', () => {
  const raw = certTextarea.value;
  const lines = raw.split('\n');
  if (lines[0] !== undefined && !lines[0].trim()) lines.shift();
  const text = lines.join('\n');
  navigator.clipboard.writeText(text).catch(() => {});
  showToast('已複製診斷書');
  certLastVal = raw;
  certTextarea.value = '';
  certRestoreBtn.disabled = false;
});

certRestoreBtn.addEventListener('click', () => {
  certTextarea.value = certLastVal;
  certRestoreBtn.disabled = true;
});

document.querySelectorAll('.tab').forEach(btn => {
  if (btn.dataset.page === 'cert') {
    btn.addEventListener('click', () => renderCertTypes(certSheet), { once: false });
  }
});

// ─── 復健 PT ──────────────────────────────────────────────────────────────────
let ptData = null;
let ptLoaded = false;
let ptActiveCat = null;
let ptActiveName = null;

async function loadPt() {
  if (ptLoaded) { renderPtCats(); return; }
  const catBtns = document.getElementById('pt-cat-btns');
  catBtns.innerHTML = '<span style="color:#aaa;font-size:.85rem">載入中…</span>';
  const data = await loadSheet('復健', 'pt');
  if (!data) {
    catBtns.innerHTML = '<span style="color:#d93025;font-size:.85rem">載入失敗</span>';
    return;
  }
  ptData = data;
  ptLoaded = true;
  renderPtCats();
}

function renderPtCats() {
  const catBtns = document.getElementById('pt-cat-btns');
  catBtns.innerHTML = '';
  Object.keys(ptData).forEach(cat => {
    const btn = document.createElement('button');
    btn.className = 'pt-cat-btn' + (cat === ptActiveCat ? ' active' : '');
    btn.textContent = cat;
    btn.addEventListener('click', () => {
      ptActiveCat = cat;
      ptActiveName = null;
      document.querySelectorAll('.pt-cat-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderPtDiseases(cat);
    });
    catBtns.appendChild(btn);
  });
  if (ptActiveCat && ptData[ptActiveCat]) renderPtDiseases(ptActiveCat);
  else document.getElementById('pt-disease-btns').innerHTML = '';
}

function renderPtDiseases(cat) {
  const disEl = document.getElementById('pt-disease-btns');
  const itemsEl = document.getElementById('pt-items');
  disEl.innerHTML = '';
  itemsEl.innerHTML = '';
  (ptData[cat] || []).forEach(({ name, items }) => {
    const btn = document.createElement('button');
    btn.className = 'pt-dis-btn' + (name === ptActiveName ? ' active' : '');
    btn.textContent = name;
    btn.addEventListener('click', () => {
      ptActiveName = name;
      document.querySelectorAll('.pt-dis-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderPtItems(items);
    });
    disEl.appendChild(btn);
    if (name === ptActiveName) renderPtItems(items);
  });
}

function renderPtItems(items) {
  const el = document.getElementById('pt-items');
  el.innerHTML = '';
  items.forEach(text => {
    const row = document.createElement('div');
    row.className = 'pt-item-row';
    row.textContent = text;
    let timer = null;
    row.addEventListener('click', () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        navigator.clipboard.writeText(text).catch(() => {});
        showToast('已複製');
        row.classList.add('notes-row-flash');
        setTimeout(() => row.classList.remove('notes-row-flash'), 500);
      }, 220);
    });
    row.addEventListener('dblclick', e => {
      e.stopPropagation();
      if (timer) { clearTimeout(timer); timer = null; }
      navigator.clipboard.writeText(text).catch(() => {});
      showToast('已複製');
    });
    el.appendChild(row);
  });
}

// ─── 衛教：雙擊 SOAP 分頁按鈕開啟簡報第一頁 ──────────────────────────────────
(function() {
  let lastTap = 0;
  let opening = false;
  document.querySelectorAll('.tab[data-page="soap"]').forEach(btn => {
    btn.addEventListener('click', () => {
      const now = Date.now();
      if (now - lastTap < 400 && !opening) {
        if (sessionStorage.getItem('icd_mode') === 'lite') { lastTap = 0; return; }
        opening = true;
        window.open('edu.html', '_blank');
        lastTap = 0;
        setTimeout(() => { opening = false; }, 500);
      } else {
        lastTap = now;
      }
    });
  });
})();

// ─── Refresh button ───────────────────────────────────────────────────────────
document.getElementById('refresh-btn').addEventListener('click', () => {
  ['ops','soap_SOAP中正','soap_SOAP門診','soap_menu','cert_診斷書中正','cert_診斷書門診','notes','pt','diag_sheet'].forEach(k => {
    try { localStorage.removeItem(k); } catch(e) {}
  });
  try { sessionStorage.setItem('icd_fresh', '1'); } catch(e) {}
  location.reload();
});

// Default to SOAP page on load
document.querySelector('.tab[data-page="soap"]').click();
async function checkAppVersion() {
  if (document.getElementById('app').hidden) return;
  try {
    const response = await fetch('version.json', { cache: 'no-cache' });
    if (!response.ok) return;
    const { revision } = await response.json();
    if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/i.test(revision)) return;
    const key = 'icd_app_revision';
    const previous = localStorage.getItem(key);
    localStorage.setItem(key, revision);
    if (previous && previous !== revision) showToast(`已更新 App 版本（${revision.slice(0, 7)}）`);
  } catch {
    // Version notices are optional when offline or storage is unavailable.
  }
}

window.addEventListener('load', checkAppVersion);

// ─── Service worker ───────────────────────────────────────────────────────────
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
