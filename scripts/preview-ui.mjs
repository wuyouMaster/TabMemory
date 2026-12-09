// Documentation-only preview. It serves the shipped UI with synthetic data;
// no Chrome profile, native host, or real browsing history is accessed.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const uiRoot = path.join(root, 'ui');
const port = Number(process.env.PORT || 4178);
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.webp': 'image/webp', '.woff2': 'font/woff2' };

const demo = `
localStorage.setItem('background-transparency', '60');
localStorage.setItem('memory-sort', 'bytes');
const row = (id, title, values) => ({
  id, title, kind: 'page', documentId: 'demo-' + id,
  bytes: values.at(-1) * 1e6, delta: (values.at(-1) - values[0]) * 1e6,
  observedSeconds: 900, history: values.map(n => n * 1e6), members: [], alert: false,
});
const rows = [
  row('design', '设计画布 · 工作空间', [312, 319, 316, 328, 325, 341, 337, 349, 347, 356]),
  { ...row('docs', '项目文档 · 知识库', [168, 165, 169, 161, 164, 158, 160, 154, 153, 151]), members: ['阅读清单 · 今日收藏'] },
  { ...row('reading', '阅读清单 · 今日收藏', [84, 85, 83, 84, 86, 84, 85, 84, 86, 85]), members: ['项目文档 · 知识库'] },
  { ...row('shared', '共享渲染进程', [81, 82, 81, 83, 82, 83, 84, 83, 84, 84]), kind: 'shared', members: ['项目文档 · 知识库', '阅读清单 · 今日收藏'] },
  { id: 'sleep-1', title: '已归档的项目', kind: 'discarded', members: [] },
  { id: 'sleep-2', title: '稍后阅读', kind: 'discarded', members: [] },
  { ...row('browser', 'Chrome 浏览器进程', [146, 147, 145, 148, 147, 149, 148, 148, 149, 148]), kind: 'other' },
];
window.__TAURI__ = { core: { invoke: async (command, args) => {
  switch (command) {
    case 'setup_info': return { platform: 'macos', extensionFolder: '/demo/extension' };
    case 'read_snapshot': return { connected: true, updatedAt: Date.now(), tabCount: 5, rows };
    case 'set_compact': return null;
    case 'request_tab_detail': return { ok: true, requestId: args.documentId, documentId: args.documentId };
    case 'read_tab_detail': return { ok: true, status: 'complete', documentId: args.requestId, data: {
      sampledAt: Date.now(), jsHeapUsedBytes: 96e6, jsHeapTotalBytes: 128e6,
      nodes: 2840, jsEventListeners: 168, documents: 2,
      frameCount: 2, resourceCount: 27, resourcesTruncated: false,
      resources: [
        { type: 'Image', count: 14, measuredCount: 14, bytes: 12e6, largestBytes: 3.4e6 },
        { type: 'Script', count: 8, measuredCount: 8, bytes: 4.8e6, largestBytes: 1.6e6 },
        { type: 'Font', count: 2, measuredCount: 2, bytes: 1.2e6, largestBytes: .64e6 },
        { type: 'Stylesheet', count: 3, measuredCount: 3, bytes: .42e6, largestBytes: .21e6 },
      ],
    } };
    default: return null;
  }
} } };
`;

function page(diagnostics) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>TabMemory v0.5.0 · ${diagnostics ? 'Diagnostics' : 'Overview'} preview</title>
  <style>
    @font-face{font-family:Geist;src:url('/app/assets/fonts/geist-latin.woff2');font-weight:100 900}
    *{box-sizing:border-box}html,body{margin:0;background:#eef0f3;color:#303640;font-family:Geist,-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif}
    .stage{position:relative;width:1040px;height:${diagnostics ? 850 : 660}px;overflow:hidden;background:linear-gradient(125deg,#edf0f3,#e6eaef)}
    .copy{position:absolute;left:54px;top:48px;width:430px}
    .eyebrow{font-size:12px;letter-spacing:.08em;color:#67707c}h1{font-size:38px;line-height:1.2;letter-spacing:-1.5px;font-weight:480;margin:17px 0 16px}
    .subtitle{font-size:17px;line-height:1.8;margin:0;color:#515b68}.en{font-size:13px;color:#717b88;line-height:1.7;margin-top:5px}
    iframe{border:0;background:transparent;display:block}.panel{position:absolute;right:54px;top:64px;width:432px;height:${diagnostics ? 730 : 520}px;border-radius:28px;box-shadow:0 12px 34px #52617312}
    .panel-label{position:absolute;right:54px;top:35px;width:432px;font-size:11px;color:#697582;letter-spacing:.04em}
    .orb{position:absolute;left:160px;top:250px;width:160px;height:192px}.orb-label{position:absolute;left:54px;top:458px;width:426px;text-align:center;font-size:14px;color:#515b68;line-height:1.8}
    .notes{margin-top:58px;display:grid;gap:29px}.note{padding-left:17px;border-left:2px solid #a6b0bd}.note strong{font-size:15px;font-weight:550}.note p{font-size:13px;line-height:1.8;color:#5f6975;margin:6px 0 0;max-width:330px}
    .foot{position:absolute;bottom:27px;left:54px;font-size:11px;line-height:1.8;color:#747e8a}.foot span{display:block}
  </style></head><body><main class="stage">
    <section class="copy"><div class="eyebrow">TABMEMORY · v0.5.0</div>
    <h1>${diagnostics ? '内存与资源，分开看。' : '轻轻展开，看清占用。'}</h1>
    <p class="subtitle">${diagnostics ? '从一个标签页，继续向内查看。' : '一颗精灵球，连接每个标签页。'}</p>
    <p class="en">${diagnostics ? 'Inspect the heap, objects and resource sizes.' : 'A desktop orb for Chrome memory and trends.'}</p>
    ${diagnostics ? `<div class="notes"><div class="note"><strong>01 · 内存趋势 / Memory trend</strong><p>先看进程占用怎样随时间变化，再按需采样。<br>Start with the trend, then sample on demand.</p></div><div class="note"><strong>02 · JS 堆与对象 / Heap & objects</strong><p>查看堆已用、已分配、DOM 节点和事件监听器。<br>Inspect heap usage, DOM nodes and listeners.</p></div><div class="note"><strong>03 · 资源分类 / Resource types</strong><p>比较图片、脚本、字体等响应体大小。<br>Resource sizes are not runtime memory.</p></div></div>` : ''}
    </section>
    ${diagnostics ? '' : '<iframe class="orb" id="orb-preview" title="精灵球示例" src="/app/index.html"></iframe><div class="orb-label">点击展开 · 拖动移位<br><span class="en">Click to expand · Drag to move</span></div>'}
    <div class="panel-label">${diagnostics ? '单页诊断 / TAB DIAGNOSTICS' : '标签页与趋势 / TABS & TRENDS'}</div>
    <iframe class="panel" id="panel-preview" title="${diagnostics ? '诊断详情示例' : '内存列表示例'}" src="/app/index.html"></iframe>
    <div class="foot">当前 UI 实际渲染 · 合成示例数据 · 默认 60% 背景透明度<span>Rendered from the shipped UI · Synthetic data · 60% background transparency</span></div>
  </main></body></html>`;
}

http.createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    res.setHeader('Cache-Control', 'no-store');
    if (pathname === '/' || pathname === '/diagnostics') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(page(pathname === '/diagnostics'));
    } else if (pathname === '/demo.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.end(demo);
    } else if (pathname.startsWith('/app/')) {
      const file = path.resolve(uiRoot, pathname.slice(5));
      if (!file.startsWith(uiRoot + path.sep)) throw new Error('Invalid path');
      let contents = await readFile(file);
      if (file === path.join(uiRoot, 'index.html')) contents = contents.toString().replace('<head>', '<head><script src="/demo.js"></script>');
      res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
      res.end(contents);
    } else {
      res.writeHead(404).end();
    }
  } catch { res.writeHead(404).end(); }
}).listen(port, '127.0.0.1', () => console.log(`UI previews: http://127.0.0.1:${port}/ and /diagnostics`));
