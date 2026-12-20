// "Set Video" window: pick a clip, trim it on a filmstrip timeline, choose
// fill or fit, and hand it to the native LiveWallpaper renderer plugin, which
// loops the trimmed range seamlessly behind the desktop icons.
import { useCallback, useEffect, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import {
  getLiveScene, getStatus, importLiveVideo, setLiveFit, startLiveWallpaper, stopLiveWallpaper,
  type LiveScene,
} from '../ipc';

interface Props {
  /** True while the LiveWallpaper plugin is the active desktop effect. */
  active: boolean;
  onClose: () => void;
  onActivated: (scenePath: string, scene: LiveScene) => void;
  onStopped: () => void;
}

const VIDEO_EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm', 'mkv'];
/** Shortest clip (seconds); the native side enforces the same minimum. */
const MIN_CLIP = 0.5;
const THUMB_HEIGHT = 64;
const MAX_THUMBS = 24;
const NUDGE = 0.1;

type Fit = 'fill' | 'fit';
type DragKind = 'start' | 'end' | 'range' | 'seek';

interface VideoInfo { duration: number; width: number; height: number }

function fileName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** 75.25 -> "1:15.2" */
function formatTime(t: number): string {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const tenths = Math.floor(t * 10 + 1e-6);
  const m = Math.floor(tenths / 600);
  const s = Math.floor((tenths % 600) / 10);
  return `${m}:${String(s).padStart(2, '0')}.${tenths % 10}`;
}

function isManaged(path: string): boolean {
  return /[\\/]Graffiti[\\/]live[\\/]videos[\\/]/i.test(path);
}

export default function LiveWallpaperModal({ active, onClose, onActivated, onStopped }: Props) {
  // The file being edited (original location until imported) and its trim.
  const [path, setPath] = useState<string | null>(null);
  const [sourceName, setSourceName] = useState('');
  const [info, setInfo] = useState<VideoInfo | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [fit, setFit] = useState<Fit>('fill');
  const [playing, setPlaying] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState<DragKind | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLCanvasElement | null>(null);
  const savedRef = useRef<LiveScene | null>(null);
  const rangeRef = useRef({ start: 0, end: 0 });
  const dragRef = useRef<{ kind: DragKind; pointer: number; grabT: number; start: number; end: number } | null>(null);

  rangeRef.current = { start, end };
  const duration = info?.duration ?? 0;
  const screenW = Math.round(window.screen.width * (window.devicePixelRatio || 1));
  const screenH = Math.round(window.screen.height * (window.devicePixelRatio || 1));
  const screenAspect = screenW / Math.max(1, screenH);

  // ---- Load the saved scene ----
  useEffect(() => {
    let cancelled = false;
    getLiveScene().then(scene => {
      if (cancelled || !scene?.video) return;
      savedRef.current = scene;
      setPath(scene.video);
      setSourceName(scene.sourceName || fileName(scene.video));
      setStart(scene.start);
      setEnd(scene.end);   // 0 (whole video) is resolved once the duration is known
      setFit(scene.fit === 'fit' ? 'fit' : 'fill');
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // ---- Pick a video ----
  const pickVideo = async () => {
    if (busy) return;
    setNotice(null);
    const selected = await open({
      multiple: false,
      filters: [{ name: 'Video', extensions: VIDEO_EXTENSIONS }],
    }).catch(() => null);
    if (typeof selected !== 'string') return;
    setPath(selected);
    setSourceName(fileName(selected));
    setInfo(null);
    setPreviewError(null);
    setStart(0);
    setEnd(0);
    setPlaying(true);
  };

  // ---- Preview metadata ----
  const onLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    const d = Number.isFinite(v.duration) ? v.duration : 0;
    setInfo({ duration: d, width: v.videoWidth, height: v.videoHeight });
    setPreviewError(null);
    // Saved ranges may come from a longer file with the same name; keep them valid.
    const s = clamp(rangeRef.current.start, 0, Math.max(0, d - MIN_CLIP));
    const e = rangeRef.current.end > 0 ? clamp(rangeRef.current.end, s + MIN_CLIP, d) : d;
    setStart(s);
    setEnd(e);
    v.currentTime = s;
  };

  const onVideoError = () => {
    setInfo(null);
    setPreviewError('This video cannot be previewed here (its codec may need a Windows video extension). ' +
      'You can still set the whole video as wallpaper.');
  };

  // ---- Looping playback inside the range ----
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !info) return;
    let raf = 0;
    const tick = () => {
      const { start: s, end: e } = rangeRef.current;
      if (!dragRef.current) {
        if (v.currentTime >= e - 0.02 || v.currentTime < s - 0.05) v.currentTime = s;
      }
      const track = trackRef.current;
      const head = playheadRef.current;
      if (track && head && info.duration > 0) {
        head.style.left = `${(v.currentTime / info.duration) * 100}%`;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [info]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !info) return;
    if (playing && !dragging) void v.play().catch(() => setPlaying(false));
    else v.pause();
  }, [playing, dragging, info]);

  // ---- Filmstrip thumbnails ----
  // A separate hidden video seeks through the file and each frame is drawn
  // straight into a visible canvas. (Reading pixels back, e.g. toDataURL,
  // is blocked: the video comes from the asset protocol, another origin.)
  useEffect(() => {
    const canvas = stripRef.current;
    if (!path || !info || info.duration <= 0 || !info.width || !canvas) return;
    let cancelled = false;
    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth || 640;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(THUMB_HEIGHT * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const thumbW = THUMB_HEIGHT * (info.width / info.height);
    const count = clamp(Math.ceil(cssW / Math.max(24, thumbW)), 4, MAX_THUMBS);
    const slotW = canvas.width / count;
    // Cover-crop the frame into each slot.
    const vAspect = info.width / info.height;
    const sAspect = slotW / canvas.height;
    const sw = vAspect > sAspect ? info.height * sAspect : info.width;
    const sh = vAspect > sAspect ? info.height : info.width / sAspect;
    const sx = (info.width - sw) / 2;
    const sy = (info.height - sh) / 2;

    const probe = document.createElement('video');
    probe.muted = true;
    probe.preload = 'auto';
    probe.src = convertFileSrc(path);
    const seek = (t: number) => new Promise<void>((resolve, reject) => {
      const done = () => { probe.removeEventListener('seeked', done); probe.removeEventListener('error', fail); resolve(); };
      const fail = () => { probe.removeEventListener('seeked', done); probe.removeEventListener('error', fail); reject(new Error('seek failed')); };
      probe.addEventListener('seeked', done);
      probe.addEventListener('error', fail);
      probe.currentTime = t;
    });

    (async () => {
      await new Promise<void>((resolve, reject) => {
        if (probe.readyState >= 1) return resolve();
        probe.addEventListener('loadedmetadata', () => resolve(), { once: true });
        probe.addEventListener('error', () => reject(new Error('load failed')), { once: true });
      });
      for (let i = 0; i < count && !cancelled; i++) {
        const t = Math.min(info.duration - 0.05, ((i + 0.5) / count) * info.duration);
        await seek(Math.max(0, t));
        if (cancelled) break;
        ctx.drawImage(probe, sx, sy, sw, sh, Math.round(i * slotW), 0, Math.ceil(slotW), canvas.height);
      }
    })().catch(() => { /* the strip stays empty; trimming still works */ })
      .finally(() => {
        probe.removeAttribute('src');
        probe.load();
      });
    return () => { cancelled = true; };
  }, [path, info]);

  // ---- Timeline dragging ----
  const timeAt = useCallback((clientX: number) => {
    const track = trackRef.current;
    if (!track || duration <= 0) return 0;
    const r = track.getBoundingClientRect();
    return clamp((clientX - r.left) / r.width, 0, 1) * duration;
  }, [duration]);

  const showFrame = (t: number) => {
    const v = videoRef.current;
    if (v) v.currentTime = t;
  };

  const onPointerDown = (kind: DragKind) => (e: React.PointerEvent) => {
    if (!info || duration <= 0 || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const t = timeAt(e.clientX);
    dragRef.current = { kind, pointer: e.pointerId, grabT: t, start, end };
    setDragging(kind);
    if (kind === 'seek') showFrame(clamp(t, start, end));
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointer !== e.pointerId) return;
    const t = timeAt(e.clientX);
    if (d.kind === 'start') {
      const s = clamp(t, 0, d.end - MIN_CLIP);
      setStart(s);
      showFrame(s);
    } else if (d.kind === 'end') {
      const en = clamp(t, d.start + MIN_CLIP, duration);
      setEnd(en);
      showFrame(Math.max(d.start, en - 0.05));
    } else if (d.kind === 'range') {
      const len = d.end - d.start;
      const s = clamp(d.start + (t - d.grabT), 0, duration - len);
      setStart(s);
      setEnd(s + len);
      showFrame(s);
    } else {
      showFrame(clamp(t, rangeRef.current.start, rangeRef.current.end));
    }
  };

  const endDrag = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointer !== e.pointerId) return;
    dragRef.current = null;
    setDragging(null);
    if (d.kind !== 'seek') showFrame(rangeRef.current.start);
  };

  const nudge = (which: 'start' | 'end') => (e: React.KeyboardEvent) => {
    const step = (e.shiftKey ? 10 : 1) * NUDGE;
    let delta = 0;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -step;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = step;
    else return;
    e.preventDefault();
    if (which === 'start') {
      const s = clamp(start + delta, 0, end - MIN_CLIP);
      setStart(s);
      showFrame(s);
    } else {
      const en = clamp(end + delta, start + MIN_CLIP, duration);
      setEnd(en);
      showFrame(Math.max(start, en - 0.05));
    }
  };

  const setAtPlayhead = (which: 'start' | 'end') => {
    const v = videoRef.current;
    if (!v || !info) return;
    const t = v.currentTime;
    if (which === 'start') setStart(clamp(t, 0, end - MIN_CLIP));
    else setEnd(clamp(t, start + MIN_CLIP, duration));
  };

  const useWholeVideo = () => {
    if (!info) return;
    setStart(0);
    setEnd(info.duration);
    showFrame(0);
  };

  // ---- Fill / fit (applies live when the running video is the one shown) ----
  const changeFit = (next: Fit) => {
    setFit(next);
    const saved = savedRef.current;
    if (active && saved && path === saved.video) {
      setLiveFit(next).catch(err => setNotice('Could not update the wallpaper: ' + errorText(err)));
      savedRef.current = { ...saved, fit: next };
    }
  };

  // ---- Apply / stop ----
  const waitForPlugin = async (): Promise<string> => {
    const deadline = Date.now() + 30_000;
    let last = '';
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 300));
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
    if (!path || busy) return;
    setNotice(null);
    try {
      let managed = path;
      if (!isManaged(path)) {
        setBusy('Adding the video to Graffiti…');
        managed = await importLiveVideo(path);
      }
      setBusy('Applying to your desktop…');
      // A range covering the whole video is saved as "to the end" so it stays
      // correct even if the reported duration is a few frames off.
      const wholeEnd = !info || end >= info.duration - 0.05;
      const scene: LiveScene = {
        video: managed,
        sourceName,
        start: info ? start : 0,
        end: wholeEnd ? 0 : end,
        fit,
      };
      const scenePath = await startLiveWallpaper(scene);
      const result = await waitForPlugin();
      if (result.startsWith('error')) {
        setNotice('The desktop renderer reported: ' + result.replace(/^error:\s*/, ''));
        return;
      }
      savedRef.current = scene;
      setPath(managed);
      onActivated(scenePath, scene);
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
      await stopLiveWallpaper();
      onStopped();
    } catch (err) {
      setNotice('Could not stop the wallpaper: ' + errorText(err));
    } finally {
      setBusy(null);
    }
  };

  // ---- Render ----
  const length = Math.max(0, end - start);
  const pct = (t: number) => (duration > 0 ? (t / duration) * 100 : 0);
  const videoPixels = info ? info.width * info.height : 0;
  const large = videoPixels > screenW * screenH * 1.6;
  const canApply = !!path && !busy && (!!info || !!previewError);

  const handleStyle = (left: number): React.CSSProperties => ({
    position: 'absolute', top: '-6px', bottom: '-6px', left: `${left}%`, width: '14px', marginLeft: '-7px',
    background: 'var(--highlight)', border: '2px solid var(--text-dark)', borderRadius: '6px',
    cursor: 'ew-resize', touchAction: 'none', zIndex: 3, outline: 'none',
  });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="popup-window large" style={{ maxWidth: '1120px', position: 'relative' }} aria-busy={!!busy}>
        <div className="popup-top-bar">
          <h2>Live Wallpaper</h2>
          <button className="close-circle-x" onClick={onClose} disabled={!!busy} aria-label="Close">✕</button>
        </div>

        <div className="canvas-workspace-grid" style={{ gridTemplateColumns: '300px 1fr', gap: '24px', alignItems: 'stretch' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', overflowY: 'auto', paddingRight: '4px', maxHeight: '70vh' }}>
            <button className="pill-select-btn" onClick={pickVideo} disabled={!!busy}>
              <span style={{ fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {path ? sourceName : 'Choose a video…'}
              </span>
              <span className="caret">Browse</span>
            </button>

            <div className="sidebar-box">
              <h4>Clip</h4>
              <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', rowGap: '6px', columnGap: '12px', fontSize: '0.84rem' }}>
                <span style={{ color: 'var(--text-muted)' }}>Start</span><span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{formatTime(start)}</span>
                <span style={{ color: 'var(--text-muted)' }}>End</span><span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{formatTime(info ? end : 0)}</span>
                <span style={{ color: 'var(--text-muted)' }}>Length</span><span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{info ? formatTime(length) : '–'}</span>
              </div>
              <div className="control-row-split" style={{ marginTop: '8px' }}>
                <button type="button" className="pill-select-btn" disabled={!info} onClick={() => setAtPlayhead('start')}>Start here</button>
                <button type="button" className="pill-select-btn" disabled={!info} onClick={() => setAtPlayhead('end')}>End here</button>
              </div>
              <button type="button" className="btn-outline-pill" style={{ padding: '4px 12px', fontSize: '0.74rem', alignSelf: 'flex-start', marginTop: '4px' }}
                disabled={!info} onClick={useWholeVideo}>Use the whole video</button>
            </div>

            <div className="sidebar-box">
              <h4>Framing</h4>
              <div className="control-row-split" role="group" aria-label="Framing">
                <button type="button" aria-pressed={fit === 'fill'} className={`pill-select-btn ${fit === 'fill' ? 'active' : ''}`}
                  onClick={() => changeFit('fill')} title="Cover the whole screen, cropping the edges">Fill</button>
                <button type="button" aria-pressed={fit === 'fit'} className={`pill-select-btn ${fit === 'fit' ? 'active' : ''}`}
                  onClick={() => changeFit('fit')} title="Show the whole frame with bars">Fit</button>
              </div>
            </div>

            {info && (
              <div className="sidebar-box">
                <h4>Video</h4>
                <span style={{ fontSize: '0.8rem' }}>{info.width} × {info.height} · {formatTime(info.duration)}</span>
                {large && (
                  <span style={{ fontSize: '0.74rem', opacity: 0.75, marginTop: '4px' }}>
                    This video is larger than your {screenW} × {screenH} screen. It plays fine, but decoding it uses
                    more memory (a 4K video needs several hundred MB). A copy exported at your screen size uses much less.
                  </span>
                )}
              </div>
            )}

            <span style={{ fontSize: '0.74rem', opacity: 0.7 }}>
              Plays without sound, loops the selected part, and pauses while a full-screen app covers the desktop.
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', minHeight: '420px', minWidth: 0 }}>
            <div style={{ position: 'relative', width: '100%', aspectRatio: String(screenAspect), borderRadius: '18px', overflow: 'hidden', background: '#0b0a08' }}>
              {path && (
                <video
                  key={path}
                  ref={videoRef}
                  src={convertFileSrc(path)}
                  muted
                  playsInline
                  preload="auto"
                  onLoadedMetadata={onLoadedMetadata}
                  onError={onVideoError}
                  onClick={() => setPlaying(p => !p)}
                  style={{ width: '100%', height: '100%', objectFit: fit === 'fill' ? 'cover' : 'contain', display: 'block', cursor: 'pointer' }}
                />
              )}
              {(!path || previewError || !info) && (
                <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none',
                  color: previewError ? '#ff8a7a' : 'rgba(245,239,226,0.8)', fontSize: '0.86rem', fontWeight: 600, padding: '24px', textAlign: 'center',
                  textShadow: '0 1px 2px rgba(0,0,0,0.6)' }}>
                  {!path ? 'Choose a video to begin' : previewError ?? 'Loading preview…'}
                </div>
              )}
              {info && (
                <button type="button" onClick={() => setPlaying(p => !p)} aria-label={playing ? 'Pause preview' : 'Play preview'}
                  style={{ position: 'absolute', left: '12px', bottom: '12px', padding: '6px 14px', borderRadius: '999px', border: 'none',
                    background: 'rgba(11,10,8,0.7)', color: '#f5efe2', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer' }}>
                  {playing ? 'Pause' : 'Play'}
                </button>
              )}
            </div>

            {/* Timeline: filmstrip, selected range with two handles, playhead. */}
            <div style={{ padding: '8px 8px 0' }}>
              <div ref={trackRef}
                style={{ position: 'relative', height: `${THUMB_HEIGHT}px`, borderRadius: '10px', background: '#16130e',
                  cursor: info ? 'pointer' : 'default', touchAction: 'none', userSelect: 'none', opacity: info ? 1 : 0.5 }}
                onPointerDown={onPointerDown('seek')} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}>
                <canvas ref={stripRef} aria-hidden="true"
                  style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', borderRadius: '10px', pointerEvents: 'none' }} />
                {info && (
                  <>
                    {/* Dim what is outside the clip. */}
                    <div style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: `${pct(start)}%`, background: 'rgba(11,10,8,0.68)', borderRadius: '10px 0 0 10px', pointerEvents: 'none' }} />
                    <div style={{ position: 'absolute', top: 0, bottom: 0, left: `${pct(end)}%`, right: 0, background: 'rgba(11,10,8,0.68)', borderRadius: '0 10px 10px 0', pointerEvents: 'none' }} />
                    <div
                      onPointerDown={onPointerDown('range')} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
                      title="Drag to move the clip"
                      style={{ position: 'absolute', top: 0, bottom: 0, left: `${pct(start)}%`, width: `${pct(end) - pct(start)}%`,
                        borderTop: '3px solid var(--highlight)', borderBottom: '3px solid var(--highlight)', boxSizing: 'border-box',
                        cursor: dragging === 'range' ? 'grabbing' : 'grab', touchAction: 'none', zIndex: 2 }} />
                    <div ref={playheadRef}
                      style={{ position: 'absolute', top: '-4px', bottom: '-4px', width: '2px', marginLeft: '-1px', background: '#f5efe2',
                        boxShadow: '0 0 0 1px rgba(11,10,8,0.6)', pointerEvents: 'none', zIndex: 4 }} />
                    <div role="slider" tabIndex={0} aria-label="Clip start" aria-valuemin={0} aria-valuemax={duration} aria-valuenow={start}
                      aria-valuetext={formatTime(start)}
                      onPointerDown={onPointerDown('start')} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
                      onKeyDown={nudge('start')} style={handleStyle(pct(start))} />
                    <div role="slider" tabIndex={0} aria-label="Clip end" aria-valuemin={0} aria-valuemax={duration} aria-valuenow={end}
                      aria-valuetext={formatTime(end)}
                      onPointerDown={onPointerDown('end')} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
                      onKeyDown={nudge('end')} style={handleStyle(pct(end))} />
                  </>
                )}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '8px', fontSize: '0.74rem', color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                <span>0:00.0</span>
                <span>Drag the handles to trim · drag the clip to move it · arrow keys nudge (Shift for 1 s)</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            {active && (
              <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                Fill and Fit update the desktop live. A new clip or trim applies when you press Set as wallpaper.
              </div>
            )}
            {notice && <div role="alert" style={{ fontSize: '0.8rem', color: '#ff8a7a', fontWeight: 600 }}>{notice}</div>}

            <div style={{ display: 'flex', gap: '10px', marginTop: 'auto' }}>
              <button className="btn-dark-pill"
                style={{ background: 'var(--highlight)', color: 'var(--text-dark)', flex: 1, padding: '14px', fontSize: '0.92rem' }}
                onClick={apply} disabled={!canApply}>
                {busy?.startsWith('Applying') ? 'Applying…' : 'Set as wallpaper'}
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
              {busy.startsWith('Adding') && <p>Large videos on another drive are copied; this can take a moment.</p>}
              {busy.startsWith('Applying') && <p>Starting video playback in the desktop renderer.</p>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
