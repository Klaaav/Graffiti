// Theme tokens. Every colour that sits on a themed surface is derived from it,
// so any highlight or surface colour keeps readable text and controls.

function lum(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const f = (c: number) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(n >> 16) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
}

export const isHex = (s: unknown): s is string => typeof s === 'string' && /^#[0-9a-fA-F]{6}$/.test(s);

const light = (c: string) => lum(c) > 0.22;
export const inkFor = (hex: string) => (light(hex) ? '#121412' : '#f4f6f4');
const contrast = (a: string, b: string) => {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

export function themeTokens(hl: string, sec: string): Record<string, string> {
  const t: Record<string, string> = {};
  if (isHex(hl)) {
    const L = light(hl), onDark = contrast(hl, '#111311') >= 3;
    Object.assign(t, {
      '--highlight': hl, '--hl-ink': inkFor(hl), '--hl-scheme': L ? 'light' : 'dark',
      '--hl-field': `color-mix(in srgb, #fff ${L ? 55 : 10}%, ${hl})`,
      '--hl-press': L ? '#fff' : `color-mix(in srgb, #fff 20%, ${hl})`,
      '--on-dark': onDark ? hl : '#eef1ee', '--on-dark-ink': onDark ? inkFor(hl) : '#121412',
    });
  }
  if (isHex(sec)) {
    const L = light(sec);
    Object.assign(t, {
      '--secondary': sec, '--sec-ink': inkFor(sec), '--sec-scheme': L ? 'light' : 'dark',
      '--sec-field': `color-mix(in srgb, #fff ${L ? 80 : 7}%, ${sec})`,
      '--sec-press': L ? '#fff' : `color-mix(in srgb, #fff 14%, ${sec})`,
    });
  }
  return t;
}

export function applyTheme(hl: string, sec: string) {
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(themeTokens(hl, sec))) root.setProperty(k, v);
}

export const HL_PRESETS = ['#dfff4f', '#ffb84d', '#7fe0c4', '#ff8fb1', '#9db7ff', '#f4f6f4'];
export const SEC_PRESETS = ['#f4f6f4', '#efe9dd', '#e3ece6', '#e6e8f0', '#2a2d2a'];
