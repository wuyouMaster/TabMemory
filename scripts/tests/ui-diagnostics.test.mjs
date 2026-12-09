import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../ui/diagnostics.js', import.meta.url), 'utf8');
const row = { id: 'profile/123', documentId: 'original' };

function setup() {
  const elements = new Map();
  const panel = {
    dataset: {},
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, { replaceChildren() {} });
      return elements.get(selector);
    },
  };
  const timers = new Map();
  const diagnostics = runInNewContext(source + '\ntabDiagnostics', {
    setTimeout(fn, delay) {
      timers.set(fn, delay);
      return fn;
    },
    clearTimeout(fn) { timers.delete(fn); },
  });
  return { panel, diagnostics, timers };
}

test('click requests the displayed document and a navigation discards its late response', async () => {
  const { panel, diagnostics, timers } = setup();
  const commands = [];
  let reply;
  const invoke = (command, params) => {
    commands.push([command, { ...params }]);
    if (command === 'request_tab_detail') return { ok: true, requestId: '1', documentId: 'original' };
    return new Promise(resolve => { reply = resolve; });
  };
  const sampling = diagnostics.sample(panel, row, invoke, String);
  await diagnostics.sample(panel, row, invoke, String);
  assert.deepEqual(commands, [
    ['request_tab_detail', { rowId: row.id, documentId: row.documentId }],
    ['read_tab_detail', { requestId: '1' }],
  ]);
  diagnostics.reset(panel);
  reply({ ok: true, status: 'complete', documentId: 'original', data: { nodes: 50 } });
  await sampling;
  assert.equal(panel.dataset.state, undefined);
  assert.equal(panel.querySelector('.diagnostic-sample').textContent, '采样');
  assert.equal(timers.size, 0);
});

test('permission errors offer setup, and a timed-out request permits another explicit click', async () => {
  const { panel, diagnostics, timers } = setup();
  await diagnostics.sample(panel, row, () => ({ ok: false, error: 'permission_required' }), String);
  assert.equal(panel.dataset.state, 'error');
  assert.equal(panel.querySelector('.diagnostic-setup').hidden, false);
  assert.match(panel.querySelector('.diagnostic-status').textContent, /调试权限/);

  let release;
  const sampling = diagnostics.sample(panel, row, () => new Promise(resolve => { release = resolve; }), String);
  const [expire, delay] = [...timers][0];
  assert.equal(delay, 45_000);
  expire();
  assert.match(panel.querySelector('.diagnostic-status').textContent, /超时/);
  assert.equal(panel.querySelector('.diagnostic-sample').disabled, false);
  assert.equal(panel.querySelector('.diagnostic-setup').hidden, true);
  release({ ok: true, requestId: 'late' });
  await sampling;
  assert.equal(panel.dataset.state, 'error');
  assert.equal(timers.size, 0);
});
