// Small shared controls for the workspace cards.
import { useEffect, useId, useRef, type ReactNode } from 'react';

const PATHS: Record<string, ReactNode> = {
  gear: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" /></>,
  route: <><circle cx="6" cy="19" r="2.5" /><circle cx="18" cy="5" r="2.5" /><path d="M8.5 19H16a3.5 3.5 0 0 0 0-7H8a3.5 3.5 0 0 1 0-7h7.5" /></>,
  left: <path d="m15 18-6-6 6-6" />,
  right: <path d="m9 18 6-6-6-6" />,
  down: <path d="m6 9 6 6 6-6" />,
  x: <path d="M18 6 6 18M6 6l12 12" />,
  play: <path d="M7 5v14l11-7L7 5Z" fill="currentColor" stroke="none" />,
  pause: <path d="M8 5v14M16 5v14" strokeWidth={3} />,
  warn: <><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4M12 17h.01" /></>,
  trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />,
};

export function Icon({ name, size }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg className="i" viewBox="0 0 24 24" aria-hidden="true" style={size ? { width: size, height: size } : undefined}>
      {PATHS[name]}
    </svg>
  );
}

const decimals = (step: number) => (step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3);
export const fmtNum = (x: number, step: number, unit = '') =>
  (Number.isInteger(x) ? String(x) : x.toFixed(Math.max(1, decimals(step)))) + unit;

export function Slider({ label, min, max, step, value, onChange, format, onReset }: {
  label: string; min: number; max: number; step: number; value: number;
  onChange: (v: number) => void; format?: (v: number) => string; onReset?: () => void;
}) {
  const id = useId();
  const p = max > min ? ((value - min) / (max - min)) * 100 : 0;
  return (
    <div className="sl">
      <label htmlFor={id}>{label}</label>
      <output htmlFor={id}>{format ? format(value) : fmtNum(value, step)}</output>
      <input id={id} type="range" min={min} max={max} step={step} value={value}
        style={{ '--p': `${Math.max(0, Math.min(100, p))}%` } as React.CSSProperties}
        onChange={e => onChange(parseFloat(e.target.value))}
        onDoubleClick={onReset} />
    </div>
  );
}

export function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} aria-label={label} onChange={e => onChange(e.target.checked)} />
      <span />
    </label>
  );
}

export function ToggleRow({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="check-row"><span>{label}</span><Toggle label={label} checked={checked} onChange={onChange} /></div>
  );
}

export function Seg<T extends string>({ value, options, onChange, label, style }: {
  value: T; options: Array<{ v: T; label: string; title?: string }>; onChange: (v: T) => void; label: string; style?: React.CSSProperties;
}) {
  return (
    <div className="seg" role="group" aria-label={label} style={style}>
      {options.map(o => (
        <button key={o.v} type="button" aria-pressed={value === o.v} title={o.title} onClick={() => onChange(o.v)}>{o.label}</button>
      ))}
    </div>
  );
}

/** Marks a scroll area's clipped edges (data-above / data-below) so a clipped row never looks broken. */
export function useScrollFade(ref: React.RefObject<HTMLElement | null>, enabled = true) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const upd = () => {
      el.toggleAttribute('data-above', el.scrollTop > 2);
      el.toggleAttribute('data-below', el.scrollTop + el.clientHeight < el.scrollHeight - 2);
    };
    el.addEventListener('scroll', upd, { passive: true });
    const ro = new ResizeObserver(upd); ro.observe(el);
    const mo = new MutationObserver(upd); mo.observe(el, { childList: true, subtree: true });
    upd();
    return () => { el.removeEventListener('scroll', upd); ro.disconnect(); mo.disconnect(); };
  }, [ref, enabled]);
}

export function Scroll({ children, className = '', style }: { children: ReactNode; className?: string; style?: React.CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null);
  useScrollFade(ref);
  return <div ref={ref} className={`scroll ${className}`} style={style}>{children}</div>;
}

export const fileName = (p: string | null | undefined) => (p ? p.split(/[\\/]/).pop() || p : '');
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
