// Tray-only mode, page side (see ui/src-tauri/src/lib.rs).
//
// When the settings window is closed to the tray, the app asks the page to
// finish up and then destroys it, so no WebView2 process stays in memory while
// only the wallpaper runs. Before acknowledging, the page waits for its startup
// restore (if one is still running) and runs every registered flush handler,
// so nothing the user changed is lost.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

const RELEASE_EVENT = 'graffiti://release-ui';
const RESTORE_WAIT_MS = 10_000;
const FLUSH_WAIT_MS = 3_000;

type Flush = () => unknown;
const flushers = new Set<Flush>();

let markRestored: () => void = () => {};
const restored = new Promise<void>(resolve => { markRestored = resolve; });

/**
 * Whether this page load should restore the desktop session. Asked once per
 * page load (module scope, so React StrictMode's double effects share it): the
 * first page in the process restores; a page rebuilt after tray-only mode finds
 * the renderer already running the session and must not reload it.
 */
export const desktopRestoreAllowed: Promise<boolean> =
  invoke<boolean>('take_desktop_restore').catch(() => true);

/** Call once the startup restore has finished (or failed). */
export function finishStartupRestore(): void {
  markRestored();
  invoke('ui_restore_finished').catch(() => {});
}

/** Registers work that must finish before the page is destroyed. */
export function onBeforeUiRelease(fn: Flush): () => void {
  flushers.add(fn);
  return () => { flushers.delete(fn); };
}

function within<T>(p: Promise<T>, ms: number): Promise<T | void> {
  return Promise.race([p, new Promise<void>(resolve => window.setTimeout(resolve, ms))]);
}

void listen<number>(RELEASE_EVENT, async (event) => {
  await within(restored, RESTORE_WAIT_MS);
  await within(Promise.allSettled([...flushers].map(fn => Promise.resolve().then(fn))), FLUSH_WAIT_MS);
  invoke('release_ui', { generation: event.payload }).catch(() => {});
}).catch(() => {});
