// バックアップ：全PDFと隠した場所（帯）を1つの ZIP ファイルにまとめる／戻す。
// ZIP の中身
//   backup.json        … 文書の情報と帯の一覧
//   pdfs/<id>.pdf      … PDF本体
import * as db from './db.js';

const APP_ID = 'anki-pdf';
const FORMAT_VERSION = 1;
const MANIFEST = 'backup.json';

/* ============================== 作成 ============================== */

export async function createBackup() {
  const docs = await db.listDocs();
  const manifest = { app: APP_ID, version: FORMAT_VERSION, exportedAt: Date.now(), docs: [] };
  const entries = [];
  for (const d of docs) {
    const data = await db.getFile(d.id);
    if (!data) continue;
    const file = `pdfs/${d.id}.pdf`;
    manifest.docs.push({ ...d, file });
    entries.push({ name: file, data: new Uint8Array(data) });
  }
  entries.unshift({ name: MANIFEST, data: new TextEncoder().encode(JSON.stringify(manifest)) });
  return { blob: buildZip(entries), count: manifest.docs.length };
}

export function backupFileName(ts = Date.now()) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `暗記PDF_バックアップ_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.zip`;
}

/* ============================== 読み込み ============================== */

// ファイルを読んで中身を確認する（まだ保存はしない）
export async function readBackup(file) {
  const buf = await file.arrayBuffer();
  let zip;
  try {
    zip = readZip(buf);
  } catch (e) {
    throw new Error('バックアップファイルではありません');
  }
  const mEntry = zip.get(MANIFEST);
  if (!mEntry) throw new Error('バックアップファイルではありません');
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(await extract(buf, mEntry)));
  } catch (e) {
    throw new Error('バックアップファイルが壊れています');
  }
  if (manifest?.app !== APP_ID || !Array.isArray(manifest.docs)) {
    throw new Error('バックアップファイルではありません');
  }
  if (manifest.version > FORMAT_VERSION) {
    throw new Error('新しい版のアプリで作られたバックアップです。アプリを更新してください');
  }

  const items = [];
  for (const d of manifest.docs) {
    if (!d || typeof d.id !== 'string' || typeof d.file !== 'string') continue;
    const entry = zip.get(d.file);
    if (!entry) continue;
    const { file: _f, ...doc } = d;
    doc.masks = Array.isArray(doc.masks) ? doc.masks : [];
    doc.name = String(doc.name ?? '無題');
    const exists = !!(await db.getDoc(doc.id));
    items.push({ doc, entry, exists });
  }
  return { buf, items, exportedAt: manifest.exportedAt };
}

// readBackup の結果を端末に保存する
export async function applyBackup({ buf, items }) {
  let added = 0, updated = 0;
  for (const it of items) {
    const u8 = await extract(buf, it.entry);
    const data = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    await db.addDoc(it.doc, data);
    if (it.exists) updated++; else added++;
  }
  return { added, updated };
}

/* ============================== ZIP（無圧縮で作成） ============================== */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function buildZip(entries) {
  const enc = new TextEncoder();
  const { time, date } = dosTime(new Date());
  const parts = [];
  const central = [];
  let offset = 0;

  for (const e of entries) {
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const size = e.data.length;

    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);        // 必要バージョン
    lh.setUint16(6, 0x0800, true);    // ファイル名は UTF-8
    lh.setUint16(8, 0, true);         // 無圧縮
    lh.setUint16(10, time, true);
    lh.setUint16(12, date, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, size, true);
    lh.setUint32(22, size, true);
    lh.setUint16(26, name.length, true);
    lh.setUint16(28, 0, true);
    parts.push(lh.buffer, name, e.data);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true);
    ch.setUint16(12, time, true);
    ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, size, true);
    ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(ch.buffer, name);

    offset += 30 + name.length + size;
  }

  const cdSize = central.reduce((s, b) => s + b.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);

  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

/* ============================== ZIP（読み込み） ============================== */

function readZip(buf) {
  const v = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 22 - 0xffff); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not zip');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const map = new Map();
  for (let i = 0; i < count; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('bad zip');
    const method = v.getUint16(p + 10, true);
    const compSize = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const localOffset = v.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
    map.set(name, { method, compSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return map;
}

async function extract(buf, entry) {
  const v = new DataView(buf);
  const lo = entry.localOffset;
  if (v.getUint32(lo, true) !== 0x04034b50) throw new Error('bad zip');
  const start = lo + 30 + v.getUint16(lo + 26, true) + v.getUint16(lo + 28, true);
  const raw = new Uint8Array(buf, start, entry.compSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8 && typeof DecompressionStream !== 'undefined') {
    // 他のアプリで圧縮し直された場合にも対応
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw new Error('この圧縮形式には対応していません');
}
