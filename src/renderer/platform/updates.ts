import { SOURCES, assetUrl, compareVersions, manifestUrl, verifyManifest, type UpdateAsset, type UpdateSource } from '../../shared/updates.mjs';
import type { UpdateInfo, UpdateProgress } from '../desktop/types';
import type { BinaryDownload, FetchPort, StorageLike } from './ports';

const SOURCE_KEY = 'slate-update-source:v1';
const MANIFEST_LIMIT = 128 * 1024;

export function readUpdateSource(storage?: StorageLike): UpdateSource {
  try {
    const saved = (storage ?? globalThis.localStorage).getItem(SOURCE_KEY);
    return SOURCES.find(source => source === saved) ?? 'github';
  } catch { return 'github'; }
}

export function rememberUpdateSource(source: UpdateSource, storage?: StorageLike): void {
  try { (storage ?? globalThis.localStorage).setItem(SOURCE_KEY, source); }
  catch { /* The selection still applies to this session. */ }
}

type Report = (progress: UpdateProgress) => void;
export interface LiteUpdate extends UpdateInfo { asset: UpdateAsset }

async function receive(url: string, signal: AbortSignal, fetcher: FetchPort, asset?: UpdateAsset, report?: Report) {
  // The signed Lite size is capped at 16 MiB. Count decoded bytes even when
  // a mirror compresses the response or omits Content-Length entirely.
  const limit = asset?.size ?? MANIFEST_LIMIT;
  const request = AbortSignal.any([signal, AbortSignal.timeout(asset ? 120000 : 20000)]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const stop = () => { void reader?.cancel().catch(() => {}); };
  let done = false;
  try {
    request.throwIfAborted();
    const response = await fetcher(url, {
      signal: request, mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store'
    });
    reader = response.body?.getReader();
    request.throwIfAborted();
    if (response.status !== 200 || !reader) throw Error(`更新源请求失败（HTTP ${response.status}），请更换更新源。`);
    request.addEventListener('abort', stop, { once: true });
    const sizeError = asset ? '下载的文件大小与更新清单不符。' : '更新清单超过 128 KiB，请更换更新源。';
    if (Number(response.headers.get('content-length')) > limit) throw Error(sizeError);
    const bytes = new Uint8Array(limit);
    let received = 0;
    while (true) {
      const part = await reader.read();
      request.throwIfAborted();
      if (part.done) break;
      if (part.value.byteLength > limit - received) throw Error(sizeError);
      bytes.set(part.value, received);
      received += part.value.byteLength;
      report?.({ received, total: limit });
    }
    done = true;
    if (asset && received !== limit) throw Error(sizeError);
    return asset ? bytes : bytes.subarray(0, received);
  } catch (error) {
    signal.throwIfAborted();
    if (request.aborted) throw Error('更新请求超时，请检查网络或更换更新源。');
    if (error instanceof TypeError) throw Error('无法连接更新源，可能是网络不通或浏览器限制了跨站请求。');
    throw error;
  } finally {
    request.removeEventListener('abort', stop);
    if (!done) stop();
    reader?.releaseLock();
  }
}

export async function checkLiteUpdate(source: UpdateSource, current: string, signal: AbortSignal, fetcher: FetchPort = fetch): Promise<LiteUpdate> {
  const bytes = await receive(manifestUrl(source), signal, fetcher);
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw Error('更新清单格式无效，请更换更新源。'); }
  const release = await verifyManifest(data).catch((error: unknown) => {
    if (error instanceof DOMException) throw Error('此浏览器无法验证更新签名，请升级浏览器或从官方发布页下载。');
    throw error;
  });
  signal.throwIfAborted();
  const { version, notes, assets: { lite: asset } } = release;
  return { version, notes, asset, size: asset.size, available: compareVersions(version, current) > 0 };
}

export async function downloadLiteUpdate(source: UpdateSource, release: LiteUpdate, signal: AbortSignal,
  report: Report, fetcher: FetchPort = fetch): Promise<BinaryDownload> {
  const { version, asset } = release;
  const bytes = await receive(assetUrl(source, version, asset.name), signal, fetcher, asset, report);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  signal.throwIfAborted();
  const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (sha256 !== asset.sha256) throw Error('Lite 文件的 SHA-256 校验失败，请重新下载或更换更新源。');
  return { name: asset.name, mime: 'text/html;charset=utf-8', bytes };
}
