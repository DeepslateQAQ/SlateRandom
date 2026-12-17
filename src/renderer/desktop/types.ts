import type { ClassState } from '../../shared/domain/model';
import type { UpdateSource } from '../../shared/updates.mjs';
/** Renderer-only contract. Electron and native APIs stay behind the preload. */
export type DesktopRole = 'main' | 'ball';
export type BallSnap = 'none' | 'left' | 'right';

export interface DesktopSettings {
  autostart: boolean;
  uac: boolean;
  uiAccess: boolean;
  showFloatingBall: boolean;
  manualElevation: 'uac' | 'compatibility';
  autostartElevation: 'uac' | 'task';
  drawOnBallClick: boolean;
  externalDrawProtocols: boolean;
  slaterandomProtocol: boolean;
}

/** Elevation choices the first-run flow stages before committing them at the end. */
export interface DesktopDraft {
  uac: boolean;
  uiAccess: boolean;
  manualElevation: DesktopSettings['manualElevation'];
  autostartElevation: DesktopSettings['autostartElevation'];
}

export interface DesktopRuntime {
  elevated: boolean;
  uiAccess: boolean;
  autostart: boolean;
  status: string;
  error: string | null;
  requiresRestart: boolean;
}

export interface DesktopState {
  settings: DesktopSettings;
  runtime: DesktopRuntime;
  main?: { confirming: boolean; visible: boolean };
  ball: {
    snap: BallSnap;
    confirming: boolean;
    width: number;
    height: number;
    dragId?: string | null;
  };
}

/** dx/dy are total CSS screen-pixel displacement since dragStart. */
export interface DesktopDrag { id?: string; dx: number; dy: number }
export interface DesktopDragStart {
  id: string;
  screenX: number;
  screenY: number;
  pointerType: string;
}
export interface DesktopDragEnd { id: string; cancelled?: boolean }
export interface DesktopDragReady { nativeTracking: boolean }

export type DesktopRestoreOutcome =
  | { status: 'committed'; generation: string }
  | { status: 'pending-recovery'; generation: string; message: string };

export interface UpdateInfo { version: string; notes: string; size: number; available: boolean }
export interface UpdateProgress { received: number; total: number }

export interface SlateDesktopBridge {
  readonly role: DesktopRole;
  state(): Promise<DesktopState>;
  updateSettings(patch: Partial<DesktopSettings>): Promise<DesktopState>;
  openMain(options?: { draw?: boolean }): Promise<void>;
  hideMain(): Promise<void>;
  quit(): Promise<void>;
  beginQuitConfirmation(): Promise<void>;
  endQuitConfirmation(): Promise<void>;
  readonly updates?: {
    check(source: UpdateSource): Promise<UpdateInfo>;
    install(source: UpdateSource, version: string): Promise<void>;
    cancel(): Promise<void>;
    onProgress(callback: (progress: UpdateProgress) => void): () => void;
  };
  readonly data?: {
    readonly preview: boolean;
    loadClass(): unknown | null;
    saveClass(state: ClassState): void;
    info(): Promise<{ directory: string; portable: boolean; generation?: string | null; migrated?: boolean; error?: string }>;
    readCredentials(scope: 'vision' | 'speech'): Promise<unknown | null>;
    writeCredentials(scope: 'vision' | 'speech', payload: unknown): Promise<void>;
    restoreAll(payload: { state: ClassState; credentials: Record<string, unknown> }): Promise<DesktopRestoreOutcome>;
    saveFile(file: { name: string; mime: string; bytes: Uint8Array }): Promise<void>;
  };
  speech?: { synthesize(text: string, voice?: string): Promise<Uint8Array>; clearCache(): Promise<void>; cancelPending(): Promise<void> };
  dragStart(start?: DesktopDragStart): Promise<void | DesktopDragReady>;
  dragMove(position: DesktopDrag): void;
  dragEnd(end?: DesktopDragEnd): Promise<void>;
  beginConfirmation(): Promise<void>;
  endConfirmation(): Promise<void>;
  subscribe(callback: (state: DesktopState) => void): () => void;
  onImportRequest(callback: (payload: { kind: 'all' | 'settings' | 'roster'; name: string; bytes: Uint8Array }) => void): () => void;
}

declare global {
  interface Window { readonly slateDesktop?: SlateDesktopBridge }
}
