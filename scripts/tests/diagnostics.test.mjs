import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const context = vm.createContext({ setTimeout, clearTimeout });
vm.runInContext(readFileSync(new URL('../../extension/diagnostics.js', import.meta.url), 'utf8'), context);
const { createAnalyzer, summarizeResources } = context.TabMemoryDiagnostics;
const plain = value => JSON.parse(JSON.stringify(value));
const command = { tabId: 7, documentId: 'document-A' };

function mock() {
  const calls = [];
  let frame = { documentId: 'document-A', documentLifecycle: 'active' };
  const api = {
    permissions: { contains: async () => true },
    tabs: { get: async () => ({ url: 'https://example.test/private?q=secret', discarded: false }) },
    webNavigation: { getFrame: async () => frame },
    debugger: {
      getTargets: async () => [{ tabId: 7, attached: false }],
      onDetach: { addListener() {}, removeListener() {} },
      attach: async () => { calls.push('attach'); },
      detach: async () => { calls.push('detach'); },
      sendCommand: async (_target, method) => {
        calls.push(method);
        if (method === 'Performance.getMetrics') return { metrics: [
          { name: 'JSHeapUsedSize', value: 12000000 }, { name: 'JSHeapTotalSize', value: 18000000 },
          { name: 'Nodes', value: 140 }, { name: 'Documents', value: 2 }, { name: 'JSEventListeners', value: 8 },
        ] };
        if (method === 'Runtime.getHeapUsage') throw Error('Not allowed');
        if (method === 'Page.getResourceTree') return { frameTree: { resources: [
          { type: 'Image', url: 'https://example.test/private.png?secret', contentSize: 123000 },
          { type: 'Script', url: 'https://example.test/private.js', contentSize: 456000 },
        ] } };
        return {};
      },
    },
  };
  return { api, calls, navigate: () => { frame = { ...frame, documentId: 'document-B' }; } };
}

test('collects real metric units, keeps unsupported heap fields unknown, omits URLs and detaches', async () => {
  const { api, calls } = mock();
  const result = plain(await createAnalyzer(api)(command));
  assert.equal(result.status, 'complete');
  assert.equal(result.data.jsHeapUsedBytes, 12000000);
  assert.equal(result.data.nodes, 140);
  assert.equal('backingStorageBytes' in result.data, false);
  assert.equal('embedderHeapUsedBytes' in result.data, false);
  assert.equal(result.data.resources[0].type, 'Script');
  assert.doesNotMatch(JSON.stringify(result), /private|secret|example\.test/);
  assert.equal(calls.at(-1), 'detach');
  assert.equal(calls.filter(v => v === 'attach').length, 1);
  assert.ok(!calls.some(v => /collectGarbage|takeHeapSnapshot|evaluate/.test(v)));
});

test('missing sizes are unknown, zero is measured, duplicate URLs are not summed twice', () => {
  const result = plain(summarizeResources({ resources: [
    { type: 'Font', url: 'font', contentSize: 0 }, { type: 'Font', url: 'missing' },
    { type: 'Font', url: 'negative', contentSize: -1 },
  ], childFrames: [{ resources: [{ type: 'Font', url: 'font', contentSize: 0 }] }] }));
  assert.deepEqual(result.resources, [{ type: 'Font', count: 3, measuredCount: 1, bytes: 0, largestBytes: 0 }]);
  assert.equal(result.frameCount, 2);
});

test('limits resource traversal and reports truncation', () => {
  const resources = Array.from({ length: 5000 }, (_, i) => ({ type: 'Image', url: String(i), contentSize: 1 }));
  const result = plain(summarizeResources({ resources }));
  assert.equal(result.resourcesTruncated, true);
  assert.equal(result.resourceCount, 4000);
});

test('full frame queue still traverses the frames within its budget', () => {
  const childFrames = Array.from({ length: 201 }, (_, i) => ({ resources: [{ type: 'Script', url: String(i), contentSize: 10 }] }));
  const result = plain(summarizeResources({ resources: [], childFrames }));
  assert.equal(result.frameCount, 200);
  assert.equal(result.resourceCount, 199);
  assert.equal(result.resourcesTruncated, true);
});

test('a later valid size fills an unknown duplicate without double counting', () => {
  const result = plain(summarizeResources({ resources: [{ type: 'Image', url: 'same' }], childFrames: [
    { resources: [{ type: 'Image', url: 'same', contentSize: 2000000 }] },
  ] }));
  assert.deepEqual(result.resources, [{ type: 'Image', count: 1, measuredCount: 1, bytes: 2000000, largestBytes: 2000000 }]);
});

test('never steals an attached debugging target', async () => {
  const { api, calls } = mock();
  api.debugger.getTargets = async () => [{ tabId: 7, attached: true }];
  assert.equal((await createAnalyzer(api)(command)).error, 'debugger_busy');
  assert.deepEqual(calls, []);
});

test('permission and restricted pages fail before attaching', async () => {
  const a = mock();
  a.api.permissions.contains = async () => false;
  assert.equal((await createAnalyzer(a.api)(command)).error, 'permission_required');
  assert.deepEqual(a.calls, []);
  const b = mock();
  b.api.tabs.get = async () => ({ url: 'chrome://settings/' });
  assert.equal((await createAnalyzer(b.api)(command)).error, 'restricted_page');
  assert.deepEqual(b.calls, []);
});

test('navigation during collection discards metrics and still detaches', async () => {
  const { api, calls, navigate } = mock();
  const send = api.debugger.sendCommand;
  api.debugger.sendCommand = async (...args) => { const value = await send(...args); navigate(); return value; };
  const result = await createAnalyzer(api)(command);
  assert.equal(result.error, 'document_changed');
  assert.equal(result.data, undefined);
  assert.equal(calls.at(-1), 'detach');
});

test('failed metrics do not leave the debugger attached', async () => {
  const { api, calls } = mock();
  api.debugger.sendCommand = async () => { throw Error('Target closed'); };
  assert.equal((await createAnalyzer(api)(command)).status, 'error');
  assert.equal(calls.at(-1), 'detach');
});

test('hung cleanup does not block other tabs or let a late detach touch a new session on the same tab', async () => {
  const { api } = mock();
  let finishDetach;
  api.debugger.detach = () => new Promise(resolve => { finishDetach = resolve; });
  const analyze = createAnalyzer(api);
  assert.equal((await analyze(command)).error, 'timeout');
  assert.equal((await analyze(command)).error, 'debugger_busy');
  api.debugger.detach = async () => {};
  assert.equal((await analyze({ ...command, tabId: 8 })).status, 'complete');
  finishDetach();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal((await analyze(command)).status, 'complete');
});
