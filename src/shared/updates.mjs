// Shared by the release signer, the Electron main process, and the offline Lite page.
export const SOURCES = Object.freeze(['github', 'ghfast.top', 'ghproxy.net', 'dl.github.lixiaotuan.cn']);
const RELEASES = 'https://github.com/DeepslateQAQ/SlateRandom/releases/';
const PUBLIC_KEY = '4xYGf03tPpgniTbVPbMzzXym9OAv4LFcHolqkEoOp0k=';
const STABLE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

function versionParts(value) {
  if (typeof value !== 'string' || !STABLE.test(value)) throw Error('更新版本号无效。');
  return value.split('.').map(Number);
}

export function compareVersions(a, b) {
  const left = versionParts(a), right = versionParts(b);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function releaseUrl(source, suffix) {
  if (!SOURCES.includes(source)) throw Error('不支持此更新源。');
  const direct = RELEASES + suffix;
  return source === 'github' ? direct : `https://${source}/${direct}`;
}

export function manifestUrl(source) {
  return releaseUrl(source, 'latest/download/latest.json');
}

export function assetNames(version) {
  versionParts(version);
  return {
    x64: `SlateRandom-${version}-windows-x64.zip`,
    arm64: `SlateRandom-${version}-windows-arm64.zip`,
    lite: 'SlateRandom-Lite.html'
  };
}

export function assetUrl(source, version, name) {
  if (!Object.values(assetNames(version)).includes(name)) throw Error('更新文件名与版本不符。');
  return releaseUrl(source, `download/v${version}/${name}`);
}

function decode(value) {
  return Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
}

// Only the signed fields, in a fixed order, ever reach the caller. Mirrors can
// neither redirect the updater to an arbitrary filename nor replace a checksum.
export function manifestPayload(value) {
  const { version, notes, assets } = value ?? {};
  const names = assetNames(version);
  if (typeof notes !== 'string' || notes.length > 30000) throw Error('更新说明无效或过长。');
  const files = {};
  for (const [key, name] of Object.entries(names)) {
    const file = assets?.[key];
    const limit = (key === 'lite' ? 16 : 512) * 1024 * 1024;
    if (file?.name !== name || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > limit ||
        typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw Error('更新清单中的文件信息无效。');
    files[key] = { name, size: file.size, sha256: file.sha256 };
  }
  return { version, notes, assets: files };
}

export async function verifyManifest(value, publicKeyBytes = decode(PUBLIC_KEY)) {
  const payload = manifestPayload(value);
  const signature = value.signature;
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) throw Error('更新清单缺少有效的签名。');
  if (!globalThis.crypto?.subtle) throw Error('当前环境不支持验证更新签名。');
  const key = await crypto.subtle.importKey('raw', publicKeyBytes, 'Ed25519', false, ['verify']);
  const message = new TextEncoder().encode(JSON.stringify(payload));
  if (!await crypto.subtle.verify('Ed25519', key, decode(signature), message)) throw Error('更新签名验证失败，请更换更新源后重试。');
  return payload;
}
