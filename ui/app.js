(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const app = $('#app');
  const setup = $('#setup');
  const monitor = $('#monitor');
  const mainList = $('#rows');
  const menu = $('#more-options');
  const menuButton = $('#more');
  const glassRange = $('#glass-range');
  const reduceTransparency = window.matchMedia('(prefers-reduced-transparency: reduce)');
  try {
    const saved = localStorage.getItem('background-transparency');
    if (saved?.trim() && Number.isFinite(Number(saved))) glassRange.value = saved;
  } catch {}

  function updateGlass() {
    const reduced = reduceTransparency.matches;
    const percent = glassRange.valueAsNumber;
    document.documentElement.style.setProperty('--surface-transparency', String(percent / 100));
    document.documentElement.classList.toggle('high-transparency', percent > 30 && !reduced);
    glassRange.disabled = reduced;
    glassRange.setAttribute('aria-valuetext', reduced ? '系统已减少透明度' : percent + '%');
    $('#glass-value').value = reduced ? '系统已减少透明度' : percent + '%';
  }
  updateGlass();
  reduceTransparency.addEventListener('change', updateGlass);
  glassRange.addEventListener('input', updateGlass);
  glassRange.addEventListener('change', () => {
    try { localStorage.setItem('background-transparency', glassRange.value); } catch {}
  });
  const compactButton = $('#compact');
  const orb = $('#orb');
  const orbTooltip = $('#orb-tooltip');
  const sortButtons = [...document.querySelectorAll('[data-sort]')];
  const invoke = window.__TAURI__?.core?.invoke;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unit = 1000;
  const isNumber = n => typeof n === 'number' && Number.isFinite(n);
  const isSize = n => isNumber(n) && n >= 0;
  const table = new Map();
  let metricDescription = '进程内存占用';
  let snapshot = { connected: false, rows: [], tabCount: 0, updatedAt: 0 };
  let sort = 'bytes';
  try { if (localStorage.getItem('memory-sort') === 'delta') sort = 'delta'; } catch {}
  let compact = true;
  let setupRequested = false;
  let settingsOpen = false;
  let settingsRequest = 0;
  let changePending = false;
  let loading = true;
  let reading = false;
  let readError = false;
  let renderedSnapshot = null;
  let renderedSort = null;
  let activeAlerts = new Set();
  let noticeTimer = 0;
  let entryId = 0;

  function formatSize(bytes) {
    const magnitude = Math.abs(bytes);
    const index = Math.max(0, Math.min(sizes.length - 1, Math.floor(Math.log(magnitude || 1) / Math.log(unit))));
    const value = magnitude / unit ** index;
    const decimals = index >= 3 && value < 10 ? 2 : index >= 1 && value < 10 ? 1 : 0;
    return [Number(value.toFixed(decimals)).toLocaleString('zh-CN'), sizes[index]];
  }

  function formatDelta(bytes) {
    if (!isNumber(bytes)) return '—';
    const [amount, suffix] = formatSize(bytes);
    return (bytes < 0 ? '−' : bytes > 0 ? '+' : '') + amount + ' ' + suffix;
  }

  function notice(message, type = 'info') {
    if (compact && type === 'alert') return;
    const el = $('#message');
    el.dataset.type = type;
    el.textContent = message;
    el.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { el.hidden = true; }, 6500);
  }

  function notifyNewAlerts() {
    if (!snapshot.connected) { activeAlerts.clear(); return; }
    const rows = snapshot.rows.filter(row => row.alert && (row.kind === 'page' || row.kind === 'shared'));
    const rowKey = row => row.kind + ':' + row.id;
    const fresh = rows.filter(row => !activeAlerts.has(rowKey(row)));
    activeAlerts = new Set(rows.map(rowKey));
    if (!fresh.length) return;
    const shortName = row => {
      const characters = [...(row.title || '未命名')];
      return characters.length > 22 ? characters.slice(0, 21).join('') + '…' : characters.join('');
    };
    if (fresh.length === 1) {
      const row = fresh[0];
      notice('内存持续增长 · ' + shortName(row) + (isNumber(row.delta) ? '（15 分钟 ' + formatDelta(row.delta) + '）' : ''), 'alert');
      return;
    }
    const names = fresh.slice(0, 2).map(shortName).join('、');
    notice(fresh.length + ' 项内存持续增长 · ' + names + (fresh.length > 2 ? ' 等' : ''), 'alert');
  }

  async function runCommand(command, params) {
    if (!invoke) { notice('请从 TabMemory 桌面应用中打开此窗口。'); return false; }
    try {
      await invoke(command, params);
      return true;
    } catch (error) {
      const reason = String(error?.message || error || '').slice(0, 140);
      notice('操作未完成' + (reason ? ' · ' + reason : '，请再试一次。'));
      return false;
    }
  }

  function drawTrend(element, history) {
    const values = Array.isArray(history) ? history : [];
    const valid = values.filter(isSize);
    const scale = valid.length ? Math.max(...valid) : 0;
    const min = valid.length ? Math.min(...valid) : 0;
    const span = Math.max(scale - min, scale * 0.035, 1);
    const midpoint = (scale + min) / 2;
    let path = '';
    let hasLine = false;
    let previous = false;
    let lastX = 0;
    let lastY = 0;
    values.forEach((v, i) => {
      if (!isSize(v)) { previous = false; return; }
      const x = (1.55 + i * 62.9 / Math.max(1, values.length - 1)).toFixed(1);
      const y = (7.5 - (v - midpoint) * 12 / span).toFixed(1);
      lastX = x;
      lastY = y;
      path += (previous ? ' L' : ' M') + x + ' ' + y;
      hasLine ||= previous;
      previous = true;
    });
    element.style.display = hasLine ? '' : 'none';
    element.firstElementChild.setAttribute('d', path);
    if (hasLine) {
      const endpoint = element.lastElementChild;
      endpoint.setAttribute('cx', lastX);
      endpoint.setAttribute('cy', lastY);
      element.setAttribute('aria-label', '近期内存走势，最低 ' + formatSize(min).join(' ') + '，最高 ' + formatSize(scale).join(' '));
    }
  }

  function orderedRows(rows, field) {
    return rows.slice().sort((a, b) => {
      const aHas = field === 'bytes' ? isSize(a[field]) : isNumber(a[field]);
      const bHas = field === 'bytes' ? isSize(b[field]) : isNumber(b[field]);
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && a[field] !== b[field]) return b[field] - a[field];
      const aBytes = isSize(a.bytes) ? a.bytes : -1;
      const bBytes = isSize(b.bytes) ? b.bytes : -1;
      if (aBytes !== bBytes) return bBytes - aBytes;
      return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN');
    });
  }

  function isMeasuredTab(row) {
    return (row.kind === 'page' || row.kind === 'shared') && isSize(row.bytes);
  }

  function describeRow(row, members) {
    switch (row.kind) {
      case 'page':
        if (!isSize(row.bytes)) return members.length ? '仅关联共享进程' : '暂无独立进程读数';
        return members.length ? '独占部分' : '独占';
      case 'shared': return '共享';
      case 'discarded': return '标签页已休眠';
      case 'unknown': return '尚无法关联到进程';
      default: return '浏览器进程';
    }
  }

  const detailRows = new WeakMap();

  function isDiagnosticPage(row) {
    return row.kind === 'page' || row.kind === 'unknown';
  }

  function detailPeriod(row) {
    if (!isSize(row.observedSeconds)) return isNumber(row.delta) ? '近 15 分钟' : '最近采样';
    const seconds = Math.min(900, Math.floor(row.observedSeconds));
    if (seconds === 0) return '本次采样';
    if (seconds < 60) return '近 ' + seconds + ' 秒';
    const minutes = Math.floor(seconds / 60);
    return seconds % 60 === 0 ? '近 ' + minutes + ' 分钟' : '近 ' + minutes + ' 分 ' + seconds % 60 + ' 秒';
  }

  function paintTrendDetail(panel, row) {
    const values = Array.isArray(row.history) ? row.history : [];
    const valid = values.filter(isSize);
    const low = valid.length ? Math.min(...valid) : 0;
    const high = valid.length ? Math.max(...valid) : 0;
    const period = detailPeriod(row);
    panel.querySelector('.detail-heading').textContent = row.title || '无标题';
    panel.querySelector('.detail-period').textContent = period + ' · 内存趋势';
    panel.querySelector('.detail-extrema').hidden = !valid.length;
    const lowText = formatSize(low).join(' ');
    const highText = formatSize(high).join(' ');
    panel.querySelector('.detail-low').textContent = lowText;
    panel.querySelector('.detail-high').textContent = highText;
    const chart = panel.querySelector('.detail-chart');
    chart.toggleAttribute('hidden', !valid.length);
    const hint = panel.querySelector('.detail-hint');
    let note = '';
    if (!valid.length) note = isSize(row.bytes) ? '正在等待第一个历史采样点。' : '暂无此页的独占进程内存趋势。';
    else if (valid.length === 1) note = '目前只有一个采样点。下一次采样后可查看变化。';
    else if (valid.length < values.length) note = '断开处缺少采样数据。';
    hint.textContent = note;
    hint.hidden = !note;
    if (!valid.length) return;

    const span = Math.max(high - low, high * 0.035, 1);
    const middle = (low + high) / 2;
    const line = [], dots = [];
    let previous = false;
    values.forEach((v, i) => {
      if (!isSize(v)) { previous = false; return; }
      const x = values.length === 1 ? 276 : 4 + i * 272 / (values.length - 1);
      const y = 36 - (v - middle) * 62 / span;
      const pair = x.toFixed(2) + ' ' + y.toFixed(2);
      line.push((previous ? 'L' : 'M') + pair);
      dots.push('M' + pair + 'h0.01');
      previous = true;
    });
    chart.querySelector('.detail-trace').setAttribute('d', line.join(' '));
    chart.querySelector('.detail-points').setAttribute('d', dots.join(' '));
    chart.setAttribute('aria-label', period + '内展示 ' + valid.length + ' 个内存读数，最低 ' + lowText + '，峰值 ' + highText);
  }

  function createEntry() {
    const el = $('#entry-template').content.firstElementChild.cloneNode(true);
    const toggle = el.querySelector('.members-toggle');
    const members = el.querySelector('.members');
    members.id = 'memory-members-' + ++entryId;
    const detailToggle = el.querySelector('.detail-toggle');
    const detail = el.querySelector('.trend-detail');
    const diagnostic = detail.querySelector('.diagnostics');
    diagnostic.querySelector('.diagnostic-sample').addEventListener('click', () => {
      const row = detailRows.get(el);
      if (row && isDiagnosticPage(row)) {
        tabDiagnostics.sample(diagnostic, row, invoke, bytes => formatSize(bytes).join(' '));
      }
    });
    diagnostic.querySelector('.diagnostic-setup').addEventListener('click', openSetup);
    detail.id = 'memory-trend-' + entryId;
    const heading = detail.querySelector('.detail-heading');
    heading.id = detail.id + '-title';
    detail.setAttribute('aria-labelledby', heading.id);
    detailToggle.setAttribute('aria-controls', detail.id);
    function closeDetail() {
      detail.hidden = true;
      detailToggle.setAttribute('aria-expanded', 'false');
      detailToggle.focus({ preventScroll: true });
      detailToggle.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    detail.querySelectorAll('.detail-close').forEach(button => {
      button.setAttribute('aria-controls', detail.id);
      button.addEventListener('click', closeDetail);
    });
    detailToggle.addEventListener('click', () => {
      const row = detailRows.get(el);
      if (!row || (!isSize(row.bytes) && !isDiagnosticPage(row))) return;
      if (!detail.hidden) { closeDetail(); return; }
      detail.hidden = !detail.hidden;
      detailToggle.setAttribute('aria-expanded', String(!detail.hidden));
      if (!detail.hidden) paintTrendDetail(detail, row);
    });
    toggle.setAttribute('aria-controls', members.id);
    toggle.addEventListener('click', () => {
      const opening = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(opening));
      members.hidden = !opening;
    });
    return el;
  }

  function paintEntry(el, row) {
    const members = Array.isArray(row.members) ? row.members.filter(v => typeof v === 'string' && v) : [];
    const badge = describeRow(row, members);
    const title = row.title || (row.kind === 'shared' ? '共享进程' : '无标题');
    const previous = detailRows.get(el);
    detailRows.set(el, row);
    const detailToggle = el.querySelector('.detail-toggle');
    const plainTitle = el.querySelector('.plain-title');
    const detail = el.querySelector('.trend-detail');
    const diagnostic = detail.querySelector('.diagnostics');
    if (previous && previous.documentId !== row.documentId) tabDiagnostics.reset(diagnostic);
    const diagnosticPage = isDiagnosticPage(row);
    diagnostic.hidden = !diagnosticPage;
    const hasReading = isSize(row.bytes);
    const hasDetail = hasReading || diagnosticPage;
    detailToggle.hidden = !hasDetail;
    plainTitle.hidden = hasDetail;
    detailToggle.querySelector('.detail-name').textContent = title;
    detailToggle.title = title;
    detailToggle.setAttribute('aria-label', title + (diagnosticPage ? '，内存趋势与资源详情' : '，内存趋势'));
    plainTitle.textContent = title;
    plainTitle.title = title;
    if (!hasDetail) {
      detail.hidden = true;
      detailToggle.setAttribute('aria-expanded', 'false');
    } else if (!detail.hidden) {
      paintTrendDetail(detail, row);
    }
    el.dataset.alert = String(!!row.alert);
    const knownKind = ['page', 'shared', 'discarded', 'unknown', 'other'].includes(row.kind) ? row.kind : 'unknown';
    el.dataset.kind = knownKind;
    const icon = el.querySelector('.kind-icon');
    const initial = knownKind === 'page' && title.match(/[\p{L}\p{N}]/u)?.[0];
    const monogram = icon.querySelector('.monogram');
    monogram.hidden = !initial;
    monogram.textContent = initial ? initial.toLocaleUpperCase() : '';
    icon.querySelector('svg').toggleAttribute('hidden', !!initial);
    icon.querySelector('use').setAttribute('href', '#' + knownKind);
    if (initial) icon.dataset.tone = String(initial.codePointAt(0) % 4);
    else delete icon.dataset.tone;
    el.dataset.dim = String(!isSize(row.bytes));
    const description = el.querySelector('.description');
    description.textContent = row.alert ? '持续增长 · ' + badge : badge;
    description.title = badge;
    const [amount, suffix] = isSize(row.bytes) ? formatSize(row.bytes) : ['—', ''];
    el.querySelector('.amount').textContent = amount;
    el.querySelector('.unit').textContent = suffix;
    const bytesCell = el.querySelector('.entry-bytes');
    bytesCell.title = (row.kind === 'page' ? '可独立关联到此页的' : '') + metricDescription;
    const change = el.querySelector('.change');
    const comparable = isNumber(row.delta);
    change.dataset.pending = String(!comparable);
    if (comparable) {
      showDelta(change, formatDelta(row.delta));
      change.title = '最近 15 分钟的内存变化';
    } else {
      const minutes = Math.floor((row.observedSeconds || 0) / 60);
      const pending = minutes > 0 ? '已观察 ' + minutes + ' 分钟' : '采样中';
      change.textContent = pending;
      delete change.dataset.display;
      change.title = '连续采样约 15 分钟后显示增量';
    }
    bytesCell.hidden = !isSize(row.bytes);
    el.querySelector('.entry-change').hidden = !isSize(row.bytes);
    drawTrend(el.querySelector('.trend'), hasReading ? row.history : []);
    const toggle = el.querySelector('.members-toggle');
    const memberList = el.querySelector('.members');
    toggle.hidden = !members.length;
    toggle.querySelector('span').textContent = row.kind === 'shared' ? members.length + ' 个关联页' : '关联页';
    if (!members.length) toggle.setAttribute('aria-expanded', 'false');
    memberList.hidden = !members.length || toggle.getAttribute('aria-expanded') !== 'true';
    const memberKey = JSON.stringify(members);
    if (memberList.dataset.key !== memberKey) {
      const items = members.map(name => { const li = document.createElement('li'); li.textContent = name; return li; });
      memberList.replaceChildren(...items);
      memberList.dataset.key = memberKey;
    }
  }

  function renderRows() {
    if (renderedSnapshot === snapshot && renderedSort === sort) return;
    renderedSnapshot = snapshot;
    renderedSort = sort;
    monitor.dataset.sort = sort;
    const all = snapshot.rows;
    const validKeys = new Set(all.map(row => row.kind + ':' + row.id));
    for (const [k, el] of table) {
      if (!validKeys.has(k)) {
        tabDiagnostics.reset(el.querySelector('.diagnostics'));
        el.remove();
        table.delete(k);
      }
    }
    const measured = all.filter(isMeasuredTab);
    const exclusiveBytes = measured.reduce((sum, r) => sum + (r.kind === 'page' ? r.bytes : 0), 0);
    const sharedBytes = measured.reduce((sum, r) => sum + (r.kind === 'shared' ? r.bytes : 0), 0);
    const total = exclusiveBytes + sharedBytes;
    const [amount, suffix] = formatSize(total);
    $('#total-amount').textContent = amount;
    $('#total-unit').textContent = suffix;
    $('#exclusive-value').textContent = formatSize(exclusiveBytes).join(' ');
    $('#shared-value').textContent = formatSize(sharedBytes).join(' ');
    $('#exclusive-bar').setAttribute('width', total ? String(100 * exclusiveBytes / total) : '0');
    $('.mix-track').toggleAttribute('hidden', total === 0);
    const groups = [
      [mainList, measured],
      [$('#discarded-rows'), all.filter(r => r.kind === 'discarded')],
      [$('#unmeasured-rows'), all.filter(r => !isMeasuredTab(r) && r.kind !== 'other' && r.kind !== 'discarded')],
      [$('#other-rows'), all.filter(r => r.kind === 'other')],
    ];
    for (const [list, group] of groups) {
      if (list !== mainList) {
        const fold = list.parentElement;
        fold.hidden = !group.length;
        fold.querySelector('.fold-count').textContent = String(group.length);
      }
      orderedRows(group, sort).forEach((row, index) => {
        const key = row.kind + ':' + row.id;
        const el = table.get(key) || createEntry();
        table.set(key, el);
        paintEntry(el, row);
        const share = el.querySelector('.entry-share');
        share.hidden = list !== mainList || total === 0;
        if (!share.hidden) {
          const percent = row.bytes * 100 / total;
          const label = percent > 0 && percent < 0.1 ? '<0.1' : percent.toLocaleString('zh-CN', { maximumFractionDigits: percent < 10 ? 1 : 0 });
          share.textContent = label + '%';
        }

        const atIndex = list.children[index];
        if (atIndex !== el) list.insertBefore(el, atIndex || null);
      });
    }
    $('#empty').hidden = measured.length > 0;
    $('#empty p').textContent = snapshot.tabCount
      ? '当前标签页还没有可归属的内存读数。'
      : '在 Chrome 打开一个标签页，新的采样会自动显示。';
    sortButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.sort === sort)));
  }

  function showDelta(element, formatted) {
    if (element.dataset.display === formatted) return;
    element.dataset.display = formatted;
    const [number, suffix] = formatted.split(' ');
    element.textContent = number;
    if (suffix) {
      const sizeUnit = document.createElement('small');
      sizeUnit.textContent = suffix;
      element.append(' ', sizeUnit);
    }
  }

  function render() {
    const time = snapshot.updatedAt > 0 ? new Date(snapshot.updatedAt) : null;
    const stale = time && Date.now() - snapshot.updatedAt > 45000;
    const status = readError ? '读取中断' : loading ? '正在读取 Chrome 状态' : !snapshot.connected ? '等待 Chrome 扩展' : stale ? '等待新的采样' : 'Chrome 已连接';
    $('#status').dataset.state = readError || stale ? 'stale' : snapshot.connected ? 'live' : 'waiting';
    const showSetup = setupRequested || (!loading && !snapshot.connected && !snapshot.rows.length);
    app.classList.toggle('compact', compact);
    $('#workspace').hidden = compact;
    $('#growth-panel').hidden = !settingsOpen;
    setup.hidden = settingsOpen || !showSetup;
    monitor.hidden = settingsOpen || showSetup || loading;
    $('#finish-setup').hidden = !snapshot.connected && !snapshot.rows.length;
    compactButton.setAttribute('aria-expanded', String(!compact));
    orb.setAttribute('aria-expanded', String(!compact));
    const measured = snapshot.rows.filter(isMeasuredTab);
    const overviewVisible = !compact && !monitor.hidden && measured.length > 0;
    $('#overview').hidden = !overviewVisible;
    app.dataset.overview = String(overviewVisible);
    $('.heading h1').textContent = 'TabMemory';
    $('#status-label').textContent = snapshot.connected ? status + ' · ' + snapshot.tabCount + ' 个标签页' : status;
    const total = measured.reduce((sum, row) => sum + row.bytes, 0);
    const [amount, suffix] = measured.length ? formatSize(total) : ['—', ''];
    const alerts = measured.filter(row => row.alert).length;
    const state = readError || stale ? 'stale' : !snapshot.connected ? 'waiting' : alerts ? 'alert' : 'live';
    orb.dataset.state = state;
    $('#orb-value').textContent = amount;
    $('#orb-unit').textContent = suffix;
    const orbStatus = state === 'alert' ? '↑ ' + alerts + ' 项增长'
      : state === 'stale' ? '待更新'
      : state === 'waiting' ? (loading ? '连接中' : '待连接')
      : measured.length ? '总占用' : '采样中';
    $('#orb-status').textContent = orbStatus;
    const reading = measured.length ? '已测标签页占用 ' + amount + ' ' + suffix + '。' : '';
    const alertDescription = state === 'alert' ? alerts + ' 项内存持续增长。' : '';
    const orbDescription = reading + status + '。' + alertDescription;
    orb.setAttribute('aria-label', orbDescription);
    const validTime = time && Number.isFinite(time.getTime());
    $('#sample-time').textContent = validTime ? '上次采样 ' + time.toLocaleTimeString('zh-CN', { hour12: false }) : '等待采样';
    if (!compact && !monitor.hidden) renderRows();
  }

  let positionOrbWithPointer = false;
  async function loadSetupInfo() {
    if (!invoke) return;
    try {
      const info = await invoke('setup_info');
      positionOrbWithPointer = info.platform === 'macos';
      const path = $('.folder-path');
      path.textContent = info.extensionFolder;
      path.hidden = false;
      const descriptions = {
        macos: ['进程物理内存占用（physical footprint）', '按 ⇧⌘G，粘贴下面的路径并选取该文件夹。'],
        windows: ['进程专用提交内存（Private Bytes）', '在文件选择框地址栏粘贴下面的路径，并选择该文件夹。'],
        linux: ['进程驻留内存（RSS，跨进程可能重复计入共享内存页）', '在文件选择框按 Ctrl+L，粘贴下面的路径并选择该文件夹。'],
      };
      const description = descriptions[info.platform];
      if (description) {
        metricDescription = description[0];
        $('#folder-instructions').textContent = '点击「加载已解压的扩展程序」，' + description[1];
        renderedSnapshot = null;
        render();
      }
    } catch {
      // The folder button can still open the installed extension directly.
    }
  }

  async function refresh() {
    if (reading) return;
    reading = true;
    try {
      if (!invoke) throw new Error('Missing Tauri bridge');
      const data = await invoke('read_snapshot');
      if (!data || !Array.isArray(data.rows)) throw new Error('Invalid snapshot');
      const next = {
        connected: data.connected === true,
        rows: data.rows.filter(row => row && row.id != null && row.kind),
        tabCount: Number.isInteger(data.tabCount) && data.tabCount >= 0 ? data.tabCount : 0,
        updatedAt: isNumber(data.updatedAt) ? data.updatedAt : 0,
      };
      if (!next.updatedAt || next.updatedAt !== snapshot.updatedAt || next.connected !== snapshot.connected ||
          next.tabCount !== snapshot.tabCount || next.rows.length !== snapshot.rows.length) snapshot = next;
      readError = false;
      if (!document.hidden) notifyNewAlerts();
    } catch {
      readError = true;
    } finally {
      loading = false;
      reading = false;
      render();
    }
  }

  function showMenu(open, restoreFocus = false) {
    menu.hidden = !open;
    menuButton.setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('button').focus();
    if (!open && restoreFocus) menuButton.focus();
  }

  let orbHintTimer = 0;
  let orbHintDismissed = false;
  function hideOrbHint() {
    clearTimeout(orbHintTimer);
    orbHintTimer = 0;
    orbTooltip.hidden = true;
  }
  function showOrbHint(delay = 350) {
    hideOrbHint();
    if (!compact || changePending || orbHintDismissed || document.hidden) return;
    orbHintTimer = setTimeout(() => {
      orbHintTimer = 0;
      if (compact && !changePending && !orbHintDismissed && !document.hidden &&
          (orb.matches(':hover') || orb.matches(':focus-visible'))) orbTooltip.hidden = false;
    }, delay);
  }
  function dismissOrbHint() { orbHintDismissed = true; hideOrbHint(); }
  orb.addEventListener('pointerenter', event => { if (!event.buttons) showOrbHint(); });
  orb.addEventListener('pointerleave', () => { orbHintDismissed = false; hideOrbHint(); });
  orb.addEventListener('focus', () => {
    orbHintDismissed = false;
    if (orb.matches(':focus-visible')) showOrbHint(0);
  });
  orb.addEventListener('blur', hideOrbHint);
  window.addEventListener('blur', hideOrbHint);
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideOrbHint(); });

  sortButtons.forEach(button => button.addEventListener('click', () => {
    sort = button.dataset.sort;
    try { localStorage.setItem('memory-sort', sort); } catch {}
    renderRows();
  }));
  menuButton.addEventListener('click', () => showMenu(menu.hidden));
  document.addEventListener('pointerdown', event => {
    if (!menu.hidden && !menu.contains(event.target) && !menuButton.contains(event.target)) showMenu(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) { event.preventDefault(); showMenu(false, true); }
    else if (event.key === 'Escape' && settingsOpen && !compact) { event.preventDefault(); closeSettings(); }
    else if (event.key === 'Escape' && compact) { event.preventDefault(); dismissOrbHint(); }
  });
  async function setCompact(next) {
    if (changePending || compact === next) return;
    dismissOrbHint();
    changePending = true;
    const changed = await runCommand('set_compact', { compact: next });
    if (changed) {
      compact = next;
      showMenu(false);
      $('#message').hidden = true;
      render();
    }
    changePending = false;
    if (changed) (compact ? orb : compactButton).focus({ preventScroll: true });
  }
  compactButton.addEventListener('click', () => setCompact(true));
  let dragOrigin = null;
  let dragged = false;
  let moveFrame = 0;
  let nextPosition = null;

  function followPointer(event) {
    nextPosition = { x: event.screenX - dragOrigin.offsetX, y: event.screenY - dragOrigin.offsetY };
    if (moveFrame) return;
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0;
      runCommand('drag_panel', nextPosition);
    });
  }

  orb.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return;
    dismissOrbHint();
    dragged = false;
    dragOrigin = { x: event.screenX, y: event.screenY, offsetX: event.clientX, offsetY: event.clientY };
    orb.setPointerCapture(event.pointerId);
  });
  orb.addEventListener('pointermove', event => {
    if (!dragOrigin) return;
    if (!dragged && Math.hypot(event.screenX - dragOrigin.x, event.screenY - dragOrigin.y) < 5) return;
    dragged = true;
    if (positionOrbWithPointer) {
      followPointer(event);
    } else {
      dragOrigin = null;
      if (orb.hasPointerCapture(event.pointerId)) orb.releasePointerCapture(event.pointerId);
      runCommand('drag_panel');
    }
  });
  orb.addEventListener('pointerup', event => {
    if (dragOrigin && dragged && positionOrbWithPointer) followPointer(event);
    dragOrigin = null;
  });
  orb.addEventListener('pointercancel', () => { dragOrigin = null; dragged = true; });
  window.addEventListener('blur', () => { dragOrigin = null; });
  orb.addEventListener('click', event => {
    if (!dragged || event.detail === 0) setCompact(false);
  });
  function openSetup() { settingsOpen = false; settingsRequest++; setupRequested = true; showMenu(false); render(); setup.querySelector('[data-command]').focus(); }
  $('#setup-menu').addEventListener('click', openSetup);
  $('#setup-link').addEventListener('click', openSetup);
  $('#finish-setup').addEventListener('click', () => { setupRequested = false; render(); $('#setup-link').focus(); });
  const mbInput = $('#growth-mb');
  const percentInput = $('#growth-percent');
  const settingsError = $('#growth-error');
  function setSettingsError(message) {
    settingsError.textContent = message;
    settingsError.hidden = !message;
  }
  function setSettingsBusy(busy) {
    $('#growth-fields').disabled = busy;
    $('#growth-save').disabled = busy;
  }
  function closeSettings() {
    settingsOpen = false;
    settingsRequest++;
    render();
    menuButton.focus();
  }
  async function openSettings() {
    const request = ++settingsRequest;
    settingsOpen = true;
    showMenu(false);
    setSettingsBusy(true);
    $('#growth-retry').hidden = true;
    setSettingsError('');
    mbInput.removeAttribute('aria-invalid');
    percentInput.removeAttribute('aria-invalid');
    render();
    $('#growth-back').focus();
    try {
      const values = await invoke('get_alert_settings');
      if (request !== settingsRequest) return;
      mbInput.value = values.growthMB;
      percentInput.value = values.growthPercent;
      setSettingsBusy(false);
      mbInput.focus();
    } catch (error) {
      if (request !== settingsRequest) return;
      setSettingsError('读取设置失败 · ' + String(error).slice(0, 140));
      $('#growth-retry').hidden = false;
    }
  }
  $('#growth-menu').addEventListener('click', openSettings);
  $('#growth-retry').addEventListener('click', openSettings);
  $('#growth-back').addEventListener('click', closeSettings);
  $('#growth-form').addEventListener('submit', async event => {
    event.preventDefault();
    if ($('#growth-save').disabled) return;
    for (const [input, label] of [[mbInput, '增长量'], [percentInput, '增长比例']]) {
      const value = input.valueAsNumber;
      if (!Number.isInteger(value) || value < Number(input.min) || value > Number(input.max)) {
        input.setAttribute('aria-invalid', 'true');
        setSettingsError(label + '应为 ' + input.min + ' 到 ' + input.max + ' 的整数。');
        input.focus();
        return;
      }
      input.removeAttribute('aria-invalid');
    }
    const request = ++settingsRequest;
    const settings = { growthMB: mbInput.valueAsNumber, growthPercent: percentInput.valueAsNumber };
    setSettingsBusy(true);
    setSettingsError('');
    try {
      await invoke('set_alert_settings', { settings });
      if (request !== settingsRequest) return;
      closeSettings();
      notice('增长提醒设置已保存，下次采样起生效。');
    } catch (error) {
      if (request !== settingsRequest) return;
      setSettingsBusy(false);
      setSettingsError('保存设置失败 · ' + String(error).slice(0, 140));
      $('#growth-save').focus();
    }
  });
  document.querySelectorAll('[data-command]').forEach(button => button.addEventListener('click', async () => {
    button.disabled = true;
    await runCommand(button.dataset.command);
    button.disabled = false;
  }));
  $('#hide').addEventListener('click', () => { showMenu(false); runCommand('hide_panel'); });
  $('#quit').addEventListener('click', () => { showMenu(false); runCommand('quit_app'); });
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  render();
  loadSetupInfo();
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 3000);
})();
