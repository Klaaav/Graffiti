// The dock: Settings and Walkthrough, what is on the desktop now, and Theme
// (whose panel grows out of its own card, anchored at the bottom-right corner).
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Icon } from './controls';
import { HL_PRESETS, SEC_PRESETS } from './theme';

export interface DesktopStatus {
  name: string;
  meta: string[];
  engine: string | null;
  owner: number;
  canStop: boolean;
}

export interface ThemeHandle { close: (instant?: boolean) => void; isOpen: () => boolean }

interface Props {
  status: DesktopStatus | null;
  onStop: () => void;
  onGo: (i: number) => void;
  onSettings: () => void;
  onWalkthrough: () => void;
  highlight: string;
  secondary: string;
  onHighlight: (c: string) => void;
  onSecondary: (c: string) => void;
  onResetTheme: () => void;
  onThemeOpen: (open: boolean) => void;
}

export const Dock = forwardRef<ThemeHandle, Props>(function Dock(p, ref) {
  const s = p.status;
  return (
    <footer className="dock">
      <div className="stack">
        <button type="button" className="mini" id="open-settings" onClick={p.onSettings}>
          <span className="ic"><Icon name="gear" /></span>
          <span style={{ minWidth: 0 }}><b>Settings</b><small>Startup &amp; pause rules</small></span>
        </button>
        <button type="button" className="mini walk" onClick={p.onWalkthrough}>
          <span className="ic"><Icon name="route" /></span>
          <span style={{ minWidth: 0 }}><b>Walkthrough</b><small>A one-minute tour</small></span>
        </button>
      </div>
      <section id="status" className={`status${s ? ' has' : ''}`} aria-label="On your desktop"
        onClick={e => { if (s && !(e.target as Element).closest('.stop')) p.onGo(s.owner); }}>
        <div className="tagline" style={{ opacity: 0.7 }}>On your desktop</div>
        <div style={{ minWidth: 0 }}>
          <div className="name">{s ? s.name : 'Nothing yet'}</div>
          <div className={`meta${s ? '' : ' empty'}`}>
            {(s ? s.meta : ['Pick something above and set it as your wallpaper']).filter(Boolean).map((m, i) => <span key={i}>{m}</span>)}
          </div>
        </div>
        <div className="foot">
          <span className={`eng${s ? '' : ' off'}`}>{s ? (s.engine || 'Running') : 'Standby'}</span>
          {s?.canStop && <button type="button" className="stop" onClick={p.onStop}>Stop</button>}
        </div>
      </section>
      <ThemeCard ref={ref} {...p} />
    </footer>
  );
});

const ThemeCard = forwardRef<ThemeHandle, Props>(function ThemeCard(p, ref) {
  const slotRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const openBtn = useRef<HTMLButtonElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const { onThemeOpen } = p;

  const doOpen = () => {
    const slot = slotRef.current, tp = panelRef.current, inner = innerRef.current;
    if (!slot || !tp || !inner) return;
    const r = slot.getBoundingClientRect();
    const w = Math.max(r.width, Math.min(400, r.right - 16));
    tp.style.setProperty('--tp-w', `${w}px`);
    tp.style.transition = 'none'; tp.style.width = `${r.width}px`; tp.style.height = `${r.height}px`;
    tp.getBoundingClientRect(); tp.style.transition = '';
    const h = Math.max(r.height, Math.min(inner.scrollHeight, r.bottom - 12));
    tp.style.width = `${w}px`; tp.style.height = `${h}px`;
    openRef.current = true; setOpen(true); onThemeOpen(true);
    window.setTimeout(() => closeBtn.current?.focus({ preventScroll: true }), 200);
  };

  const doClose = useCallback((instant = false) => {
    const slot = slotRef.current, tp = panelRef.current;
    if (!openRef.current || !slot || !tp) return;
    openRef.current = false;
    const r = slot.getBoundingClientRect();
    if (instant) tp.style.transition = 'none';
    tp.style.width = `${r.width}px`; tp.style.height = `${r.height}px`;
    if (instant) { tp.getBoundingClientRect(); tp.style.transition = ''; }
    setOpen(false); onThemeOpen(false);
  }, [onThemeOpen]);

  useImperativeHandle(ref, () => ({ close: doClose, isOpen: () => openRef.current }), [doClose]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!panelRef.current?.contains(e.target as Node)) doClose(); };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open, doClose]);

  return (
    <div className="theme-slot" ref={slotRef}>
      <button ref={openBtn} type="button" className="theme" aria-haspopup="dialog" aria-expanded={open} onClick={doOpen}>
        <span>
          <b>Theme</b><small>Highlight and surface colours</small>
          <span className="chips"><i style={{ background: 'var(--highlight)' }} /><i style={{ background: 'var(--secondary)' }} /></span>
        </span>
        <span className="wave"><span>CUSTOMIZE</span></span>
      </button>
      <div ref={panelRef} className={`theme-panel${open ? ' open' : ''}`} role="dialog" aria-label="Theme" aria-hidden={!open}>
        <div className="tp-inner" ref={innerRef}>
          <div className="row between">
            <h3>Theme</h3>
            <button ref={closeBtn} type="button" className="x" aria-label="Close theme"
              onClick={() => { doClose(); openBtn.current?.focus({ preventScroll: true }); }}><Icon name="x" /></button>
          </div>
          <div className="tp-row">
            <div className="head">
              <div><b>Highlight</b><span>Effects card, buttons, live state</span></div>
              <input type="color" className="field" value={p.highlight} aria-label="Highlight colour" onChange={e => p.onHighlight(e.target.value)} />
            </div>
            <div className="swatches">
              {HL_PRESETS.map(c => <button key={c} type="button" style={{ '--c': c } as React.CSSProperties}
                aria-pressed={c === p.highlight.toLowerCase()} aria-label={`Highlight ${c}`} onClick={() => p.onHighlight(c)} />)}
            </div>
          </div>
          <div className="tp-row" style={{ border: 0 }}>
            <div className="head">
              <div><b>Surface</b><span>Cards and controls</span></div>
              <input type="color" className="field" value={p.secondary} aria-label="Surface colour" onChange={e => p.onSecondary(e.target.value)} />
            </div>
            <div className="swatches">
              {SEC_PRESETS.map(c => <button key={c} type="button" style={{ '--c': c } as React.CSSProperties}
                aria-pressed={c === p.secondary.toLowerCase()} aria-label={`Surface ${c}`} onClick={() => p.onSecondary(c)} />)}
            </div>
          </div>
          <button type="button" className="link" onClick={p.onResetTheme}>Reset to default palette</button>
        </div>
      </div>
    </div>
  );
});
