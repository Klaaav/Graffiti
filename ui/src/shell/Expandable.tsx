// A scrolling slider column that can open as a drawer: the column's slice of
// the card grows down over the dock, in the card's own colours, so long lists
// are read in one go instead of being scrolled through a small window.
//
// Only one drawer is open at a time. A click outside closes it, except for
// "sticky" drawers (the Gallery's panel), where the user keeps working on the
// canvas beside it; those close with Collapse, Esc or by leaving the section.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon, reducedMotion, useScrollFade } from './controls';

type Phase = 'closed' | 'opening' | 'open' | 'closing';
interface Geo { top: number; left: number; width: number; start: number; target: number; padR: string; scroll: number }

let current: { close: (instant?: boolean) => void } | null = null;
export const isDrawerOpen = () => current !== null;
export function closeDrawer(instant = false) { current?.close(instant); }

const CHROME = 10 + 14 + 44; // drawer padding + collapse row

function fitTarget(top: number, start: number, contentH: number) {
  return Math.max(start, Math.min(contentH + CHROME, window.innerHeight - 12 - top));
}

function setUnder(rect: { left: number; right: number; top: number; bottom: number } | null) {
  document.querySelectorAll<HTMLElement>('.dock > *').forEach(x => {
    const b = x.getBoundingClientRect();
    const hit = !!rect && b.right > rect.left + 4 && b.left < rect.right - 4 && b.top < rect.bottom;
    x.toggleAttribute('data-under', hit);
  });
}

export function Expandable({ id, pal, sticky = false, noun = 'sliders', children, className = '' }: {
  noun?: string;
  id: string; pal: 'pal-hl' | 'pal-dark' | 'pal-sec'; sticky?: boolean; children: ReactNode; className?: string;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const collapseRef = useRef<HTMLButtonElement>(null);
  const [phase, setPhase] = useState<Phase>('closed');
  const [geo, setGeo] = useState<Geo | null>(null);
  const [overflow, setOverflow] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useScrollFade(slotRef, phase === 'closed');
  useScrollFade(innerRef, phase !== 'closed');

  // Show "Expand sliders" only when the column actually hides rows.
  useEffect(() => {
    const el = slotRef.current;
    if (!el || phase !== 'closed') return;
    const upd = () => setOverflow(el.scrollHeight > el.clientHeight + 2);
    const ro = new ResizeObserver(upd); ro.observe(el);
    const mo = new MutationObserver(upd); mo.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    upd();
    return () => { ro.disconnect(); mo.disconnect(); };
  }, [phase]);

  const close = useCallback((instant = false) => {
    const p = phaseRef.current;
    if (p === 'closed') return;
    window.clearTimeout(timer.current);
    if (instant || reducedMotion() || p === 'opening') { setPhase('closed'); return; }
    setPhase('closing');
    timer.current = window.setTimeout(() => setPhase('closed'), 800); // safety net
  }, []);

  const open = () => {
    const el = slotRef.current;
    const card = el?.closest('.card') as HTMLElement | null;
    if (!el || !card || phase !== 'closed') return;
    closeDrawer(true);
    const cr = card.getBoundingClientRect(), er = el.getBoundingClientRect();
    const top = er.top - 10, left = er.left - 20, start = cr.bottom - top;
    setGeo({ top, left, width: cr.right - left, start, target: fitTarget(top, start, el.scrollHeight), padR: getComputedStyle(card.firstElementChild || card).paddingRight, scroll: el.scrollTop });
    setPhase('opening');
  };

  // Register as the open drawer.
  useEffect(() => {
    if (phase === 'closed') return;
    const me = { close };
    current = me;
    return () => { if (current === me) current = null; };
  }, [phase === 'closed', close]); // eslint-disable-line react-hooks/exhaustive-deps

  // The drawer is laid out at its full height from the first frame and revealed
  // with a clip from the card's edge: no layout work per frame, and the rows keep
  // their place (same scroll position, same fade) when they move into the drawer.
  useLayoutEffect(() => {
    if (phase !== 'opening') return;
    const inner = innerRef.current;
    if (inner && geo) {
      inner.scrollTop = geo.scroll;
      inner.toggleAttribute('data-above', inner.scrollTop > 2);
      inner.toggleAttribute('data-below', inner.scrollTop + inner.clientHeight < inner.scrollHeight - 2);
    }
    drawerRef.current?.getBoundingClientRect();
    setPhase('open');
  }, [phase]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (phase === 'open') collapseRef.current?.focus({ preventScroll: true });
  }, [phase]);

  // Keep the drawer fitted to its content (rows can appear while it is open).
  useEffect(() => {
    const el = innerRef.current;
    if (phase !== 'open' || !el) return;
    const mo = new MutationObserver(() => setGeo(g => g && { ...g, target: fitTarget(g.top, g.start, el.scrollHeight) }));
    mo.observe(el, { childList: true, subtree: true, attributes: true });
    return () => mo.disconnect();
  }, [phase]);

  // Hide dock items the drawer covers, so its edge never sits on a different colour.
  useEffect(() => {
    if (!geo || (phase !== 'open' && phase !== 'opening')) return;
    setUnder({ left: geo.left, right: geo.left + geo.width, top: geo.top, bottom: geo.top + geo.target });
    return () => setUnder(null);
  }, [phase, geo]);

  // Click outside closes it (not for sticky drawers).
  useEffect(() => {
    if (sticky || (phase !== 'open' && phase !== 'opening')) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && drawerRef.current?.contains(t)) return;
      close();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [phase, sticky, close]);

  useEffect(() => () => { window.clearTimeout(timer.current); setUnder(null); }, []);

  const shown = phase !== 'closed' && geo;
  return (
    <div className={`xslot ${className}`}>
      <div ref={slotRef} className="scroll" id={id}>{shown ? null : children}</div>
      <div className="col-foot">
        <button type="button" className="expand" hidden={!overflow || phase !== 'closed'} onClick={open}>
          <span>Expand {noun}</span><Icon name="down" />
        </button>
      </div>
      {shown && createPortal(
        <div ref={drawerRef} className={`drawer ${pal}${phase === 'open' ? ' open' : ''}`}
          style={{ top: geo.top, left: geo.left, width: geo.width, height: geo.target,
            clipPath: `inset(0 0 ${phase === 'open' ? 0 : Math.max(0, geo.target - geo.start)}px -24px round 0 0 var(--r-xl) 0)`, // left: room for the corner joint
            '--join': `${geo.start}px`, '--dr-pr': geo.padR } as React.CSSProperties}
          onTransitionEnd={e => { if (e.target === drawerRef.current && e.propertyName === 'clip-path' && phaseRef.current === 'closing') setPhase('closed'); }}>
          <div className="drawer-body"><div ref={innerRef} className="scroll">{children}</div></div>
          <div className="col-foot">
            <button ref={collapseRef} type="button" className="expand up" onClick={() => close()}>
              <span>Collapse {noun}</span><Icon name="down" />
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
