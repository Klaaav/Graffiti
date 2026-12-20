// "Set Model" window: import a .glb, place it on a desktop-shaped preview, tune
// cursor-follow and lighting, then hand the scene to the native renderer plugin.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import {
  getModelScene, getStatus, importModel, importModelBackground, saveModelScene, setModelSetting,
  startModelWallpaper, stopModelWallpaper, type ModelScene,
} from '../ipc';
import { PreviewEngine, type LoadState, type PreviewSettings } from './previewEngine';
import { onBeforeUiRelease } from '../uiLifecycle';
import { FPS_OPTIONS, RANGES, RESOLUTION_OPTIONS, clampValue, defaultScene, normalizeScene, wrapDegrees, type NumericKey } from './sceneSchema';

interface Props {
  /** True while the native Model3D plugin is the active desktop effect. */
  active: boolean;
  onClose: () => void;
  onActivated: (scenePath: string, scene: ModelScene) => void;
  onStopped: () => void;
}

const BG_PRESETS = ['#0b0a08', '#16130e', '#2a2722', '#b6beb7', '#f4f6f4'];
const LIVE_SEND_MS = 40;
const SAVE_DEBOUNCE_MS = 600;

type Section = 'transform' | 'interaction' | 'lighting';
const SECTION_OF: Record<NumericKey, Section> = {
  x: 'transform', y: 'transform', scale: 'transform', rotX: 'transform', rotY: 'transform', rotZ: 'transform',
  yawRange: 'interaction', pitchRange: 'interaction', smoothing: 'interaction',
  exposure: 'lighting', environment: 'lighting', keyLight: 'lighting',
};

function fileName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

function fmt(key: NumericKey, v: number): string {
  switch (key) {
    case 'x': case 'y': return v.toFixed(2);
    case 'scale': return `${v.toFixed(2)}×`;
    case 'smoothing': return `${Math.round(v * 100)}%`;
    case 'exposure': case 'environment': case 'keyLight': return v.toFixed(2);
    default: return `${Math.round(v)}°`;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function ModelWallpaperModal({ active, onClose, onActivated, onStopped }: Props) {
  const [scene, setScene] = useState<ModelScene>(() => defaultScene());
  const [loaded, setLoaded] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>({ status: 'idle' });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const inputRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const activeRef = useRef(active);
  activeRef.current = active;

  // Desktop shape, so placement in the preview is placement on the screen.
  const aspect = useMemo(() => {
    const w = window.screen?.width || 1920, h = window.screen?.height || 1080;
    return w > 0 && h > 0 ? w / h : 16 / 9;
  }, []);

  // ---- Load the last saved scene once ----
  useEffect(() => {
    let cancelled = false;
    getModelScene()
      .then(s => { if (!cancelled && s) setScene(normalizeScene(s)); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
  }, []);

  // ---- Preview engine lifetime = modal lifetime ----
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let engine: PreviewEngine;
    try {
      engine = new PreviewEngine(frame, setLoadState);
    } catch (err) {
      setLoadState({ status: 'error', message: 'WebGL is not available for the preview: ' + errorText(err) });
      return;
    }
    engineRef.current = engine;
    const ro = new ResizeObserver(() => {
      const r = frame.getBoundingClientRect();
      engine.setSize(r.width, r.height);
    });
    ro.observe(frame);
    return () => {
      ro.disconnect();
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  // ---- Model ----
  useEffect(() => {
    if (!loaded) return;
    void engineRef.current?.load(scene.model ? convertFileSrc(scene.model) : null);
  }, [scene.model, loaded]);

  // ---- Settings ----
  useEffect(() => {
    const s: PreviewSettings = {
      placement: scene.transform,
      ...scene.interaction,
      ...scene.lighting,
    };
    engineRef.current?.setSettings(s);
  }, [scene.transform, scene.interaction, scene.lighting]);

  // ---- Live updates to a running wallpaper ----
  const pendingLive = useRef(new Map<string, number>());
  const liveTimer = useRef<number | undefined>(undefined);
  const saveTimer = useRef<number | undefined>(undefined);
  const flushLive = useCallback(async () => {
    liveTimer.current = undefined;
    const batch = [...pendingLive.current.entries()];
    pendingLive.current.clear();
    for (const [k, v] of batch) {
      try { await setModelSetting(k, v); } catch { /* renderer busy: the saved scene catches up */ }
    }
  }, []);
  const pushLive = useCallback((key: string, value: number) => {
    if (!activeRef.current) return;
    pendingLive.current.set(key, value);
    if (liveTimer.current === undefined) liveTimer.current = window.setTimeout(flushLive, LIVE_SEND_MS);
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = undefined;
      if (activeRef.current && sceneRef.current.model) saveModelScene(sceneRef.current).catch(() => {});
    }, SAVE_DEBOUNCE_MS);
  }, [flushLive]);
  // Closing to the tray destroys the page without unmounting React: save a
  // pending tweak first.
  useEffect(() => onBeforeUiRelease(async () => {
    if (liveTimer.current !== undefined) {
      window.clearTimeout(liveTimer.current);
      await flushLive();
    }
    if (saveTimer.current === undefined || !activeRef.current || !sceneRef.current.model) return;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    await saveModelScene(sceneRef.current).catch(() => {});
  }), [flushLive]);
  useEffect(() => () => {
    window.clearTimeout(liveTimer.current);
    // Persist the last tweak if the window closes inside the debounce window.
    if (saveTimer.current !== undefined && activeRef.current && sceneRef.current.model) {
      saveModelScene(sceneRef.current).catch(() => {});
    }
    window.clearTimeout(saveTimer.current);
  }, []);

  const setNum = useCallback((key: NumericKey, raw: number) => {
    const value = key.startsWith('rot') ? clampValue(key, wrapDegrees(raw)) : clampValue(key, raw);
    setScene(prev => {
      const section = SECTION_OF[key];
      return { ...prev, [section]: { ...prev[section], [key]: value } } as ModelScene;
    });
    pushLive(key, value);
  }, [pushLive]);

  const setPerformance = (key: 'fps' | 'resolution', value: number) => {
    setScene(prev => ({ ...prev, performance: { ...prev.performance, [key]: value } }));
    pushLive(key, value);
  };

  const setInvert = (invert: boolean) => {
    setScene(prev => ({ ...prev, interaction: { ...prev.interaction, invert } }));
    pushLive('invert', invert ? 1 : 0);
  };

  // ---- Direct manipulation on the preview ----
  const drag = useRef<{ mode: 'rotate' | 'move'; x0: number; y0: number; id: number; start: ModelScene['transform'] } | null>(null);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scene.model || (e.button !== 0 && e.button !== 2)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {
      mode: e.button === 2 || e.shiftKey ? 'move' : 'rotate',
      x0: e.clientX, y0: e.clientY, id: e.pointerId, start: { ...sceneRef.current.transform },
    };
    engineRef.current?.setCursor(null, null);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!d) {
      engineRef.current?.setCursor(e.clientX - rect.left, e.clientY - rect.top);
      return;
    }
    // Relative to where the drag started, so no movement is lost between renders.
    const dx = e.clientX - d.x0, dy = e.clientY - d.y0;
    if (d.mode === 'rotate') {
      setNum('rotY', d.start.rotY + dx * 0.4);
      setNum('rotX', d.start.rotX + dy * 0.4);
    } else {
      setNum('x', d.start.x + (2 * dx) / Math.max(1, rect.width));
      setNum('y', d.start.y - (2 * dy) / Math.max(1, rect.height));
    }
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current && e.currentTarget.hasPointerCapture(drag.current.id)) e.currentTarget.releasePointerCapture(drag.current.id);
    drag.current = null;
  };
  // Wheel needs a non-passive listener to keep the window from scrolling.
  useEffect(() => {
    const canvas = inputRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      if (!sceneRef.current.model) return;
      e.preventDefault();
      setNum('scale', sceneRef.current.transform.scale * Math.exp(-e.deltaY * 0.0015));
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [setNum]);

  // ---- Imports ----
  const pickModel = async () => {
    setNotice(null);
    try {
      const selected = await open({ filters: [{ name: '3D model (binary glTF)', extensions: ['glb'] }], multiple: false });
      if (typeof selected !== 'string') return;
      setBusy('Importing model…');
      const path = await importModel(selected);
      setScene(prev => ({ ...prev, model: path }));
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const pickBackground = async () => {
    setNotice(null);
    try {
      const selected = await open({ filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }], multiple: false });
      if (typeof selected !== 'string') return;
      setBusy('Importing image…');
      const path = await importModelBackground(selected);
      setScene(prev => ({ ...prev, background: { ...prev.background, type: 'image', image: path } }));
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  // ---- Apply / stop ----
  const waitForPlugin = async (): Promise<string> => {
    const deadline = Date.now() + 90_000;
    let last = '';
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 350));
      try {
        const st = await getStatus();
        const ps = typeof st?.pluginStatus === 'string' ? st.pluginStatus : '';
        if (ps) last = ps;
        if (ps.startsWith('ready') || ps.startsWith('error')) return ps;
      } catch { /* renderer busy or still starting */ }
    }
    return last || 'error: the renderer did not respond';
  };

  const apply = async () => {
    if (!scene.model || busy) return;
    if (loadState.status === 'error') { setNotice('Fix the model error before setting it as wallpaper.'); return; }
    setNotice(null);
    setBusy('Applying to your desktop…');
    try {
      const path = await startModelWallpaper(scene);
      const result = await waitForPlugin();
      if (result.startsWith('error')) {
        setNotice('The desktop renderer reported: ' + result.replace(/^error:\s*/, ''));
        return;
      }
      onActivated(path, scene);
      onClose();
    } catch (err) {
      setNotice('Could not set the wallpaper: ' + errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setBusy('Stopping…');
    try {
      await stopModelWallpaper();
      onStopped();
    } catch (err) {
      setNotice('Could not stop the wallpaper: ' + errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const resetPose = () => {
    (['x', 'y', 'rotX', 'rotY', 'rotZ'] as NumericKey[]).forEach(k => setNum(k, RANGES[k].def));
    setNum('scale', RANGES.scale.def);
  };

  // ---- Render ----
  const slider = (key: NumericKey, label: string) => {
    const r = RANGES[key];
    const section = SECTION_OF[key];
    const v = (scene[section] as unknown as Record<string, number>)[key];
    return (
      <div className="slider-group" key={key}>
        <div className="slider-label-row"><span>{label}</span><span>{fmt(key, v)}</span></div>
        <input type="range" min={r.min} max={r.max} step={r.step} value={v}
          aria-label={label}
          onChange={e => setNum(key, parseFloat(e.target.value))}
          onDoubleClick={() => setNum(key, r.def)} />
      </div>
    );
  };

  const bgStyle: React.CSSProperties = scene.background.type === 'image' && scene.background.image
    ? { backgroundImage: `url("${convertFileSrc(scene.background.image)}")`, backgroundSize: 'cover', backgroundPosition: 'center', backgroundColor: '#000' }
    : { backgroundColor: scene.background.color };

  let statusLine: string;
  switch (loadState.status) {
    case 'idle': statusLine = 'Import a .glb model to begin'; break;
    case 'loading': statusLine = loadState.message; break;
    case 'error': statusLine = 'Error: ' + loadState.message; break;
    default: statusLine = `${loadState.triangles.toLocaleString()} triangles`
      + (loadState.warnings.length ? ` · ${loadState.warnings.length} note${loadState.warnings.length > 1 ? 's' : ''}` : '');
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="popup-window large" style={{ maxWidth: '1120px', position: 'relative' }} aria-busy={!!busy}>
        <div className="popup-top-bar">
          <h2>3D Model Wallpaper</h2>
          <button className="close-circle-x" onClick={onClose} disabled={!!busy} aria-label="Close">✕</button>
        </div>

        <div className="canvas-workspace-grid" style={{ gridTemplateColumns: '320px 1fr', gap: '24px', alignItems: 'stretch' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', overflowY: 'auto', paddingRight: '4px', maxHeight: '68vh' }}>
            <button className="pill-select-btn" onClick={pickModel} disabled={!!busy}>
              <span style={{ fontWeight: 700 }}>{scene.model ? fileName(scene.model) : 'Import .glb model…'}</span>
              <span className="caret">Browse</span>
            </button>

            <div className="sidebar-box">
              <h4>Background</h4>
              <div className="control-row-split">
                <button type="button" className={`pill-select-btn ${scene.background.type === 'color' ? 'active' : ''}`}
                  onClick={() => setScene(p => ({ ...p, background: { ...p.background, type: 'color' } }))}>Solid</button>
                <button type="button" className={`pill-select-btn ${scene.background.type === 'image' ? 'active' : ''}`}
                  onClick={() => scene.background.image
                    ? setScene(p => ({ ...p, background: { ...p.background, type: 'image' } }))
                    : void pickBackground()}>Image</button>
              </div>
              {scene.background.type === 'color' ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px', flexWrap: 'wrap' }}>
                  <input type="color" value={scene.background.color} aria-label="Background colour"
                    onChange={(e) => setScene(p => ({ ...p, background: { ...p.background, color: e.target.value } }))}
                    style={{ width: '42px', height: '36px', border: '1px solid var(--border-soft)', borderRadius: '10px', cursor: 'pointer', background: 'transparent', padding: 0 }} />
                  {BG_PRESETS.map(c => (
                    <button key={c} type="button" title={c} aria-label={`Background ${c}`}
                      onClick={() => setScene(p => ({ ...p, background: { ...p.background, color: c } }))}
                      style={{ width: '20px', height: '20px', borderRadius: '50%', background: c, cursor: 'pointer',
                        border: scene.background.color === c ? '2px solid var(--text-dark)' : '1px solid var(--border-soft)' }} />
                  ))}
                </div>
              ) : (
                <button type="button" className="pill-select-btn" style={{ marginTop: '8px' }} onClick={pickBackground} disabled={!!busy}>
                  <span>{scene.background.image ? fileName(scene.background.image) : 'Choose image…'}</span>
                  <span className="caret">Browse</span>
                </button>
              )}
            </div>

            <div className="sidebar-box">
              <h4>Position &amp; size</h4>
              {slider('x', 'Horizontal')}
              {slider('y', 'Vertical')}
              {slider('scale', 'Size')}
            </div>

            <div className="sidebar-box">
              <h4>Resting rotation</h4>
              {slider('rotY', 'Turn (Y)')}
              {slider('rotX', 'Tilt (X)')}
              {slider('rotZ', 'Roll (Z)')}
              <button type="button" className="btn-outline-pill" style={{ padding: '4px 12px', fontSize: '0.74rem', alignSelf: 'flex-start' }}
                onClick={resetPose}>Reset placement</button>
            </div>

            <div className="sidebar-box">
              <h4>Cursor follow</h4>
              {slider('yawRange', 'Side-to-side range')}
              {slider('pitchRange', 'Up-and-down range')}
              {slider('smoothing', 'Smoothing')}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '4px' }}>
                <span style={{ fontSize: '0.82rem', fontWeight: 600 }}>Turn away from cursor</span>
                <button type="button" className={`toggle-pill ${scene.interaction.invert ? 'on' : ''}`}
                  aria-pressed={scene.interaction.invert} onClick={() => setInvert(!scene.interaction.invert)}>
                  <span className="toggle-dot" />{scene.interaction.invert ? 'ON' : 'OFF'}
                </button>
              </div>
            </div>

            <div className="sidebar-box">
              <h4>Lighting</h4>
              {slider('exposure', 'Exposure')}
              {slider('environment', 'Ambient light')}
              {slider('keyLight', 'Key light')}
            </div>

            <div className="sidebar-box">
              <h4>Performance</h4>
              <span style={{ fontSize: '0.82rem', fontWeight: 600 }}>Frame rate</span>
              <div className="control-row-split" role="group" aria-label="Frame rate">
                {FPS_OPTIONS.map(f => (
                  <button key={f} type="button" aria-pressed={scene.performance.fps === f}
                    className={`pill-select-btn ${scene.performance.fps === f ? 'active' : ''}`}
                    title={f === 0 ? "Match the display's refresh rate" : `${f} frames per second`}
                    onClick={() => setPerformance('fps', f)}>{f === 0 ? 'Display' : f}</button>
                ))}
              </div>
              <span style={{ fontSize: '0.82rem', fontWeight: 600, marginTop: '6px' }}>Resolution</span>
              <div className="control-row-split" role="group" aria-label="Resolution">
                {RESOLUTION_OPTIONS.map(r => (
                  <button key={r} type="button" aria-pressed={scene.performance.resolution === r}
                    className={`pill-select-btn ${scene.performance.resolution === r ? 'active' : ''}`}
                    onClick={() => setPerformance('resolution', r)}>{Math.round(r * 100)}%</button>
                ))}
              </div>
              <span style={{ fontSize: '0.74rem', opacity: 0.7, marginTop: '4px' }}>
                Lower values save power and graphics memory. These apply only to the 3D wallpaper.
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', minHeight: '420px' }}>
            <div ref={frameRef} style={{ position: 'relative', width: '100%', aspectRatio: String(aspect), borderRadius: '18px', overflow: 'hidden', ...bgStyle }}>
              <div ref={inputRef} style={{ position: 'absolute', inset: 0, touchAction: 'none',
                cursor: scene.model ? (drag.current ? 'grabbing' : 'grab') : 'default' }}
                onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
                onPointerLeave={() => { if (!drag.current) engineRef.current?.setCursor(null, null); }}
                onContextMenu={e => e.preventDefault()} />
              {loadState.status !== 'ready' && (
                <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none',
                  color: loadState.status === 'error' ? '#ff8a7a' : 'rgba(245,239,226,0.8)', fontSize: '0.86rem', fontWeight: 600, padding: '24px', textAlign: 'center',
                  textShadow: '0 1px 2px rgba(0,0,0,0.6)' }}>
                  {statusLine}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
              <span>Drag to turn · Right-drag or Shift-drag to move · Scroll to resize · Hover to try cursor follow</span>
              <span style={{ whiteSpace: 'nowrap' }}>{loadState.status === 'ready' ? statusLine : ''}</span>
            </div>
            {loadState.status === 'ready' && loadState.warnings.length > 0 && (
              <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Notes: {loadState.warnings.join('; ')}</div>
            )}
            {active && (
              <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                Sliders update the desktop live. Model and background changes apply when you press Set as wallpaper.
              </div>
            )}
            {notice && <div role="alert" style={{ fontSize: '0.8rem', color: '#ff8a7a', fontWeight: 600 }}>{notice}</div>}

            <div style={{ display: 'flex', gap: '10px', marginTop: 'auto' }}>
              <button className="btn-dark-pill"
                style={{ background: 'var(--highlight)', color: 'var(--text-dark)', flex: 1, padding: '14px', fontSize: '0.92rem' }}
                onClick={apply} disabled={!!busy || !scene.model || loadState.status !== 'ready'}>
                {busy === 'Applying to your desktop…' ? 'Applying…' : 'Set as wallpaper'}
              </button>
              {active && (
                <button className="btn-outline-pill" onClick={stop} disabled={!!busy}>Stop</button>
              )}
            </div>
          </div>
        </div>

        {busy && (
          <div className="web-activation-overlay" role="status" aria-live="polite">
            <div className="web-activation-panel">
              <div className="web-activation-spinner" aria-hidden="true" />
              <div className="web-activation-title">{busy}</div>
              {busy.startsWith('Applying') && <p>Loading the model in the desktop renderer.</p>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
