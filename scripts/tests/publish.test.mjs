import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { verifyReleaseAssets } from '../verify-release-assets.mjs';
import { spawnSync } from 'node:child_process';

const assets = [
  'macOS-arm64.dmg', 'macOS-x64.dmg',
  'Windows-arm64-setup.exe', 'Windows-x64-setup.exe',
  'Windows-arm64-online-setup.exe', 'Windows-x64-online-setup.exe',
].map(suffix => `TodoCue-0.1.0-${suffix}`);

function fixtureAssets(directory) {
  for (const name of assets) {
    const bytes = Buffer.from(name);
    fs.writeFileSync(path.join(directory, name), bytes);
    fs.writeFileSync(path.join(directory, `${name}.sha256`), `${createHash('sha256').update(bytes).digest('hex')}  ${name}\n`);
  }
}

for (const scenario of ['new', 'draft', 'public', 'api-error', 'upload-error']) {
  test(`publishing ${scenario}: a release becomes public only after successful upload`, { skip: process.platform === "win32" }, t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'todocue-publish-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.mkdirSync(path.join(directory, 'release-notes'));
    fs.writeFileSync(path.join(directory, 'release-notes/v0.1.0.md'), '# TodoCue v0.1.0\n');
    fs.mkdirSync(path.join(directory, 'release-assets'));
    fixtureAssets(path.join(directory, 'release-assets'));
    fs.mkdirSync(path.join(directory, 'bin'));
    const mock = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + '\\n');
if (args[0] === 'api') {
  if (process.env.SCENARIO === 'public') console.log('false');
  else if (process.env.SCENARIO === 'draft') console.log('true');
  else { console.error(process.env.SCENARIO === 'api-error' ? 'HTTP 403' : 'HTTP 404'); process.exit(1); }
}
if (args[1] === 'upload' && process.env.SCENARIO === 'upload-error') process.exit(1);
`;
    fs.writeFileSync(path.join(directory, 'bin/gh'), mock, { mode: 0o755 });
    const result = spawnSync('bash', [path.resolve(import.meta.dirname, '../ci-publish-release.sh')], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, PATH: `${directory}/bin:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'example/todocue', RELEASE_VERSION: '0.1.0', GITHUB_REF_NAME: 'v0.1.0',
        CALLS: path.join(directory, 'calls.jsonl'), SCENARIO: scenario },
    });
    const calls = fs.readFileSync(path.join(directory, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const published = calls.some(args => args[1] === 'edit' && args.includes('--draft=false'));
    assert.equal(published, ['new', 'draft'].includes(scenario), result.stderr);
    assert.equal(result.status === 0, published, result.stderr);
    if (published) {
      const upload = calls.find(args => args[1] === 'upload');
      for (const file of [...assets, 'SHA256SUMS']) assert.ok(upload.includes(`release-assets/${file}`));
      assert.ok(calls.findIndex(args => args[1] === 'upload') < calls.findIndex(args => args[1] === 'edit'));
      if (scenario === 'new') assert.ok(calls.find(args => args[1] === 'create').includes('--draft'));
    }
    if (['public', 'api-error'].includes(scenario)) assert.equal(calls.length, 1);
  });
}

test('release checksums include both Windows variants for both architectures', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'todocue-assets-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fixtureAssets(directory);
  assert.deepEqual(verifyReleaseAssets(directory, '0.1.0').sort(), [...assets].sort());
  const lines = fs.readFileSync(path.join(directory, 'SHA256SUMS'), 'utf8').trim().split('\n');
  assert.deepEqual(lines.sort(), assets.map(name => `${createHash('sha256').update(name).digest('hex')}  ${name}`).sort());
});

for (const scenario of ['missing-windows', 'missing-online', 'tampered-online', 'tampered-mac']) {
  test(`asset verification refuses ${scenario} before publishing`, t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'todocue-assets-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fixtureAssets(directory);
    if (scenario === 'missing-windows') fs.unlinkSync(path.join(directory, 'TodoCue-0.1.0-Windows-arm64-setup.exe'));
    else if (scenario === 'missing-online') fs.unlinkSync(path.join(directory, 'TodoCue-0.1.0-Windows-x64-online-setup.exe'));
    else if (scenario === 'tampered-online') fs.appendFileSync(path.join(directory, 'TodoCue-0.1.0-Windows-arm64-online-setup.exe'), 'tampered');
    else fs.appendFileSync(path.join(directory, 'TodoCue-0.1.0-macOS-arm64.dmg'), 'tampered');
    assert.throws(() => verifyReleaseAssets(directory, '0.1.0'));
    assert.equal(fs.existsSync(path.join(directory, 'SHA256SUMS')), false);
  });
}
