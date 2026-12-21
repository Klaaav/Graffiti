// Live wallpaper card: pick a clip, trim it on a zoomable filmstrip timeline,
// choose fill or fit, and hand it to the native LiveWallpaper renderer plugin,
// which loops the trimmed range behind the desktop icons.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import {
  getLiveScene, getStatus, importLiveVideo, setLiveFit, startLiveWallpaper, stopLiveWallpaper,
  type LiveScene,
} from '../ipc';
import { Icon, Scroll, Seg, errorText, fileName } from './controls';

interface Props {
  /** True while the LiveWallpaper plugin is the active desktop effect. */
  active: boolean;
  /** True while this card is the one in view (the preview pauses otherwise). */
  visible: boolean;
  status: string;
  onActivated: (scenePath: string, scene: LiveScene) => void;
  onStopped: () => void;
}

const VIDEO_EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm', 'mkv'];
const MIN_CLIP = 0.5;          // seconds; the native side enforces the same minimum
const FRAMES = 40;             // filmstrip frames captured once per video
const NUDGE = 0.1;
const MAX_ZOOM = 8;

type Fit = 'fill' | 'fit';
type DragKind = 'start' | 'end' | 'range' | 'seek';
interface VideoInfo { duration: number; width: number; height: number }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 75.25 -> "1:15.2" */
function formatTime(t: number): string {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const tenths = Math.floor(t * 10 + 1e-6);
  const m = Math.floor(tenths / 600);
  const s = Math.floor((tenths % 600) / 10);
  return `${m}:${String(s).padStart(2, '0')}.${tenths % 10}`;
}

const isManaged = (path: string) => /[\\/]Graffiti[\\/]live[\\/]videos[\\/]/i.test(path);

export default function LiveCard({ active, visible, status, onActivated, onStopped }: Props) {
  const [path, setPath] = useState<string | null>(null);
  const [sourceName, setSourceName] = useState('');
  const [info, setInfo] = useState<VideoInfo | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [fit, setFit] = useState<Fit>('fill');
  const [playing, setPlaying] = useState(false);   // paused whenever the app opens
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState<DragKind | null>(null);
  const [zoom, setZoom] = useState(1);
  const [frames, setFrames] = useState<HTMLCanvasElement[]>([]);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  // The preview <video> exists only while this card is in view: a loaded video
  // holds decoder memory in the WebView's GPU process (RAM on integrated GPUs).
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const bindVideo = useCallback((el: HTMLVideoElement | null) => { videoRef.current = el; setVideoEl(el); }, []);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLCanvasElement | null>(null);
  const savedRef = useRef<LiveScene | null>(null);
  const rangeRef = useRef({ start: 0, end: 0 });
  const dragRef = useRef<{ kind: DragKind; pointer: number; grabT: number; start: number; end: number } | null>(null);
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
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

  // Leaving the section pauses the preview.
  useEffect(() => { if (!visible) setPlaying(false); }, [visible]);

  const pickVideo = async () => {
    if (busy) return;
    setNotice(null);
    const selected = await open({ multiple: false, filters: [{ name: 'Video', extensions: VIDEO_EXTENSIONS }] }).catch(() => null);
    if (typeof selected !== 'string') return;
    setPath(selected);
    setSourceName(fileName(selected));
    setInfo(null);
    setFrames([]);
    setPreviewError(null);
    setStart(0);
    setEnd(0);
    setZoom(1);
    setPlaying(false);
  };

  // ---- Preview metadata ----
  const onLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    const d = Number.isFinite(v.duration) ? v.duration : 0;
    // Coming back to the card reloads the same video: keep the same info object so
    // the filmstrip is not captured again.
    setInfo(prev => prev && prev.duration === d && prev.width === v.videoWidth && prev.height === v.videoHeight
      ? prev : { duration: d, width: v.videoWidth, height: v.videoHeight });
    setPreviewError(null);
    const s = clamp(rangeRef.current.start, 0, Math.max(0, d - MIN_CLIP));
    const e = rangeRef.current.end > 0 ? clamp(rangeRef.current.end, s + MIN_CLIP, d) : d;
    setStart(s);
    setEnd(e);
    v.currentTime = s;
  };

  const onVideoError = () => {
    setInfo(null);
    setPreviewError('This video cannot be previewed here (its codec may need a Windows video extension). You can still set the whole video as wallpaper.');
  };

  // ---- Looping playback inside the range, playhead follow ----
  useEffect(() => {
    const v = videoEl;
    if (!v || !info) return;
    const place = () => {
      const head = playheadRef.current;
      if (head && info.duration > 0) head.style.left = `${(v.currentTime / info.duration) * 100}%`;
    };
    v.addEventListener('seeked', place);
    place();
    // Animate only while something moves; a paused preview costs nothing.
    if (!playing && !dragging) return () => v.removeEventListener('seeked', place);
    let raf = 0;
    const tick = () => {
      const { start: s, end: e } = rangeRef.current;
      if (!dragRef.current && (v.currentTime >= e - 0.02 || v.currentTime < s - 0.05)) v.currentTime = s;
      const head = playheadRef.current, track = trackRef.current, wrap = wrapRef.current;
      if (head && info.duration > 0) {
        head.style.left = `${(v.currentTime / info.duration) * 100}%`;
        if (track && wrap && zoomRef.current > 1 && !v.paused && !dragRef.current) {
          const x = (v.currentTime / info.duration) * track.offsetWidth, w = wrap.clientWidth;
          if (x < wrap.scrollLeft || x > wrap.scrollLeft + w - 20) wrap.scrollLeft = x - w * 0.2;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); v.removeEventListener('seeked', place); };
  }, [info, videoEl, playing, dragging]);

  useEffect(() => {
    const v = videoEl;
    if (!v || !info) return;
    if (playing && !dragging) void v.play().catch(() => setPlaying(false));
    else v.pause();
  }, [playing, dragging, info, videoEl]);

  // ---- Filmstrip: capture frames once per video into small canvases ----
  // A separate hidden video seeks through the file; frames are drawn straight
  // into canvases (pixels cannot be read back: the asset protocol is another origin).
  useEffect(() => {
    if (!path || !info || info.duration <= 0 || !info.width) return;
    let cancelled = false;
    const h = 52 * Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(h * Math.min(2.4, Math.max(0.5, info.width / info.height)));
    const probe = document.createElement('video');
    probe.muted = true;
    probe.preload = 'metadata'; // fetch only what each seek needs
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
      const out: HTMLCanvasElement[] = [];
      const vA = info.width / info.height, sA = w / h;
      const sw = vA > sA ? info.height * sA : info.width, sh = vA > sA ? info.height : info.width / sA;
      for (let i = 0; i < FRAMES && !cancelled; i++) {
        await seek(Math.max(0, Math.min(info.duration - 0.05, ((i + 0.5) / FRAMES) * info.duration)));
        if (cancelled) break;
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        c.getContext('2d')?.drawImage(probe, (info.width - sw) / 2, (info.height - sh) / 2, sw, sh, 0, 0, w, h);
        out.push(c);
        if (i % 8 === 7 || i === FRAMES - 1) setFrames([...out]);
      }
    })().catch(() => { /* the strip stays empty; trimming still works */ })
      .finally(() => { probe.removeAttribute('src'); probe.load(); });
    return () => { cancelled = true; };
  }, [path, info]);

  // Draw the strip at the current zoom from the captured frames.
  const drawStrip = useCallback(() => {
    const c = stripRef.current, track = trackRef.current;
    if (!c || !track) return;
    const r = track.getBoundingClientRect();
    if (!r.width) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.min(16000, Math.round(r.width * dpr));
    c.height = Math.round(r.height * dpr);
    const g = c.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, c.width, c.height);
    if (!frames.length) return;
    const fw = frames[0].width * (c.height / frames[0].height);
    const n = Math.max(1, Math.ceil(c.width / fw)), slot = c.width / n;
    for (let i = 0; i < n; i++) {
      const f = frames[Math.min(FRAMES - 1, Math.floor(((i + 0.5) / n) * FRAMES))] ?? frames[frames.length - 1];
      g.drawImage(f, 0, 0, f.width, f.height, Math.round(i * slot), 0, Math.ceil(slot) + 1, c.height);
    }
  }, [frames]);
  useEffect(() => { drawStrip(); }, [drawStrip, zoom]);
  useEffect(() => {
    const t = trackRef.current;
    if (!t) return;
    const ro = new ResizeObserver(() => drawStrip());
    ro.observe(t);
    return () => ro.disconnect();
  }, [drawStrip]);

  // ---- Zoom (keeps the time under the pointer, or the centre, still) ----
  const applyZoom = useCallback((z: number, anchorX?: number) => {
    const wrap = wrapRef.current;
    const old = zoomRef.current;
    z = clamp(Math.round(z * 100) / 100, 1, MAX_ZOOM);
    if (!wrap || z === old) return;
    const wr = wrap.getBoundingClientRect(), ax = anchorX ?? wr.left + wr.width / 2;
    const frac = (wrap.scrollLeft + ax - wr.left) / (wr.width * old);
    zoomRef.current = z;
    setZoom(z);
    requestAnimationFrame(() => { wrap.scrollLeft = frac * wr.width * z - (ax - wr.left); });
  }, []);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) { e.preventDefault(); e.stopPropagation(); applyZoom(zoomRef.current * Math.exp(-e.deltaY * 0.0035), e.clientX); return; }
      if (zoomRef.current > 1) { e.preventDefault(); e.stopPropagation(); wrap.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY; }
    };
    wrap.addEventListener('wheel', onWheel, { passive: false });
    return () => wrap.removeEventListener('wheel', onWheel);
  }, [applyZoom]);

  // ---- Timeline dragging ----
  const timeAt = useCallback((clientX: number) => {
    const track = trackRef.current;
    if (!track || duration <= 0) return 0;
    const r = track.getBoundingClientRect();
    return clamp((clientX - r.left) / r.width, 0, 1) * duration;
  }, [duration]);

  const showFrame = (t: number) => { const v = videoRef.current; if (v) v.currentTime = t; };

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
    if (d.kind === 'start') { const s = clamp(t, 0, d.end - MIN_CLIP); setStart(s); showFrame(s); }
    else if (d.kind === 'end') { const en = clamp(t, d.start + MIN_CLIP, duration); setEnd(en); showFrame(Math.max(d.start, en - 0.05)); }
    else if (d.kind === 'range') {
      const len = d.end - d.start, s = clamp(d.start + (t - d.grabT), 0, duration - len);
      setStart(s); setEnd(s + len); showFrame(s);
    } else showFrame(clamp(t, rangeRef.current.start, rangeRef.current.end));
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
    const delta = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -step : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? step : 0;
    if (!delta) return;
    e.preventDefault();
    e.stopPropagation();
    if (which === 'start') { const s = clamp(start + delta, 0, end - MIN_CLIP); setStart(s); showFrame(s); }
    else { const en = clamp(end + delta, start + MIN_CLIP, duration); setEnd(en); showFrame(Math.max(start, en - 0.05)); }
  };
  const setAtPlayhead = (which: 'start' | 'end') => {
    const v = videoRef.current;
    if (!v || !info) return;
    if (which === 'start') setStart(clamp(v.currentTime, 0, end - MIN_CLIP));
    else setEnd(clamp(v.currentTime, start + MIN_CLIP, duration));
  };
  const useWholeVideo = () => { if (!info) return; setStart(0); setEnd(info.duration); showFrame(0); };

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
        setBusy('Adding the video to Graffiti wall…');
        managed = await importLiveVideo(path);
      }
      setBusy('Applying to your desktop…');
      // A range covering the whole video is saved as "to the end" so it stays
      // correct even if the reported duration is a few frames off.
      const wholeEnd = !info || end >= info.duration - 0.05;
      const scene: LiveScene = { video: managed, sourceName, start: info ? start : 0, end: wholeEnd ? 0 : end, fit };
      const scenePath = await startLiveWallpaper(scene);
      const result = await waitForPlugin();
      if (result.startsWith('error')) {
        setNotice('The desktop renderer reported: ' + result.replace(/^error:\s*/, ''));
        return;
      }
      savedRef.current = scene;
      setPath(managed);
      onActivated(scenePath, scene);
    } catch (err) {
      setNotice('Could not set the wallpaper: ' + errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setBusy('Stopping…');
    try { await stopLiveWallpaper(); onStopped(); }
    catch (err) { setNotice('Could not stop the wallpaper: ' + errorText(err)); }
    finally { setBusy(null); }
  };

  // ---- Render ----
  const length = Math.max(0, end - start);
  const pct = (t: number) => (duration > 0 ? (t / duration) * 100 : 0);
  const large = info ? info.width * info.height > screenW * screenH * 1.6 : false;
  const canApply = !!path && !busy && (!!info || !!previewError);
  const ticks = useMemo(() => {
    if (!duration) return [] as number[];
    const w = (trackRef.current?.getBoundingClientRect().width || 600);
    const step = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find(s => (s * w) / duration >= 70) || 600;
    const out: number[] = [];
    for (let t = 0; t <= duration + 1e-6; t += step) out.push(t);
    return out;
  }, [duration, zoom, frames.length]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <div className="vid-stage" style={{ '--ar': String(screenAspect) } as React.CSSProperties}>
        <div className="vw">
          <div className={`vid${fit === 'fit' ? ' fit' : ''}`}>
            {path && visible && (
              <video key={path} ref={bindVideo} src={convertFileSrc(path)} muted playsInline preload="metadata"
                onLoadedMetadata={onLoadedMetadata} onError={onVideoError}
                onClick={() => info && setPlaying(p => !p)} aria-label="Video preview" />
            )}
            {(!path || previewError || (!info && visible)) && (
              <div className={`empty${previewError ? ' bad' : ''}`}>
                {!path ? 'Choose a video to begin' : previewError ?? 'Loading preview…'}
              </div>
            )}
            {info && <span className="badge">{info.width} × {info.height} · {formatTime(info.duration)}</span>}
            {info && (
              <button type="button" className="play" onClick={() => setPlaying(p => !p)} aria-label={playing ? 'Pause preview' : 'Play preview'}>
                <Icon name={playing ? 'pause' : 'play'} size={12} /><span>{playing ? 'Pause' : 'Play'}</span>
              </button>
            )}
          </div>
        </div>
        <div className="vw">
          <div className="tl-wrap" ref={wrapRef}>
            <div ref={trackRef} className={`tl${info ? '' : ' off'}`} style={{ width: `${zoom * 100}%` }}
              onPointerDown={onPointerDown('seek')} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}>
              <canvas ref={stripRef} aria-hidden="true" />
              {info && (
                <>
                  <div className="shade l" style={{ width: `${pct(start)}%` }} />
                  <div className="shade r" style={{ left: `${pct(end)}%` }} />
                  <div className={`range${dragging === 'range' ? ' grabbing' : ''}`} title="Drag to move the clip"
                    style={{ left: `${pct(start)}%`, width: `${pct(end) - pct(start)}%` }}
                    onPointerDown={onPointerDown('range')} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} />
                  <div ref={playheadRef} className="ph" />
                  <div className="h" role="slider" tabIndex={0} aria-label="Clip start" aria-valuemin={0} aria-valuemax={duration}
                    aria-valuenow={start} aria-valuetext={formatTime(start)} style={{ left: `${pct(start)}%` }}
                    onPointerDown={onPointerDown('start')} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
                    onKeyDown={nudge('start')} />
                  <div className="h" role="slider" tabIndex={0} aria-label="Clip end" aria-valuemin={0} aria-valuemax={duration}
                    aria-valuenow={end} aria-valuetext={formatTime(end)} style={{ left: `${pct(end)}%` }}
                    onPointerDown={onPointerDown('end')} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
                    onKeyDown={nudge('end')} />
                </>
              )}
            </div>
            <div className="ruler" style={{ width: `${zoom * 100}%` }}>
              {ticks.map(t => <span key={t} style={{ left: `${pct(t)}%` }}>{formatTime(t)}</span>)}
            </div>
          </div>
          <div className="tl-foot">
            <span className="help">Drag handles to trim · drag the clip to move it · arrow keys nudge · Ctrl + scroll zooms</span>
            <div className="zoom" role="group" aria-label="Timeline zoom">
              <button type="button" aria-label="Zoom out" disabled={zoom <= 1} onClick={() => applyZoom(zoom / 1.5)}>−</button>
              <output>{zoom % 1 ? zoom.toFixed(1) : zoom}×</output>
              <button type="button" aria-label="Zoom in" disabled={zoom >= MAX_ZOOM || !info} onClick={() => applyZoom(zoom * 1.5)}>+</button>
              <button type="button" className="fitb" disabled={zoom === 1} onClick={() => applyZoom(1)}>FIT</button>
            </div>
          </div>
        </div>
      </div>

      <div className="col ctrl">
        <div className="tagline"><span className={`dot${active ? ' on' : ''}`} /><span>{active ? status : 'Not playing'}</span></div>
        <div><h2 className="card-title">Live wallpaper</h2><p className="card-sub">Loops the part you choose, silently</p></div>
        <Scroll className="grow col" style={{ gap: 10 }}>
          <button type="button" className="pill" style={{ flex: 'none' }} onClick={pickVideo} disabled={!!busy}>
            <span className="grow"><span className="k">Video</span><span className="v">{path ? sourceName : 'Choose a video…'}</span></span>
            <span className="act">{path ? 'Change' : 'Browse'}</span>
          </button>
          <div className="clip">
            <div><span>Start</span><b>{formatTime(start)}</b></div>
            <div><span>End</span><b>{formatTime(info ? end : 0)}</b></div>
            <div className="hl"><span>Length</span><b>{info ? formatTime(length) : '–'}</b></div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="pill sm grow" disabled={!info} onClick={() => setAtPlayhead('start')}>Start here</button>
            <button type="button" className="pill sm grow" disabled={!info} onClick={() => setAtPlayhead('end')}>End here</button>
            <button type="button" className="pill sm" disabled={!info} onClick={useWholeVideo} title="Use the whole video">Whole</button>
          </div>
          <div className="row between">
            <span className="lbl">Framing</span>
            <Seg label="Framing" value={fit} onChange={changeFit} style={{ width: 170 }} options={[
              { v: 'fill', label: 'Fill', title: 'Cover the screen, cropping the edges' },
              { v: 'fit', label: 'Fit', title: 'Show the whole frame with bars' },
            ]} />
          </div>
          {active && <p className="note">Fill and Fit update the desktop live. A new clip or trim applies when you press Update wallpaper.</p>}
          {notice && <p className="err" role="alert">{notice}</p>}
          <p className="warn" style={{ marginTop: 'auto' }}>
            <Icon name="warn" />
            <span>
              {large ? `This video is larger than your ${screenW} × ${screenH} screen. ` : ''}
              Higher resolutions use more RAM and GPU video decoding. A 4K clip can need several hundred MB; one at your screen size ({screenW} × {screenH}) needs far less.
            </span>
          </p>
        </Scroll>
        <div className="row">
          <button type="button" className="btn-solid grow" onClick={apply} disabled={!canApply}>
            {busy?.startsWith('Applying') ? 'Applying…' : active ? 'Update wallpaper' : 'Set as wallpaper'}
          </button>
          <button type="button" className="btn-line" onClick={stop} disabled={!active || !!busy}>Stop</button>
        </div>
      </div>

      {busy && (
        <div className="busy" role="status" aria-live="polite">
          <div className="busy-panel">
            <div className="spinner" aria-hidden="true" />
            <b>{busy}</b>
            {busy.startsWith('Adding') && <p>Large videos on another drive are copied; this can take a moment.</p>}
            {busy.startsWith('Applying') && <p>Starting video playback in the desktop renderer.</p>}
          </div>
        </div>
      )}
    </>
  );
}
