'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm, writeFile, stat, readFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { launchInstaller, cleanPreviousUpdater } = require('../../../src/main/update-install.cjs');

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'slate-install-test-'));
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:3}));
  const directory = path.join(root, 'new release');
  await mkdir(directory);
  await mkdir(path.join(root, 'windows'));
  await writeFile(path.join(root, 'windows', 'SlateRandom.Updater.exe'), 'test helper');
  const zipPath = path.join(directory, 'update.zip');
  await writeFile(zipPath, 'download');
  return { root, download: { directory, zipPath, sha256: 'a'.repeat(64) } };
}

test('the installer receives explicit permission only after it reports READY across the pipe', async t => {
  const {root, download} = await fixture(t);
  let finished, worker;
  const run = (_, args, options) => {
    const child = spawn(process.execPath, ['-e', `
      process.stdout.write('REA');
      setImmediate(() => process.stdout.write('DY\\r\\n'));
      let message = '';
      process.stdin.setEncoding('utf8').on('data', chunk => { message += chunk; });
      process.stdin.on('end', () => require('node:fs').writeFileSync('approval', message));
    `], options);
    finished = once(child, 'exit');
    worker = child;
    return child;
  };
  await launchInstaller(download, new AbortController().signal, { resources: root, run });
  worker.ref();
  assert.equal((await finished)[0], 0);
  assert.equal(await readFile(path.join(download.directory, 'approval'), 'utf8'), 'INSTALL\n');
});

test('a failed readiness check leaves the application running and removes the downloaded package', async t => {
  const {root, download} = await fixture(t);
  const run = (_, args, options) => spawn(process.execPath, ['-e', `console.error('Archive refused');process.exitCode=1`], options);
  await assert.rejects(launchInstaller(download, new AbortController().signal, { resources: root, run }), /Archive refused/);
  await assert.rejects(stat(download.directory), { code: 'ENOENT' });
});

test('cleanup after restart never recurses into adjacent files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'SlateRandom-update-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const helper = path.join(root, 'SlateRandom.Updater.exe');
  await writeFile(helper, 'updater');
  await writeFile(path.join(root, 'other'), 'keep');
  await cleanPreviousUpdater('../' + path.basename(root));
  assert.equal(await readFile(helper, 'utf8'), 'updater');
  await assert.rejects(cleanPreviousUpdater(path.basename(root)), { code: 'ENOTEMPTY' });
  assert.equal(await readFile(path.join(root, 'other'), 'utf8'), 'keep');
  await assert.rejects(stat(helper), {code:'ENOENT'});
});
