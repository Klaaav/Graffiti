// Placement and cursor-follow math. Mirrors Model3D::ModelMatrix / UpdateTarget /
// Update in renderer/src/plugins/model3d/Model3DPlugin.cpp exactly.
import { Euler, Matrix4, Vector3 } from 'three';

export const FOV_Y_DEG = 35;
export const CAMERA_DISTANCE = 4;
export const NEAR = 0.05;
export const FAR = 50;
export const KEY_LIGHT_DIR: [number, number, number] = [-0.4472, 0.7454, 0.4954];
export const KEY_LIGHT_SCALE = 2.5;

const DEG = Math.PI / 180;

export interface Placement {
  x: number; y: number; scale: number; rotX: number; rotY: number; rotZ: number;
}

export function halfExtents(aspect: number): { halfW: number; halfH: number } {
  const halfH = CAMERA_DISTANCE * Math.tan(FOV_Y_DEG * DEG * 0.5);
  return { halfW: halfH * aspect, halfH };
}

const _m = new Matrix4();
const _e = new Euler();

/**
 * world = T(x*halfW, y*halfH, 0) * Ry(yaw) * Rx(pitch) * Rx(rotX)*Ry(rotY)*Rz(rotZ) * S(scale/radius) * T(-center)
 */
export function modelMatrix(out: Matrix4, p: Placement, yaw: number, pitch: number, aspect: number,
                            center: Vector3, radius: number): Matrix4 {
  const { halfW, halfH } = halfExtents(aspect);
  const s = p.scale / (radius > 0 ? radius : 1);
  out.makeTranslation(p.x * halfW, p.y * halfH, 0);
  out.multiply(_m.makeRotationY(yaw * DEG));
  out.multiply(_m.makeRotationX(pitch * DEG));
  out.multiply(_m.makeRotationFromEuler(_e.set(p.rotX * DEG, p.rotY * DEG, p.rotZ * DEG, 'XYZ')));
  out.multiply(_m.makeScale(s, s, s));
  out.multiply(_m.makeTranslation(-center.x, -center.y, -center.z));
  return out;
}

export interface FollowSettings { x: number; y: number; yawRange: number; pitchRange: number; invert: boolean }

/** Target yaw/pitch in degrees for a cursor at (mx, my) on a w x h screen; null cursor = rest. */
export function followTarget(s: FollowSettings, mx: number | null, my: number | null, w: number, h: number): [number, number] {
  if (mx === null || my === null) return [0, 0];
  w = Math.max(1, w); h = Math.max(1, h);
  const anchorX = (s.x + 1) * 0.5 * w;
  const anchorY = (1 - s.y) * 0.5 * h;
  const dx = Math.min(1, Math.max(-1, (mx - anchorX) / (0.5 * w)));
  const dy = Math.min(1, Math.max(-1, (my - anchorY) / (0.5 * h)));
  const sign = s.invert ? -1 : 1;
  return [sign * dx * s.yawRange, sign * dy * s.pitchRange];
}

/** One smoothing step. Returns true while still moving. */
export function smoothStep(state: { yaw: number; pitch: number }, target: [number, number], smoothing: number, dt: number): boolean {
  if (!(dt > 0)) return Math.abs(target[0] - state.yaw) >= 0.005 || Math.abs(target[1] - state.pitch) >= 0.005;
  dt = Math.min(dt, 0.1);
  const k = 2 + (1 - smoothing) * 28;
  const t = 1 - Math.exp(-k * dt);
  state.yaw += (target[0] - state.yaw) * t;
  state.pitch += (target[1] - state.pitch) * t;
  if (Math.abs(target[0] - state.yaw) < 0.005 && Math.abs(target[1] - state.pitch) < 0.005) {
    state.yaw = target[0];
    state.pitch = target[1];
    return false;
  }
  return true;
}
