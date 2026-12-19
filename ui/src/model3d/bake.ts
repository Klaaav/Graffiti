// Bakes a parsed glTF into the same static, model-space geometry the desktop
// plugin draws. This is a port of renderer/src/plugins/model3d/GltfLoader.cpp:
// same traversal, morph/skin rest pose, mirroring, normals, material rules and
// group ordering, so the preview shows exactly what the wallpaper will show.
import { Matrix4, Quaternion, Texture, Vector3, SRGBColorSpace, NoColorSpace } from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { ALPHA_BLEND, ALPHA_MASK, ALPHA_OPAQUE, MF } from './shading.glsl';

export const SLOT_BASE = 0, SLOT_MR = 1, SLOT_NORMAL = 2, SLOT_OCCLUSION = 3, SLOT_EMISSIVE = 4;
export const SLOT_COUNT = 5;

const MAX_VERTICES = 8_000_000;
const MAX_INDICES = 30_000_000;

export interface BakedMaterial {
  baseColor: [number, number, number, number];
  emissive: [number, number, number];
  specularColor: [number, number, number];
  specularFactor: number;
  metallic: number;
  roughness: number;
  normalScale: number;
  occlusionStrength: number;
  alphaCutoff: number;
  clearcoat: number;
  clearcoatRoughness: number;
  transmission: number;
  ior: number;
  flags: number;
  alphaMode: number;
  texCoordMask: number;
  /** glTF texture index + colour space per slot, resolved to Textures after baking. */
  texRef: ({ index: number; srgb: boolean } | null)[];
  textures: (Texture | null)[];
  uv: number[][]; // 2x3 affine rows per slot
}

export interface BakedGroup {
  indexStart: number;
  indexCount: number;
  material: number;
  center: Vector3;
}

export interface BakedModel {
  positions: Float32Array;
  normals: Float32Array;
  tangents: Float32Array;
  uv0: Float32Array;
  uv1: Float32Array;
  colors: Uint16Array;
  indices: Uint32Array;
  groups: BakedGroup[];
  materials: BakedMaterial[];
  center: Vector3;
  radius: number;
  warnings: string[];
  /** Every Texture created for this model (dispose these). */
  ownedTextures: Texture[];
}

export class BakeError extends Error {}

// ---------------------------------------------------------------------------
// Raw glTF JSON shapes (only what we read)
// ---------------------------------------------------------------------------
type Json = Record<string, any>;

const SUPPORTED_REQUIRED = new Set([
  'KHR_materials_clearcoat', 'KHR_materials_transmission', 'KHR_materials_specular',
  'KHR_materials_ior', 'KHR_materials_emissive_strength', 'KHR_materials_unlit',
  'KHR_materials_pbrSpecularGlossiness', 'KHR_materials_volume', 'KHR_materials_sheen',
  'KHR_materials_iridescence', 'KHR_materials_anisotropy', 'KHR_materials_dispersion',
  'KHR_texture_transform', 'KHR_mesh_quantization', 'EXT_texture_webp',
  'KHR_materials_variants', 'KHR_lights_punctual', 'KHR_animation_pointer',
]);

/** Reads the JSON chunk of a .glb so problems are reported before three.js parses it. */
export function readGlbJson(buf: ArrayBuffer): Json {
  if (buf.byteLength < 20) throw new BakeError('the file is not a valid glTF binary');
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new BakeError('only binary glTF (.glb) files are supported');
  if (dv.getUint32(4, true) !== 2) throw new BakeError('only glTF 2.0 files are supported');
  const chunkLen = dv.getUint32(12, true);
  const chunkType = dv.getUint32(16, true);
  if (chunkType !== 0x4e4f534a || 20 + chunkLen > buf.byteLength) throw new BakeError('the file is not a valid glTF binary');
  try {
    return JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, chunkLen)));
  } catch {
    throw new BakeError('the file is not a valid glTF binary');
  }
}

/** Same checks and messages as the native CheckRequiredExtensions + external-buffer rule. */
export function checkGlbJson(json: Json): void {
  for (const ext of (json.extensionsRequired ?? []) as string[]) {
    if (ext === 'KHR_draco_mesh_compression')
      throw new BakeError('this model uses Draco mesh compression, which Graffiti cannot read. Re-export it without compression');
    if (ext === 'EXT_meshopt_compression' || ext === 'KHR_meshopt_compression')
      throw new BakeError('this model uses meshopt compression, which Graffiti cannot read. Re-export it without compression');
    if (ext === 'KHR_texture_basisu')
      throw new BakeError('this model uses KTX2/Basis textures, which Graffiti cannot read. Re-export it with PNG or JPEG textures');
    if (!SUPPORTED_REQUIRED.has(ext)) throw new BakeError(`this model requires an unsupported glTF extension (${ext})`);
  }
  for (const b of (json.buffers ?? []) as Json[]) {
    if (typeof b.uri === 'string' && !b.uri.startsWith('data:'))
      throw new BakeError('the model references external .bin files; export it as a single .glb');
  }
}

// ---------------------------------------------------------------------------
// Column-major 4x4 helpers on plain arrays (mirrors the C++ helpers)
// ---------------------------------------------------------------------------
function det3(m: ArrayLike<number>): number {
  return m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
}

function normalMatrix(m: ArrayLike<number>, out: Float64Array): void {
  const c0 = m[5] * m[10] - m[9] * m[6];
  const c1 = m[8] * m[6] - m[4] * m[10];
  const c2 = m[4] * m[9] - m[8] * m[5];
  const c3 = m[9] * m[2] - m[1] * m[10];
  const c4 = m[0] * m[10] - m[8] * m[2];
  const c5 = m[8] * m[1] - m[0] * m[9];
  const c6 = m[1] * m[6] - m[5] * m[2];
  const c7 = m[4] * m[2] - m[0] * m[6];
  const c8 = m[0] * m[5] - m[4] * m[1];
  let det = det3(m);
  if (Math.abs(det) < 1e-30) det = 1;
  const inv = 1 / det;
  out[0] = c0 * inv; out[1] = c1 * inv; out[2] = c2 * inv;
  out[3] = c3 * inv; out[4] = c4 * inv; out[5] = c5 * inv;
  out[6] = c6 * inv; out[7] = c7 * inv; out[8] = c8 * inv;
}

function toUnorm16(v: number): number {
  if (!(v > 0)) return 0;
  if (v >= 1) return 65535;
  return Math.round(v * 65535);
}

function finite3(a: number, b: number, c: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c);
}

// ---------------------------------------------------------------------------
// Baker
// ---------------------------------------------------------------------------
type Parser = GLTF['parser'];

interface Chunk {
  pos: Float32Array; nrm: Float32Array; tan: Float32Array; uv0: Float32Array; uv1: Float32Array; col: Uint16Array;
}

class Baker {
  private json: Json;
  private warnings = new Set<string>();
  private materials: BakedMaterial[] = [];
  private materialCache = new Map<number, number>();
  private defaultMaterial = -1;
  private groups = new Map<string, { material: number; variant: number; indices: number[][]; count: number }>();
  private chunks: Chunk[] = [];
  private vertexCount = 0;
  private parents: Int32Array;
  private worldCache = new Map<number, Matrix4>();
  private accessorCache = new Map<number, any>();

  constructor(private parser: Parser) {
    this.json = parser.json as Json;
    const nodes = (this.json.nodes ?? []) as Json[];
    this.parents = new Int32Array(nodes.length).fill(-1);
    nodes.forEach((n, i) => {
      for (const c of (n.children ?? []) as number[]) if (c >= 0 && c < nodes.length) this.parents[c] = i;
    });
  }

  warn(w: string) { this.warnings.add(w); }

  private async accessor(index: number | undefined): Promise<any | null> {
    if (index === undefined || index === null) return null;
    if (this.accessorCache.has(index)) return this.accessorCache.get(index);
    let attr: any = null;
    try { attr = await this.parser.getDependency('accessor', index); } catch { attr = null; }
    this.accessorCache.set(index, attr);
    return attr;
  }

  /** cgltf_accessor_unpack_floats equivalent with the same count/component checks. */
  private async unpack(index: number | undefined, comps: number, count: number): Promise<Float32Array | null> {
    const a = await this.accessor(index);
    if (!a || a.count !== count || a.itemSize !== comps) return null;
    const out = new Float32Array(count * comps);
    for (let i = 0; i < count; ++i) for (let c = 0; c < comps; ++c) out[i * comps + c] = a.getComponent(i, c);
    return out;
  }

  private localMatrix(node: Json): Matrix4 {
    const m = new Matrix4();
    if (Array.isArray(node.matrix) && node.matrix.length === 16) {
      m.fromArray(node.matrix);
    } else {
      const t = node.translation ?? [0, 0, 0];
      const r = node.rotation ?? [0, 0, 0, 1];
      const s = node.scale ?? [1, 1, 1];
      m.compose(new Vector3(t[0], t[1], t[2]), new Quaternion(r[0], r[1], r[2], r[3]), new Vector3(s[0], s[1], s[2]));
    }
    return m;
  }

  /** cgltf_node_transform_world: walks the parent chain of the whole document. */
  private worldMatrix(index: number): Matrix4 {
    const cached = this.worldCache.get(index);
    if (cached) return cached;
    const nodes = this.json.nodes as Json[];
    const m = this.localMatrix(nodes[index]);
    let p = this.parents[index];
    let guard = 0;
    while (p >= 0 && guard++ < 256) {
      m.premultiply(this.localMatrix(nodes[p]));
      p = this.parents[p];
    }
    this.worldCache.set(index, m);
    return m;
  }

  private applyTextureView(mat: BakedMaterial, slot: number, view: Json | undefined, srgb: boolean) {
    if (!view || typeof view.index !== 'number') return;
    const tex = (this.json.textures ?? [])[view.index] as Json | undefined;
    if (!tex) return;
    const hasImage = typeof tex.source === 'number' || typeof tex.extensions?.EXT_texture_webp?.source === 'number';
    if (!hasImage) {
      if (tex.extensions?.KHR_texture_basisu) this.warn('KTX2/Basis textures are not supported and were skipped');
      return;
    }
    mat.texRef[slot] = { index: view.index, srgb };
    let texcoord: number = view.texCoord ?? 0;
    const t = view.extensions?.KHR_texture_transform as Json | undefined;
    if (t) {
      if (typeof t.texCoord === 'number') texcoord = t.texCoord;
      const rot = Number(t.rotation ?? 0);
      const sc = t.scale ?? [1, 1];
      const off = t.offset ?? [0, 0];
      const c = Math.cos(rot), s = Math.sin(rot);
      mat.uv[slot] = [c * sc[0], s * sc[1], off[0], -s * sc[0], c * sc[1], off[1]];
    }
    if (texcoord === 1) mat.texCoordMask |= 1 << slot;
    else if (texcoord > 1) this.warn('TEXCOORD_2+ is not supported; TEXCOORD_0 was used');
  }

  private newMaterial(): BakedMaterial {
    return {
      baseColor: [1, 1, 1, 1], emissive: [0, 0, 0], specularColor: [1, 1, 1], specularFactor: 1,
      metallic: 1, roughness: 1, normalScale: 1, occlusionStrength: 1, alphaCutoff: 0.5,
      clearcoat: 0, clearcoatRoughness: 0, transmission: 0, ior: 1.5, flags: 0, alphaMode: ALPHA_OPAQUE,
      texCoordMask: 0, texRef: [null, null, null, null, null], textures: [null, null, null, null, null],
      uv: Array.from({ length: SLOT_COUNT }, () => [1, 0, 0, 0, 1, 0]),
    };
  }

  private materialFor(index: number | undefined): number {
    if (typeof index !== 'number' || !(this.json.materials ?? [])[index]) {
      if (this.defaultMaterial < 0) {
        this.defaultMaterial = this.materials.length;
        this.materials.push(this.newMaterial());
      }
      return this.defaultMaterial;
    }
    const cached = this.materialCache.get(index);
    if (cached !== undefined) return cached;

    const m = this.json.materials[index] as Json;
    const ext = (m.extensions ?? {}) as Json;
    const mat = this.newMaterial();
    if (m.pbrMetallicRoughness) {
      const p = m.pbrMetallicRoughness as Json;
      const bc = p.baseColorFactor ?? [1, 1, 1, 1];
      mat.baseColor = [bc[0], bc[1], bc[2], bc[3]];
      mat.metallic = p.metallicFactor ?? 1;
      mat.roughness = p.roughnessFactor ?? 1;
      this.applyTextureView(mat, SLOT_BASE, p.baseColorTexture, true);
      this.applyTextureView(mat, SLOT_MR, p.metallicRoughnessTexture, false);
    } else if (ext.KHR_materials_pbrSpecularGlossiness) {
      const p = ext.KHR_materials_pbrSpecularGlossiness as Json;
      const df = p.diffuseFactor ?? [1, 1, 1, 1];
      mat.baseColor = [df[0], df[1], df[2], df[3]];
      mat.metallic = 0;
      mat.roughness = Math.min(1, Math.max(0, 1 - (p.glossinessFactor ?? 1)));
      this.applyTextureView(mat, SLOT_BASE, p.diffuseTexture, true);
    }

    mat.normalScale = m.normalTexture?.scale ?? 1;
    this.applyTextureView(mat, SLOT_NORMAL, m.normalTexture, false);
    mat.occlusionStrength = m.occlusionTexture?.strength ?? 1;
    this.applyTextureView(mat, SLOT_OCCLUSION, m.occlusionTexture, false);
    this.applyTextureView(mat, SLOT_EMISSIVE, m.emissiveTexture, true);

    const strength = ext.KHR_materials_emissive_strength?.emissiveStrength ?? 1;
    const ef = m.emissiveFactor ?? [0, 0, 0];
    mat.emissive = [ef[0] * strength, ef[1] * strength, ef[2] * strength];

    if (ext.KHR_materials_clearcoat) {
      mat.clearcoat = Math.min(1, Math.max(0, ext.KHR_materials_clearcoat.clearcoatFactor ?? 0));
      mat.clearcoatRoughness = Math.min(1, Math.max(0, ext.KHR_materials_clearcoat.clearcoatRoughnessFactor ?? 0));
    }
    if (ext.KHR_materials_transmission) mat.transmission = Math.min(1, Math.max(0, ext.KHR_materials_transmission.transmissionFactor ?? 0));
    if (ext.KHR_materials_specular) {
      mat.specularFactor = Math.max(0, ext.KHR_materials_specular.specularFactor ?? 1);
      const sc = ext.KHR_materials_specular.specularColorFactor ?? [1, 1, 1];
      mat.specularColor = [sc[0], sc[1], sc[2]];
    }
    if (ext.KHR_materials_ior) mat.ior = Math.min(5, Math.max(1, ext.KHR_materials_ior.ior ?? 1.5));
    if (ext.KHR_materials_unlit) mat.flags |= MF.UNLIT;
    if (m.doubleSided) mat.flags |= MF.DOUBLE_SIDED;

    mat.alphaMode = m.alphaMode === 'MASK' ? ALPHA_MASK : m.alphaMode === 'BLEND' ? ALPHA_BLEND : ALPHA_OPAQUE;
    if (mat.transmission > 0) mat.alphaMode = ALPHA_BLEND;
    mat.alphaCutoff = m.alphaCutoff ?? 0.5;

    const idx = this.materials.length;
    this.materials.push(mat);
    this.materialCache.set(index, idx);
    return idx;
  }

  private async bakePrimitive(node: Json, nodeWorld: Matrix4, mesh: Json, prim: Json): Promise<void> {
    if (prim.extensions?.KHR_draco_mesh_compression)
      throw new BakeError('this model uses Draco mesh compression, which Graffiti cannot read. Re-export it without compression');
    const mode = prim.mode ?? 4;
    if (mode !== 4 && mode !== 5 && mode !== 6) { this.warn('point and line primitives are not drawn'); return; }

    const attrs = (prim.attributes ?? {}) as Json;
    const posIndex = attrs.POSITION;
    const accessors = (this.json.accessors ?? []) as Json[];
    if (typeof posIndex !== 'number' || !accessors[posIndex] || !(accessors[posIndex].count > 0)) return;
    const n: number = accessors[posIndex].count;

    const pos = await this.unpack(posIndex, 3, n);
    if (!pos) { this.warn('a primitive with unreadable positions was skipped'); return; }
    const nrm = await this.unpack(attrs.NORMAL, 3, n);
    const hasNormals = !!nrm;
    const tan = hasNormals ? await this.unpack(attrs.TANGENT, 4, n) : null;
    const hasTangents = !!tan;
    const uv0 = await this.unpack(attrs.TEXCOORD_0, 2, n);
    const uv1 = await this.unpack(attrs.TEXCOORD_1, 2, n);
    let col: Float32Array | null = null;
    let colorComponents = 4;
    const colAcc = await this.accessor(attrs.COLOR_0);
    if (colAcc) {
      colorComponents = colAcc.itemSize;
      if (colorComponents === 3 || colorComponents === 4) col = await this.unpack(attrs.COLOR_0, colorComponents, n);
    }
    const hasColor = !!col;

    // ---- Morph targets (default weights) ----
    const nodeW = Array.isArray(node.weights) ? node.weights as number[] : [];
    const meshW = Array.isArray(mesh.weights) ? mesh.weights as number[] : [];
    const weightsSrc = nodeW.length ? nodeW : meshW;
    const targets = (prim.targets ?? []) as Json[];
    const morphCount = Math.min(targets.length, nodeW.length ? nodeW.length : meshW.length);
    for (let t = 0; t < morphCount; ++t) {
      const w = weightsSrc[t];
      if (w === 0 || !Number.isFinite(w)) continue;
      const tp = await this.unpack(targets[t].POSITION, 3, n);
      if (tp) for (let i = 0; i < pos.length; ++i) pos[i] += w * tp[i];
      if (nrm) {
        const tn = await this.unpack(targets[t].NORMAL, 3, n);
        if (tn) for (let i = 0; i < nrm.length; ++i) nrm[i] += w * tn[i];
      }
      if (tan) {
        const tt = await this.unpack(targets[t].TANGENT, 3, n);
        if (tt) for (let i = 0; i < n; ++i) for (let c = 0; c < 3; ++c) tan[i * 4 + c] += w * tt[i * 3 + c];
      }
    }

    // ---- Skinning (rest pose) ----
    let jointMatrices: Float64Array[] = [];
    let joints: Float32Array | null = null;
    let weights: Float32Array | null = null;
    const skin = typeof node.skin === 'number' ? (this.json.skins ?? [])[node.skin] as Json | undefined : undefined;
    if (skin && Array.isArray(skin.joints) && skin.joints.length > 0) {
      joints = await this.unpack(attrs.JOINTS_0, 4, n);
      weights = joints ? await this.unpack(attrs.WEIGHTS_0, 4, n) : null;
      if (joints && weights) {
        const jc = skin.joints.length;
        const ibm = typeof skin.inverseBindMatrices === 'number' ? await this.unpack(skin.inverseBindMatrices, 16, jc) : null;
        const tmp = new Matrix4();
        jointMatrices = (skin.joints as number[]).map((jn, j) => {
          const jw = (typeof jn === 'number' && (this.json.nodes ?? [])[jn]) ? this.worldMatrix(jn).clone() : new Matrix4();
          if (ibm) tmp.fromArray(ibm, j * 16); else tmp.identity();
          return Float64Array.from(jw.multiply(tmp).elements);
        });
      } else {
        joints = weights = null;
      }
    }
    const skinned = jointMatrices.length > 0;

    // ---- Per-vertex transform ----
    const vpos = new Float32Array(n * 3), vnrm = new Float32Array(n * 3), vtan = new Float32Array(n * 4);
    const vuv0 = new Float32Array(n * 2), vuv1 = new Float32Array(n * 2), vcol = new Uint16Array(n * 4);
    const mirrored = new Uint8Array(n);
    const nodeM = Float64Array.from(nodeWorld.elements);
    const nodeN = new Float64Array(9);
    normalMatrix(nodeM, nodeN);
    const nodeMirrored = det3(nodeM) < 0;
    const acc = new Float64Array(16);
    const skinN = new Float64Array(9);

    for (let i = 0; i < n; ++i) {
      let M: Float64Array = nodeM;
      let N3: Float64Array = nodeN;
      let mir = nodeMirrored;
      if (skinned && joints && weights) {
        acc.fill(0);
        let wsum = 0;
        for (let k = 0; k < 4; ++k) {
          const w = weights[i * 4 + k];
          const jf = joints[i * 4 + k];
          if (!(w > 0) || !(jf >= 0)) continue;
          const j = Math.floor(jf + 0.5);
          if (j >= jointMatrices.length) continue;
          const jm = jointMatrices[j];
          for (let e = 0; e < 16; ++e) acc[e] += jm[e] * w;
          wsum += w;
        }
        if (wsum > 1e-6) {
          for (let e = 0; e < 16; ++e) acc[e] /= wsum;
          M = acc;
          normalMatrix(M, skinN);
          N3 = skinN;
          mir = det3(M) < 0;
        }
      }

      const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2];
      let ox = M[0] * px + M[4] * py + M[8] * pz + M[12];
      let oy = M[1] * px + M[5] * py + M[9] * pz + M[13];
      let oz = M[2] * px + M[6] * py + M[10] * pz + M[14];
      if (!finite3(ox, oy, oz)) { ox = oy = oz = 0; }
      vpos[i * 3] = ox; vpos[i * 3 + 1] = oy; vpos[i * 3 + 2] = oz;

      if (nrm) {
        const nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
        let ax = N3[0] * nx + N3[3] * ny + N3[6] * nz;
        let ay = N3[1] * nx + N3[4] * ny + N3[7] * nz;
        let az = N3[2] * nx + N3[5] * ny + N3[8] * nz;
        const l = Math.sqrt(ax * ax + ay * ay + az * az);
        if (l > 1e-20 && Number.isFinite(l)) { ax /= l; ay /= l; az /= l; } else { ax = 0; ay = 1; az = 0; }
        vnrm[i * 3] = ax; vnrm[i * 3 + 1] = ay; vnrm[i * 3 + 2] = az;
      }
      if (tan) {
        const tx = tan[i * 4], ty = tan[i * 4 + 1], tz = tan[i * 4 + 2];
        let ax = M[0] * tx + M[4] * ty + M[8] * tz;
        let ay = M[1] * tx + M[5] * ty + M[9] * tz;
        let az = M[2] * tx + M[6] * ty + M[10] * tz;
        const l = Math.sqrt(ax * ax + ay * ay + az * az);
        if (l > 1e-20 && Number.isFinite(l)) { ax /= l; ay /= l; az /= l; } else { ax = 1; ay = 0; az = 0; }
        const w = tan[i * 4 + 3] < 0 ? -1 : 1;
        vtan[i * 4] = ax; vtan[i * 4 + 1] = ay; vtan[i * 4 + 2] = az; vtan[i * 4 + 3] = mir ? -w : w;
      } else {
        vtan[i * 4] = 1; vtan[i * 4 + 3] = 1;
      }
      if (uv0) { vuv0[i * 2] = uv0[i * 2]; vuv0[i * 2 + 1] = uv0[i * 2 + 1]; }
      if (uv1) { vuv1[i * 2] = uv1[i * 2]; vuv1[i * 2 + 1] = uv1[i * 2 + 1]; }
      else if (uv0) { vuv1[i * 2] = vuv0[i * 2]; vuv1[i * 2 + 1] = vuv0[i * 2 + 1]; }
      if (col) {
        for (let c = 0; c < 3; ++c) vcol[i * 4 + c] = toUnorm16(col[i * colorComponents + c]);
        vcol[i * 4 + 3] = colorComponents === 4 ? toUnorm16(col[i * 4 + 3]) : 65535;
      } else {
        vcol[i * 4] = vcol[i * 4 + 1] = vcol[i * 4 + 2] = vcol[i * 4 + 3] = 65535;
      }
      mirrored[i] = mir ? 1 : 0;
    }

    // ---- Triangles ----
    let src: ArrayLike<number>;
    if (typeof prim.indices === 'number') {
      const ia = accessors[prim.indices];
      if (!ia || ia.sparse || typeof ia.bufferView !== 'number') { this.warn('a primitive with unsupported indices was skipped'); return; }
      const attr = await this.accessor(prim.indices);
      if (!attr || attr.itemSize !== 1) { this.warn('a primitive with unreadable indices was skipped'); return; }
      const arr = new Uint32Array(attr.count);
      for (let i = 0; i < attr.count; ++i) arr[i] = attr.getX(i);
      src = arr;
    } else {
      const arr = new Uint32Array(n);
      for (let i = 0; i < n; ++i) arr[i] = i;
      src = arr;
    }

    const tris: number[] = [];
    const emit = (a: number, b: number, c: number) => {
      if (a >= n || b >= n || c >= n) return;
      if (mirrored[a]) { const t = b; b = c; c = t; }
      tris.push(a, b, c);
    };
    if (mode === 4) {
      for (let i = 0; i + 2 < src.length; i += 3) emit(src[i], src[i + 1], src[i + 2]);
    } else if (mode === 5) {
      for (let i = 0; i + 2 < src.length; ++i) {
        if (i & 1) emit(src[i + 1], src[i], src[i + 2]); else emit(src[i], src[i + 1], src[i + 2]);
      }
    } else {
      for (let i = 1; i + 1 < src.length; ++i) emit(src[0], src[i], src[i + 1]);
    }
    if (tris.length === 0) return;

    let chunk: Chunk = { pos: vpos, nrm: vnrm, tan: vtan, uv0: vuv0, uv1: vuv1, col: vcol };
    let triIdx: ArrayLike<number> = tris;
    let vcount = n;

    // ---- Flat normals when the primitive has none (de-index) ----
    if (!hasNormals) {
      const m = tris.length;
      const f: Chunk = {
        pos: new Float32Array(m * 3), nrm: new Float32Array(m * 3), tan: new Float32Array(m * 4),
        uv0: new Float32Array(m * 2), uv1: new Float32Array(m * 2), col: new Uint16Array(m * 4),
      };
      for (let t = 0; t < m; t += 3) {
        const a = tris[t], b = tris[t + 1], c = tris[t + 2];
        const e1x = vpos[b * 3] - vpos[a * 3], e1y = vpos[b * 3 + 1] - vpos[a * 3 + 1], e1z = vpos[b * 3 + 2] - vpos[a * 3 + 2];
        const e2x = vpos[c * 3] - vpos[a * 3], e2y = vpos[c * 3 + 1] - vpos[a * 3 + 1], e2z = vpos[c * 3 + 2] - vpos[a * 3 + 2];
        let fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
        const l = Math.sqrt(fx * fx + fy * fy + fz * fz);
        if (l > 1e-20 && Number.isFinite(l)) { fx /= l; fy /= l; fz /= l; } else { fx = 0; fy = 1; fz = 0; }
        for (let k = 0; k < 3; ++k) {
          const s = tris[t + k], d = t + k;
          f.pos.set(vpos.subarray(s * 3, s * 3 + 3), d * 3);
          f.nrm[d * 3] = fx; f.nrm[d * 3 + 1] = fy; f.nrm[d * 3 + 2] = fz;
          f.tan.set(vtan.subarray(s * 4, s * 4 + 4), d * 4);
          f.uv0.set(vuv0.subarray(s * 2, s * 2 + 2), d * 2);
          f.uv1.set(vuv1.subarray(s * 2, s * 2 + 2), d * 2);
          f.col.set(vcol.subarray(s * 4, s * 4 + 4), d * 4);
        }
      }
      chunk = f;
      vcount = m;
      const seq = new Uint32Array(m);
      for (let i = 0; i < m; ++i) seq[i] = i;
      triIdx = seq;
    }

    if (this.vertexCount + vcount > MAX_VERTICES) throw new BakeError('model is too detailed (more than 8 million vertices)');

    const material = this.materialFor(prim.material);
    let variant = 0;
    if (hasTangents) variant |= MF.TANGENTS;
    if (hasColor) variant |= MF.VERTEX_COLOR;
    const key = `${material}:${variant}`;
    let g = this.groups.get(key);
    if (!g) { g = { material, variant, indices: [], count: 0 }; this.groups.set(key, g); }
    if (g.count + triIdx.length > MAX_INDICES) throw new BakeError('model is too detailed (too many triangles)');
    const base = this.vertexCount;
    const shifted: number[] = new Array(triIdx.length);
    for (let i = 0; i < triIdx.length; ++i) shifted[i] = base + triIdx[i];
    g.indices.push(shifted);
    g.count += shifted.length;
    this.chunks.push(chunk);
    this.vertexCount += vcount;
  }

  private async traverse(index: number, parent: Matrix4, depth: number, cancelled: () => boolean): Promise<void> {
    if (depth > 256) throw new BakeError('node hierarchy is too deep');
    if (cancelled()) throw new BakeError('cancelled');
    const node = (this.json.nodes ?? [])[index] as Json | undefined;
    if (!node) return;
    const world = parent.clone().multiply(this.localMatrix(node));
    if (typeof node.mesh === 'number') {
      const mesh = (this.json.meshes ?? [])[node.mesh] as Json | undefined;
      if (mesh) {
        for (const prim of (mesh.primitives ?? []) as Json[]) {
          await this.bakePrimitive(node, world, mesh, prim);
          if (cancelled()) throw new BakeError('cancelled');
        }
      }
    }
    for (const c of (node.children ?? []) as number[]) await this.traverse(c, world, depth + 1, cancelled);
  }

  async run(cancelled: () => boolean): Promise<BakedModel> {
    const root = new Matrix4();
    const scenes = (this.json.scenes ?? []) as Json[];
    const scene = (typeof this.json.scene === 'number' && scenes[this.json.scene]) ? scenes[this.json.scene] : scenes[0];
    if (scene) {
      for (const i of (scene.nodes ?? []) as number[]) await this.traverse(i, root, 0, cancelled);
    } else {
      const nodes = (this.json.nodes ?? []) as Json[];
      for (let i = 0; i < nodes.length; ++i) if (this.parents[i] < 0) await this.traverse(i, root, 0, cancelled);
    }
    if (this.vertexCount === 0 || this.groups.size === 0) throw new BakeError('the model contains no visible triangles');

    // ---- Flatten vertices ----
    const V = this.vertexCount;
    const positions = new Float32Array(V * 3), normals = new Float32Array(V * 3), tangents = new Float32Array(V * 4);
    const uv0 = new Float32Array(V * 2), uv1 = new Float32Array(V * 2), colors = new Uint16Array(V * 4);
    let off = 0;
    for (const c of this.chunks) {
      const k = c.pos.length / 3;
      positions.set(c.pos, off * 3); normals.set(c.nrm, off * 3); tangents.set(c.tan, off * 4);
      uv0.set(c.uv0, off * 2); uv1.set(c.uv1, off * 2); colors.set(c.col, off * 4);
      off += k;
    }
    this.chunks = [];

    // Bounds over every baked vertex.
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < V; ++i) for (let c = 0; c < 3; ++c) {
      const v = positions[i * 3 + c];
      if (v < mn[c]) mn[c] = v;
      if (v > mx[c]) mx[c] = v;
    }
    const center = new Vector3((mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2);
    const radius = Math.max(0.5 * Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]), 1e-6);

    // ---- Groups in (material, variant) order, one index buffer ----
    const ordered = [...this.groups.values()].sort((a, b) => a.material - b.material || a.variant - b.variant);
    let total = 0;
    for (const g of ordered) total += g.count;
    const indices = new Uint32Array(total);
    const groups: BakedGroup[] = [];
    let at = 0;
    for (const g of ordered) {
      const start = at;
      const gmn = [Infinity, Infinity, Infinity], gmx = [-Infinity, -Infinity, -Infinity];
      for (const part of g.indices) {
        for (let i = 0; i < part.length; ++i) {
          const idx = part[i];
          indices[at++] = idx;
          for (let c = 0; c < 3; ++c) {
            const v = positions[idx * 3 + c];
            if (v < gmn[c]) gmn[c] = v;
            if (v > gmx[c]) gmx[c] = v;
          }
        }
      }
      let material = g.material;
      if (g.variant) {
        const src = this.materials[g.material];
        const copy: BakedMaterial = { ...src, texRef: [...src.texRef], textures: [...src.textures], uv: src.uv.map(r => [...r]), flags: src.flags | g.variant };
        material = this.materials.length;
        this.materials.push(copy);
      }
      groups.push({ indexStart: start, indexCount: g.count, material, center: new Vector3((gmn[0] + gmx[0]) / 2, (gmn[1] + gmx[1]) / 2, (gmn[2] + gmx[2]) / 2) });
      g.indices = [];
    }
    this.groups.clear();

    const ownedTextures = await this.resolveTextures();
    this.accessorCache.clear();
    this.worldCache.clear();
    return { positions, normals, tangents, uv0, uv1, colors, indices, groups, materials: this.materials, center, radius, warnings: [...this.warnings], ownedTextures };
  }

  /** Loads each (texture, colour space) once; sets texture flags only for textures that loaded. */
  private async resolveTextures(): Promise<Texture[]> {
    const cache = new Map<string, Texture | null>();
    const owned: Texture[] = [];
    const loaded = new Map<number, Texture>();
    const get = async (ref: { index: number; srgb: boolean }): Promise<Texture | null> => {
      const key = `${ref.index}:${ref.srgb ? 1 : 0}`;
      if (cache.has(key)) return cache.get(key)!;
      let tex: Texture | null = null;
      try {
        let baseTex = loaded.get(ref.index);
        if (!baseTex) {
          baseTex = await this.parser.getDependency('texture', ref.index) as Texture;
          if (baseTex) loaded.set(ref.index, baseTex);
        }
        if (baseTex) {
          // A texture used in both colour spaces needs two GPU copies; three.js
          // also shares one GPU texture per (source, settings) internally.
          tex = baseTex.clone();
          tex.colorSpace = ref.srgb ? SRGBColorSpace : NoColorSpace;
          tex.needsUpdate = true;
          owned.push(tex);
        }
      } catch {
        tex = null;
      }
      if (!tex) this.warn('a texture could not be decoded');
      cache.set(key, tex);
      return tex;
    };
    const slotFlags = [MF.BASE_TEX, MF.MR_TEX, MF.NORMAL_TEX, MF.OCCLUSION_TEX, MF.EMISSIVE_TEX];
    for (const mat of this.materials) {
      for (let s = 0; s < SLOT_COUNT; ++s) {
        const ref = mat.texRef[s];
        const tex = ref ? await get(ref) : null;
        mat.textures[s] = tex;
        if (tex) mat.flags |= slotFlags[s]; else mat.flags &= ~slotFlags[s];
      }
    }
    // The loader's own copies are never drawn; drop their CPU references too.
    for (const t of loaded.values()) t.dispose();
    return owned;
  }

  warningsList() { return [...this.warnings]; }
}

export async function bakeGltf(gltf: GLTF, cancelled: () => boolean): Promise<BakedModel> {
  return new Baker(gltf.parser).run(cancelled);
}
