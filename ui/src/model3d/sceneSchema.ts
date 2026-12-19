// Scene defaults and ranges. Must match renderer/src/plugins/model3d/SceneConfig.cpp
// and ui/src-tauri/src/model3d.rs (both clamp to the same ranges).
import type { ModelScene } from '../ipc';

export interface Range { min: number; max: number; step: number; def: number }

export const RANGES = {
  x:           { min: -1.5, max: 1.5, step: 0.01, def: 0 },
  y:           { min: -1.5, max: 1.5, step: 0.01, def: 0 },
  scale:       { min: 0.05, max: 3, step: 0.01, def: 0.7 },
  rotX:        { min: -180, max: 180, step: 1, def: 0 },
  rotY:        { min: -180, max: 180, step: 1, def: 0 },
  rotZ:        { min: -180, max: 180, step: 1, def: 0 },
  yawRange:    { min: 0, max: 90, step: 1, def: 25 },
  pitchRange:  { min: 0, max: 60, step: 1, def: 12 },
  smoothing:   { min: 0, max: 1, step: 0.01, def: 0.5 },
  exposure:    { min: 0.1, max: 4, step: 0.05, def: 1 },
  environment: { min: 0, max: 4, step: 0.05, def: 1 },
  keyLight:    { min: 0, max: 8, step: 0.1, def: 1 },
} satisfies Record<string, Range>;

export type NumericKey = keyof typeof RANGES;

export const DEFAULT_BG_COLOR = '#0b0a08';

/** 3D mode's frame-rate choices; 0 follows the display's refresh rate. */
export const FPS_OPTIONS = [0, 30, 60, 120] as const;
/** 3D mode's resolution choices, as a fraction of the screen's native size. */
export const RESOLUTION_OPTIONS = [1, 0.85, 0.7, 0.5] as const;

/** Same rule as the renderer: 0 or whole numbers in [15, 240]. */
export function clampFps(v: number): number {
  if (!Number.isFinite(v) || v < 1) return 0;
  return Math.round(Math.min(240, Math.max(15, v)));
}

export function clampResolution(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(0.5, v)) : 1;
}

export function defaultScene(model = ''): ModelScene {
  return {
    model,
    background: { type: 'color', color: DEFAULT_BG_COLOR, image: '' },
    transform: { x: 0, y: 0, scale: RANGES.scale.def, rotX: 0, rotY: 0, rotZ: 0 },
    interaction: { yawRange: RANGES.yawRange.def, pitchRange: RANGES.pitchRange.def, smoothing: RANGES.smoothing.def, invert: false },
    lighting: { exposure: 1, environment: 1, keyLight: 1 },
    performance: { fps: 0, resolution: 1 },
  };
}

export function clampValue(key: NumericKey, v: number): number {
  const r = RANGES[key];
  if (!Number.isFinite(v)) return r.def;
  return Math.min(r.max, Math.max(r.min, v));
}

/** Wraps an angle in degrees to [-180, 180]. */
export function wrapDegrees(v: number): number {
  if (!Number.isFinite(v)) return 0;
  let a = ((v + 180) % 360 + 360) % 360 - 180;
  if (a === -180 && v > 0) a = 180;
  return a;
}

export function isHexColor(s: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(s);
}

/** Normalises anything (e.g. a scene read from disk) into a complete, in-range scene. */
export function normalizeScene(s: Partial<ModelScene> | null | undefined): ModelScene {
  const d = defaultScene();
  const t = { ...d.transform, ...(s?.transform ?? {}) };
  const i = { ...d.interaction, ...(s?.interaction ?? {}) };
  const l = { ...d.lighting, ...(s?.lighting ?? {}) };
  const b = { ...d.background, ...(s?.background ?? {}) };
  const p = { ...d.performance, ...(s?.performance ?? {}) };
  return {
    model: typeof s?.model === 'string' ? s.model : '',
    background: {
      type: b.type === 'image' ? 'image' : 'color',
      color: isHexColor(b.color) ? b.color : DEFAULT_BG_COLOR,
      image: typeof b.image === 'string' ? b.image : '',
    },
    transform: {
      x: clampValue('x', Number(t.x)), y: clampValue('y', Number(t.y)), scale: clampValue('scale', Number(t.scale)),
      rotX: clampValue('rotX', Number(t.rotX)), rotY: clampValue('rotY', Number(t.rotY)), rotZ: clampValue('rotZ', Number(t.rotZ)),
    },
    interaction: {
      yawRange: clampValue('yawRange', Number(i.yawRange)), pitchRange: clampValue('pitchRange', Number(i.pitchRange)),
      smoothing: clampValue('smoothing', Number(i.smoothing)), invert: Boolean(i.invert),
    },
    lighting: {
      exposure: clampValue('exposure', Number(l.exposure)), environment: clampValue('environment', Number(l.environment)),
      keyLight: clampValue('keyLight', Number(l.keyLight)),
    },
    performance: { fps: clampFps(Number(p.fps)), resolution: clampResolution(Number(p.resolution)) },
  };
}

export function hexToRgb01(hex: string): [number, number, number] {
  const h = isHexColor(hex) ? hex : DEFAULT_BG_COLOR;
  return [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
}
