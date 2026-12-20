// 3D wallpaper card: import a .glb, place it on a desktop-shaped preview, tune
// cursor-follow and lighting, then hand the scene to the native renderer plugin.
// The WebGL preview exists only while this card is in view, so the other
// sections never hold its graphics memory.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import {
  getModelScene, getStatus, importModel, importModelBackground, saveModelScene, setModelSetting,
  startModelWallpaper, stopModelWallpaper, type ModelScene,
} from '../ipc';
import { PreviewEngine, type LoadState, type PreviewSettings } from '../model3d/previewEngine';
import { onBeforeUiRelease } from '../uiLifecycle';
import { FPS_OPTIONS, RANGES, RESOLUTION_OPTIONS, clampValue, defaultScene, normalizeScene, wrapDegrees, type NumericKey } from '../model3d/sceneSchema';
import { Expandable } from './Expandable';
import { Seg, Slider, ToggleRow, errorText, fileName } from './controls';

interface Props {
  active: boolean;
  visible: boolean;
  status: string;
  onActivated: (scenePath: string, scene: ModelScene) => void;
  onStopped: () => void;
}

const BG_PRESETS = ['#0b0a08', '#2a2722', '#4f5a54', '#b6beb7', '#f4f6f4'];
const LIVE_SEND_MS = 40;
const SAVE_DEBOUNCE_MS = 600;

type Section = 'transform' | 'interaction' | 'lighting';
const SECTION_OF: Record<NumericKey, Section> = {
  x: 'transform', y: 'transform', scale: 'transform', rotX: 'transform', rotY: 'transform', rotZ: 'transform',
  yawRange: 'interaction', pitchRange: 'interaction', smoothing: 'interaction',
  exposure: 'lighting', environment: 'lighting', keyLight: 'lighting',
};
const GROUPS: Array<[string, Array<[NumericKey, string]>]> = [
  ['Position & size', [['x', 'Horizontal'], ['y', 'Vertical'], ['scale', 'Size']]],
  ['Resting rotation', [['rotY', 'Turn (Y)'], ['rotX', 'Tilt (X)'], ['rotZ', 'Roll (Z)']]],
  ['Cursor follow', [['yawRange', 'Side-to-side range'], ['pitchRange', 'Up-and-down range'], ['smoothing', 'Smoothing']]],
  ['Lighting', [['exposure', 'Exposure'], ['environment', 'Ambient light'], ['keyLight', 'Key light']]],
];

function fmt(key: NumericKey, v: number): string {
  switch (key) {
    case 'x': case 'y': return v.toFixed(2);
    case 'scale': return `${v.toFixed(2)}×`;
    case 'smoothing': return `${Math.round(v * 100)}%`;
    case 'exposure': case 'environment': case 'keyLight': return v.toFixed(2);
    default: return `${Math.round(v)}°`;
  }
}

export default function ModelCard({ active, visible, status, onActivated, onStopped }: Props) {
  const [scene, setScene] = useState<ModelScene>(() => defaultScene());
  const [loaded, setLoaded] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>({ status: 'idle' });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [engine, setEngine] = useState<PreviewEngine | null>(null);
  const [grabbing, setGrabbing] = useState(false);

  const inputRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<PreviewEngine | null>(null);
  engineRef.current = engine;
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const activeRef = useRef(active);
  activeRef.current = active;

  const aspect = useMemo(() => {
    const w = window.screen?.width || 1920, h = window.screen?.height || 1080;
    return w > 0 && h > 0 ? w / h : 16 / 9;
  }, []);

  useEffect(() => {
    let cancelled = false;
    getModelScene()
      .then(s => { if (!cancelled && s) setScene(normalizeScene(s)); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
  }, []);

  // ---- Preview engine lifetime = while the card is in view ----
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || !visible) return;
    let eng: PreviewEngine;
    try {
      eng = new PreviewEngine(frame, setLoadState);
    } catch (err) {
      setLoadState({ status: 'error', message: 'WebGL is not available for the preview: ' + errorText(err) });
      return;
    }
    const ro = new ResizeObserver(() => { const r = frame.getBoundingClientRect(); eng.setSize(r.width, r.height); });
    ro.observe(frame);
    setEngine(eng);
    return () => {
      ro.disconnect();
      eng.dispose();
      setEngine(null);
      setLoadState({ status: 'idle' });
    };
  }, [visible]);

  useEffect(() => {
    if (!loaded || !engine) return;
    void engine.load(scene.model ? convertFileSrc(scene.model) : null);
  }, [engine, scene.model, loaded]);

  useEffect(() => {
    if (!engine) return;
    const s: PreviewSettings = { placement: scene.transform, ...scene.interaction, ...scene.lighting };
    engine.setSettings(s);
  }, [engine, scene.transform, scene.interaction, scene.lighting]);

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
  const scheduleSave = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = undefined;
      if (activeRef.current && sceneRef.current.model) saveModelScene(sceneRef.current).catch(() => {});
    }, SAVE_DEBOUNCE_MS);
  }, []);
  const pushLive = useCallback((key: string, value: number) => {
    if (!activeRef.current) return;
    pendingLive.current.set(key, value);
    if (liveTimer.current === undefined) liveTimer.current = window.setTimeout(flushLive, LIVE_SEND_MS);
    scheduleSave();
  }, [flushLive, scheduleSave]);
  // Closing to the tray destroys the page without unmounting React: save a pending tweak first.
  useEffect(() => onBeforeUiRelease(async () => {
    if (liveTimer.current !== undefined) { window.clearTimeout(liveTimer.current); await flushLive(); }
    if (saveTimer.current === undefined || !activeRef.current || !sceneRef.current.model) return;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    await saveModelScene(sceneRef.current).catch(() => {});
  }), [flushLive]);
  useEffect(() => () => {
    window.clearTimeout(liveTimer.current);
    if (saveTimer.current !== undefined && activeRef.current && sceneRef.current.model) saveModelScene(sceneRef.current).catch(() => {});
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

  const cyclePerformance = (key: 'fps' | 'resolution') => {
    const list: readonly number[] = key === 'fps' ? FPS_OPTIONS : RESOLUTION_OPTIONS;
    const cur = scene.performance[key];
    const i = list.indexOf(cur);
    const next = list[(i + 1) % list.length];
    setScene(prev => ({ ...prev, performance: { ...prev.performance, [key]: next } }));
    pushLive(key, next);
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
    drag.current = { mode: e.button === 2 || e.shiftKey ? 'move' : 'rotate', x0: e.clientX, y0: e.clientY, id: e.pointerId, start: { ...sceneRef.current.transform } };
    setGrabbing(true);
    engineRef.current?.setCursor(null, null);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!d) { engineRef.current?.setCursor(e.clientX - rect.left, e.clientY - rect.top); return; }
    const dx = e.clientX - d.x0, dy = e.clientY - d.y0;
    if (d.mode === 'rotate') { setNum('rotY', d.start.rotY + dx * 0.4); setNum('rotX', d.start.rotX + dy * 0.4); }
    else { setNum('x', d.start.x + (2 * dx) / Math.max(1, rect.width)); setNum('y', d.start.y - (2 * dy) / Math.max(1, rect.height)); }
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current && e.currentTarget.hasPointerCapture(drag.current.id)) e.currentTarget.releasePointerCapture(drag.current.id);
    drag.current = null;
    setGrabbing(false);
  };
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!sceneRef.current.model) return;
      e.preventDefault();
      e.stopPropagation();
      setNum('scale', sceneRef.current.transform.scale * Math.exp(-e.deltaY * 0.0015));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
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
    } catch (err) { setNotice(errorText(err)); }
    finally { setBusy(null); }
  };
  const pickBackground = async () => {
    setNotice(null);
    try {
      const selected = await open({ filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }], multiple: false });
      if (typeof selected !== 'string') return;
      setBusy('Importing image…');
      const path = await importModelBackground(selected);
      setScene(prev => ({ ...prev, background: { ...prev.background, type: 'image', image: path } }));
    } catch (err) { setNotice(errorText(err)); }
    finally { setBusy(null); }
  };
  const setBgColor = (c: string) => setScene(p => ({ ...p, background: { ...p.background, type: 'color', color: c } }));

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
      if (result.startsWith('error')) { setNotice('The desktop renderer reported: ' + result.replace(/^error:\s*/, '')); return; }
      onActivated(path, scene);
    } catch (err) { setNotice('Could not set the wallpaper: ' + errorText(err)); }
    finally { setBusy(null); }
  };
  const stop = async () => {
    setBusy('Stopping…');
    try { await stopModelWallpaper(); onStopped(); }
    catch (err) { setNotice('Could not stop the wallpaper: ' + errorText(err)); }
    finally { setBusy(null); }
  };
  const resetPose = () => (['x', 'y', 'scale', 'rotX', 'rotY', 'rotZ'] as NumericKey[]).forEach(k => setNum(k, RANGES[k].def));

  // ---- Render ----
  const bgStyle: React.CSSProperties = scene.background.type === 'image' && scene.background.image
    ? { backgroundImage: `url("${convertFileSrc(scene.background.image)}")`, backgroundColor: '#000' }
    : { backgroundColor: scene.background.color };

  let statusLine = '';
  switch (loadState.status) {
    case 'idle': statusLine = scene.model ? (visible ? 'Loading…' : '3D preview') : 'Import a .glb model to begin'; break;
    case 'loading': statusLine = loadState.message; break;
    case 'error': statusLine = 'Error: ' + loadState.message; break;
    default: statusLine = `${loadState.triangles.toLocaleString()} triangles`;
  }
  const fps = scene.performance.fps, res = scene.performance.resolution;
  const canApply = !busy && !!scene.model && loadState.status === 'ready';

  return (
    <>
      <div className="cutout">
        <button type="button" className="circ" onClick={() => cyclePerformance('resolution')}
          title={`Render resolution for the 3D wallpaper: ${Math.round(res * 100)}% (click to change)`}>
          <small>RES</small><b>{Math.round(res * 100)}%</b>
        </button>
        <button type="button" className="circ" onClick={() => cyclePerformance('fps')}
          title={fps === 0 ? "Frame rate: match the display's refresh rate (click to change)" : `Frame rate: ${fps} per second (click to change)`}>
          <small>FPS</small><b>{fps === 0 ? 'Disp' : fps}</b>
        </button>
      </div>
      <div className="col m-left">
        <div>
          <div className="tagline"><span className={`dot${active ? ' on' : ''}`} /><span>{active ? status : 'Standby'}</span></div>
          <h2 className="card-title" style={{ marginTop: 12 }}>3D wallpaper</h2>
          <p className="card-sub">A .glb model that turns to follow your cursor</p>
        </div>
        <div className="m-stage-box">
          <div ref={frameRef} id="model-stage" className="model-stage" style={{ '--ar': String(aspect), ...bgStyle } as React.CSSProperties}>
            <div ref={inputRef} className={`input${scene.model ? (grabbing ? ' grabbing' : ' grab') : ''}`}
              onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
              onPointerLeave={() => { if (!drag.current) engineRef.current?.setCursor(null, null); }}
              onContextMenu={e => e.preventDefault()} />
            {loadState.status !== 'ready' && <div className={`msg${loadState.status === 'error' ? ' bad' : ''}`}>{statusLine}</div>}
            {loadState.status === 'ready' && <span className="badge">{statusLine}</span>}
            {loadState.status === 'ready' && <span className="help">Drag to turn · right-drag or Shift-drag to move · scroll to resize · hover to try cursor follow</span>}
          </div>
        </div>
        {notice && <p className="err" role="alert">{notice}</p>}
        <div className="row">
          <button type="button" className="btn-solid" onClick={apply} disabled={!canApply}>
            {busy === 'Applying to your desktop…' ? 'Applying…' : active ? 'Update wallpaper' : 'Set as wallpaper'}
          </button>
          <button type="button" className="btn-line" onClick={stop} disabled={!active || !!busy}>Stop</button>
          {active && <span className="note grow">Sliders update the desktop live; model and background apply on Update.</span>}
        </div>
      </div>
      <div className="col m-ctrl" style={{ gap: 10 }}>
        <button type="button" className="pill" onClick={pickModel} disabled={!!busy}>
          <span className="grow"><span className="k">Model</span><span className="v">{scene.model ? fileName(scene.model) : 'Import .glb model…'}</span></span>
          <span className="act">Browse</span>
        </button>
        <div className="row between">
          <span className="lbl">Background</span>
          <Seg label="Background" style={{ width: 150 }} value={scene.background.type}
            onChange={v => {
              if (v === 'image' && !scene.background.image) { void pickBackground(); return; }
              setScene(p => ({ ...p, background: { ...p.background, type: v } }));
            }}
            options={[{ v: 'color', label: 'Solid' }, { v: 'image', label: 'Image' }]} />
        </div>
        {scene.background.type === 'color' ? (
          <div className="swatches">
            {BG_PRESETS.map(c => (
              <button key={c} type="button" style={{ '--c': c } as React.CSSProperties} aria-pressed={scene.background.color.toLowerCase() === c}
                aria-label={`Background ${c}`} onClick={() => setBgColor(c)} />
            ))}
            <label className={`custom${BG_PRESETS.includes(scene.background.color.toLowerCase()) ? '' : ' on'}`} title="Custom colour"
              style={{ '--c': scene.background.color } as React.CSSProperties}>
              <input type="color" value={scene.background.color} aria-label="Custom background colour" onChange={e => setBgColor(e.target.value)} />
            </label>
          </div>
        ) : (
          <button type="button" className="pill" onClick={pickBackground} disabled={!!busy}>
            <span className="grow"><span className="k">Background image</span><span className="v">{scene.background.image ? fileName(scene.background.image) : 'Choose image…'}</span></span>
            <span className="act">Browse</span>
          </button>
        )}
        <div className="row between" style={{ marginTop: 4 }}>
          <span className="lbl">Sliders</span>
          <button type="button" className="link" onClick={resetPose}>Reset placement</button>
        </div>
        <Expandable id="m-sliders" pal="pal-sec">
          {GROUPS.map(([title, list]) => (
            <div key={title}>
              <div className="lbl group-h">{title}</div>
              {list.map(([key, label]) => {
                const r = RANGES[key];
                const v = (scene[SECTION_OF[key]] as unknown as Record<string, number>)[key];
                return <Slider key={key} label={label} min={r.min} max={r.max} step={r.step} value={v}
                  format={x => fmt(key, x)} onChange={x => setNum(key, x)} onReset={() => setNum(key, r.def)} />;
              })}
              {title === 'Cursor follow' && <ToggleRow label="Turn away from cursor" checked={scene.interaction.invert} onChange={setInvert} />}
            </div>
          ))}
        </Expandable>
      </div>

      {busy && (
        <div className="busy" role="status" aria-live="polite">
          <div className="busy-panel">
            <div className="spinner" aria-hidden="true" />
            <b>{busy}</b>
            {busy.startsWith('Applying') && <p>Loading the model in the desktop renderer.</p>}
          </div>
        </div>
      )}
    </>
  );
}
