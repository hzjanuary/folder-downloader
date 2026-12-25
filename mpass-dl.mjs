#!/usr/bin/env node
/**
 * mpass-dl.mjs — Tải toàn bộ thư mục OneDrive/SharePoint đang mở trong trình duyệt về máy.
 *
 * Cách hoạt động:
 *   - Dùng CLI `browse` (extension browse đã kết nối với Brave/Chrome đang đăng nhập sẵn).
 *   - Liệt kê thư mục qua OneDrive REST API (v2.0) ngay trong trang OneDrive (cùng phiên đăng nhập).
 *   - Tải từng file qua `browse execute` (page.evaluate -> files.write tạm) rồi ghép lại vào thư mục đích.
 *   - File bị chủ sở hữu chặn tải (HTTP 403) sẽ được ghi nhận là "blocked" và bỏ qua — tool không tìm cách vượt qua.
 *
 * Yêu cầu: Node >= 18, `browse` extension đang connected, đang mở thư mục OneDrive (tab được lend) hoặc truyền --url.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const CHUNK_BYTES = 64 * 1024; // page.evaluate giới hạn ~100k ký tự -> 64 KiB raw = 87.384 ký tự base64
const BATCH_MAX_FILES = 30;
const BATCH_MAX_BYTES = 12 * 1024 * 1024;
const RUN_ID = crypto.randomBytes(4).toString('hex');
const PREFIX = `mpass-${RUN_ID}`;

// ---------------------------------------------------------------------------
// Tham số dòng lệnh
// ---------------------------------------------------------------------------
function usage() {
  console.log(`
mpass-dl — tải thư mục OneDrive/SharePoint về máy để dùng offline

CÁCH DÙNG
  node mpass-dl.mjs [tùy chọn]
  .\\mpass-dl.cmd [tùy chọn]

TÙY CHỌN
  --out, -o <thư mục>   Thư mục lưu (mặc định: ./downloads)
  --match <regex>       Chỉ tải file có đường dẫn (tương đối) khớp regex, không phân biệt hoa thường
                        VD: --match "Slides"   (chỉ tải thư mục Slides)
  --exclude <regex>     Bỏ qua file có đường dẫn khớp regex
  --dry-run             Chỉ liệt kê, không tải
  --force, -f           Tải lại cả file đã có đủ dung lượng
  --delay <ms>          Nghỉ giữa 2 file để tránh bị SharePoint giới hạn tần suất (mặc định: 250)
  --url <link>          Tự mở thư mục OneDrive bằng link này (tab của agent), không cần lend tab
  --tab <id>            Dùng tab browse cụ thể (mặc định tự tìm tab OneDrive đã lend)
  --keep-open           Khi dùng --url, giữ tab lại sau khi tải xong
  --help, -h            Hiện trợ giúp

GHI CHÚ
  * File bị chặn tải (HTTP 403) sẽ được liệt kê trong *_blocked.txt và không được tải.
  * Chạy lại lệnh sẽ tự bỏ qua các file đã tải đủ (resume).
`.trim());
}

function parseArgs(argv) {
  const opts = {
    out: path.resolve(process.cwd(), 'downloads'),
    match: null,
    exclude: null,
    dryRun: false,
    force: false,
    url: null,
    tab: null,
    keepOpen: false,
    delayMs: 250,
    help: false,
  };
  const need = (i, name) => {
    const v = argv[i + 1];
    if (v == null || v.startsWith('--')) throw new Error(`Thiếu giá trị cho ${name}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--help': case '-h': opts.help = true; break;
      case '--tab': opts.tab = need(i, a); i++; break;
      case '--url': opts.url = need(i, a); i++; break;
      case '--out': case '-o': opts.out = path.resolve(process.cwd(), need(i, a)); i++; break;
      case '--match': opts.match = need(i, a); i++; break;
      case '--exclude': opts.exclude = need(i, a); i++; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--force': case '-f': opts.force = true; break;
      case '--keep-open': opts.keepOpen = true; break;
      case '--delay': {
        const v = Number(need(i, a)); i++;
        if (!Number.isFinite(v) || v < 0) throw new Error('--delay phải là số mili giây >= 0');
        opts.delayMs = Math.min(v, 10000);
        break;
      }
      default: throw new Error(`Tham số không hợp lệ: ${a} (xem --help)`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Tiện ích chung
// ---------------------------------------------------------------------------
function fmtBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function findBrowse() {
  if (process.env.BROWSE_BIN && fs.existsSync(process.env.BROWSE_BIN)) return process.env.BROWSE_BIN;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const name of ['browse.exe', 'browse.cmd', 'browse.bat', 'browse']) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
  }
  const home = path.join(os.homedir(), '.local', 'bin', 'browse.exe');
  if (fs.existsSync(home)) return home;
  return 'browse';
}

const BROWSE = findBrowse();

function runBrowse(args, { timeoutMs = 0, allowFail = false } = {}) {
  const r = spawnSync(BROWSE, args, {
    encoding: 'utf8',
    timeout: timeoutMs > 0 ? timeoutMs : undefined,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) throw new Error(`Không chạy được browse (${BROWSE}): ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    const msg = `${r.stderr || ''}\n${r.stdout || ''}`.trim();
    throw new Error(msg || `browse thoát với mã ${r.status}`);
  }
  return r;
}

function browseJson(args) {
  const r = runBrowse(args);
  const text = (r.stdout || '').trim();
  try { return JSON.parse(text); } catch {
    throw new Error('Không đọc được JSON từ browse: ' + text.slice(0, 500));
  }
}

function listTabs() {
  const res = browseJson(['tabs', 'list', '--json', '{}']);
  return Array.isArray(res.tabs) ? res.tabs : [];
}

function openTab(url) {
  const res = browseJson(['navigate', '--json', JSON.stringify({
    url, group: 'mpass-dl', keepOpen: true, waitUntil: 'load', timeout: 60000,
  })]);
  if (res.tab == null) throw new Error('Không mở được tab: ' + JSON.stringify(res).slice(0, 300));
  return res;
}

function closeTab(tab) {
  try { browseJson(['tabs', 'close', '--json', JSON.stringify({ tab })]); } catch { /* ignore */ }
}

// Chạy code trong sandbox `browse execute`, trả về JSON đã parse.
function runExecuteJob(tab, code, timeoutMs) {
  const jobFile = path.join(JOB_DIR, `job-${crypto.randomBytes(3).toString('hex')}.js`);
  fs.writeFileSync(jobFile, code, 'utf8');
  try {
    const r = runBrowse(['execute', '--tab', String(tab), '--timeoutMs', String(timeoutMs), '--file', jobFile]);
    const out = r.stdout || '';
    const sep = out.indexOf('\n\n');
    let rest = sep >= 0 ? out.slice(sep + 2) : out;
    const w = rest.indexOf('\n\nWarnings:');
    if (w >= 0) rest = rest.slice(0, w);
    rest = rest.trim();
    if (!rest.startsWith('{') && !rest.startsWith('[')) {
      const k = rest.search(/[{[]/);
      if (k >= 0) rest = rest.slice(k);
    }
    try { return JSON.parse(rest); } catch {
      throw new Error('Kết quả execute không phải JSON: ' + (rest || out).slice(0, 400));
    }
  } finally {
    try { fs.unlinkSync(jobFile); } catch { /* ignore */ }
  }
}

function plainTmpDir(p) {
  return String(p || os.tmpdir()).replace(/^\\\\\?\\/, '');
}

function cleanupTempParts(tmpRoot) {
  try {
    for (const name of fs.readdirSync(tmpRoot)) {
      if (name.startsWith(PREFIX + '-')) {
        try { fs.unlinkSync(path.join(tmpRoot, name)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Phân tích link OneDrive & chọn tab
// ---------------------------------------------------------------------------
function isOneDriveUrl(url) {
  if (!url) return false;
  if (!/sharepoint\.com|onedrive\.live\.com|1drv\.ms/i.test(url)) return false;
  return /[?&]id=/.test(url) || /\/Documents(\/|$|\?)/i.test(decodeURIComponent(url)) || /1drv\.ms/i.test(url);
}

function pickTab(tabs, tabArg) {
  if (tabArg != null) {
    const t = tabs.find(x => String(x.tab) === String(tabArg));
    if (!t) throw new Error(`Không tìm thấy tab ${tabArg} trong danh sách tab browse.`);
    return t;
  }
  const cands = tabs.filter(t => isOneDriveUrl(t.url));
  if (!cands.length) {
    throw new Error(
      'Không tìm thấy tab OneDrive nào đang mở cho browse.\n' +
      '  Cách 1: mở thư mục OneDrive trên Brave rồi bấm nút browse trên tab đó để "lend" tab cho agent.\n' +
      '  Cách 2: chạy lại kèm --url "<link thư mục OneDrive>" (copy link trên thanh địa chỉ).'
    );
  }
  cands.sort((a, b) => (Number(!!b.lent) - Number(!!a.lent)) ||
    String(b.lastUsed || '').localeCompare(String(a.lastUsed || '')));
  return cands[0];
}

function parseOneDriveUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('Link không hợp lệ: ' + rawUrl); }
  if (!/sharepoint\.com|onedrive\.live\.com/i.test(u.hostname)) {
    throw new Error('Chỉ hỗ trợ link SharePoint/OneDrive for Business (sharepoint.com). Link hiện tại: ' + u.hostname);
  }
  let folderPath = u.searchParams.get('id');
  if (!folderPath) {
    const p = decodeURIComponent(u.pathname);
    const m = p.match(/^(\/personal\/[^/]+\/Documents(?:\/.*)?)/);
    if (m) folderPath = m[1];
  }
  if (!folderPath) {
    throw new Error(
      'Link không chứa đường dẫn thư mục (thiếu tham số id=...).\n' +
      '  Hãy mở thư mục trong OneDrive (dạng .../_layouts/15/onedrive.aspx?...&id=%2Fpersonal%2F...) rồi copy link trên thanh địa chỉ.'
    );
  }
  folderPath = folderPath.replace(/\/+$/, '');
  const m = folderPath.match(/^(\/personal\/[^/]+)\/Documents(?:\/(.*))?$/i);
  if (!m) {
    throw new Error('Đường dẫn thư mục không thuộc dạng /personal/<site>/Documents/... : ' + folderPath);
  }
  return {
    origin: u.origin,
    sitePath: m[1],
    drivePath: (m[2] || '').replace(/\/+$/, ''),
    folderName: (m[2] ? m[2].split('/').pop() : m[1].split('/').pop()),
  };
}

// ---------------------------------------------------------------------------
// Liệt kê thư mục qua REST API (chạy trong trang OneDrive)
// ---------------------------------------------------------------------------
function enumerateFolder(tab, folder) {
  const A = {
    site: folder.origin + folder.sitePath,
    drivePath: folder.drivePath,
    indexFile: `${PREFIX}-index.json`,
  };
  // Mỗi lần page.evaluate chỉ liệt kê 1 thư mục (1 trang kết quả) để không bị quá 30s / 100k ký tự.
  const code = `const A = ${JSON.stringify(A)};
const site = A.site.replace(/\\/+$/, '');
const rootRel = A.drivePath || '';
const relPrefix = rootRel ? rootRel + '/' : '';
const dr = await page.evaluate(async (site) => {
  try {
    const r = await fetch(site + '/_api/v2.0/drives?$select=id,name', { credentials: 'include', headers: { Accept: 'application/json' } });
    const t = await r.text();
    if (!r.ok) return { error: 'HTTP ' + r.status + ' ' + t.slice(0, 180) };
    const j = JSON.parse(t);
    return { drives: (j.value || []).map(d => ({ id: d.id, name: d.name })) };
  } catch (e) { return { error: String((e && e.message) || e) }; }
}, site);
let res;
if (!dr || dr.error) {
  res = { error: (dr && dr.error) || 'Không lấy được danh sách drive' };
} else if (!dr.drives.length) {
  res = { error: 'Tài khoản này không có drive OneDrive nào trên site ' + site };
} else {
  const driveId = dr.drives[0].id;
  const base = site + '/_api/v2.0/drives/' + encodeURIComponent(driveId);
  const queue = [rootRel];
  const files = [];
  const errors = {};
  let rootFailed = null;
  while (queue.length) {
    const rel = queue.shift();
    let next = null;
    let retried = false;
    do {
      const out = await page.evaluate(async ({ base, rel, next }) => {
        try {
          const url = next || (rel
            ? base + '/root:/' + rel.split('/').map(encodeURIComponent).join('/') + ':/children?$select=id,name,size,folder,file&$top=200'
            : base + '/root/children?$select=id,name,size,folder,file&$top=200');
          const r = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
          const t = await r.text();
          if (!r.ok) return { error: 'HTTP ' + r.status + ' ' + t.slice(0, 160) };
          const j = JSON.parse(t);
          return {
            items: (j.value || []).map(it => ({ id: it.id, name: it.name, size: it.size, folder: !!it.folder, file: !!it.file })),
            next: j['@odata.nextLink'] || null,
          };
        } catch (e) { return { error: String((e && e.message) || e) }; }
      }, { base, rel, next });
      if (out.error) {
        if (retried) {
          if (rel === rootRel) rootFailed = out.error;
          else errors[rel.slice(relPrefix.length) || rel] = out.error;
          break;
        }
        retried = true;
        await new Promise(resolve => setTimeout(resolve, 1200));
        continue;
      }
      for (const it of out.items) {
        const childRel = rel ? rel + '/' + it.name : it.name;
        if (it.folder) queue.push(childRel);
        else if (it.file) files.push({ rel: childRel.slice(relPrefix.length), id: it.id, size: it.size });
      }
      next = out.next;
    } while (next);
  }
  res = rootFailed
    ? { error: rootFailed, driveId }
    : { driveId, files, errors: Object.keys(errors).map(k => ({ rel: k, error: errors[k] })) };
}
// page.evaluate chỉ trả về được < 100k ký tự, nên giữ JSON trong trang rồi lấy từng khúc 80k ký tự.
const total = await page.evaluate((idx) => { window.__mpassIndex = JSON.stringify(idx); return window.__mpassIndex.length; }, res);
let all = '';
for (let off = 0; off < total; off += 80000) {
  all += await page.evaluate(({ off, len }) => window.__mpassIndex.slice(off, off + len), { off, len: 80000 });
}
try { await page.evaluate(() => { window.__mpassIndex = null; }); } catch (_) {}
await files.write(A.indexFile, all);
return { tmpDir: files.dir, indexFile: A.indexFile };
`;
  const out = runExecuteJob(tab, code, 300000);
  const tmpDir = plainTmpDir(out.tmpDir);
  const idxPath = path.join(tmpDir, out.indexFile);
  let data;
  try { data = JSON.parse(fs.readFileSync(idxPath, 'utf8')); } finally { try { fs.unlinkSync(idxPath); } catch { /* ignore */ } }
  if (data.error) throw new Error('Không liệt kê được thư mục: ' + data.error);
  return data;
}

// ---------------------------------------------------------------------------
// Tải file
// ---------------------------------------------------------------------------
function buildDownloadJob(base, batch, delayMs) {
  const A = {
    base,
    chunk: CHUNK_BYTES,
    prefix: PREFIX,
    delayMs,
    files: batch.map(f => ({ idx: f.idx, id: f.id, size: f.size })),
  };
  return `const A = ${JSON.stringify(A)};
const out = [];
for (let fi = 0; fi < A.files.length; fi++) {
  const f = A.files[fi];
  if (fi > 0 && A.delayMs > 0) await new Promise(resolve => setTimeout(resolve, A.delayMs));
  try {
    const info = await page.evaluate(async (u) => {
      try {
        const r = await fetch(u, { credentials: 'include' });
        if (!r.ok) { let t = ''; try { t = await r.text(); } catch (_) {} return { ok: false, status: r.status, body: t.slice(0, 200) }; }
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        if (ct.indexOf('text/html') >= 0) return { ok: false, status: 401, error: 'Nhận về trang HTML (có thể phiên đăng nhập đã hết hạn)' };
        const buf = new Uint8Array(await r.arrayBuffer());
        window.__mpassBuf = buf;
        return { ok: true, status: r.status, len: buf.length };
      } catch (e) { return { ok: false, status: 0, error: String((e && e.message) || e) }; }
    }, A.base + '/items/' + encodeURIComponent(f.id) + '/content');
    if (!info.ok) { out.push({ idx: f.idx, ok: false, status: info.status, error: info.body || info.error || '' }); continue; }
    if (f.size > 0 && info.len !== f.size) {
      try { await page.evaluate(() => { window.__mpassBuf = null; }); } catch (_) {}
      out.push({ idx: f.idx, ok: false, status: 409, error: 'Dung luong khac: API ' + f.size + ', nhan ' + info.len });
      continue;
    }
    let c = 0;
    for (let off = 0; off < info.len; off += A.chunk, c++) {
      const b64 = await page.evaluate(({ off, len }) => {
        const buf = window.__mpassBuf;
        const sub = buf.subarray(off, Math.min(off + len, buf.length));
        let s = ''; const K = 0x8000;
        for (let i = 0; i < sub.length; i += K) s += String.fromCharCode.apply(null, sub.subarray(i, i + K));
        return btoa(s);
      }, { off, len: A.chunk });
      await files.write(A.prefix + '-' + f.idx + '-' + c + '.b64', b64);
    }
    try { await page.evaluate(() => { window.__mpassBuf = null; }); } catch (_) {}
    out.push({ idx: f.idx, ok: true, len: info.len, chunks: c });
  } catch (e) {
    try { await page.evaluate(() => { window.__mpassBuf = null; }); } catch (_) {}
    out.push({ idx: f.idx, ok: false, status: 0, error: String((e && e.message) || e) });
  }
}
return { tmpDir: files.dir, results: out };
`;
}

function safeSegment(name) {
  let s = name.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '');
  if (!s) s = '_';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) s = '_' + s;
  return s;
}

function cleanupPartsFor(tmpDir, idx) {
  try {
    const pre = `${PREFIX}-${idx}-`;
    for (const name of fs.readdirSync(tmpDir)) {
      if (name.startsWith(pre) && name.endsWith('.b64')) {
        try { fs.unlinkSync(path.join(tmpDir, name)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function assembleFile(tmpDir, f, chunks) {
  fs.mkdirSync(path.dirname(f.dest), { recursive: true });
  const tmpDest = f.dest + '.mpass-part';
  const fd = fs.openSync(tmpDest, 'w');
  let total = 0;
  try {
    for (let c = 0; c < chunks; c++) {
      const part = path.join(tmpDir, `${PREFIX}-${f.idx}-${c}.b64`);
      const str = fs.readFileSync(part, 'utf8');
      const buf = Buffer.from(str, 'base64');
      fs.writeSync(fd, buf);
      total += buf.length;
      try { fs.unlinkSync(part); } catch { /* ignore */ }
    }
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmpDest); } catch { /* ignore */ }
    cleanupPartsFor(tmpDir, f.idx);
    throw e;
  }
  fs.closeSync(fd);
  if (f.size > 0 && total !== f.size) {
    try { fs.unlinkSync(tmpDest); } catch { /* ignore */ }
    cleanupPartsFor(tmpDir, f.idx);
    throw new Error(`kích thước không khớp (${total} ≠ ${f.size})`);
  }
  try { if (fs.existsSync(f.dest)) fs.unlinkSync(f.dest); } catch { /* ignore */ }
  fs.renameSync(tmpDest, f.dest);
}

function makeBatches(files) {
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const f of files) {
    if (cur.length && (cur.length >= BATCH_MAX_FILES || curBytes + f.size > BATCH_MAX_BYTES)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += f.size;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

function slugify(s) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd')
    .replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'folder';
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
let JOB_DIR = null;
let exitCode = 0;

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { usage(); process.exit(0); }

  JOB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mpass-job-'));
  const tmpRoot = plainTmpDir(os.tmpdir());

  // 1) Chọn tab & lấy URL thư mục
  let tab, tabUrl, openedTab = false;
  const tabs = listTabs();
  if (opts.url) {
    const nav = openTab(opts.url);
    tab = nav.tab;
    tabUrl = nav.url || opts.url;
    openedTab = true;
    if (!tabUrl || !/[?&]id=/.test(tabUrl)) tabUrl = nav.url || opts.url;
  } else {
    const t = pickTab(tabs, opts.tab);
    tab = t.tab;
    tabUrl = t.url;
  }

  try {
    const folder = parseOneDriveUrl(tabUrl);
    console.log(`Thư mục : ${folder.folderName}`);
    console.log(`Tab     : ${tab} (${tabUrl.slice(0, 90)}${tabUrl.length > 90 ? '…' : ''})`);

    // 2) Liệt kê file
    const data = enumerateFolder(tab, folder);
    for (const e of (data.errors || [])) console.warn(`  ! Bỏ qua thư mục con không liệt kê được: ${e.rel} — ${e.error}`);
    const files = (data.files || [])
      .map(f => ({ ...f, rel: String(f.rel).normalize('NFC') }))
      .sort((a, b) => a.rel.localeCompare(b.rel, 'vi'));

    const reMatch = opts.match ? new RegExp(opts.match, 'i') : null;
    const reExclude = opts.exclude ? new RegExp(opts.exclude, 'i') : null;
    const selected = files.filter(f => (!reMatch || reMatch.test(f.rel)) && (!reExclude || reExclude.test(f.rel)));

    const destRoot = path.join(opts.out, safeSegment(folder.folderName));
    const totalBytes = selected.reduce((s, f) => s + (f.size || 0), 0);

    console.log(`Tổng    : ${files.length} file trong thư mục` +
      (selected.length !== files.length ? `; sau khi lọc: ${selected.length} file` : '') +
      ` (${fmtBytes(totalBytes)})`);
    console.log(`Lưu tại : ${destRoot}`);
    console.log('');

    if (!selected.length) {
      console.log('Không có file nào khớp bộ lọc. Dừng.');
    } else if (opts.dryRun) {
      for (const f of selected) console.log(`${String(f.size).padStart(11)}  ${f.rel}`);
      console.log(`\n(dry-run) Tổng ${selected.length} file, ${fmtBytes(totalBytes)}.`);
    } else {
      // 3) Chuẩn bị kế hoạch
      const plan = selected.map((f, idx) => {
        const dest = path.join(destRoot, ...f.rel.split('/').map(safeSegment));
        const resolved = path.resolve(dest);
        if (!resolved.startsWith(path.resolve(destRoot) + path.sep)) {
          throw new Error('Đường dẫn không an toàn: ' + f.rel);
        }
        return { idx, id: f.id, rel: f.rel, size: f.size || 0, dest: resolved, status: 'pending', httpStatus: null, error: null };
      });
      const byIdx = new Map(plan.map(f => [f.idx, f]));

      let cached = 0;
      for (const f of plan) {
        try {
          const st = fs.statSync(f.dest);
          if (!opts.force && st.isFile() && st.size === f.size) { f.status = 'cached'; cached++; }
        } catch { /* chưa có */ }
      }
      let pending = plan.filter(f => f.status === 'pending');
      console.log(`Đã có sẵn: ${cached} file. Cần tải: ${pending.length} file.`);
      console.log('');

      const logDir = path.join(opts.out, '_mpass-logs');
      fs.mkdirSync(logDir, { recursive: true });
      const slug = slugify(folder.folderName);
      const manifestPath = path.join(logDir, `${slug}.json`);
      const blockedPath = path.join(logDir, `${slug}-blocked.txt`);
      let downloadedBytes = 0;

      const writeManifest = () => {
        const counts = { total: plan.length, downloaded: 0, cached: 0, blocked: 0, failed: 0 };
        for (const f of plan) counts[f.status] = (counts[f.status] || 0) + 1;
        const manifest = {
          generatedAt: new Date().toISOString(),
          folder: { name: folder.folderName, site: folder.origin + folder.sitePath, path: folder.drivePath, driveId: data.driveId },
          destRoot,
          summary: { ...counts, bytesDownloaded: downloadedBytes },
          files: plan.map(f => ({
            rel: f.rel, size: f.size, status: f.status, httpStatus: f.httpStatus || undefined,
            error: f.error || undefined, dest: f.status === 'downloaded' || f.status === 'cached' ? f.dest : undefined,
          })),
        };
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
        const blocked = plan.filter(f => f.status === 'blocked');
        const lines = [];
        if (blocked.length) {
          lines.push('CÁC FILE BỊ CHẶN TẢI (HTTP 403 — thư mục/file đang ở chế độ chỉ xem, không cho tải xuống)');
          lines.push(`Thư mục: ${folder.folderName}`);
          lines.push(`Thời điểm kiểm tra: ${new Date().toLocaleString('vi-VN')}`);
          lines.push('');
          for (const f of blocked.sort((a, b) => a.rel.localeCompare(b.rel, 'vi'))) {
            lines.push(`- ${f.rel} (${fmtBytes(f.size)})`);
          }
          lines.push('');
          lines.push('Tool không vượt qua giới hạn này. Muốn có bản offline, hãy đề nghị người sở hữu / quản trị viên');
          lines.push('(người chia sẻ thư mục, vd. R&D K12 Team Drive) bật quyền tải xuống hoặc gửi bản offline cho bạn.');
          lines.push('Khi quyền tải được bật, chạy lại tool này là các file trên sẽ được tải bình thường.');
        }
        fs.writeFileSync(blockedPath, lines.join('\r\n') + (lines.length ? '\r\n' : ''), 'utf8');
        return { counts, manifestPath, blockedPath, blocked };
      };

      // 4) Tải theo batch
      let fatalAuth = false, fatalThrottle = false, fatalTab = false;
      let done = 0;
      const runBatches = (batchList, isRetry) => {
        let batchNo = 0;
        for (const batch of batchList) {
          if (fatalAuth || fatalThrottle || fatalTab) break;
          const batchBytes = batch.reduce((s, f) => s + f.size, 0);
          if (batchNo > 0) sleep(700);
          console.log(`Đang tải${isRetry ? ' (thử lại)' : ''}: ${batch.length} file, ${fmtBytes(batchBytes)} ...`);
          const timeoutMs = Math.min(30 * 60 * 1000, 120000 + batch.length * 20000 + Math.ceil(batchBytes / (1024 * 1024)) * 8000);
          let jobOut;
          try {
            jobOut = runExecuteJob(tab, buildDownloadJob(
              folder.origin + folder.sitePath + '/_api/v2.0/drives/' + encodeURIComponent(data.driveId), batch, opts.delayMs), timeoutMs);
          } catch (e) {
            const msg = String(e.message || e).slice(0, 300);
            console.error('  ! Batch lỗi: ' + msg);
            if (/tab closed|lost its connection|page closed|No tab|not attached|Target closed/i.test(msg)) {
              fatalTab = true;
              for (const f of batch) { f.status = 'pending'; f.error = 'Tab OneDrive đã bị đóng / mất kết nối: ' + msg.slice(0, 160); }
              break;
            }
            for (const f of batch) { f.status = 'pending'; f.error = msg.slice(0, 200); }
            continue;
          }
          const outTmp = plainTmpDir(jobOut.tmpDir);
          for (const r of (jobOut.results || [])) {
            const f = byIdx.get(r.idx);
            if (!f) continue;
            if (r.ok) {
              try {
                assembleFile(outTmp, f, r.chunks || 0);
                f.status = 'downloaded'; f.httpStatus = r.status || 200; f.error = null;
                downloadedBytes += f.size;
                done++;
                console.log(`  [OK]      ${f.rel} (${fmtBytes(f.size)})`);
              } catch (e) {
                f.status = 'pending'; f.error = 'Ghép file lỗi: ' + String(e.message || e);
                console.log(`  [LỖI]     ${f.rel} — ${f.error}`);
              }
            } else if (r.status === 403) {
              f.status = 'blocked'; f.httpStatus = 403; f.error = 'HTTP 403 — bị chặn tải';
              done++;
              console.log(`  [CHẶN]    ${f.rel} — HTTP 403 (chủ sở hữu đang chặn tải)`);
            } else if (r.status === 401) {
              f.status = 'pending'; f.httpStatus = 401; f.error = r.error || 'HTTP 401';
              fatalAuth = true;
              console.log(`  [LỖI]     ${f.rel} — HTTP 401: phiên đăng nhập có thể đã hết hạn`);
              break;
            } else if (r.status === 429 || r.status === 503) {
              f.status = 'pending'; f.httpStatus = r.status; f.error = 'HTTP ' + r.status;
              fatalThrottle = true;
              console.log(`  [DỪNG]    ${f.rel} — HTTP ${r.status}: SharePoint đang giới hạn tần suất, dừng để tránh bị chặn thêm`);
              break;
            } else {
              f.status = 'pending'; f.httpStatus = r.status || 0;
              f.error = `HTTP ${r.status || '?'} ${String(r.error || '').slice(0, 160)}`.trim();
              console.log(`  [LỖI]     ${f.rel} — ${f.error}`);
            }
          }
          writeManifest();
          batchNo++;
        }
      };

      runBatches(makeBatches(pending), false);

      // 5) Thử lại các file còn pending (lỗi tạm thời, không phải 403)
      if (!fatalAuth && !fatalThrottle && !fatalTab) {
        for (let round = 1; round <= 2; round++) {
          pending = plan.filter(f => f.status === 'pending');
          if (!pending.length) break;
          sleep(round === 1 ? 1500 : 4500);
          console.log(`\nThử lại lần ${round}: ${pending.length} file ...`);
          runBatches(makeBatches(pending), true);
        }
      }

      // 6) File còn pending sau thử lại -> failed
      for (const f of plan) {
        if (f.status === 'pending') {
          f.status = 'failed';
          if (fatalAuth) f.error = (f.error || '') + ' — phiên đăng nhập có thể đã hết hạn, hãy đăng nhập lại trong Brave rồi chạy lại tool';
        }
      }

      const fin = writeManifest();
      const c = fin.counts;

      // 7) Tóm tắt
      console.log('');
      console.log('================ KẾT QUẢ ================');
      console.log(`Thư mục : ${folder.folderName}`);
      console.log(`Tổng    : ${c.total} file (${fmtBytes(totalBytes)})`);
      console.log(`  - Tải mới : ${c.downloaded} file (${fmtBytes(downloadedBytes)})`);
      console.log(`  - Đã có   : ${c.cached} file`);
      console.log(`  - Bị chặn : ${c.blocked} file (HTTP 403 — không được phép tải)`);
      console.log(`  - Lỗi     : ${c.failed} file`);
      console.log(`Lưu tại : ${destRoot}`);
      console.log(`Log     : ${fin.manifestPath}`);
      if (fin.blocked.length) {
        const groups = new Map();
        for (const f of fin.blocked) {
          const top = f.rel.includes('/') ? f.rel.split('/').slice(0, -1).join('/') : '(thư mục gốc)';
          if (!groups.has(top)) groups.set(top, []);
          groups.get(top).push(f);
        }
        console.log('');
        console.log('Các thư mục/file BỊ CHẶN TẢI (không thể tải bằng tài khoản hiện tại):');
        for (const [top, arr] of groups) {
          console.log(`  - ${top}: ${arr.length} file (${fmtBytes(arr.reduce((s, f) => s + f.size, 0))})`);
        }
        console.log(`Chi tiết danh sách: ${fin.blockedPath}`);
        console.log('Cách xử lý: đề nghị người sở hữu/quản trị thư mục (người chia sẻ) bật quyền tải xuống');
        console.log('hoặc gửi bản offline; sau đó chạy lại tool này để tải (tool tự bỏ qua file đã có).');
      }
      if (fatalAuth) {
        console.log('');
        console.log('LƯU Ý: Phiên đăng nhập có thể đã hết hạn. Mở lại OneDrive trong Brave, đăng nhập, rồi chạy lại tool.');
      }
      if (fatalThrottle) {
        console.log('');
        console.log('LƯU Ý: SharePoint đang giới hạn tần suất (429/503). Đợi vài phút rồi chạy lại tool (sẽ tải tiếp phần còn thiếu).');
      }
      if (fatalTab) {
        console.log('');
        console.log('LƯU Ý: Tab OneDrive đã bị đóng hoặc mất kết nối. Mở lại thư mục trong Brave (hoặc dùng --url) rồi chạy lại tool.');
      }
      if (c.failed > 0) {
        console.log('');
        console.log(`Còn ${c.failed} file lỗi — chạy lại tool để thử tải tiếp (chi tiết trong manifest).`);
        exitCode = 2;
      }
    }
  } finally {
    if (openedTab && !opts.keepOpen) closeTab(tab);
  }
} catch (e) {
  console.error('');
  console.error('LỖI: ' + (e && e.message ? e.message : String(e)));
  exitCode = 1;
} finally {
  if (JOB_DIR) { try { fs.rmSync(JOB_DIR, { recursive: true, force: true }); } catch { /* ignore */ } }
  cleanupTempParts(plainTmpDir(os.tmpdir()));
}

process.exit(exitCode);
