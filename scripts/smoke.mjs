#!/usr/bin/env node
// Real local HTTP + CLI + MCP processes against a disposable persistent database.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { startRuntime, TodoCueClient } from '../packages/server/dist/index.js';
import { CreateTaskInput, UpdateTaskInput } from '../packages/shared/dist/index.js';
import { MemoryNotifier } from '../packages/engine/dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'todocue-smoke-'));
const cliEntry = path.join(root, 'packages/cli/dist/index.js');
const env = { ...process.env, TODOCUE_HOME: home, TODOCUE_TZ: 'Asia/Shanghai' };
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const run = promisify(execFile);
let rt;
let mcp;
const abort = new AbortController();
let stream;
async function cli(...args) {
  const result = await run(process.execPath, [cliEntry, '--json', ...args], { env, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(result.stdout);
}
async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out waiting for runtime event');
}
try {
  const notifier = new MemoryNotifier();
  rt = await startRuntime({ home, port: 0, notifier, logger: silent });
  let client = new TodoCueClient({ baseUrl: rt.baseUrl, token: rt.token });
  const events = [];
  stream = client.events((event) => events.push(event), { signal: abort.signal }).catch(() => {});
  await until(() => events.some((event) => event.type === 'runtime.started'));

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1sAAAAASUVORK5CYII=', 'base64');
  const first = path.join(home, '图片 one.png'), second = path.join(home, 'notes.txt');
  await fs.writeFile(first, png); await fs.writeFile(second, '图文资料\n');
  const created = await cli('add', 'CLI 图文冒烟', '--date', 'today', '--attach', first, '--attach', second);
  assert.equal(created.task.attachments.length, 2);
  await fs.unlink(first);
  const saved = path.join(home, 'download.png');
  await cli('attachments', 'save', created.task.id, created.task.attachments[0].id, saved);
  assert.deepEqual(await fs.readFile(saved), png);
  await assert.rejects(cli('attachments', 'save', created.task.id, created.task.attachments[0].id, saved));
  assert.deepEqual(await fs.readFile(saved), png, 'download must not overwrite existing files');
  console.log('PASS CLI create with multiple attachments, download and overwrite protection');

  mcp = spawn(process.execPath, [cliEntry, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let id = 0;
  const lines = createInterface({ input: mcp.stdout });
  lines.on('line', (line) => {
    const response = JSON.parse(line);
    if (response.id == null) return;
    const waiter = waiting.get(response.id);
    if (!waiter) return;
    waiting.delete(response.id); clearTimeout(waiter.timer);
    response.error ? waiter.reject(new Error(JSON.stringify(response.error))) : waiter.resolve(response.result);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { waiting.delete(current); reject(new Error(`MCP timed out: ${method}`)); }, 10_000);
    waiting.set(current, { resolve, reject, timer });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: current, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'todocue-smoke', version: '1.0.0' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const definitions = (await rpc('tools/list', {})).tools;
  const tools = definitions.map((tool) => tool.name);
  const fields = await fs.readFile(path.join(root, 'skills/todocue/references/task-fields.md'), 'utf8');
  for (const [name, schema, extra] of [['todocue_create_task', CreateTaskInput, 'idempotencyKey'], ['todocue_update_task', UpdateTaskInput, 'id']]) {
    const input = definitions.find((tool) => tool.name === name).inputSchema;
    assert.deepEqual(Object.keys(input.properties).sort(), [...Object.keys(schema.shape), extra].sort());
    for (const key of Object.keys(schema.shape)) assert(fields.includes('`' + key + '`'), 'missing skill field: ' + key);
  }
  console.log('PASS task skill field reference and MCP input schemas match create and edit');
  for (const name of ['add', 'list', 'get', 'remove']) assert(tools.includes(`todocue_${name}_attachment${['add', 'list'].includes(name) ? 's' : ''}`));
  const call = async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args });
    assert(!result.isError, result.content?.[0]?.text);
    return result;
  };
  const resultData = (result) => result.structuredContent ?? JSON.parse(result.content[0].text);
  const mcpCreated = resultData(await call('todocue_create_task', { title: 'MCP 图文冒烟', attachments: [{ name: 'pixel.png', mediaType: 'image/png', dataBase64: png.toString('base64') }] }));
  const mcpId = mcpCreated.task.id;
  const added = resultData(await call('todocue_add_attachments', { id: mcpId, paths: [saved, second], idempotencyKey: 'smoke-files' }));
  assert.equal(added.task.attachments.length, 3);
  const replay = resultData(await call('todocue_add_attachments', { id: mcpId, paths: [saved, second], idempotencyKey: 'smoke-files' }));
  assert.deepEqual(replay, added);
  const read = await call('todocue_get_attachment', { id: mcpId, attachmentId: added.task.attachments[0].id });
  assert.equal(read.content[1].type, 'image'); assert.equal(read.content[1].data, png.toString('base64'));
  await call('todocue_remove_attachment', { id: mcpId, attachmentId: added.task.attachments[1].id, expectedVersion: 2 });
  assert.equal(resultData(await call('todocue_list_attachments', { id: mcpId })).attachments.length, 2);
  console.log('PASS MCP initialize, discover, create, multi-file upload, retry, image read and remove');

  const when = new Date(Date.now() + 86_400_000).toISOString();
  const updated = (await cli('edit', created.task.id, '--title', '更新附件和优先级', '--priority', 'high', '--estimate', '25',
    '--remind', when, '--remove-attachment', created.task.attachments[1].id, '--attach', second, '--expect', String(created.task.version))).task;
  assert.equal(updated.priority, 'high'); assert.equal(updated.reminderAt, when);
  assert.equal(updated.estimateMinutes, 25); assert.equal(updated.attachments.length, 2);
  assert(!updated.attachments.some(file => file.id === created.task.attachments[1].id));
  const normal = resultData(await call('todocue_update_task', { id: updated.id, priority: 'none', expectedVersion: updated.version })).task;
  assert.equal(normal.priority, 'none'); assert.equal(normal.reminderAt, when);
  await assert.rejects(cli('edit', updated.id, '--clear-estimate', '--expect', String(updated.version)));
  const cleared = (await cli('edit', updated.id, '--clear-estimate', '--expect', String(normal.version))).task;
  assert.equal(cleared.estimateMinutes, null); assert.equal(cleared.reminderAt, when);
  assert.equal(cleared.scheduledDate, created.task.scheduledDate);
  console.log('PASS CLI and MCP priority changes, reminder, attachment replacement, version guard and estimate clearing');

  const taskCount = (await client.listTasks()).tasks.length;
  const periodicCli = (await cli('periodic', 'add', 'CLI 活动提醒', '--every', '30m', '--idempotency-key', 'periodic-cli')).reminder;
  assert.deepEqual(periodicCli.weekdays, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(periodicCli.windows, [{ start: '09:00', end: '18:00' }]);
  assert.equal(periodicCli.timezone, (await client.context()).timezone);
  assert(periodicCli.nextFireAt);
  for (const name of ['create_periodic_reminder', 'list_periodic_reminders', 'get_periodic_reminder', 'update_periodic_reminder', 'periodic_action']) {
    assert(tools.includes(`todocue_${name}`));
  }
  const periodicInput = { title: 'MCP 喝水提醒', intervalMinutes: 30, weekdays: [1, 3, 6], mode: 'after_completion', idempotencyKey: 'periodic-mcp' };
  const periodicMcp = resultData(await call('todocue_create_periodic_reminder', periodicInput)).reminder;
  assert.equal(resultData(await call('todocue_create_periodic_reminder', periodicInput)).reminder.id, periodicMcp.id);
  assert.equal((await cli('periodic', 'show', periodicMcp.id)).reminder.summary, periodicMcp.summary);
  const periodicEdited = resultData(await call('todocue_update_periodic_reminder', {
    id: periodicMcp.id, intervalMinutes: 60, expectedVersion: periodicMcp.version, idempotencyKey: 'periodic-edit',
  })).reminder;
  const periodicPaused = resultData(await call('todocue_periodic_action', {
    id: periodicMcp.id, action: 'pause_today', expectedVersion: periodicEdited.version, idempotencyKey: 'periodic-pause',
  })).reminder;
  assert.equal(periodicPaused.state, 'paused_today');
  assert.equal((await client.listTasks()).tasks.length, taskCount, 'periodic rules must not create tasks/calendar input');
  assert.equal((await cli('periodic', 'list')).reminders.length, 2);
  console.log('PASS periodic CLI/MCP one-call creation, shared defaults, retry, versioned edit and pause without tasks');

  await client.updateTask(created.task.id, { reminderAt: new Date(Date.now() - 1000).toISOString() });
  await rt.scheduler.tick();
  await until(() => events.some((event) => event.type === 'reminder.fired' && event.related?.taskId === created.task.id));
  assert(notifier.delivered.some((item) => item.taskId === created.task.id));
  assert.equal(events.filter((event) => event.type === 'reminder.fired' && event.related?.taskId === created.task.id).length, 1);
  console.log('PASS scheduler → system notification sink + SSE Cue event');

  const viaCli = (await cli('add', 'CLI 删除冒烟', '--date', 'today', '--remind', '+1h')).task;
  const deletedByCli = await cli('delete', viaCli.id, '--expect', String(viaCli.version));
  assert.equal(deletedByCli.deleted, true); assert.equal(deletedByCli.task.id, viaCli.id);
  await assert.rejects(cli('show', viaCli.id));
  const viaMcp = resultData(await call('todocue_create_task', { title: 'MCP 删除冒烟' })).task;
  assert(tools.includes('todocue_delete_task'));
  assert.equal(resultData(await call('todocue_delete_task', { id: viaMcp.id })).deleted, true);
  await assert.rejects(client.getTask(viaMcp.id));
  await until(() => [viaCli.id, viaMcp.id].every((taskId) => events.some((event) => event.type === 'task.deleted' && event.id === taskId)));
  assert.equal((await client.listReminders({ taskId: viaCli.id })).reminders.length, 0);
  console.log('PASS CLI and MCP delete, reminder cleanup and SSE task.deleted');

  abort.abort(); await stream; mcp.stdin.end(); mcp.kill(); mcp = undefined;
  const exported = await client.export();
  assert.equal(exported.attachments.length, 4);
  await rt.stop(); rt = undefined;
  rt = await startRuntime({ home, port: 0, notifier, logger: silent });
  client = new TodoCueClient({ baseUrl: rt.baseUrl, token: rt.token });
  assert.equal((await cli('show', mcpId)).task.attachments.length, 2);
  assert.equal((await client.getAttachment(created.task.id, created.task.attachments[0].id)).dataBase64, png.toString('base64'));
  assert.deepEqual((await client.export()).attachments, exported.attachments);
  assert.deepEqual((await cli('periodic', 'show', periodicMcp.id)).reminder, periodicPaused);
  assert.equal((await client.export()).periodicReminders.length, 2);
  console.log('PASS persistent runtime restart, original-file removal and full export round-trip');
} finally {
  abort.abort(); if (stream) await stream;
  mcp?.stdin.end(); mcp?.kill();
  if (rt) await rt.stop();
  await fs.rm(home, { recursive: true, force: true });
}
