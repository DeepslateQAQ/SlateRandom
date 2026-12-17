'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const MAX_MANIFEST_BYTES = 128 * 1024;
const RELEASE_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function redirectTarget(location, current, initial) {
  const next = location && URL.parse(location, current);
  if (next && next.protocol === 'https:' && !next.port && !next.username && !next.password) {
    if (RELEASE_HOSTS.has(next.hostname)) return next.href;
    // GitHub resolves latest/download to the tagged release. Mirrors may keep
    // the GitHub URL prefix or hand that same resource back to GitHub.
    if (next.origin === initial.origin || next.origin === 'https://github.com') {
      const prefix = /^\/https:\/\/github\.com\//;
      const requested = initial.pathname.replace(prefix, '/');
      const target = next.pathname.replace(prefix, '/').replace(
        /\/releases\/download\/v\d+\.\d+\.\d+\/latest\.json$/, '/releases/latest/download/latest.json');
      if (target === requested) return next.href;
    }
  }
  throw Error('更新源返回了不安全的跳转地址，请更换更新源。');
}

function discard(body) {
  // An errored stream rejects cancel with its original error.
  body?.cancel().catch(() => {});
}

async function request(url, { fetchImpl, signal }) {
  signal.throwIfAborted();
  const initial = new URL(url);
  const options = { signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
    cache: 'no-store', headers: { 'Accept-Encoding': 'identity' } };
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', abort);
  try {
    for (let redirects = 0; ; redirects++) {
      let response;
      try { response = await Promise.race([fetchImpl(url, options), stopped.promise]); }
      catch (cause) { throw Error('无法连接更新源，请检查网络或更换更新源。', { cause }); }
      if (response.status === 200 && response.body) return response;
      discard(response.body);
      if (!REDIRECTS.has(response.status)) throw Error(`更新源请求失败（HTTP ${response.status}），请稍后重试或更换更新源。`);
      if (redirects >= 5) throw Error('更新源跳转次数过多，请更换更新源。');
      url = redirectTarget(response.headers.get('location'), url, initial);
    }
  } finally { signal.removeEventListener('abort', abort); }
}

async function receive(url, task, expectedSize, consume) {
  const { signal, idle } = task;
  const response = await request(url, task);
  const reader = response.body.getReader();
  const abort = () => discard(reader);
  signal.addEventListener('abort', abort);
  let complete = false;
  try {
    const length = response.headers.get('content-length');
    const declared = length === null ? null : Number(length);
    const limit = expectedSize ?? MAX_MANIFEST_BYTES;
    const sizeError = expectedSize === null ? '更新清单大小无效或超过 128 KiB。' : '更新包大小与清单不符，请重新下载。';
    if (length !== null && (!/^\d+$/.test(length) || declared > limit || (expectedSize !== null && declared !== expectedSize))) {
      throw Error(sizeError);
    }
    let received = 0;
    while (true) {
      signal.throwIfAborted();
      let part;
      try { part = await reader.read(); }
      catch (cause) { throw Error('接收更新数据时连接中断，请重试。', { cause }); }
      signal.throwIfAborted();
      if (part.done) break;
      if (!part.value.byteLength) continue;
      received += part.value.byteLength;
      if (received > (declared ?? limit)) throw Error(sizeError);
      idle.refresh();
      await consume(part.value, received);
    }
    complete = true;
    const required = expectedSize ?? declared;
    if (required !== null && received !== required) throw Error(sizeError);
  } finally {
    signal.removeEventListener('abort', abort);
    if (!complete) discard(reader);
    reader.releaseLock();
  }
}

function fileError(cause) {
  throw Error('无法保存更新包，请检查磁盘空间和临时目录权限。', { cause });
}

function createUpdateService({ version, arch, fetch: fetchImpl = globalThis.fetch,
  temporaryDirectory = os.tmpdir(), publicKeyBytes, timeoutMs = 30000 }) {
  let active = null, checked = null;

  async function run(maxDuration, operation) {
    if (active) throw Error('正在检查或下载更新，请稍候。');
    const controller = new AbortController();
    active = controller;
    const expire = () => controller.abort(Error('更新请求超时，请检查网络或更换更新源。'));
    const idle = setTimeout(expire, timeoutMs);
    const deadline = setTimeout(expire, maxDuration);
    try { return await operation({ signal: controller.signal, idle, fetchImpl }); }
    catch (error) { throw controller.signal.reason ?? error; }
    finally {
      clearTimeout(idle);
      clearTimeout(deadline);
      active = null;
    }
  }

  function check(source) {
    return run(60000, async task => {
      checked = null;
      const { SOURCES, manifestUrl, verifyManifest, compareVersions, assetUrl } = await import('../shared/updates.mjs');
      if (!SOURCES.includes(source)) throw Error('更新源无效。');
      if (arch !== 'x64' && arch !== 'arm64') throw Error('此处理器架构暂不支持自动更新。');
      const decoder = new TextDecoder();
      let text = '';
      await receive(manifestUrl(source), task, null, bytes => { text += decoder.decode(bytes, { stream: true }); });
      let data;
      try { data = JSON.parse(text + decoder.decode()); }
      catch { throw Error('更新清单格式无效，请更换更新源。'); }
      const release = await verifyManifest(data, publicKeyBytes);
      task.signal.throwIfAborted();
      const asset = release.assets[arch];
      const available = compareVersions(release.version, version) > 0;
      if (available) checked = { source, version: release.version, asset, url: assetUrl(source, release.version, asset.name) };
      return { version: release.version, notes: release.notes, size: asset.size, available };
    });
  }

  function download(source, requestedVersion, onProgress) {
    return run(30 * 60000, async task => {
      if (!checked || source !== checked.source || requestedVersion !== checked.version) {
        throw Error('请先使用所选更新源重新检查更新。');
      }
      const { asset, url } = checked;
      const directory = await fs.mkdtemp(path.join(temporaryDirectory, 'SlateRandom-update-')).catch(fileError);
      try {
        const zipPath = path.join(directory, 'update.zip');
        const hash = crypto.createHash('sha256');
        const file = await fs.open(zipPath, 'wx', 0o600).catch(fileError);
        let lastProgress = -Infinity;
        try {
          await receive(url, task, asset.size, async (bytes, received) => {
            await file.writeFile(bytes).catch(fileError);
            task.signal.throwIfAborted();
            hash.update(bytes);
            if (onProgress && received < asset.size) {
              const now = performance.now();
              if (now - lastProgress >= 150) {
                lastProgress = now;
                onProgress({ received, total: asset.size });
              }
            }
          });
        } finally { await file.close().catch(fileError); }
        task.signal.throwIfAborted();
        const sha256 = hash.digest('hex');
        if (sha256 !== asset.sha256) throw Error('更新包 SHA-256 校验失败，请重新下载或更换更新源。');
        onProgress?.({ received: asset.size, total: asset.size });
        task.signal.throwIfAborted();
        return { directory, zipPath, sha256 };
      } catch (error) {
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
        throw error;
      }
    });
  }

  function cancel() { active?.abort(Error('已取消更新。')); }
  return Object.freeze({ check, download, cancel });
}

module.exports = { createUpdateService };
