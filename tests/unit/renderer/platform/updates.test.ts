import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assetNames } from '../../../../src/shared/updates.mjs';
import type { StorageLike } from '../../../../src/renderer/platform/ports';
import { checkLiteUpdate, downloadLiteUpdate, readUpdateSource, rememberUpdateSource, type LiteUpdate } from '../../../../src/renderer/platform/updates';

const bytes = new TextEncoder().encode('<!doctype html><title>岩选 Lite</title>');
const version = '1.12.0';
const names = assetNames(version);
const asset = { name: names.lite, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
const release: LiteUpdate = { version, notes: '新版', available: true, size: bytes.length, asset };

function streamed(...chunks: Uint8Array[]) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  }));
}

test('更新源独立持久化，拒绝任意地址，存储不可用时仍能选择直连', () => {
  const items = new Map([['rollcall-studio:v1', '班级数据']]);
  const storage: StorageLike = { getItem: key => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) };
  rememberUpdateSource('ghproxy.net', storage);
  assert.equal(readUpdateSource(storage), 'ghproxy.net');
  assert.equal(items.get('rollcall-studio:v1'), '班级数据');
  assert.equal(readUpdateSource({ ...storage, getItem: () => 'https://untrusted.example' }), 'github');
  const denied = () => { throw Error('denied'); };
  const blocked = { getItem: denied, setItem: denied };
  rememberUpdateSource('ghfast.top', blocked);
  assert.equal(readUpdateSource(blocked), 'github');
});

test('Lite 跨站请求被拒时给出提示，不发送身份信息或自动改用其他源', async () => {
  const requests: string[] = [];
  const check = checkLiteUpdate('ghfast.top', '1.2.0', new AbortController().signal, async (url, init) => {
    requests.push(String(url));
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.equal(init?.body, undefined);
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(check, /跨站请求/);
  assert.deepEqual(requests, ['https://ghfast.top/https://github.com/DeepslateQAQ/SlateRandom/releases/latest/download/latest.json']);
});

test('Lite 不接受超限清单或含伪造签名的版本说明', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(checkLiteUpdate('github', '1.2.0', signal, async () =>
    streamed(new Uint8Array(128 * 1024), new Uint8Array([1]))), /超过 128 KiB/);
  const assets = { x64: { ...asset, name: names.x64 }, arm64: { ...asset, name: names.arm64 }, lite: asset };
  await assert.rejects(checkLiteUpdate('github', '1.2.0', signal, async () => Response.json({
    version, assets, notes: '<img src=untrusted>', signature: Buffer.alloc(64).toString('base64')
  })), /签名验证失败/);
});

test('Lite 按已检查的版本下载，逐块报告进度并保留 HTML 原始字节', async () => {
  const received: number[] = [];
  const file = await downloadLiteUpdate('dl.github.lixiaotuan.cn', release, new AbortController().signal,
    progress => received.push(progress.received), async url => {
      assert.equal(String(url), `https://dl.github.lixiaotuan.cn/https://github.com/DeepslateQAQ/SlateRandom/releases/download/v${version}/${names.lite}`);
      return streamed(bytes.subarray(0, 4), bytes.subarray(4));
    });
  assert.deepEqual(received, [4, bytes.length]);
  assert.deepEqual(file.bytes, bytes);
  assert.equal(file.name, 'SlateRandom-Lite.html');
  assert.match(file.mime, /^text\/html/);
});

test('Lite 拒绝同长度篡改、截断和没有长度头的超限下载', async () => {
  const get = (...chunks: Uint8Array[]) => downloadLiteUpdate('github', release, new AbortController().signal,
    () => {}, async () => streamed(...chunks));
  const tampered = bytes.slice();
  tampered[0] ^= 1;
  await assert.rejects(get(tampered), /SHA-256/);
  await assert.rejects(get(bytes.subarray(1)), /大小/);
  await assert.rejects(get(bytes, new Uint8Array([1])), /大小/);
});

test('Lite 取消下载时关闭未读完的数据流，不生成可保存的文件', async () => {
  const task = new AbortController();
  let closed = false;
  const result = downloadLiteUpdate('github', release, task.signal, () => task.abort(), async () =>
    new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes.subarray(0, 4)); },
      cancel() { closed = true; }
    })));
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(closed, true);
});
