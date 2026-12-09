// Exercises the shipped analyzer in an isolated, headless test Chrome without
// a remote debugging client attached to its page. Never uses the user's profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const executable = process.env.CHROME_BINARY;
assert.ok(executable && /Google Chrome for Testing|Chromium|chrome(?:\.exe)?$/.test(executable), 'Set CHROME_BINARY to a test Chromium or Chrome for Testing executable.');
const root = await mkdtemp(path.join(os.tmpdir(), 'tabmemory-diagnostics-'));
const extension = path.join(root, 'extension');
await mkdir(extension);
const token = randomUUID();
let resolveReport;
const report = new Promise(resolve => { resolveReport = resolve; });
const script = 'globalThis.retained = Array.from({length:200000}, (_, i) => "TabMemory test " + i);/*' + 'x'.repeat(400000) + '*/';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="silver"/><!--' + 'x'.repeat(100000) + '--></svg>';
const server = http.createServer((request, response) => {
  if (request.url === '/report/' + token && request.method === 'POST') {
    let body = '';
    request.on('data', bytes => { body += bytes; if (body.length > 20000) request.destroy(); });
    request.on('end', () => { response.end('ok'); try { resolveReport(JSON.parse(body)); } catch {} });
    return;
  }
  const files = {
    '/fixture': ['text/html', '<!doctype html><title>TabMemory diagnostic fixture</title><link rel="stylesheet" href="/style.css"><script src="/memory.js"></script><main><h1>Memory fixture</h1><img src="/image.svg"></main>'],
    '/memory.js': ['text/javascript', script],
    '/image.svg': ['image/svg+xml', svg],
    '/style.css': ['text/css', 'body { color: #333; }/*' + 'x'.repeat(20000) + '*/'],
    '/navigated': ['text/html', '<!doctype html><title>Next document</title><p>Navigation resets analysis</p>'],
  };
  const file = files[request.url];
  response.writeHead(file ? 200 : 404, { 'Content-Type': file?.[0] || 'text/plain', 'Cache-Control': 'no-store' });
  response.end(file?.[1] || 'not found');
});
let child, timer;
let browserStderr = '';
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  await copyFile(new URL('../extension/diagnostics.js', import.meta.url), path.join(extension, 'diagnostics.js'));
  await writeFile(path.join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'TabMemory isolated diagnostics test', version: '1.0',
    permissions: ['debugger', 'tabs', 'webNavigation'], host_permissions: [origin + '/*'],
    background: { service_worker: 'test.js' },
  }));
  await writeFile(path.join(extension, 'test.js'), `importScripts('diagnostics.js');
    const origin = ${JSON.stringify(origin)};
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function loaded(id) {
      for (let i = 0; i < 80; i++) { if ((await chrome.tabs.get(id)).status === 'complete') return; await pause(100); }
      throw Error('Fixture did not load');
    }
    (async () => {
      try {
        const tab = await chrome.tabs.create({url: origin + '/fixture'});
        await loaded(tab.id);
        const frame = await chrome.webNavigation.getFrame({tabId: tab.id, frameId: 0});
        const command = {tabId: tab.id, documentId: frame.documentId};
        const analyze = TabMemoryDiagnostics.createAnalyzer(chrome);
        const sample = await analyze(command);
        const detached = !(await chrome.debugger.getTargets()).find(t => t.tabId === tab.id)?.attached;
        await chrome.tabs.update(tab.id, {url: origin + '/navigated'});
        await loaded(tab.id);
        const stale = await analyze(command);
        await fetch(origin + '/report/${token}', {method:'POST', body:JSON.stringify({sample,detached,stale})});
      } catch(error) {
        await fetch(origin + '/report/${token}', {method:'POST', body:JSON.stringify({error:String(error)})});
      }
    })();`);
  // Match Playwright's existing CI smoke test on Ubuntu runners, where the
  // downloaded Chromium cannot use the host's AppArmor-restricted user namespaces.
  // This applies only to this isolated CI browser, never the installed app.
  const ciBrowserArgs = process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true'
    ? ['--no-sandbox'] : [];
  child = spawn(executable, ['--headless=new', '--no-first-run', '--no-default-browser-check', ...ciBrowserArgs,
    '--disable-background-networking', '--user-data-dir=' + path.join(root, 'profile'),
    '--disable-extensions-except=' + extension, '--load-extension=' + extension, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', bytes => { browserStderr = (browserStderr + bytes.toString()).slice(-12000); });
  const result = await Promise.race([report, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('Timed out waiting for isolated Chrome diagnostics\n' + browserStderr)), 45000);
    child.once('error', reject);
    child.once('close', (code, signal) => reject(Error(`Test Chrome exited before reporting (code ${code}, signal ${signal})\n${browserStderr}`)));
  })]);
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.sample?.status, 'complete', JSON.stringify(result));
  assert.ok(result.sample.data.jsHeapUsedBytes > 1000000, JSON.stringify(result));
  assert.ok(result.sample.data.nodes >= 7);
  assert.ok(result.sample.data.resources.some(r => r.type === 'Script' && r.bytes >= 400000), JSON.stringify(result));
  assert.ok(result.sample.data.resources.some(r => r.type === 'Image' && r.bytes >= 100000), JSON.stringify(result));
  assert.equal(result.detached, true, 'Sampling must release its debugger session');
  assert.equal(result.stale.error, 'document_changed');
  assert.doesNotMatch(JSON.stringify(result), /http:\/\/|\/memory\.js|\/image\.svg/);
  console.log('PASS real Chrome: JS heap, DOM counters, large script/image resource categories, detach, navigation invalidation, and URL redaction');
  console.log(JSON.stringify(result.sample.data, null, 2));
} finally {
  clearTimeout(timer);
  if (child && child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(2000)]); }
  if (child && child.exitCode === null) child.kill('SIGKILL');
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
