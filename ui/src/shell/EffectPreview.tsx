import { useEffect, useRef } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';

// A light 2D stand-in for each native effect, so the user can feel an effect
// before putting it on the desktop. It only animates while the cursor is over
// it (plus a short settle), so an idle settings window costs nothing.

interface Props {
  effect: string;
  /** Primary image; for Cursor Reveal the shown layer, for Depth Parallax the wallpaper. */
  imageA: string | null;
  /** Cursor Reveal's revealed layer, or Depth Parallax's depth map. */
  imageB: string | null;
  params: Record<string, number>;
  outlineColor: string;
  onTouched?: () => void;
}

type Loaded = { img: HTMLImageElement; scaled: HTMLCanvasElement | null };

function loadImage(path: string | null, cache: Map<string, HTMLImageElement>, onLoad: () => void): HTMLImageElement | null {
  if (!path) return null;
  let img = cache.get(path);
  if (!img) {
    img = new Image();
    img.decoding = 'async';
    img.src = convertFileSrc(path);
    img.onload = onLoad;
    cache.set(path, img);
  }
  return img;
}

export default function EffectPreview({ effect, imageA, imageB, params, outlineColor, onTouched }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const live = useRef({ effect, params, outlineColor, imageA, imageB });
  live.current = { effect, params, outlineColor, imageA, imageB };
  const api = useRef<{ redraw: () => void } | null>(null);

  useEffect(() => {
    const cv = canvasRef.current!;
    const ctx = cv.getContext('2d')!;
    const mask = document.createElement('canvas'), mctx = mask.getContext('2d')!;
    const tmp = document.createElement('canvas'), tctx = tmp.getContext('2d')!;
    const cache = new Map<string, HTMLImageElement>();
    const scaledCache = new Map<string, Loaded>();
    let W = 1, H = 1, DPR = 1;
    const ptr = { x: 0.5, y: 0.5, tx: 0.5, ty: 0.5, vx: 0, vy: 0, inside: false };
    let raf = 0, runUntil = 0, last = performance.now();

    // Cover-fit each image once per size, so frames never resample a 4K file.
    const scaled = (path: string | null): HTMLCanvasElement | null => {
      const img = loadImage(path, cache, () => { scaledCache.delete(path!); redraw(); });
      if (!img || !img.complete || !img.naturalWidth) return null;
      const key = path!;
      const hit = scaledCache.get(key);
      if (hit?.scaled && hit.scaled.width === W && hit.scaled.height === H) return hit.scaled;
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const k = Math.max(W / img.naturalWidth, H / img.naturalHeight);
      const w = img.naturalWidth * k, h = img.naturalHeight * k;
      c.getContext('2d')!.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
      scaledCache.set(key, { img, scaled: c });
      return c;
    };
    // Depth Parallax: the near layer is the picture masked by its depth map.
    let nearKey = '', near: HTMLCanvasElement | null = null;
    const nearLayer = (img: HTMLCanvasElement, depth: HTMLCanvasElement | null, key: string) => {
      if (!depth) return null;
      if (near && nearKey === key && near.width === W) return near;
      near = document.createElement('canvas'); near.width = W; near.height = H;
      const n = near.getContext('2d')!;
      n.drawImage(depth, 0, 0);
      const d = n.getImageData(0, 0, W, H);
      for (let i = 0; i < d.data.length; i += 4) {
        const v = d.data[i];
        d.data[i + 3] = Math.max(0, Math.min(255, (v - 110) * 2.2));
      }
      n.putImageData(d, 0, 0);
      n.globalCompositeOperation = 'source-in';
      n.drawImage(img, 0, 0);
      nearKey = key;
      return near;
    };

    // A canvas can lose its GPU memory (the GPU process restarts when the window
    // is resized or memory runs short). The cached layers then come back blank and
    // the preview stays black, so rebuild everything from the decoded images.
    const rebuild = () => {
      scaledCache.clear();
      near = null; nearKey = '';
      mask.width = tmp.width = W; mask.height = tmp.height = H;
      redraw();
    };

    const resize = () => {
      const r = cv.getBoundingClientRect();
      DPR = Math.min(2, window.devicePixelRatio || 1);
      W = Math.max(1, Math.round(r.width * DPR)); H = Math.max(1, Math.round(r.height * DPR));
      cv.width = mask.width = tmp.width = W; cv.height = mask.height = tmp.height = H;
      redraw();
    };

    const draw = (dt: number) => {
      const { effect, params, outlineColor, imageA, imageB } = live.current;
      const v = (k: string, d: number) => (Number.isFinite(params[k]) ? params[k] : d);
      const k = v('stiffness', 60) * 1.2, damp = v('damping', 0.9);
      ptr.vx = (ptr.vx + (ptr.tx - ptr.x) * k * dt) * Math.pow(1 - damp, dt * 6);
      ptr.vy = (ptr.vy + (ptr.ty - ptr.y) * k * dt) * Math.pow(1 - damp, dt * 6);
      ptr.x += ptr.vx * dt * 6; ptr.y += ptr.vy * dt * 6;
      if (!Number.isFinite(ptr.x)) { ptr.x = ptr.tx; ptr.y = ptr.ty; ptr.vx = ptr.vy = 0; }

      if (ctx.isContextLost?.()) return; // wait for contextrestored
      const A = scaled(imageA);
      ctx.clearRect(0, 0, W, H);
      if (!A) return;
      const X = ptr.x * W, Y = ptr.y * H, M = Math.min(W, H);
      const zoomAt = (s: number, src: CanvasImageSource) => {
        ctx.translate(X, Y); ctx.scale(s, s); ctx.translate(-X, -Y); ctx.drawImage(src, 0, 0);
      };
      ctx.save();
      switch (effect) {
        case 'Cursor Reveal': {
          ctx.drawImage(A, 0, 0);
          const B = scaled(imageB);
          const rad = v('brushSize', 160) * DPR * 0.6, hard = v('brushHardness', 0.2), fade = v('fadeSpeed', 0.035);
          mctx.globalCompositeOperation = 'destination-out';
          mctx.fillStyle = `rgba(0,0,0,${Math.min(1, fade * 1.4)})`; mctx.fillRect(0, 0, W, H);
          mctx.globalCompositeOperation = 'source-over';
          if (ptr.inside) {
            const g = mctx.createRadialGradient(X, Y, rad * hard, X, Y, rad);
            g.addColorStop(0, 'rgba(0,0,0,1)'); g.addColorStop(1, 'rgba(0,0,0,0)');
            mctx.fillStyle = g; mctx.beginPath(); mctx.arc(X, Y, rad, 0, Math.PI * 2); mctx.fill();
          }
          if (B) {
            tctx.globalCompositeOperation = 'source-over'; tctx.clearRect(0, 0, W, H); tctx.drawImage(B, 0, 0);
            tctx.globalCompositeOperation = 'destination-in'; tctx.drawImage(mask, 0, 0); ctx.drawImage(tmp, 0, 0);
          }
          break;
        }
        case 'Gravity Lens': case 'Glass Lens': {
          ctx.drawImage(A, 0, 0);
          const glass = effect === 'Glass Lens';
          const R = (glass ? v('pressRadius', 0.08) : v('lensRadius', 0.08)) * M * 2.2;
          const mag = glass ? 1 + v('pressDepth', 0.03) * 12 : 1 / (1 + v('lensStrength', 5) * 0.06);
          const split = v('dispersion', 0.02) * 220 * DPR;
          ctx.save(); ctx.beginPath(); ctx.arc(X, Y, R, 0, Math.PI * 2); ctx.clip(); zoomAt(mag, A);
          if (split > 0.5) {
            ctx.globalCompositeOperation = 'screen'; ctx.globalAlpha = 0.28;
            ctx.drawImage(A, split, 0); ctx.drawImage(A, -split, 0);
          }
          ctx.restore();
          const rim = ctx.createRadialGradient(X, Y, R * 0.55, X, Y, R);
          if (glass) { rim.addColorStop(0, 'rgba(255,255,255,0)'); rim.addColorStop(0.85, 'rgba(255,255,255,.1)'); rim.addColorStop(1, 'rgba(255,255,255,.55)'); }
          else { const c = v('coreDarkening', 0.5); rim.addColorStop(0, `rgba(0,0,0,${c * 0.15})`); rim.addColorStop(0.8, 'rgba(0,0,0,.25)'); rim.addColorStop(1, 'rgba(0,0,0,.7)'); }
          ctx.fillStyle = rim; ctx.beginPath(); ctx.arc(X, Y, R, 0, Math.PI * 2); ctx.fill();
          if (glass) {
            const hl = ctx.createRadialGradient(X - R * 0.35, Y - R * 0.4, 0, X - R * 0.35, Y - R * 0.4, R * 0.45);
            hl.addColorStop(0, `rgba(255,255,255,${0.45 * v('shadingStrength', 0.5) + 0.1})`); hl.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = hl; ctx.beginPath(); ctx.arc(X, Y, R, 0, Math.PI * 2); ctx.fill();
          }
          break;
        }
        case 'Space Ball': {
          ctx.drawImage(A, 0, 0);
          const R = v('pressRadius', 0.3) * M * 0.6, depth = v('pressDepth', 2) / 10, dark = v('depthDarkening', 0);
          ctx.save(); ctx.beginPath(); ctx.arc(X, Y, R, 0, Math.PI * 2); ctx.clip(); zoomAt(1 - depth * 0.25, A); ctx.restore();
          const sh = ctx.createRadialGradient(X + R * 0.25, Y + R * 0.3, R * 0.1, X, Y, R);
          sh.addColorStop(0, `rgba(0,0,0,${0.15 + dark * 0.5})`); sh.addColorStop(0.75, 'rgba(0,0,0,.08)'); sh.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = sh; ctx.beginPath(); ctx.arc(X, Y, R, 0, Math.PI * 2); ctx.fill();
          const lip = ctx.createRadialGradient(X - R * 0.3, Y - R * 0.35, R * 0.6, X, Y, R * 1.08);
          lip.addColorStop(0, 'rgba(255,255,255,0)'); lip.addColorStop(0.92, 'rgba(255,255,255,.22)'); lip.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.fillStyle = lip; ctx.beginPath(); ctx.arc(X, Y, R * 1.08, 0, Math.PI * 2); ctx.fill();
          break;
        }
        case 'Brick Outline': {
          ctx.drawImage(A, 0, 0);
          const bw = v('brickWidth', 100) * DPR * 0.5, bh = v('brickHeight', 50) * DPR * 0.5;
          const lw = v('lineThickness', 3) * DPR * 0.6, R = v('effectRadius', 0.2) * M * 1.4, glow = v('glowIntensity', 1);
          tctx.globalCompositeOperation = 'source-over'; tctx.clearRect(0, 0, W, H);
          tctx.strokeStyle = outlineColor; tctx.lineWidth = lw; tctx.shadowColor = outlineColor; tctx.shadowBlur = 12 * glow * DPR;
          tctx.beginPath();
          for (let row = 0, y = 0; y < H + bh; row++, y += bh) {
            tctx.moveTo(0, y); tctx.lineTo(W, y);
            for (let x = (row % 2) * bw / 2; x < W; x += bw) { tctx.moveTo(x, y); tctx.lineTo(x, y + bh); }
          }
          tctx.stroke(); tctx.shadowBlur = 0; tctx.globalCompositeOperation = 'destination-in';
          const g = tctx.createRadialGradient(X, Y, 0, X, Y, R); g.addColorStop(0, 'rgba(0,0,0,1)'); g.addColorStop(1, 'rgba(0,0,0,0)');
          tctx.fillStyle = g; tctx.fillRect(0, 0, W, H);
          ctx.drawImage(tmp, 0, 0);
          break;
        }
        case 'Depth Parallax': {
          const s = v('parallaxStrength', 0.05) * 2.2, ox = (0.5 - ptr.x) * W * s, oy = (0.5 - ptr.y) * H * s;
          const z = 1 + s * 1.2;
          const place = (src: CanvasImageSource, dx: number, dy: number) => {
            ctx.save(); ctx.translate(W / 2 + dx, H / 2 + dy); ctx.scale(z, z); ctx.translate(-W / 2, -H / 2); ctx.drawImage(src, 0, 0); ctx.restore();
          };
          place(A, ox * 0.35, oy * 0.35);
          const n = nearLayer(A, scaled(imageB), `${imageA}|${imageB}`);
          if (n) place(n, ox, oy);
          break;
        }
        default: ctx.drawImage(A, 0, 0);
      }
      ctx.restore();
      if (ptr.inside) {
        ctx.beginPath(); ctx.arc(ptr.tx * W, ptr.ty * H, 4 * DPR, 0, Math.PI * 2);
        ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 1.5 * DPR; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
      }
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000); last = now;
      draw(dt);
      raf = (ptr.inside || now < runUntil) && !document.hidden ? requestAnimationFrame(tick) : 0;
    };
    const wake = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); } };
    const redraw = () => { runUntil = performance.now() + 120; wake(); };

    const move = (e: PointerEvent) => {
      const r = cv.getBoundingClientRect();
      ptr.tx = (e.clientX - r.left) / r.width; ptr.ty = (e.clientY - r.top) / r.height;
      if (!ptr.inside) { ptr.inside = true; onTouched?.(); }
      wake();
    };
    const leave = () => { ptr.inside = false; runUntil = performance.now() + 1500; };
    let settle = 0;
    const afterResize = () => { window.clearTimeout(settle); settle = window.setTimeout(rebuild, 250); };
    const onVisible = () => { if (!document.hidden) rebuild(); };
    cv.addEventListener('pointermove', move);
    cv.addEventListener('pointerleave', leave);
    cv.addEventListener('contextrestored', rebuild);
    window.addEventListener('resize', afterResize);
    document.addEventListener('visibilitychange', onVisible);
    const ro = new ResizeObserver(resize); ro.observe(cv);
    api.current = { redraw };
    return () => {
      cancelAnimationFrame(raf); window.clearTimeout(settle); ro.disconnect();
      cv.removeEventListener('pointermove', move); cv.removeEventListener('pointerleave', leave);
      cv.removeEventListener('contextrestored', rebuild);
      window.removeEventListener('resize', afterResize);
      document.removeEventListener('visibilitychange', onVisible);
      api.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { api.current?.redraw(); }, [effect, params, outlineColor, imageA, imageB]);

  return <canvas ref={canvasRef} className="fx-canvas" aria-label={`${effect} preview`} />;
}
