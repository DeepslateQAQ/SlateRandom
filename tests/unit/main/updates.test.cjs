'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createUpdateService } = require('../../../src/main/updates.cjs');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const publicKeyBytes = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
const x64 = Buffer.from('x64 package'), arm64 = Buffer.from('arm64 package');
const releases = 'https://github.com/DeepslateQAQ/SlateRandom/releases/';
const version = '1.10.0';

function manifest(tag = version) {
  function asset(name, bytes) {
    return { name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
  const payload = { version: tag, notes: '改进抽选体验', assets: {
    x64: asset(`SlateRandom-${tag}-windows-x64.zip`, x64),
    arm64: asset(`SlateRandom-${tag}-windows-arm64.zip`, arm64),
    lite: asset('SlateRandom-Lite.html', Buffer.from('<html></html>'))
  } };
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64');
  return { ...payload, signature };
}

async function fixture(t, fetch, options) {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-update-test-'));
  t.after(() => fs.rm(temporaryDirectory, { recursive: true, force: true }));
  const service = createUpdateService({ version: '1.9.1', arch: 'x64', publicKeyBytes, temporaryDirectory, fetch, ...options });
  return { service, temporaryDirectory };
}

function chunks(parts, size) {
  const body = new ReadableStream({ start(controller) {
    for (const part of parts) controller.enqueue(part);
    controller.close();
  } });
  return new Response(body, { headers: size === undefined ? {} : { 'Content-Length': String(size) } });
}

function redirect(location) {
  return new Response(null, { status: 302, headers: { location } });
}

test('a signed mirror check selects the right architecture and streams the verified file to a private directory', async t => {
  const release = manifest(), data = Buffer.from(JSON.stringify(release));
  const split = data.indexOf('抽') + 1;
  const mirror = 'https://ghfast.top/', tagged = `${releases}download/v${version}/`;
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/asset?token=public';
  const replies = [
    redirect(`${mirror}${tagged}latest.json`), redirect(`${tagged}latest.json`),
    chunks([data.subarray(0, split), data.subarray(split)], data.length), redirect(cdn),
    chunks([arm64.subarray(0, 3), arm64.subarray(3, 6), arm64.subarray(6)], arm64.length)
  ];
  const requests = [];
  const { service, temporaryDirectory } = await fixture(t, (url, options) => {
    requests.push({ url, options });
    return replies.shift();
  }, { arch: 'arm64' });
  assert.deepEqual(await service.check('ghfast.top'), { version, notes: release.notes, size: arm64.length, available: true });
  const progress = [];
  const saved = await service.download('ghfast.top', version, event => progress.push(event));
  service.cancel();
  assert.deepEqual(requests.map(item => item.url), [
    `${mirror}${releases}latest/download/latest.json`, `${mirror}${tagged}latest.json`, `${tagged}latest.json`,
    `${mirror}${tagged}${release.assets.arm64.name}`, cdn
  ]);
  for (const { options } of requests) {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    const headers = new Headers(options.headers);
    assert.equal(headers.has('authorization') || headers.has('cookie'), false);
  }
  assert.equal(path.dirname(saved.directory), temporaryDirectory);
  assert.match(path.basename(saved.directory), /^SlateRandom-update-[A-Za-z0-9]{6}$/);
  assert.equal(path.dirname(saved.zipPath), saved.directory);
  assert.deepEqual(await fs.readFile(saved.zipPath), arm64);
  assert.equal(saved.sha256, release.assets.arm64.sha256);
  assert.deepEqual(progress[0], { received: 3, total: arm64.length });
  assert.deepEqual(progress.at(-1), { received: arm64.length, total: arm64.length });
});

test('only the latest successful check authorizes the matching newer release and source', async t => {
  let next = manifest(), calls = 0;
  const { service } = await fixture(t, () => { calls++; return Response.json(next); });
  await assert.rejects(service.check('https://example.org/'), /更新源/);
  await assert.rejects(service.download('github', version), /检查更新/);
  assert.equal(calls, 0);
  await service.check('github');
  await assert.rejects(service.download('ghproxy.net', version), /检查更新/);
  await assert.rejects(service.download('github', '../1.10.0'), /检查更新/);
  await assert.rejects(service.download('github', '1.11.0'), /检查更新/);
  assert.equal(calls, 1);
  next.notes = '被修改的说明';
  await assert.rejects(service.check('github'), /签名/);
  await assert.rejects(service.download('github', version), /检查更新/);
  for (const tag of ['1.9.1', '1.9.0']) {
    next = manifest(tag);
    assert.equal((await service.check('github')).available, false);
    await assert.rejects(service.download('github', tag), /检查更新/);
  }
  assert.equal(calls, 4);
});

test('a mirror cannot redirect requests to unrelated URLs, embedded credentials, APIs or untrusted hosts', async t => {
  let target, calls = 0;
  const { service } = await fixture(t, () => { calls++; return redirect(target); });
  for (target of ['http://release-assets.githubusercontent.com/file', 'https://token@objects.githubusercontent.com/file',
    'https://release-assets.githubusercontent.com:8443/file', '//github.com.example.org/file', 'https://api.github.com/repos/example',
    'https://github.com/login', 'https://ghproxy.net/https://example.org/file', 'file:///C:/update.zip']) {
    calls = 0;
    await assert.rejects(service.check('ghproxy.net'), /跳转地址/);
    assert.equal(calls, 1, target);
  }
  target = `${releases}latest/download/latest.json`;
  await assert.rejects(service.check('github'), /跳转次数/);
});

test('the manifest byte limit applies before parsing, even for an unbounded chunked response', async t => {
  let next;
  const { service } = await fixture(t, () => next);
  const data = Buffer.from(JSON.stringify(manifest()));
  const padding = Buffer.alloc(128 * 1024 - data.length, 32);
  next = chunks([data, padding]);
  assert.equal((await service.check('github')).available, true);
  next = chunks([data], 128 * 1024 + 1);
  await assert.rejects(service.check('github'), /128 KiB/);
  let canceled = false;
  next = new Response(new ReadableStream({
    start(controller) { controller.enqueue(data); controller.enqueue(padding); controller.enqueue(Buffer.from(' ')); },
    cancel() { canceled = true; }
  }));
  await assert.rejects(service.check('github'), /128 KiB/);
  assert.equal(canceled, true);
  next = new Response('<html>mirror error</html>');
  await assert.rejects(service.check('github'), /清单格式/);
});

test('bad length, truncation, overflow, digest mismatch and partial HTTP responses leave no update files', async t => {
  let response = Response.json(manifest());
  const { service, temporaryDirectory } = await fixture(t, () => response);
  await service.check('github');
  for (const [reply, reason] of [
    [chunks([x64], x64.length + 1), /大小/],
    [chunks([x64], 'not-a-number'), /大小/],
    [chunks([x64.subarray(0, -1)]), /大小/],
    [chunks([x64, Buffer.from('extra')], x64.length), /大小/],
    [chunks([Buffer.alloc(x64.length)]), /SHA-256/],
    [new Response(x64, { status: 206 }), /206/],
    [redirect('https://example.org/update.zip'), /跳转地址/]
  ]) {
    response = reply;
    const progress = [];
    await assert.rejects(service.download('github', version, event => progress.push(event)), reason);
    assert.ok(progress.every(event => event.received < event.total));
    assert.deepEqual(await fs.readdir(temporaryDirectory), []);
  }
});

test('an interrupted stream cleans up after the file has been written and closed', async t => {
  let stream;
  const { service, temporaryDirectory } = await fixture(t, url => url.endsWith('latest.json') ? Response.json(manifest()) :
    new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(x64.subarray(0, 4)); } })));
  await service.check('github');
  await assert.rejects(service.download('github', version, () => stream.error(Error('connection lost'))), /连接中断/);
  assert.deepEqual(await fs.readdir(temporaryDirectory), []);
});

test('checks and downloads exclude each other, abort stalled requests, and allow retry without removing user files', async t => {
  const started = Promise.withResolvers(), written = Promise.withResolvers();
  let stopped = false;
  let respond = signal => { started.resolve(signal); return new Promise(() => {}); };
  const { service, temporaryDirectory } = await fixture(t, (_url, { signal }) => respond(signal));
  const original = path.join(temporaryDirectory, 'existing.txt');
  await fs.writeFile(original, '保留');
  const check = service.check('github');
  const signal = await started.promise;
  await assert.rejects(service.check('github'), /正在/);
  await assert.rejects(service.download('github', version), /正在/);
  service.cancel();
  await assert.rejects(check, /取消/);
  assert.equal(signal.aborted, true);
  respond = () => Response.json(manifest());
  await service.check('github');
  respond = () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(x64.subarray(0, 2)); },
    cancel() { stopped = true; }
  }));
  const download = service.download('github', version, written.resolve);
  await written.promise;
  await assert.rejects(service.check('github'), /正在/);
  await assert.rejects(service.download('github', version), /正在/);
  service.cancel();
  await assert.rejects(download, /取消/);
  assert.equal(stopped, true);
  assert.deepEqual(await fs.readdir(temporaryDirectory), ['existing.txt']);
  assert.equal(await fs.readFile(original, 'utf8'), '保留');
  respond = () => new Response(x64);
  const saved = await service.download('github', version);
  assert.deepEqual(await fs.readFile(saved.zipPath), x64);
});

test('the idle timeout interrupts a blocked stream read and removes the unfinished download', async t => {
  const waiting = Promise.withResolvers();
  let stopped = false;
  const { service, temporaryDirectory } = await fixture(t, url => url.endsWith('latest.json') ? Response.json(manifest()) :
    new Response(new ReadableStream({ pull() { waiting.resolve(); }, cancel() { stopped = true; } }, { highWaterMark: 0 })));
  await service.check('github');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const download = service.download('github', version);
  await waiting.promise;
  t.mock.timers.tick(30001);
  await assert.rejects(download, /超时/);
  assert.equal(stopped, true);
  assert.deepEqual(await fs.readdir(temporaryDirectory), []);
});
