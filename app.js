import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';
import * as db from './db.js';
import * as backup from './backup.js';

const vendor = p => new URL(`./vendor/pdfjs/${p}`, import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = vendor('pdf.worker.min.mjs');

const PDF_OPTIONS = {
  cMapUrl: vendor('cmaps/'),
  cMapPacked: true,
  standardFontDataUrl: vendor('standard_fonts/'),
  wasmUrl: vendor('wasm/'),
  iccUrl: vendor('iccs/'),
};

const $ = id => document.getElementById(id);
const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

const ZOOM_MIN = 1, ZOOM_MAX = 4;
const MAX_CANVAS_PIXELS = 8_000_000;

const state = {
  doc: null,          // 保存されている文書情報（masks を含む）
  pdf: null,          // PDF.js の文書
  pages: [],          // ページごとの表示情報
  mode: 'study',      // 'study'（暗記）| 'edit'（編集）
  tool: 'text',       // 'text'（文字）| 'rect'（囲む）
  zoom: 1,
  revealed: new Set(),
  undo: [],
  selectedMaskId: null,
  tapStart: null,     // 文字タップで選ぶときの開始位置
  observer: null,
};

/* ============================== 共通 ============================== */

let toastTimer = 0;
function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function formatDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/* ============================== 一覧画面 ============================== */

async function renderHome() {
  const docs = await db.listDocs();
  const list = $('docList');
  list.textContent = '';
  $('emptyState').hidden = docs.length > 0;
  for (const d of docs) {
    const li = el('li', 'doc-item');
    const open = el('button', 'doc-open');
    const name = el('div', 'doc-name');
    name.textContent = d.name;
    const meta = el('div', 'doc-meta');
    meta.textContent = `${d.pageCount}ページ ・ 帯 ${d.masks.length}個 ・ ${formatDate(d.updatedAt)}`;
    open.append(name, meta);
    open.addEventListener('click', () => openDoc(d.id));
    const del = el('button', 'btn danger');
    del.textContent = '削除';
    del.addEventListener('click', async () => {
      if (!confirm(`「${d.name}」を削除しますか？\n隠した場所の情報も消えます。`)) return;
      await db.deleteDoc(d.id);
      renderHome();
    });
    li.append(open, del);
    list.append(li);
  }
}

async function importFile(file) {
  if (!file) return;
  const data = await file.arrayBuffer();
  let pageCount;
  try {
    const task = pdfjsLib.getDocument({ ...PDF_OPTIONS, data: data.slice(0) });
    const pdf = await task.promise;
    pageCount = pdf.numPages;
    await task.destroy();
  } catch (e) {
    console.error(e);
    toast('PDFを読み込めませんでした');
    return;
  }
  const now = Date.now();
  const doc = {
    id: uid(),
    name: file.name.replace(/\.pdf$/i, ''),
    size: file.size,
    pageCount,
    addedAt: now,
    updatedAt: now,
    masks: [],
  };
  await db.addDoc(doc, data);
  // ブラウザに勝手に消されないようお願いしておく
  navigator.storage?.persist?.().catch(() => {});
  await renderHome();
  openDoc(doc.id);
}

/* ============================== バックアップ ============================== */

let backupFile = null;   // 作成したバックアップ（File）
let backupUrl = null;    // ダウンロード用 URL

function resetBackupReady() {
  if (backupUrl) URL.revokeObjectURL(backupUrl);
  backupUrl = null;
  backupFile = null;
  $('backupReady').hidden = true;
  $('makeBackupBtn').hidden = false;
}

function openBackupDialog() {
  resetBackupReady();
  $('backupDialog').showModal();
}

function closeBackupDialog() {
  $('backupDialog').close();
}

async function makeBackup() {
  const btn = $('makeBackupBtn');
  btn.disabled = true;
  btn.textContent = '作成中…';
  try {
    const { blob, count } = await backup.createBackup();
    if (!count) { alert('バックアップするPDFがありません'); return; }
    const name = backup.backupFileName();
    backupFile = new File([blob], name, { type: 'application/zip' });
    backupUrl = URL.createObjectURL(backupFile);
    const link = $('downloadBackupLink');
    link.href = backupUrl;
    link.download = name;
    const mb = (blob.size / 1024 / 1024).toFixed(1);
    $('backupInfo').textContent = `✓ 作成しました（PDF ${count}件・${mb}MB）。保存先を選んでください。`;
    // スマホなら共有メニュー（AirDrop・LINE・「ファイル」に保存 など）が使える
    $('shareBackupBtn').hidden = !navigator.canShare?.({ files: [backupFile] });
    btn.hidden = true;
    $('backupReady').hidden = false;
  } catch (e) {
    console.error(e);
    alert('バックアップを作成できませんでした');
  } finally {
    btn.disabled = false;
    btn.textContent = 'バックアップを作成';
  }
}

async function shareBackup() {
  if (!backupFile) return;
  try {
    await navigator.share({ files: [backupFile], title: backupFile.name });
  } catch (e) {
    if (e?.name === 'AbortError') return; // 共有をやめただけ
    console.error(e);
    alert('共有できませんでした。「ファイルとして保存」を使ってください');
  }
}

async function restoreBackup(file) {
  if (!file) return;
  let data;
  try {
    data = await backup.readBackup(file);
  } catch (e) {
    console.error(e);
    alert(e.message || 'バックアップを読み込めませんでした');
    return;
  }
  if (!data.items.length) { alert('バックアップにPDFが入っていません'); return; }
  const dup = data.items.filter(it => it.exists).length;
  let msg = `バックアップから PDF ${data.items.length}件を復元します。`;
  if (data.exportedAt) msg += `\n（${formatDate(data.exportedAt)} に作成）`;
  if (dup) msg += `\n\nそのうち ${dup}件はこのスマホに既にあるため、バックアップの内容で上書きします。`;
  if (!confirm(msg)) return;
  try {
    const { added, updated } = await backup.applyBackup(data);
    navigator.storage?.persist?.().catch(() => {});
    closeBackupDialog();
    await renderHome();
    toast(`復元しました（追加 ${added}件・上書き ${updated}件）`, 3000);
  } catch (e) {
    console.error(e);
    alert('復元の途中でエラーが起きました。空き容量を確認してください');
    renderHome();
  }
}

/* ============================== 文書を開く／閉じる ============================== */

async function openDoc(id, push = true) {
  const doc = await db.getDoc(id);
  const data = await db.getFile(id);
  if (!doc || !data) { toast('ファイルが見つかりません'); return; }

  if (push) history.pushState({ docId: id }, '', `#doc=${id}`);
  state.doc = doc;
  state.undo = [];
  state.revealed = new Set();
  state.selectedMaskId = null;
  state.tapStart = null;
  state.zoom = 1;
  $('docTitle').textContent = doc.name;
  $('home').hidden = true;
  $('viewer').hidden = false;
  $('pagesInner').textContent = '';
  $('pagesScroll').scrollTo(0, 0);

  state.loadingTask = pdfjsLib.getDocument({ ...PDF_OPTIONS, data });
  state.pdf = await state.loadingTask.promise;
  await buildPages();
  setMode(doc.masks.length ? 'study' : 'edit');
  updateUndo();
}

function closeDoc() {
  state.observer?.disconnect();
  for (const p of state.pages) p.renderTask?.cancel();
  state.pages = [];
  state.loadingTask?.destroy();
  state.loadingTask = null;
  state.pdf = null;
  state.doc = null;
  $('pagesInner').textContent = '';
  $('viewer').hidden = true;
  $('home').hidden = false;
  renderHome();
}

async function saveMasks() {
  state.doc.updatedAt = Date.now();
  await db.saveDoc(state.doc);
}

/* ============================== ページ表示 ============================== */

function baseWidth() {
  return Math.min($('pagesScroll').clientWidth - 12, 1000);
}

async function buildPages() {
  const inner = $('pagesInner');
  state.pages = [];
  state.observer?.disconnect();
  state.observer = new IntersectionObserver(onIntersect, {
    root: $('pagesScroll'),
    rootMargin: '150% 50%',
  });

  for (let n = 1; n <= state.pdf.numPages; n++) {
    const page = await state.pdf.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const div = el('div', 'page');
    div.dataset.page = n;
    const num = el('div', 'page-num');
    num.textContent = n;
    const draw = el('div', 'drawLayer');
    const masks = el('div', 'maskLayer');
    div.append(num, draw, masks);
    inner.append(div);
    const p = {
      num: n, page, div, draw, masksEl: masks,
      w: vp.width, h: vp.height,
      canvas: null, renderTask: null, renderedScale: 0,
      textLayer: null, visible: false,
    };
    state.pages.push(p);
    setupDraw(p);
    renderMasks(p);
    state.observer.observe(div);
  }
  layoutPages();
}

function pageScale(p) {
  return (baseWidth() * state.zoom) / p.w;
}

function layoutPages() {
  for (const p of state.pages) {
    const s = pageScale(p);
    p.div.style.width = `${Math.floor(p.w * s)}px`;
    p.div.style.height = `${Math.floor(p.h * s)}px`;
    p.div.style.setProperty('--total-scale-factor', s);
    if (p.visible) renderPage(p);
  }
}

function onIntersect(entries) {
  for (const entry of entries) {
    const p = state.pages[Number(entry.target.dataset.page) - 1];
    if (!p) continue;
    p.visible = entry.isIntersecting;
    if (p.visible) {
      renderPage(p);
      if (state.mode === 'edit') ensureTextLayer(p);
    } else {
      releasePage(p);
    }
  }
}

async function renderPage(p) {
  const s = pageScale(p);
  if (p.renderedScale === s && p.canvas) return;
  p.renderTask?.cancel();

  let out = Math.min(window.devicePixelRatio || 1, 3);
  const px = p.w * s * out * p.h * s * out;
  if (px > MAX_CANVAS_PIXELS) out *= Math.sqrt(MAX_CANVAS_PIXELS / px);
  const viewport = p.page.getViewport({ scale: s * out });

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const task = p.page.render({ canvasContext: canvas.getContext('2d'), viewport });
  p.renderTask = task;
  try {
    await task.promise;
  } catch (e) {
    if (e?.name !== 'RenderingCancelledException') console.error(e);
    return;
  }
  if (p.renderTask !== task) return;
  p.renderTask = null;
  // 描き終わってから差し替える（拡大時のちらつき防止）
  if (p.canvas) p.canvas.replaceWith(canvas); else p.div.prepend(canvas);
  p.canvas = canvas;
  p.renderedScale = s;
}

function releasePage(p) {
  p.renderTask?.cancel();
  p.renderTask = null;
  if (p.canvas) {
    p.canvas.width = 0;
    p.canvas.height = 0;
    p.canvas.remove();
    p.canvas = null;
  }
  p.renderedScale = 0;
}

async function ensureTextLayer(p) {
  if (p.textLayer) return;
  const container = el('div', 'textLayer');
  p.textLayer = container;
  p.draw.before(container);
  try {
    const textContent = await p.page.getTextContent();
    const tl = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container,
      viewport: p.page.getViewport({ scale: 1 }),
    });
    await tl.render();
    // 文字レイヤーの大きさはページに合わせる（倍率は CSS 変数で追従）
    container.style.width = '100%';
    container.style.height = '100%';
    const end = el('div', 'endOfContent');
    container.append(end);
  } catch (e) {
    console.error(e);
  }
}

/* ============================== 拡大・縮小 ============================== */

function setZoom(z, focusX, focusY) {
  z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));
  const sc = $('pagesScroll');
  if (focusX === undefined) { focusX = sc.clientWidth / 2; focusY = sc.clientHeight / 2; }
  const r = z / state.zoom;
  if (Math.abs(r - 1) < 0.01) return;
  const left = (sc.scrollLeft + focusX) * r - focusX;
  const top = (sc.scrollTop + focusY) * r - focusY;
  state.zoom = z;
  closeMaskMenu();
  layoutPages();
  sc.scrollLeft = left;
  sc.scrollTop = top;
}

function setupPinch() {
  const sc = $('pagesScroll');
  const inner = $('pagesInner');
  let pinch = null;
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

  sc.addEventListener('touchstart', e => {
    if (e.touches.length === 2) {
      cancelLongPress();
      const rect = sc.getBoundingClientRect();
      const fx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
      const fy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top;
      pinch = { d0: dist(e.touches), fx, fy, ratio: 1 };
      inner.style.transformOrigin = `${sc.scrollLeft + fx}px ${sc.scrollTop + fy}px`;
    }
  }, { passive: true });

  sc.addEventListener('touchmove', e => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    let ratio = dist(e.touches) / pinch.d0;
    ratio = Math.max(ZOOM_MIN / state.zoom, Math.min(ZOOM_MAX / state.zoom, ratio));
    pinch.ratio = ratio;
    inner.style.transform = `scale(${ratio})`;
  }, { passive: false });

  const end = e => {
    if (!pinch || e.touches.length >= 2) return;
    const { ratio, fx, fy } = pinch;
    pinch = null;
    inner.style.transform = '';
    setZoom(state.zoom * ratio, fx, fy);
  };
  sc.addEventListener('touchend', end);
  sc.addEventListener('touchcancel', end);
}

/* ============================== モード ============================== */

function setMode(mode) {
  state.mode = mode;
  const v = $('viewer');
  v.classList.toggle('study', mode === 'study');
  v.classList.toggle('edit', mode === 'edit');
  $('studyModeBtn').classList.toggle('active', mode === 'study');
  $('editModeBtn').classList.toggle('active', mode === 'edit');
  window.getSelection()?.removeAllRanges();
  clearTapStart();
  closeMaskMenu();
  if (mode === 'study') {
    state.revealed.clear();
    refreshAllMasks();
  } else {
    for (const p of state.pages) if (p.visible) ensureTextLayer(p);
    refreshAllMasks();
  }
  setTool(state.tool);
  updateProgress();
}

function setTool(tool) {
  state.tool = tool;
  const v = $('viewer');
  v.classList.toggle('tool-text', tool === 'text');
  v.classList.toggle('tool-rect', tool === 'rect');
  $('toolTextBtn').classList.toggle('active', tool === 'text');
  $('toolRectBtn').classList.toggle('active', tool === 'rect');
  clearTapStart();
  if (tool === 'rect') window.getSelection()?.removeAllRanges();
  updateHint();
}

function updateHint() {
  const h = $('hint');
  if (state.mode === 'study') {
    h.hidden = !state.doc || state.doc.masks.length > 0;
    h.textContent = 'まだ隠した場所がありません。右上の「編集」から隠す文字を選んでください。';
    return;
  }
  h.hidden = false;
  if (state.tool === 'rect') {
    h.textContent = '長押ししてから指を動かすと、四角で囲んで隠せます。帯をタップすると削除できます。';
  } else if (state.tapStart) {
    h.textContent = '隠したい部分の「最後の文字」をタップしてください。（何もない所をタップで取り消し）';
  } else {
    h.textContent = '隠したい部分の「最初の文字」→「最後の文字」の順にタップ。長押しで選んで「選択を隠す」でもOK。';
  }
}

function updateProgress() {
  const total = state.doc?.masks.length ?? 0;
  $('progress').textContent = total ? `表示中 ${state.revealed.size} / ${total}` : '';
}

/* ============================== 帯の表示 ============================== */

function masksOfPage(n) {
  return state.doc.masks.filter(m => m.page === n);
}

function renderMasks(p) {
  p.masksEl.textContent = '';
  for (const m of masksOfPage(p.num)) {
    for (const r of m.rects) {
      const d = el('div', 'mask');
      d.dataset.id = m.id;
      d.style.left = `${r.x * 100}%`;
      d.style.top = `${r.y * 100}%`;
      d.style.width = `${r.w * 100}%`;
      d.style.height = `${r.h * 100}%`;
      if (state.revealed.has(m.id)) d.classList.add('revealed');
      if (state.selectedMaskId === m.id) d.classList.add('selected');
      p.masksEl.append(d);
    }
  }
}

function refreshAllMasks() {
  for (const p of state.pages) renderMasks(p);
  updateProgress();
  updateHint();
}

function setRevealed(id, on) {
  if (on) state.revealed.add(id); else state.revealed.delete(id);
  document.querySelectorAll(`.mask[data-id="${CSS.escape(id)}"]`)
    .forEach(d => d.classList.toggle('revealed', on));
  updateProgress();
}

/* ============================== 帯の追加・削除・元に戻す ============================== */

async function addMasks(masks) {
  if (!masks.length) return;
  state.doc.masks.push(...masks);
  state.undo.push({ type: 'add', masks });
  updateUndo();
  for (const n of new Set(masks.map(m => m.page))) renderMasks(state.pages[n - 1]);
  updateProgress();
  await saveMasks();
}

async function removeMask(id) {
  const m = state.doc.masks.find(x => x.id === id);
  if (!m) return;
  state.doc.masks = state.doc.masks.filter(x => x.id !== id);
  state.undo.push({ type: 'remove', masks: [m] });
  updateUndo();
  renderMasks(state.pages[m.page - 1]);
  updateProgress();
  await saveMasks();
}

async function undo() {
  const a = state.undo.pop();
  if (!a) return;
  if (a.type === 'add') {
    const ids = new Set(a.masks.map(m => m.id));
    state.doc.masks = state.doc.masks.filter(m => !ids.has(m.id));
  } else {
    state.doc.masks.push(...a.masks);
  }
  closeMaskMenu();
  updateUndo();
  for (const n of new Set(a.masks.map(m => m.page))) renderMasks(state.pages[n - 1]);
  updateProgress();
  await saveMasks();
}

function updateUndo() {
  $('undoBtn').disabled = state.undo.length === 0;
}

/* 編集モードで帯をタップしたときの「削除」メニュー */
let maskMenu = null;
function openMaskMenu(id, pageNum, clientX, clientY) {
  closeMaskMenu();
  state.selectedMaskId = id;
  const p = state.pages[pageNum - 1];
  renderMasks(p);
  const rect = p.div.getBoundingClientRect();
  maskMenu = el('div', 'mask-menu');
  maskMenu.style.left = `${Math.max(60, Math.min(rect.width - 60, clientX - rect.left))}px`;
  maskMenu.style.top = `${Math.max(46, clientY - rect.top)}px`;
  const del = el('button', 'btn danger');
  del.textContent = '削除';
  del.addEventListener('click', ev => {
    ev.stopPropagation();
    closeMaskMenu();
    removeMask(id);
  });
  const cancel = el('button', 'btn');
  cancel.textContent = 'やめる';
  cancel.addEventListener('click', ev => { ev.stopPropagation(); closeMaskMenu(); });
  maskMenu.append(del, cancel);
  maskMenu.addEventListener('pointerdown', ev => ev.stopPropagation());
  p.div.append(maskMenu);
}
function closeMaskMenu() {
  if (maskMenu) { maskMenu.remove(); maskMenu = null; }
  if (state.selectedMaskId) {
    const id = state.selectedMaskId;
    state.selectedMaskId = null;
    document.querySelectorAll(`.mask[data-id="${CSS.escape(id)}"]`)
      .forEach(d => d.classList.remove('selected'));
  }
}

/* ============================== 文字の範囲 → 帯の四角 ============================== */

// Range に含まれる文字の四角を、ページごと・行ごとにまとめて返す
function masksFromRange(range) {
  const byPage = new Map();
  for (const p of state.pages) {
    if (!p.textLayer || !range.intersectsNode(p.textLayer)) continue;
    const walker = document.createTreeWalker(p.textLayer, NodeFilter.SHOW_TEXT);
    const rects = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!range.intersectsNode(node)) continue;
      const s = node === range.startContainer ? range.startOffset : 0;
      const e = node === range.endContainer ? range.endOffset : node.length;
      if (e <= s || !node.data.slice(s, e).trim()) continue;
      const sub = document.createRange();
      sub.setStart(node, s);
      sub.setEnd(node, e);
      for (const r of sub.getClientRects()) {
        if (r.width > 0.5 && r.height > 0.5) rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
      }
    }
    if (rects.length) byPage.set(p, rects);
  }

  const masks = [];
  for (const [p, rects] of byPage) {
    const box = p.div.getBoundingClientRect();
    const merged = mergeRects(rects);
    masks.push({
      id: uid(),
      page: p.num,
      rects: merged.map(r => normRect(r, box, 1.5)),
    });
  }
  return masks;
}

function mergeRects(rects) {
  rects.sort((a, b) => a.top - b.top || a.left - b.left);
  // 行ごとに分ける
  const lines = [];
  for (const r of rects) {
    const h = r.bottom - r.top;
    const cy = (r.top + r.bottom) / 2;
    const line = lines.find(l => Math.abs(l.cy - cy) < Math.min(l.h, h) * 0.5);
    if (line) line.rects.push(r); else lines.push({ cy, h, rects: [r] });
  }
  const out = [];
  for (const l of lines) {
    l.rects.sort((a, b) => a.left - b.left);
    let cur = null;
    for (const r of l.rects) {
      if (cur && r.left - cur.right < l.h * 1.2) {
        cur.right = Math.max(cur.right, r.right);
        cur.top = Math.min(cur.top, r.top);
        cur.bottom = Math.max(cur.bottom, r.bottom);
      } else {
        if (cur) out.push(cur);
        cur = { ...r };
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

function normRect(r, box, pad = 0) {
  const left = Math.max(box.left, r.left - pad);
  const top = Math.max(box.top, r.top - pad);
  const right = Math.min(box.right, r.right + pad);
  const bottom = Math.min(box.bottom, r.bottom + pad);
  return {
    x: (left - box.left) / box.width,
    y: (top - box.top) / box.height,
    w: (right - left) / box.width,
    h: (bottom - top) / box.height,
  };
}

/* ---------- 長押しで選んだ文字を隠す ---------- */

function selectionRange() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const r = sel.getRangeAt(0);
  const inPages = $('pagesInner').contains(r.commonAncestorContainer);
  return inPages ? r : null;
}

let lastSelRange = null;
function onSelectionChange() {
  const r = selectionRange();
  const show = state.mode === 'edit' && state.tool === 'text' && !!r;
  if (show) lastSelRange = r.cloneRange();
  $('hideSelBtn').hidden = !show;
}

async function hideSelection() {
  const r = selectionRange() || lastSelRange;
  lastSelRange = null;
  if (!r) return;
  const masks = masksFromRange(r);
  window.getSelection().removeAllRanges();
  $('hideSelBtn').hidden = true;
  if (!masks.length) { toast('文字が選ばれていません'); return; }
  await addMasks(masks);
  toast('隠しました');
}

/* ---------- 「最初の文字」「最後の文字」をタップして隠す ---------- */

function caretAt(x, y) {
  if (document.caretPositionFromPoint) {
    const c = document.caretPositionFromPoint(x, y);
    return c ? { node: c.offsetNode, offset: c.offset } : null;
  }
  if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(x, y);
    return r ? { node: r.startContainer, offset: r.startOffset } : null;
  }
  return null;
}

function charRect(node, i) {
  const r = document.createRange();
  r.setStart(node, i);
  r.setEnd(node, i + 1);
  return r.getBoundingClientRect();
}

// タップした位置にある1文字を探す
function charAt(x, y) {
  const c = caretAt(x, y);
  if (!c || c.node.nodeType !== Node.TEXT_NODE) return null;
  if (!c.node.parentElement?.closest('.textLayer')) return null;
  const len = c.node.length;
  if (!len) return null;
  const cands = [c.offset, c.offset - 1].filter(i => i >= 0 && i < len);
  let best = null, bestD = Infinity;
  for (const i of cands) {
    const r = charRect(c.node, i);
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const d = dx + dy;
    if (d < bestD) { bestD = d; best = { node: c.node, index: i, rect: r }; }
  }
  if (!best || bestD > 12) return null;
  return best;
}

function clearTapStart() {
  state.tapStart?.marker.remove();
  state.tapStart = null;
  updateHint();
}

async function onTextTap(e, p) {
  const hit = charAt(e.clientX, e.clientY);
  if (!hit) { if (state.tapStart) clearTapStart(); return; }

  if (!state.tapStart || state.tapStart.page !== p) {
    clearTapStart();
    const box = p.div.getBoundingClientRect();
    const marker = el('div', 'tap-marker');
    marker.style.left = `${hit.rect.left - box.left - 1}px`;
    marker.style.top = `${hit.rect.top - box.top - 2}px`;
    marker.style.height = `${hit.rect.height + 4}px`;
    p.div.append(marker);
    state.tapStart = { ...hit, page: p, marker };
    updateHint();
    return;
  }

  // 2回目のタップ：開始〜終了の範囲を作る
  const a = state.tapStart, b = hit;
  clearTapStart();
  const range = document.createRange();
  const posA = document.createRange();
  posA.setStart(a.node, a.index);
  const order = posA.comparePoint(b.node, b.index); // -1: b が a より前
  const [first, last] = order < 0 ? [b, a] : [a, b];
  range.setStart(first.node, first.index);
  range.setEnd(last.node, last.index + 1);
  const masks = masksFromRange(range);
  await addMasks(masks);
}

/* ---------- 四角で囲んで隠す ---------- */

let longPress = null;
function cancelLongPress() {
  if (longPress) { clearTimeout(longPress.timer); longPress = null; }
}

function setupDraw(p) {
  const layer = p.draw;
  let drawing = null;

  const point = (x, y) => {
    const box = p.div.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (x - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (y - box.top) / box.height)),
    };
  };
  const begin = (x, y) => {
    closeMaskMenu();
    const start = point(x, y);
    const draft = el('div', 'draft');
    p.div.append(draft);
    drawing = { start, cur: start, draft };
    update(x, y);
  };
  const update = (x, y) => {
    if (!drawing) return;
    drawing.cur = point(x, y);
    const r = rectOf(drawing.start, drawing.cur);
    Object.assign(drawing.draft.style, {
      left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%`,
    });
  };
  const finish = () => {
    if (!drawing) return;
    const r = rectOf(drawing.start, drawing.cur);
    drawing.draft.remove();
    drawing = null;
    const box = p.div.getBoundingClientRect();
    if (r.w * box.width < 8 || r.h * box.height < 8) return;
    addMasks([{ id: uid(), page: p.num, rects: [r] }]);
  };
  const abort = () => { if (drawing) { drawing.draft.remove(); drawing = null; } };

  // スマホ：長押ししてから動かす（普通に動かせばスクロール）
  layer.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) { cancelLongPress(); abort(); return; }
    const t = e.touches[0];
    cancelLongPress();
    longPress = {
      x: t.clientX, y: t.clientY,
      timer: setTimeout(() => {
        longPress = null;
        navigator.vibrate?.(15);
        begin(t.clientX, t.clientY);
      }, 300),
    };
  }, { passive: true });

  layer.addEventListener('touchmove', e => {
    const t = e.touches[0];
    if (drawing) {
      e.preventDefault();
      update(t.clientX, t.clientY);
    } else if (longPress && Math.hypot(t.clientX - longPress.x, t.clientY - longPress.y) > 8) {
      cancelLongPress();
    }
  }, { passive: false });

  layer.addEventListener('touchend', () => { cancelLongPress(); finish(); });
  layer.addEventListener('touchcancel', () => { cancelLongPress(); abort(); });
  layer.addEventListener('contextmenu', e => e.preventDefault());

  // パソコン：マウスでそのままドラッグ
  layer.addEventListener('mousedown', e => {
    if (e.button !== 0 || e.sourceCapabilities?.firesTouchEvents) return;
    begin(e.clientX, e.clientY);
    const move = ev => update(ev.clientX, ev.clientY);
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); finish(); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

function rectOf(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

/* ============================== タップ処理 ============================== */

let hadSelectionAtDown = false;

function setupPageTaps() {
  const inner = $('pagesInner');
  inner.addEventListener('pointerdown', () => {
    hadSelectionAtDown = !!selectionRange();
  });
  inner.addEventListener('click', e => {
    const pageDiv = e.target.closest('.page');
    if (!pageDiv) return;
    const p = state.pages[Number(pageDiv.dataset.page) - 1];
    const maskEl = e.target.closest('.mask');

    if (state.mode === 'study') {
      if (maskEl) setRevealed(maskEl.dataset.id, !state.revealed.has(maskEl.dataset.id));
      return;
    }
    // 編集モード
    if (maskEl) {
      clearTapStart();
      openMaskMenu(maskEl.dataset.id, p.num, e.clientX, e.clientY);
      return;
    }
    if (e.target.closest('.mask-menu')) return;
    if (maskMenu) { closeMaskMenu(); return; }
    if (state.tool === 'text') {
      if (hadSelectionAtDown) return; // 選択を解除するタップは無視
      onTextTap(e, p);
    }
  });
}

/* ============================== 初期化 ============================== */

function init() {
  $('fileInput').addEventListener('change', e => {
    const f = e.target.files[0];
    e.target.value = '';
    importFile(f);
  });
  $('backupBtn').addEventListener('click', openBackupDialog);
  $('closeBackupBtn').addEventListener('click', closeBackupDialog);
  $('backupDialog').addEventListener('close', resetBackupReady);
  $('makeBackupBtn').addEventListener('click', makeBackup);
  $('shareBackupBtn').addEventListener('click', shareBackup);
  $('restoreInput').addEventListener('change', e => {
    const f = e.target.files[0];
    e.target.value = '';
    restoreBackup(f);
  });
  $('backBtn').addEventListener('click', () => history.back());
  window.addEventListener('popstate', () => { if (state.doc) closeDoc(); });

  $('studyModeBtn').addEventListener('click', () => setMode('study'));
  $('editModeBtn').addEventListener('click', () => setMode('edit'));
  $('toolTextBtn').addEventListener('click', () => setTool('text'));
  $('toolRectBtn').addEventListener('click', () => setTool('rect'));
  $('undoBtn').addEventListener('click', undo);
  $('hideSelBtn').addEventListener('click', hideSelection);
  // ボタンを押した瞬間に選択が消えないようにする
  for (const ev of ['pointerdown', 'mousedown']) {
    $('hideSelBtn').addEventListener(ev, e => e.preventDefault(), { passive: false });
  }
  $('hideAllBtn').addEventListener('click', () => {
    state.revealed.clear();
    refreshAllMasks();
  });
  $('showAllBtn').addEventListener('click', () => {
    for (const m of state.doc.masks) state.revealed.add(m.id);
    refreshAllMasks();
  });
  $('zoomInBtn').addEventListener('click', () => setZoom(state.zoom * 1.25));
  $('zoomOutBtn').addEventListener('click', () => setZoom(state.zoom / 1.25));
  document.addEventListener('selectionchange', onSelectionChange);

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.pdf) layoutPages(); }, 200);
  });

  setupPinch();
  setupPageTaps();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
  }

  // 開いたまま再読み込みした場合も一覧から始める
  if (location.hash) history.replaceState(null, '', location.pathname);
  renderHome();
}

init();
