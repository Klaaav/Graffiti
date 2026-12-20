// First-run walkthrough: a coach mark that points at one part of the workspace at a time.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

type Side = 'below' | 'above' | 'right' | 'left' | 'inside';
const STEPS: Array<{ sel: string; side: Side; h: string; p: string }> = [
  { sel: '#notch', side: 'below', h: 'Four sections, one row', p: 'Scroll with your mouse wheel or trackpad, press ← →, or click a name up here to slide between Effects, Live wallpaper, 3D wallpaper and Gallery.' },
  { sel: '#fx-list', side: 'right', h: 'Pick an effect', p: 'Each one reacts to your mouse in its own way. Choose its picture just below.' },
  { sel: '#fx-screen', side: 'inside', h: 'Try it before you apply', p: 'Move your cursor over the preview to see the effect.' },
  { sel: '.fx-right', side: 'left', h: 'Fine-tune it', p: 'Scrolling here moves through the sliders, not the sections. When the list is long, Expand sliders opens it downward.' },
  { sel: '#btn-activate', side: 'right', h: 'Put it on your desktop', p: 'Activate sends it to your wallpaper. Graffiti wall keeps running from the tray.' },
  { sel: '#status', side: 'above', h: 'Always know what is running', p: 'This shows what is on your desktop, from any section, with a Stop button. Walkthrough brings this tour back.' },
];

export function Tour({ open, onEnd }: { open: boolean; onEnd: () => void }) {
  const [i, setI] = useState(0);
  const coach = useRef<HTMLDivElement>(null);
  const arrow = useRef<HTMLDivElement>(null);

  useEffect(() => { if (open) setI(0); }, [open]);

  const place = useCallback(() => {
    const s = STEPS[i], el = document.querySelector<HTMLElement>(s.sel), c = coach.current, ar = arrow.current;
    document.querySelectorAll('.tour-target').forEach(x => x !== el && x.classList.remove('tour-target'));
    if (!el || !c || !ar) return;
    el.classList.add('tour-target');
    const r = el.getBoundingClientRect(), cw = c.offsetWidth, ch = c.offsetHeight, gap = 18;
    ar.style.cssText = '';
    let x = 0, y = 0;
    if (s.side === 'below') { x = r.left + r.width / 2 - cw / 2; y = r.bottom + gap; Object.assign(ar.style, { top: '-6px', left: `${cw / 2 - 6}px` }); }
    if (s.side === 'above') { x = r.left + r.width / 2 - cw / 2; y = r.top - ch - gap; Object.assign(ar.style, { bottom: '-6px', left: `${cw / 2 - 6}px` }); }
    if (s.side === 'right') { x = r.right + gap; y = r.top + r.height / 2 - ch / 2; Object.assign(ar.style, { left: '-6px', top: `${ch / 2 - 6}px` }); }
    if (s.side === 'left') { x = r.left - cw - gap; y = r.top + r.height / 2 - ch / 2; Object.assign(ar.style, { right: '-6px', top: `${ch / 2 - 6}px` }); }
    if (s.side === 'inside') { x = r.left + r.width / 2 - cw / 2; y = r.bottom - ch - 16; ar.style.display = 'none'; }
    const fx = Math.min(Math.max(x, 12), window.innerWidth - cw - 12), fy = Math.min(Math.max(y, 12), window.innerHeight - ch - 12);
    if (Math.abs(fx - x) > 1 || Math.abs(fy - y) > 1) ar.style.display = 'none';
    c.style.left = `${fx}px`; c.style.top = `${fy}px`;
  }, [i]);

  useLayoutEffect(() => { if (open) place(); }, [open, place]);
  useEffect(() => {
    if (!open) { document.querySelectorAll('.tour-target').forEach(x => x.classList.remove('tour-target')); return; }
    const onResize = () => place();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open, place]);

  if (!open) return null;
  const s = STEPS[i], last = i === STEPS.length - 1;
  return (
    <div ref={coach} className="coach" role="dialog" aria-live="polite" aria-labelledby="coach-h">
      <div className="arrow" ref={arrow} />
      <h4 id="coach-h">{s.h}</h4>
      <p>{s.p}</p>
      <div className="actions">
        <span className="count">{i + 1}/{STEPS.length}</span>
        <button type="button" className="skip" onClick={onEnd}>Skip</button>
        <button type="button" className="next" autoFocus onClick={() => (last ? onEnd() : setI(i + 1))}>{last ? 'Done' : 'Next'}</button>
      </div>
    </div>
  );
}
