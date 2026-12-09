const tabDiagnostics = (() => {
  'use strict';

  const pending = new WeakMap();
  const resourceNames = {
    Image: '图片', Script: '脚本', Stylesheet: '样式表', Font: '字体',
    Media: '音视频', Document: '文档', Other: '其他',
  };
  const messages = {
    permission_required: '请在 Chrome 重新加载 TabMemory 扩展，接受调试权限后再采样。',
    extension_outdated: '当前扩展版本较旧。请打开连接设置，重新加载随应用提供的扩展。',
    restricted_page: 'Chrome 限制了此页面的调试访问，可在普通网页中采样。',
    tab_unavailable: '此标签页已关闭、休眠或尚未就绪。请打开页面后再采样。',
    document_changed: '页面已导航，请为当前页面重新采样。',
    debugger_busy: '此页正在调试中。请结束其他调试会话后再采样。',
    busy: '其他采样正在进行，请稍后再试。',
    timeout: '等待采样超时。请确认 Chrome 和扩展仍在运行，然后重试。',
    expired: '本次采样已过期，请重新采样。',
    disconnected: '与 Chrome 扩展的连接已中断，请检查连接设置后重试。',
    unsupported: '当前浏览器未提供此页面的诊断指标。',
    analysis_failed: '这次采样未完成，请稍后重试。',
  };
  const valid = n => Number.isFinite(n) && n >= 0;
  const count = n => n.toLocaleString('zh-CN');
  const idleHint = '采样时 Chrome 会短暂显示调试提示。';

  function textNode(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }

  function renderMetrics(section, data, fields, format) {
    const list = section.querySelector('dl');
    for (const [field, label] of fields) {
      if (!valid(data[field])) continue;
      const item = document.createElement('div');
      item.append(textNode('dt', label), textNode('dd', format(data[field])));
      list.append(item);
    }
    section.hidden = !list.childElementCount;
  }

  function renderResources(section, data, size) {
    const table = section.querySelector('table');
    const groups = Array.isArray(data.resources)
      ? data.resources.filter(item => item && Object.hasOwn(resourceNames, item.type) && item.count > 0)
      : [];
    const measured = item => valid(item.bytes) && item.measuredCount !== 0;
    const knownBytes = item => measured(item) ? item.bytes : -1;
    groups.sort((a, b) => knownBytes(b) - knownBytes(a) || b.count - a.count);
    const tbody = table.querySelector('tbody');
    for (const item of groups) {
      const tr = document.createElement('tr');
      const label = textNode('th', resourceNames[item.type]);
      label.scope = 'row';
      tr.append(label, textNode('td', count(item.count)),
        textNode('td', measured(item) ? size(item.bytes) : '—'),
        textNode('td', measured(item) && valid(item.largestBytes) ? size(item.largestBytes) : '—'));
      tbody.append(tr);
    }
    table.hidden = !groups.length;
    const coverage = [];
    if (valid(data.frameCount)) coverage.push(count(data.frameCount) + ' 个框架');
    if (valid(data.resourceCount)) coverage.push(count(data.resourceCount) + ' 项资源');
    if (!groups.length) coverage.push(Array.isArray(data.resources) ? '暂无可列出的资源' : '本次未取得资源清单');
    if (groups.some(item => valid(item.measuredCount) && item.measuredCount < item.count)) coverage.push('部分体积未知');
    if (data.resourcesTruncated) coverage.push('已达采集上限');
    const caption = section.querySelector('.resource-coverage');
    caption.textContent = coverage.join(' · ');
    caption.hidden = !coverage.length;
  }

  function renderResult(panel, data, size) {
    const result = document.querySelector('#diagnostic-result-template').content.cloneNode(true);
    const metrics = result.querySelector('.diagnostic-metrics');
    const counters = result.querySelector('.diagnostic-counters');
    renderMetrics(metrics, data, [
      ['jsHeapUsedBytes', 'JS 堆已用'], ['jsHeapTotalBytes', 'JS 堆已分配'],
      ['embedderHeapUsedBytes', '浏览器 GC 堆已用'], ['backingStorageBytes', '缓冲区与外部字符串'],
    ], size);
    const unavailable = [];
    if (!valid(data.embedderHeapUsedBytes)) unavailable.push('浏览器 GC 堆');
    if (!valid(data.backingStorageBytes)) unavailable.push('缓冲区与外部字符串');
    if (unavailable.length) {
      const missing = metrics.querySelector('.diagnostic-missing');
      missing.textContent = metrics.hidden ? '本次未取得堆内存读数。' : unavailable.join('、') + '的读数不可用。';
      missing.hidden = false;
      metrics.hidden = false;
    }
    renderMetrics(counters, data, [
      ['nodes', 'DOM 节点'], ['jsEventListeners', '事件监听器'], ['documents', '文档'],
    ], count);
    renderResources(result.querySelector('.diagnostic-resources'), data, size);
    panel.querySelector('.diagnostic-result').replaceChildren(result);
  }

  function stop(panel) {
    const job = pending.get(panel);
    if (!job) return;
    clearTimeout(job.poll);
    clearTimeout(job.timeout);
    pending.delete(panel);
  }

  function reset(panel) {
    stop(panel);
    const button = panel.querySelector('.diagnostic-sample');
    button.disabled = false;
    button.textContent = '采样';
    panel.querySelector('.diagnostic-status').textContent = idleHint;
    panel.querySelector('.diagnostic-setup').hidden = true;
    panel.querySelector('.diagnostic-result').replaceChildren();
    delete panel.dataset.state;
  }

  async function sample(panel, row, invoke, size) {
    if (pending.has(panel)) return;
    reset(panel);
    const button = panel.querySelector('.diagnostic-sample');
    const status = panel.querySelector('.diagnostic-status');
    button.disabled = true;
    button.textContent = '采样中…';
    panel.dataset.state = 'pending';
    status.textContent = '正在等候 Chrome 读取当前页面。';
    const job = {};
    pending.set(panel, job);
    const current = () => pending.get(panel) === job;

    function finish(error, data) {
      if (!current()) return;
      stop(panel);
      button.disabled = false;
      button.textContent = '重新采样';
      panel.dataset.state = error ? 'error' : 'complete';
      if (error) {
        status.textContent = messages[error] || messages.analysis_failed;
        panel.querySelector('.diagnostic-setup').hidden =
          !['extension_outdated', 'permission_required', 'disconnected'].includes(error);
        return;
      }
      const time = new Date(data.sampledAt);
      status.textContent = valid(data.sampledAt) && data.sampledAt > 0 && !Number.isNaN(time.getTime())
        ? '采样于 ' + time.toLocaleTimeString('zh-CN', { hour12: false }) : '本次采样已完成';
      renderResult(panel, data, size);
    }

    job.timeout = setTimeout(() => finish('timeout'), 45_000);
    let targetDocument = row.documentId;
    let requestId;
    async function poll() {
      if (!current()) return;
      try {
        const result = await invoke('read_tab_detail', { requestId });
        if (!current()) return;
        if (!result?.ok || result.status === 'error') return finish(result?.error || 'analysis_failed');
        if (targetDocument && result.documentId !== targetDocument) return finish('document_changed');
        if (result.status === 'complete' && result.data) return finish(null, result.data);
        if (result.status !== 'pending') return finish('analysis_failed');
        job.poll = setTimeout(poll, 1000);
      } catch { finish('disconnected'); }
    }

    try {
      const reply = await invoke('request_tab_detail', { rowId: row.id, documentId: row.documentId || null });
      if (!current()) return;
      if (!reply?.ok || !reply.requestId) return finish(reply?.error || 'analysis_failed');
      if (targetDocument && reply.documentId && reply.documentId !== targetDocument) return finish('document_changed');
      targetDocument ??= reply.documentId;
      requestId = reply.requestId;
      await poll();
    } catch { finish('disconnected'); }
  }

  return { sample, reset };
})();
