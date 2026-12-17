'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { SOURCES, assetNames, assetUrl, manifestUrl, compareVersions, verifyManifest } = require('../../../src/shared/updates.mjs');

test('all download sources use release files directly and keep paths pinned to this project', () => {
  const version = '1.2.3', root = 'https://github.com/DeepslateQAQ/SlateRandom/releases/';
  for (const source of ['github', 'ghfast.top', 'ghproxy.net', 'dl.github.lixiaotuan.cn']) {
    assert.ok(SOURCES.includes(source));
    const prefix = source === 'github' ? '' : `https://${source}/`;
    assert.equal(manifestUrl(source), prefix + root + 'latest/download/latest.json');
    for (const name of ['SlateRandom-1.2.3-windows-x64.zip', 'SlateRandom-1.2.3-windows-arm64.zip', 'SlateRandom-Lite.html']) {
      assert.equal(assetUrl(source, version, name), prefix + root + 'download/v1.2.3/' + name);
    }
  }
  assert.throws(() => manifestUrl('ghfast.top.example.org'));
  assert.throws(() => assetUrl('github', version, '../malicious.zip'));
  assert.throws(() => assetUrl('github', '../releases', 'SlateRandom-Lite.html'));
});

test('updates compare stable versions numerically and disallow ambiguous versions', () => {
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  assert.ok(compareVersions('1.1.19', '1.1.20') < 0);
  assert.equal(compareVersions('1.1.1', '1.1.1'), 0);
  for (const invalid of ['1.2.0-beta', 'v1.1.2', '1.1.02', '1.2', '1.1.2/../3']) assert.throws(() => compareVersions(invalid, '1.1.1'));
});

test('mirrors cannot substitute release notes, version, download hash, size or architecture', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const version = '1.10.0', assets = {};
  for (const [key, name] of Object.entries(assetNames(version))) assets[key] = { name, size: 42, sha256: 'a'.repeat(64) };
  const payload = { version, notes: '更新说明', assets };
  const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64');
  const manifest = { ...payload, signature };
  assert.deepEqual(await verifyManifest(manifest, raw), payload);
  await assert.rejects(verifyManifest(manifest), /签名/);
  await assert.rejects(verifyManifest({ ...manifest, notes: '伪造' }, raw), /签名/);
  await assert.rejects(verifyManifest({ ...manifest, version: '2.0.0' }, raw));
  for (const change of [{ name: assets.arm64.name }, { size: 99 }, { sha256: 'b'.repeat(64) }]) {
    const replaced = { ...assets, x64: { ...assets.x64, ...change } };
    await assert.rejects(verifyManifest({ ...manifest, assets: replaced }, raw));
  }
});
