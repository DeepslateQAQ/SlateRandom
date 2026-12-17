export const SOURCES: readonly ['github', 'ghfast.top', 'ghproxy.net', 'dl.github.lixiaotuan.cn'];
export type UpdateSource = typeof SOURCES[number];
export interface UpdateAsset { name: string; size: number; sha256: string }
export interface UpdateManifest {
  version: string;
  notes: string;
  assets: Record<'x64' | 'arm64' | 'lite', UpdateAsset>;
}
export function compareVersions(a: string, b: string): number;
export function manifestUrl(source: UpdateSource): string;
export function assetNames(version: string): Record<keyof UpdateManifest['assets'], string>;
export function assetUrl(source: UpdateSource, version: string, name: string): string;
export function manifestPayload(value: unknown): UpdateManifest;
export function verifyManifest(value: unknown, publicKeyBytes?: Uint8Array): Promise<UpdateManifest>;
