// A short, explicit sample. No page scripts, object contents or resource URLs
// leave Chrome, and no garbage collection or heap snapshot is requested.
(() => {
  'use strict';
  const size = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
  const types = new Set(['Image', 'Script', 'Stylesheet', 'Font', 'Media', 'Document']);
  const failure = code => Object.assign(new Error(code), { code });

  function summarizeResources(tree) {
    const groups = new Map();
    const seen = new Map();
    const pending = tree ? [tree] : [];
    let frames = 0, inspected = 0, truncated = false;
    while (pending.length) {
      if (frames >= 200) { truncated = true; break; }
      const frame = pending.pop();
      frames++;
      for (const resource of frame.resources || []) {
        if (++inspected > 4000) { truncated = true; break; }
        const type = types.has(resource.type) ? resource.type : 'Other';
        // URLs are used only locally for deduplication and are never returned.
        const key = type + ':' + resource.url;
        if (seen.has(key) && (seen.get(key) || !size(resource.contentSize))) continue;
        const group = groups.get(type) || { type, count: 0, measuredCount: 0, bytes: 0, largestBytes: 0 };
        if (!seen.has(key)) group.count++;
        seen.set(key, size(resource.contentSize));
        if (size(resource.contentSize)) {
          group.measuredCount++;
          group.bytes = Math.min(Number.MAX_SAFE_INTEGER, group.bytes + resource.contentSize);
          group.largestBytes = Math.max(group.largestBytes, resource.contentSize);
        }
        groups.set(type, group);
      }
      if (inspected > 4000) break;
      for (const child of frame.childFrames || []) {
        if (pending.length < 200) pending.push(child);
        else truncated = true;
      }
    }
    return { resources: [...groups.values()].sort((a, b) => b.bytes - a.bytes),
      frameCount: frames, resourceCount: seen.size, resourcesTruncated: truncated };
  }

  function createAnalyzer(api) {
    let busy = false;
    const cleaning = new Set(), attaching = new Set();
    async function cleanup(target) {
      cleaning.add(target.tabId);
      const operation = Promise.resolve().then(() => api.debugger.detach(target))
        .catch(() => {}).then(() => { cleaning.delete(target.tabId); return true; });
      let timer;
      try {
        return await Promise.race([operation, new Promise(resolve => { timer = setTimeout(() => resolve(false), 1000); })]);
      } finally { clearTimeout(timer); }
    }
    return async function analyze(command) {
      if (busy) return { status: 'error', error: 'busy' };
      if (cleaning.has(command.tabId) || attaching.has(command.tabId)) return { status: 'error', error: 'debugger_busy' };
      busy = true;
      const target = { tabId: command.tabId };
      const deadline = Date.now() + 12000;
      let attached = false, finished = false, detached = false;
      const onDetach = source => { if (source.tabId === target.tabId) detached = true; };
      async function bounded(operation) {
        const left = deadline - Date.now();
        if (left <= 0) throw failure('timeout');
        let timer;
        try {
          return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
            timer = setTimeout(() => reject(failure('timeout')), left);
          })]);
        } finally { clearTimeout(timer); }
      }
      const send = (method, params = {}) => bounded(() => api.debugger.sendCommand(target, method, params));
      async function checkDocument() {
        const tab = await bounded(() => api.tabs.get(command.tabId));
        if (tab.incognito || tab.discarded) throw failure('tab_unavailable');
        if (!/^https?:\/\//i.test(tab.url || '')) throw failure('restricted_page');
        const frame = await bounded(() => api.webNavigation.getFrame({ tabId: command.tabId, frameId: 0 }));
        if (!frame || frame.documentLifecycle !== 'active' || frame.documentId !== command.documentId) {
          throw failure('document_changed');
        }
      }
      try {
        if (!Number.isSafeInteger(command.tabId) || command.tabId < 0 || typeof command.documentId !== 'string') throw failure('tab_unavailable');
        if (!api.debugger || !await bounded(() => api.permissions.contains({ permissions: ['debugger'] }))) throw failure('permission_required');
        await checkDocument();
        const targets = await bounded(() => api.debugger.getTargets());
        if (targets.some(t => t.tabId === command.tabId && t.attached)) throw failure('debugger_busy');
        api.debugger.onDetach.addListener(onDetach);
        // If attach resolves after a timeout, clean up that late session too.
        await bounded(() => {
          attaching.add(target.tabId);
          return Promise.resolve().then(() => api.debugger.attach(target, '1.3')).then(() => {
            attached = true;
            if (finished) return cleanup(target);
          }).finally(() => attaching.delete(target.tabId));
        });
        const data = {};
        await send('Performance.enable');
        const performance = await send('Performance.getMetrics');
        const fields = { JSHeapUsedSize: 'jsHeapUsedBytes', JSHeapTotalSize: 'jsHeapTotalBytes',
          Documents: 'documents', Nodes: 'nodes', JSEventListeners: 'jsEventListeners' };
        for (const metric of performance.metrics || []) {
          if (fields[metric.name] && size(metric.value)) data[fields[metric.name]] = metric.value;
        }
        // Some Chrome versions expose these fields only to trusted DevTools.
        // Unsupported/denied is an unknown value, never a zero-byte reading.
        try {
          const heap = await send('Runtime.getHeapUsage');
          for (const [source, destination] of [['embedderHeapUsedSize', 'embedderHeapUsedBytes'], ['backingStorageSize', 'backingStorageBytes']]) {
            if (size(heap[source])) data[destination] = heap[source];
          }
        } catch (error) { if (error.code === 'timeout') throw error; }
        try {
          const resources = await send('Page.getResourceTree');
          if (resources.frameTree) Object.assign(data, summarizeResources(resources.frameTree));
        } catch (error) { if (error.code === 'timeout') throw error; }
        await checkDocument();
        if (detached) throw failure('analysis_failed');
        if (!Object.keys(data).length) throw failure('unsupported');
        data.sampledAt = Date.now();
        return { status: 'complete', data };
      } catch (error) {
        const message = String(error?.message || '');
        const code = error.code || (/another debugger|already attached/i.test(message) ? 'debugger_busy'
          : /cannot access|cannot attach|not allowed|permission|restricted|cannot be scripted/i.test(message) ? 'restricted_page'
          : /No tab|No target|closed|discarded/i.test(message) ? 'tab_unavailable' : 'analysis_failed');
        return { status: 'error', error: code };
      } finally {
        finished = true;
        let cleaned = true;
        if (attached && !detached) {
          // Detach even when metrics fail or the page navigates. Chrome's API
          // rejects when the user already cancelled the debugging infobar.
          cleaned = await cleanup(target);
        }
        api.debugger?.onDetach.removeListener(onDetach);
        busy = false;
        if (!cleaned) return { status: 'error', error: 'timeout' };
      }
    };
  }
  globalThis.TabMemoryDiagnostics = { createAnalyzer, summarizeResources };
})();
