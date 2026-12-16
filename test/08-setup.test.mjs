// Install, doctor and scheduled tasks.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, root, runCli, startBrowser, startServer, waitFor } from './harness.mjs';

const aic = path.join(root, 'dist', 'aic.mjs');

describe('aic install', () => {
  test('writes a native host manifest and wrapper for a given user data dir', async () => {
    const tmp = fs.mkdtempSync(path.join(process.env.AIC_TEST_TMP || os.tmpdir(), 'aic-install-'));
    try {
      const udd = path.join(tmp, 'udd');
      const r = await runCli({ sockDir: path.join(tmp, 'sock') }, ['install', '--user-data-dir', udd], { env: { XDG_DATA_HOME: path.join(tmp, 'data') } });
      assert.equal(r.code, 0, r.stderr + r.stdout);
      const manifest = JSON.parse(fs.readFileSync(path.join(udd, 'NativeMessagingHosts', 'com.tyrelld1.agent_in_chrome.json'), 'utf8'));
      assert.deepEqual(manifest.allowed_origins, ['chrome-extension://ejmmjbaancakjolpcpiffglaeldpmead/']);
      assert.equal(manifest.type, 'stdio');
      const wrapper = fs.readFileSync(manifest.path, 'utf8');
      assert.match(wrapper, /native-host/);
      assert.ok(manifest.path.startsWith(path.join(tmp, 'data')));
      assert.ok(fs.statSync(manifest.path).mode & 0o100, 'wrapper is executable');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('with a browser', () => {
  let server, browser, a;
  before(async () => {
    server = await startServer();
    browser = await startBrowser({ name: 'setup' });
    a = await connect(browser, { name: 'setup' });
  });
  after(async () => {
    a?.close();
    await browser?.close();
    await server?.close();
  });

  test('doctor reports the connected browser', async () => {
    const r = await runCli(browser, ['doctor']);
    assert.match(r.stdout, /Chromium on Linux|connected/i);
  });

  test('a scheduled task starts the configured agent, which works in its own tab group', async () => {
    const cfgDir = path.join(browser.env.XDG_CONFIG_HOME, 'agent-in-chrome');
    fs.mkdirSync(cfgDir, { recursive: true });
    const marker = path.join(browser.base, 'task-ran.txt');
    fs.writeFileSync(path.join(cfgDir, 'agents.json'), JSON.stringify({
      'test-agent': {
        command: ['sh', '-c', `"$0" "$1" go "$2" > ${JSON.stringify(marker)} 2>&1`, process.execPath, aic, '{prompt}'],
        env: { AIC_SOCKET_DIR: browser.sockDir },
      },
    }));
    const { structured: task } = await a.debug('task-save', { task: { name: 'Open home', agent: 'test-agent', prompt: server.url('/index.html'), schedule: { type: 'daily', time: '09:00' } } });
    assert.ok(task.id);
    const { structured: listed } = await a.debug('tasks');
    const alarm = listed.alarms.find(al => al.name === `task:${task.id}`);
    assert.ok(alarm, 'an alarm is scheduled');
    const next = new Date(alarm.scheduledTime);
    assert.equal(next.getHours(), 9);
    assert.ok(next.getTime() > Date.now());

    await a.debug('task-run', { id: task.id });
    await waitFor(() => fs.existsSync(marker) && /Fixture home/.test(fs.readFileSync(marker, 'utf8')), { timeout: 20000, message: 'the task agent to open the page' });
    const groups = (await a.debug('groups')).structured;
    assert.ok(groups.some(g => /task Open home/.test(g.title)), JSON.stringify(groups.map(g => g.title)));
    const after = (await a.debug('tasks')).structured.tasks.find(t => t.id === task.id);
    assert.match(after.lastResult, /Started test-agent/);
  });

  test('a shortcut (manual task) gets no alarm and stays enabled', async () => {
    const { structured: task } = await a.debug('task-save', { task: { name: 'Shortcut', agent: 'test-agent', prompt: 'x', schedule: { type: 'manual' } } });
    const { structured } = await a.debug('tasks');
    assert.ok(!structured.alarms.some(al => al.name === `task:${task.id}`));
    assert.equal(structured.tasks.find(t => t.id === task.id).enabled, true);
  });

  test('a task whose agent is not configured reports why', async () => {
    const { structured: task } = await a.debug('task-save', { task: { name: 'Bad', agent: 'nobody', prompt: 'x', schedule: { type: 'interval', minutes: 60 } } });
    await a.debug('task-run', { id: task.id });
    const t = await waitFor(async () => { const x = (await a.debug('tasks')).structured.tasks.find(t => t.id === task.id); return /Failed/.test(x.lastResult ?? '') && x; });
    assert.match(t.lastResult, /not in .*agents\.json/);
  });
});
