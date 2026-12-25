#!/usr/bin/env node
/**
 * ui-server.mjs — Giao diện web cục bộ (0 dependencies) cho mpass-dl (OneDrive Folder Downloader).
 * Khởi chạy: node ui-server.mjs  (hoặc double-click mpass-ui.cmd)
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_DIR = path.join(__dirname, 'ui');
const CLI_PATH = path.join(__dirname, 'mpass-dl.mjs');
const DEFAULT_OUT = path.join(__dirname, 'downloads');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// ---------------------------------------------------------------------------
// Browse CLI helpers
// ---------------------------------------------------------------------------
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

function isOneDriveUrl(url) {
  if (!url) return false;
  if (!/sharepoint\.com|onedrive\.live\.com|1drv\.ms/i.test(url)) return false;
  return /[?&]id=/.test(url) || /\/Documents(\/|$|\?)/i.test(decodeURIComponent(url)) || /1drv\.ms/i.test(url);
}

function getBrowseStatus() {
  const r = spawnSync(BROWSE, ['status'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
  if (r.error) {
    return { installed: false, connected: false, browser: null, version: null, raw: r.error.message };
  }
  const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
  const connected = /Extension:\s*connected/i.test(out);
  const browserM = out.match(/Browser:\s*(.+)/i);
  const versionM = out.match(/Version:\s*(.+)/i);
  const relayM = out.match(/Relay:\s*(.+)/i);
  return {
    installed: true,
    connected,
    browser: browserM ? browserM[1].trim() : null,
    version: versionM ? versionM[1].trim() : null,
    relay: relayM ? relayM[1].trim() : null,
    raw: out,
  };
}

function getBrowseTabs() {
  const r = spawnSync(BROWSE, ['tabs', 'list', '--json', '{}'], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) {
    return { tabs: [], error: (r.stderr || r.stdout || r.error?.message || 'Không gọi được browse').trim() };
  }
  try {
    const parsed = JSON.parse((r.stdout || '').trim());
    const tabs = (Array.isArray(parsed.tabs) ? parsed.tabs : []).map((t) => ({
      ...t,
      isOneDrive: isOneDriveUrl(t.url),
    }));
    tabs.sort((a, b) => Number(b.isOneDrive) - Number(a.isOneDrive) || Number(!!b.lent) - Number(!!a.lent));
    return { tabs, error: null };
  } catch (e) {
    return { tabs: [], error: 'Không đọc được danh sách tab: ' + e.message };
  }
}

// ---------------------------------------------------------------------------
// Native OS folder picker & Explorer opener
// ---------------------------------------------------------------------------
function pickFolderNative(initialDir) {
  if (process.platform !== 'win32') {
    return { cancelled: true, error: 'Chọn thư mục trực tiếp hiện hỗ trợ Windows; vui lòng nhập đường dẫn.' };
  }
  const safeInit = String(initialDir || DEFAULT_OUT).replace(/'/g, "''");
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Chọn thư mục lưu file OneDrive'
$dlg.ShowNewFolderButton = $true
if (Test-Path '${safeInit}') { $dlg.SelectedPath = '${safeInit}' }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
$owner.Dispose()
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
  const selected = (r.stdout || '').trim();
  if (selected) return { cancelled: false, path: selected };
  return { cancelled: true, path: null };
}

function openInExplorer(targetPath) {
  const resolved = path.resolve(targetPath || DEFAULT_OUT);
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true });
  }
  if (process.platform === 'win32') {
    const st = fs.statSync(resolved);
    if (st.isFile()) {
      spawn('explorer.exe', ['/select,', resolved], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('explorer.exe', [resolved], { detached: true, stdio: 'ignore' }).unref();
    }
  } else if (process.platform === 'darwin') {
    spawn('open', [resolved], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' }).unref();
  }
  return resolved;
}

function readHistory(outDir) {
  const logDir = path.join(path.resolve(outDir || DEFAULT_OUT), '_mpass-logs');
  if (!fs.existsSync(logDir)) return [];
  const items = [];
  for (const name of fs.readdirSync(logDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const full = path.join(logDir, name);
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      const blockedTxt = full.replace(/\.json$/i, '-blocked.txt');
      items.push({
        id: name,
        generatedAt: data.generatedAt || null,
        folderName: data.folder?.name || name.replace(/\.json$/, ''),
        destRoot: data.destRoot || null,
        summary: data.summary || {},
        manifestPath: full,
        blockedPath: fs.existsSync(blockedTxt) && fs.statSync(blockedTxt).size > 0 ? blockedTxt : null,
        files: Array.isArray(data.files) ? data.files : [],
      });
    } catch { /* ignore broken json */ }
  }
  items.sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')));
  return items.slice(0, 20);
}

// ---------------------------------------------------------------------------
// Active download task runner + SSE broadcasting
// ---------------------------------------------------------------------------
const sseClients = new Set();
let activeRun = null;

function broadcast(event, payload) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

function createInitialState(opts) {
  return {
    running: true,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    cancelled: false,
    dryRun: !!opts.dryRun,
    folderName: '',
    destRoot: '',
    totalFiles: 0,
    totalSizeText: '',
    cachedInitial: 0,
    needDownload: 0,
    counts: { downloaded: 0, cached: 0, blocked: 0, failed: 0 },
    files: [],
    previewFiles: [],
    blockedPath: null,
    manifestPath: null,
    logs: [],
  };
}

function parseLogLine(state, line, stream) {
  const clean = line.replace(/\r$/, '');
  state.logs.push({ ts: new Date().toISOString(), stream, text: clean });
  if (state.logs.length > 2000) state.logs.shift();

  let m;
  if ((m = clean.match(/^Thư mục\s*:\s*(.+)$/))) {
    state.folderName = m[1].trim();
  } else if ((m = clean.match(/^Lưu tại\s*:\s*(.+)$/))) {
    state.destRoot = m[1].trim();
  } else if ((m = clean.match(/^Tổng\s*:\s*(\d+)\s*file.*?sau khi lọc:\s*(\d+)\s*file\s*\(([^)]+)\)/))) {
    state.totalFiles = Number(m[2]);
    state.totalSizeText = m[3].trim();
  } else if ((m = clean.match(/^Tổng\s*:\s*(\d+)\s*file.*?\(([^)]+)\)/))) {
    state.totalFiles = Number(m[1]);
    state.totalSizeText = m[2].trim();
  } else if ((m = clean.match(/^Đã có sẵn:\s*(\d+)\s*file\.\s*Cần tải:\s*(\d+)\s*file/))) {
    state.cachedInitial = Number(m[1]);
    state.needDownload = Number(m[2]);
    state.counts.cached = state.cachedInitial;
  } else if ((m = clean.match(/^\s*\[OK\]\s+(.+?)\s+\(([^)]+)\)\s*$/))) {
    state.counts.downloaded++;
    state.files.push({ rel: m[1].trim(), sizeText: m[2].trim(), status: 'downloaded', note: 'Đã tải xong' });
  } else if ((m = clean.match(/^\s*\[CHẶN\]\s+(.+?)\s+—\s*(.+)$/))) {
    state.counts.blocked++;
    state.files.push({ rel: m[1].trim(), sizeText: '', status: 'blocked', note: m[2].trim() });
  } else if ((m = clean.match(/^\s*\[(LỖI|DỪNG)\]\s+(.+?)\s+—\s*(.+)$/))) {
    state.counts.failed++;
    state.files.push({ rel: m[2].trim(), sizeText: '', status: 'failed', note: m[3].trim() });
  } else if ((m = clean.match(/^Log\s*:\s*(.+)$/))) {
    state.manifestPath = m[1].trim();
  } else if ((m = clean.match(/^Chi tiết danh sách:\s*(.+)$/))) {
    state.blockedPath = m[1].trim();
  } else if (state.dryRun && (m = clean.match(/^\s*(\d+)\s{2}(.+)$/))) {
    state.previewFiles.push({ size: Number(m[1]), rel: m[2].trim() });
  }
}

function startRun(body) {
  if (activeRun && activeRun.state.running) {
    return { error: 'Đang có một tiến trình tải chạy. Hãy đợi xong hoặc bấm Dừng tải.' };
  }

  const args = [CLI_PATH];
  const outDir = body.out ? path.resolve(body.out) : DEFAULT_OUT;
  args.push('--out', outDir);

  if (body.mode === 'url') {
    if (!body.url || !String(body.url).trim()) {
      return { error: 'Vui lòng dán link thư mục OneDrive hợp lệ.' };
    }
    args.push('--url', String(body.url).trim());
    if (body.keepOpen) args.push('--keep-open');
  } else if (body.tab != null && String(body.tab).trim() !== '') {
    args.push('--tab', String(body.tab).trim());
  }

  if (body.match && String(body.match).trim()) {
    try { new RegExp(String(body.match).trim(), 'i'); } catch {
      return { error: 'Biểu thức lọc "Chỉ tải khớp" không hợp lệ.' };
    }
    args.push('--match', String(body.match).trim());
  }
  if (body.exclude && String(body.exclude).trim()) {
    try { new RegExp(String(body.exclude).trim(), 'i'); } catch {
      return { error: 'Biểu thức lọc "Bỏ qua" không hợp lệ.' };
    }
    args.push('--exclude', String(body.exclude).trim());
  }
  if (body.dryRun) args.push('--dry-run');
  if (body.force) args.push('--force');
  if (body.delayMs != null && Number.isFinite(Number(body.delayMs))) {
    args.push('--delay', String(Math.max(0, Math.min(10000, Number(body.delayMs)))));
  }

  const state = createInitialState(body);
  const child = spawn(process.execPath, args, {
    cwd: __dirname,
    windowsHide: true,
    env: { ...process.env, FORCE_COLOR: '0' },
  });

  activeRun = { child, state, outDir };
  broadcast('state', state);

  const wireStream = (streamObj, name) => {
    let buf = '';
    streamObj.setEncoding('utf8');
    streamObj.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const ln of lines) {
        parseLogLine(state, ln, name);
        broadcast('log', { stream: name, text: ln.replace(/\r$/, '') });
      }
      broadcast('progress', snapshotState(state));
    });
    streamObj.on('end', () => {
      if (buf.length) {
        parseLogLine(state, buf, name);
        broadcast('log', { stream: name, text: buf.replace(/\r$/, '') });
      }
    });
  };

  wireStream(child.stdout, 'stdout');
  wireStream(child.stderr, 'stderr');

  child.on('close', (code) => {
    state.running = false;
    state.exitCode = code;
    state.finishedAt = new Date().toISOString();
    // Sync final manifest counts if available (most accurate after retries)
    if (state.manifestPath && fs.existsSync(state.manifestPath)) {
      try {
        const mf = JSON.parse(fs.readFileSync(state.manifestPath, 'utf8'));
        if (mf.summary) {
          state.counts = {
            downloaded: mf.summary.downloaded || 0,
            cached: mf.summary.cached || 0,
            blocked: mf.summary.blocked || 0,
            failed: mf.summary.failed || 0,
          };
        }
        if (Array.isArray(mf.files)) {
          state.files = mf.files.map((f) => ({
            rel: f.rel,
            size: f.size,
            status: f.status,
            note: f.error || (f.status === 'cached' ? 'Đã có sẵn' : f.status === 'downloaded' ? 'Đã tải xong' : ''),
          }));
        }
      } catch { /* ignore */ }
    }
    broadcast('done', snapshotState(state));
  });

  return { ok: true, state: snapshotState(state) };
}

function stopRun() {
  if (!activeRun || !activeRun.state.running) return { ok: false, error: 'Không có tiến trình nào đang chạy.' };
  activeRun.state.cancelled = true;
  try { activeRun.child.kill('SIGTERM'); } catch { /* ignore */ }
  setTimeout(() => {
    if (activeRun && activeRun.state.running) {
      try { activeRun.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }, 1500);
  return { ok: true };
}

function snapshotState(s) {
  return {
    running: s.running,
    startedAt: s.startedAt,
    finishedAt: s.finishedAt,
    exitCode: s.exitCode,
    cancelled: s.cancelled,
    dryRun: s.dryRun,
    folderName: s.folderName,
    destRoot: s.destRoot,
    totalFiles: s.totalFiles,
    totalSizeText: s.totalSizeText,
    cachedInitial: s.cachedInitial,
    needDownload: s.needDownload,
    counts: s.counts,
    files: s.files,
    previewFiles: s.previewFiles,
    blockedPath: s.blockedPath,
    manifestPath: s.manifestPath,
  };
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2 * 1024 * 1024) { reject(new Error('Body quá lớn')); req.destroy(); }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSON không hợp lệ')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, 'http://127.0.0.1');
  const pathname = urlObj.pathname;

  try {
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, defaultOut: DEFAULT_OUT, running: !!activeRun?.state.running });
    }

    if (pathname === '/api/status') {
      const status = getBrowseStatus();
      const { tabs, error: tabsError } = getBrowseTabs();
      return sendJson(res, 200, {
        status,
        tabs,
        tabsError,
        defaultOut: DEFAULT_OUT,
        active: activeRun ? snapshotState(activeRun.state) : null,
      });
    }

    if (pathname === '/api/history') {
      const outDir = urlObj.searchParams.get('out') || DEFAULT_OUT;
      return sendJson(res, 200, { items: readHistory(outDir) });
    }

    if (pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('retry: 2000\n\n');
      sseClients.add(res);
      if (activeRun) {
        res.write(`event: state\ndata: ${JSON.stringify({ ...snapshotState(activeRun.state), logs: activeRun.state.logs.slice(-200) })}\n\n`);
      }
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (pathname === '/api/pick-folder' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const picked = pickFolderNative(body.initialDir || DEFAULT_OUT);
      return sendJson(res, 200, picked);
    }

    if (pathname === '/api/open-folder' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opened = openInExplorer(body.path || DEFAULT_OUT);
      return sendJson(res, 200, { ok: true, path: opened });
    }

    if (pathname === '/api/run' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = startRun(body);
      return sendJson(res, out.error ? 400 : 200, out);
    }

    if (pathname === '/api/stop' && req.method === 'POST') {
      const out = stopRun();
      return sendJson(res, out.ok ? 200 : 400, out);
    }

    // Static UI files
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.resolve(UI_DIR, rel);
    if (!filePath.startsWith(UI_DIR + path.sep) && filePath !== UI_DIR) {
      res.writeHead(403); return res.end('Forbidden');
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404); return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

const requestedPort = Number(process.env.PORT || 3847);
const noOpen = process.argv.includes('--no-open');

function openBrowser(url) {
  if (noOpen) return;
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    server.listen(0, '127.0.0.1');
  } else {
    console.error('Lỗi khởi động UI server:', err.message);
    process.exit(1);
  }
});

server.listen(requestedPort, '127.0.0.1', () => {
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  console.log(`OneDrive Folder Downloader UI đang chạy tại: ${url}`);
  console.log('Nhấn Ctrl+C để tắt ứng dụng.');
  openBrowser(url);
});
