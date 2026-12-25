(() => {
  'use strict';

  const state = {
    mode: 'tab',
    tabs: [],
    selectedTab: null,
    defaultOut: '',
    currentRun: null,
    fileFilter: 'all',
    fileQuery: '',
    activeView: 'files',
    logs: [],
  };

  const $ = (id) => document.getElementById(id);

  const elBrowsePill = $('browse-pill');
  const elAlert = $('alert-banner');
  const elTabsList = $('tabs-list');
  const elSourceTab = $('source-tab-box');
  const elSourceUrl = $('source-url-box');
  const elInputUrl = $('input-url');
  const elChkKeepOpen = $('chk-keep-open');
  const elInputOut = $('input-out');
  const elInputMatch = $('input-match');
  const elInputExclude = $('input-exclude');
  const elSelectDelay = $('select-delay');
  const elChkForce = $('chk-force');
  const elBtnDownload = $('btn-download');
  const elBtnPreview = $('btn-preview');
  const elBtnStop = $('btn-stop');
  const elBtnRefresh = $('btn-refresh');
  const elBtnOpenDest = $('btn-open-dest');
  const elBtnOpenBlocked = $('btn-open-blocked');
  const elRunTitle = $('run-title');
  const elRunMeta = $('run-meta');
  const elProgressLabel = $('progress-label');
  const elProgressPct = $('progress-pct');
  const elProgressBar = $('progress-bar');
  const elStatDownloaded = $('stat-downloaded');
  const elStatCached = $('stat-cached');
  const elStatBlocked = $('stat-blocked');
  const elStatFailed = $('stat-failed');
  const elFilesTbody = $('files-tbody');
  const elLogOutput = $('log-output');
  const elHistoryList = $('history-list');
  const elFileSearch = $('file-search');

  function fmtBytes(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  }

  function showAlert(msg) {
    if (!msg) {
      elAlert.classList.add('hidden');
      elAlert.textContent = '';
      return;
    }
    elAlert.textContent = msg;
    elAlert.classList.remove('hidden');
  }

  async function api(url, opts = {}) {
    const r = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...opts,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }

  function renderTabs() {
    elTabsList.innerHTML = '';
    if (!state.tabs.length) {
      elTabsList.innerHTML =
        '<p class="muted-empty">Chưa thấy tab nào được chia sẻ cho browse. Hãy mở thư mục OneDrive và bấm nút browse trên thanh công cụ, hoặc chuyển sang tab "Dán link thư mục".</p>';
      return;
    }
    for (const t of state.tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tab-item' + (String(state.selectedTab) === String(t.tab) ? ' selected' : '');
      const top = document.createElement('div');
      top.className = 'tab-item-top';
      const title = document.createElement('span');
      title.className = 'tab-title';
      title.textContent = t.title || `Tab #${t.tab}`;
      const tag = document.createElement('span');
      tag.className = 'tab-tag' + (t.isOneDrive ? '' : ' other');
      tag.textContent = t.isOneDrive ? 'OneDrive' : 'Tab khác';
      top.append(title, tag);

      const url = document.createElement('div');
      url.className = 'tab-url';
      url.textContent = t.url || '';

      btn.append(top, url);
      btn.addEventListener('click', () => {
        state.selectedTab = t.tab;
        renderTabs();
      });
      elTabsList.appendChild(btn);
    }
  }

  function renderRunState() {
    const run = state.currentRun;
    const isRunning = !!(run && run.running);

    elBtnDownload.disabled = isRunning;
    elBtnPreview.disabled = isRunning;
    elBtnStop.classList.toggle('hidden', !isRunning);

    if (!run) {
      elRunTitle.textContent = 'Sẵn sàng tải';
      elRunMeta.textContent = 'Chọn tab OneDrive hoặc dán link bên trái để bắt đầu.';
      elProgressLabel.textContent = 'Chưa có tiến trình';
      elProgressPct.textContent = '0%';
      elProgressBar.style.transform = 'scaleX(0)';
      elBtnOpenDest.classList.add('hidden');
      elBtnOpenBlocked.classList.add('hidden');
      return;
    }

    const counts = run.counts || { downloaded: 0, cached: 0, blocked: 0, failed: 0 };
    elStatDownloaded.textContent = String(counts.downloaded || 0);
    elStatCached.textContent = String(counts.cached || 0);
    elStatBlocked.textContent = String(counts.blocked || 0);
    elStatFailed.textContent = String(counts.failed || 0);

    elRunTitle.textContent = run.folderName
      ? `${run.dryRun ? 'Xem trước: ' : ''}${run.folderName}`
      : run.dryRun
        ? 'Đang quét danh sách file...'
        : 'Đang kết nối OneDrive...';

    const metaParts = [];
    if (run.totalFiles) metaParts.push(`${run.totalFiles} file${run.totalSizeText ? ` (${run.totalSizeText})` : ''}`);
    if (run.destRoot) metaParts.push(run.destRoot);
    elRunMeta.textContent = metaParts.join(' — ') || 'Đang lấy thông tin thư mục từ trình duyệt...';

    const processed = (counts.downloaded || 0) + (counts.cached || 0) + (counts.blocked || 0) + (counts.failed || 0);
    let ratio = 0;
    if (!isRunning && run.exitCode === 0) {
      ratio = 1;
    } else if (run.totalFiles > 0) {
      ratio = Math.min(1, processed / run.totalFiles);
    } else if (isRunning) {
      ratio = 0.08;
    }

    elProgressBar.style.transform = `scaleX(${ratio})`;
    elProgressPct.textContent = `${Math.round(ratio * 100)}%`;

    if (isRunning) {
      elProgressLabel.textContent = run.dryRun
        ? 'Đang quét cây thư mục...'
        : run.totalFiles > 0
          ? `Đã xử lý ${processed}/${run.totalFiles} file`
          : 'Đang liệt kê thư mục OneDrive...';
    } else if (run.cancelled) {
      elProgressLabel.textContent = 'Đã dừng theo yêu cầu';
    } else if (run.exitCode === 0) {
      elProgressLabel.textContent = run.dryRun ? 'Xem trước hoàn tất' : 'Hoàn tất tải thư mục';
    } else if (run.exitCode === 2) {
      elProgressLabel.textContent = 'Hoàn tất nhưng còn vài file lỗi — có thể bấm tải lại để tiếp tục';
    } else {
      elProgressLabel.textContent = 'Dừng do có lỗi (xem tab Nhật ký chi tiết)';
    }

    elBtnOpenDest.classList.toggle('hidden', !run.destRoot || run.dryRun);
    elBtnOpenBlocked.classList.toggle('hidden', !run.blockedPath);

    renderFilesTable();
  }

  const STATUS_LABEL = {
    downloaded: 'Đã tải',
    cached: 'Đã có sẵn',
    blocked: 'Bị chặn 403',
    failed: 'Lỗi',
    preview: 'Sẽ tải',
  };

  function renderFilesTable() {
    const run = state.currentRun;
    elFilesTbody.innerHTML = '';

    let rows = [];
    if (run) {
      if (run.dryRun && run.previewFiles?.length) {
        rows = run.previewFiles.map((f) => ({
          rel: f.rel,
          sizeText: fmtBytes(f.size),
          status: 'preview',
          note: '',
        }));
      } else if (run.files?.length) {
        rows = run.files.map((f) => ({
          rel: f.rel,
          sizeText: f.sizeText || fmtBytes(f.size),
          status: f.status,
          note: f.note || '',
        }));
      }
    }

    const q = state.fileQuery.trim().toLowerCase();
    const filtered = rows.filter((r) => {
      if (state.fileFilter !== 'all' && r.status !== state.fileFilter) return false;
      if (q && !r.rel.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 3;
      td.className = 'empty-cell';
      td.textContent = rows.length
        ? 'Không có file nào khớp bộ lọc hiện tại.'
        : 'Chưa có danh sách file. Hãy bấm Xem trước file hoặc Bắt đầu tải thư mục.';
      tr.appendChild(td);
      elFilesTbody.appendChild(tr);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const r of filtered) {
      const tr = document.createElement('tr');
      const tdPath = document.createElement('td');
      const divPath = document.createElement('div');
      divPath.className = 'file-path';
      divPath.textContent = r.rel;
      tdPath.appendChild(divPath);
      if (r.note && (r.status === 'blocked' || r.status === 'failed')) {
        const note = document.createElement('span');
        note.className = 'file-note';
        note.textContent = r.note;
        tdPath.appendChild(note);
      }

      const tdSize = document.createElement('td');
      tdSize.className = 'col-size mono';
      tdSize.textContent = r.sizeText || '—';

      const tdStatus = document.createElement('td');
      tdStatus.className = 'col-status';
      const badge = document.createElement('span');
      badge.className = `status-tag ${r.status}`;
      badge.textContent = STATUS_LABEL[r.status] || r.status;
      tdStatus.appendChild(badge);

      tr.append(tdPath, tdSize, tdStatus);
      frag.appendChild(tr);
    }
    elFilesTbody.appendChild(frag);
  }

  function appendLogLine(text) {
    state.logs.push(text);
    if (state.logs.length > 2000) state.logs.shift();
    elLogOutput.textContent = state.logs.join('\n');
    elLogOutput.scrollTop = elLogOutput.scrollHeight;
  }

  async function refreshStatus() {
    showAlert('');
    try {
      const data = await api('/api/status');
      if (!elInputOut.value) {
        state.defaultOut = data.defaultOut || '';
        elInputOut.value = state.defaultOut;
      }

      const st = data.status || {};
      if (st.connected) {
        const shortBrowser = (st.browser || 'trình duyệt').replace(/\s+on this computer.*$/i, '');
        elBrowsePill.className = 'conn-badge ok';
        elBrowsePill.textContent = `browse đã kết nối (${shortBrowser})`;
      } else if (st.installed) {
        elBrowsePill.className = 'conn-badge err';
        elBrowsePill.textContent = 'browse chưa kết nối extension';
      } else {
        elBrowsePill.className = 'conn-badge err';
        elBrowsePill.textContent = 'Chưa tìm thấy CLI browse';
      }

      state.tabs = data.tabs || [];
      if (!state.selectedTab || !state.tabs.some((t) => String(t.tab) === String(state.selectedTab))) {
        const best = state.tabs.find((t) => t.isOneDrive) || state.tabs[0];
        state.selectedTab = best ? best.tab : null;
      }
      renderTabs();

      if (data.active && !state.currentRun) {
        state.currentRun = data.active;
        renderRunState();
      }
    } catch (err) {
      elBrowsePill.className = 'conn-badge err';
      elBrowsePill.textContent = 'Mất kết nối server cục bộ';
      showAlert(err.message);
    }
  }

  async function refreshHistory() {
    try {
      const out = encodeURIComponent(elInputOut.value || state.defaultOut || '');
      const data = await api(`/api/history?out=${out}`);
      const items = data.items || [];
      elHistoryList.innerHTML = '';
      if (!items.length) {
        elHistoryList.innerHTML = '<p class="muted-empty">Chưa có lịch sử tải nào trong thư mục đích.</p>';
        return;
      }
      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'history-item';

        const info = document.createElement('div');
        const name = document.createElement('div');
        name.className = 'history-name';
        name.textContent = item.folderName;
        const meta = document.createElement('div');
        meta.className = 'history-meta';
        const s = item.summary || {};
        const when = item.generatedAt ? new Date(item.generatedAt).toLocaleString('vi-VN') : '';
        meta.textContent = `${when} — Tải mới: ${s.downloaded || 0}, Đã có: ${s.cached || 0}, Bị chặn: ${s.blocked || 0}, Lỗi: ${s.failed || 0}`;
        info.append(name, meta);

        const actions = document.createElement('div');
        actions.className = 'history-actions';

        const btnView = document.createElement('button');
        btnView.type = 'button';
        btnView.className = 'btn btn-secondary btn-sm';
        btnView.textContent = 'Xem danh sách';
        btnView.addEventListener('click', () => {
          state.currentRun = {
            running: false,
            exitCode: (s.failed || 0) > 0 ? 2 : 0,
            dryRun: false,
            folderName: item.folderName,
            destRoot: item.destRoot,
            totalFiles: s.total || item.files.length,
            totalSizeText: '',
            counts: {
              downloaded: s.downloaded || 0,
              cached: s.cached || 0,
              blocked: s.blocked || 0,
              failed: s.failed || 0,
            },
            files: item.files.map((f) => ({
              rel: f.rel,
              size: f.size,
              status: f.status,
              note: f.error || '',
            })),
            blockedPath: item.blockedPath,
            manifestPath: item.manifestPath,
          };
          switchView('files');
          renderRunState();
        });
        actions.appendChild(btnView);

        if (item.destRoot) {
          const btnOpen = document.createElement('button');
          btnOpen.type = 'button';
          btnOpen.className = 'btn btn-secondary btn-sm';
          btnOpen.textContent = 'Mở thư mục';
          btnOpen.addEventListener('click', () => openPath(item.destRoot));
          actions.appendChild(btnOpen);
        }

        if (item.blockedPath) {
          const btnBlocked = document.createElement('button');
          btnBlocked.type = 'button';
          btnBlocked.className = 'btn btn-secondary btn-sm';
          btnBlocked.textContent = 'File bị chặn';
          btnBlocked.addEventListener('click', () => openPath(item.blockedPath));
          actions.appendChild(btnBlocked);
        }

        card.append(info, actions);
        elHistoryList.appendChild(card);
      }
    } catch { /* ignore */ }
  }

  async function openPath(target) {
    try {
      await api('/api/open-folder', { method: 'POST', body: JSON.stringify({ path: target }) });
    } catch (err) {
      showAlert(err.message);
    }
  }

  async function triggerRun(dryRun) {
    showAlert('');
    const payload = {
      mode: state.mode,
      tab: state.selectedTab,
      url: elInputUrl.value.trim(),
      keepOpen: elChkKeepOpen.checked,
      out: elInputOut.value.trim() || state.defaultOut,
      match: elInputMatch.value.trim(),
      exclude: elInputExclude.value.trim(),
      delayMs: Number(elSelectDelay.value),
      force: elChkForce.checked,
      dryRun,
    };

    if (state.mode === 'url' && !payload.url) {
      showAlert('Vui lòng dán link thư mục OneDrive vào ô nhập trước khi chạy.');
      elInputUrl.focus();
      return;
    }

    state.logs = [];
    elLogOutput.textContent = '';
    try {
      const res = await api('/api/run', { method: 'POST', body: JSON.stringify(payload) });
      state.currentRun = res.state;
      switchView('files');
      renderRunState();
    } catch (err) {
      showAlert(err.message);
    }
  }

  function switchView(name) {
    state.activeView = name;
    document.querySelectorAll('.view-tab').forEach((b) => {
      const on = b.dataset.view === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    $('view-files').classList.toggle('hidden', name !== 'files');
    $('view-logs').classList.toggle('hidden', name !== 'logs');
    $('view-history').classList.toggle('hidden', name !== 'history');
    if (name === 'history') refreshHistory();
  }

  function connectSSE() {
    const es = new EventSource('/api/events');
    es.addEventListener('state', (e) => {
      const data = JSON.parse(e.data);
      if (Array.isArray(data.logs)) {
        state.logs = data.logs.map((l) => l.text);
        elLogOutput.textContent = state.logs.join('\n');
      }
      state.currentRun = data;
      renderRunState();
    });
    es.addEventListener('log', (e) => {
      const d = JSON.parse(e.data);
      appendLogLine(d.text);
    });
    es.addEventListener('progress', (e) => {
      state.currentRun = JSON.parse(e.data);
      renderRunState();
    });
    es.addEventListener('done', (e) => {
      state.currentRun = JSON.parse(e.data);
      renderRunState();
      refreshHistory();
    });
  }

  // Event wiring
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mode = btn.dataset.mode;
      document.querySelectorAll('.seg-btn').forEach((b) => {
        const on = b.dataset.mode === state.mode;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      elSourceTab.classList.toggle('hidden', state.mode !== 'tab');
      elSourceUrl.classList.toggle('hidden', state.mode !== 'url');
    });
  });

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      elInputMatch.value = chip.dataset.match || '';
    });
  });

  document.querySelectorAll('.view-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
  });

  document.querySelectorAll('.pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      state.fileFilter = pill.dataset.filter;
      document.querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === pill));
      renderFilesTable();
    });
  });

  elFileSearch.addEventListener('input', () => {
    state.fileQuery = elFileSearch.value;
    renderFilesTable();
  });

  elBtnRefresh.addEventListener('click', () => {
    refreshStatus();
    refreshHistory();
  });

  $('btn-paste-url').addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) elInputUrl.value = txt.trim();
    } catch {
      elInputUrl.focus();
    }
  });

  $('btn-pick-folder').addEventListener('click', async () => {
    try {
      const res = await api('/api/pick-folder', {
        method: 'POST',
        body: JSON.stringify({ initialDir: elInputOut.value || state.defaultOut }),
      });
      if (!res.cancelled && res.path) {
        elInputOut.value = res.path;
        refreshHistory();
      }
    } catch (err) {
      showAlert(err.message);
    }
  });

  $('btn-open-out').addEventListener('click', () => openPath(elInputOut.value || state.defaultOut));
  elBtnOpenDest.addEventListener('click', () => openPath(state.currentRun?.destRoot));
  elBtnOpenBlocked.addEventListener('click', () => openPath(state.currentRun?.blockedPath));

  elBtnDownload.addEventListener('click', () => triggerRun(false));
  elBtnPreview.addEventListener('click', () => triggerRun(true));
  elBtnStop.addEventListener('click', async () => {
    try { await api('/api/stop', { method: 'POST' }); } catch (err) { showAlert(err.message); }
  });

  $('btn-copy-log').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.logs.join('\n'));
      $('btn-copy-log').textContent = 'Đã sao chép';
      setTimeout(() => { $('btn-copy-log').textContent = 'Sao chép nhật ký'; }, 1500);
    } catch { /* ignore */ }
  });

  connectSSE();
  refreshStatus().then(refreshHistory);
})();
