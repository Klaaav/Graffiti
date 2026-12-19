// In-app preview of the native 3D wallpaper. Plain three.js (no react-three-fiber)
// so every GPU object's lifetime is explicit: nothing survives dispose(), and the
// canvas only redraws when something changed (render on demand).
import {
  BufferAttribute, BufferGeometry, CustomBlending, DoubleSide, BackSide, FrontSide, GLSL3, Group,
  LessEqualDepth, LinearFilter, LinearMipmapLinearFilter, LoadingManager, Matrix3, Matrix4, Mesh,
  NoBlending, OneFactor, OneMinusSrcAlphaFactor, PerspectiveCamera, RawShaderMaterial, RepeatWrapping,
  Scene, Side, Sphere, Texture, Vector2, Vector3, Vector4, WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { BakeError, bakeGltf, checkGlbJson, readGlbJson, SLOT_COUNT, type BakedMaterial, type BakedModel } from './bake';
import { ALPHA_BLEND, FRAGMENT_SHADER, MF, VERTEX_SHADER } from './shading.glsl';
import {
  CAMERA_DISTANCE, FAR, FOV_Y_DEG, KEY_LIGHT_DIR, KEY_LIGHT_SCALE, NEAR,
  followTarget, modelMatrix, smoothStep, type Placement,
} from './placement';

export type LoadState =
  | { status: 'idle' }
  | { status: 'loading'; message: string }
  | { status: 'ready'; vertices: number; triangles: number; warnings: string[] }
  | { status: 'error'; message: string };

export interface PreviewSettings {
  placement: Placement;
  yawRange: number;
  pitchRange: number;
  smoothing: number;
  invert: boolean;
  exposure: number;
  environment: number;
  keyLight: number;
}

const MAX_PIXEL_RATIO = 2;

function disposeArray(this: BufferAttribute) {
  // GPU has the data now; the JS copy is not needed (geometry never changes).
  (this as unknown as { array: unknown }).array = null;
}

interface DrawItem {
  mesh: Mesh;
  center: Vector3;
  blend: boolean;
  pass: number; // 0 = back faces (double-sided blend), 1 = front/normal
}

export class PreviewEngine {
  private renderer: WebGLRenderer;
  private scene = new Scene();
  private camera: PerspectiveCamera;
  private root = new Group();
  private items: DrawItem[] = [];
  private geometries: BufferGeometry[] = [];
  private materials: RawShaderMaterial[] = [];
  private textures: Texture[] = [];
  private modelCenter = new Vector3();
  private modelRadius = 1;
  private hasModel = false;

  private settings: PreviewSettings | null = null;
  private cursor: [number, number] | null = null;
  private pose = { yaw: 0, pitch: 0 };
  private frameHandle = 0;
  private lastTime = 0;
  private loadToken = 0;
  private disposed = false;
  private aspect = 16 / 9;
  private maxAnisotropy = 1;

  private readonly frameUniforms = {
    uNormalWorld: { value: new Matrix3() },
    uCameraPos: { value: new Vector3(0, 0, CAMERA_DISTANCE) },
    uKeyLightDir: { value: new Vector4(KEY_LIGHT_DIR[0], KEY_LIGHT_DIR[1], KEY_LIGHT_DIR[2], KEY_LIGHT_SCALE) },
    uKeyLightColor: { value: new Vector3(1, 1, 1) },
    uParams: { value: new Vector2(1, 1) },
  };

  private readonly tmpWorldView = new Matrix4();
  private readonly tmpVec = new Vector3();
  private readonly onContextLost = (e: Event) => {
    e.preventDefault();
    this.clearModel();
    this.onState({ status: 'error', message: 'The preview lost its graphics context. Reopen this window to continue.' });
  };

  private readonly canvas: HTMLCanvasElement;

  /**
   * The engine owns its canvas: a canvas whose context was lost (dispose calls
   * forceContextLoss to free GPU memory at once) hands the same dead context
   * back to the next getContext call, so a canvas is never reused. This keeps
   * React StrictMode's mount/unmount/mount and reopening the window safe.
   */
  constructor(host: HTMLElement, private onState: (s: LoadState) => void) {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none';
    host.prepend(canvas);
    this.canvas = canvas;
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    try {
      this.renderer = new WebGLRenderer({
        canvas, alpha: true, premultipliedAlpha: true, antialias: true, powerPreference: 'high-performance',
      });
    } catch (err) {
      canvas.removeEventListener('webglcontextlost', this.onContextLost);
      canvas.remove();
      throw err;
    }
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.sortObjects = true;
    this.maxAnisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    this.camera = new PerspectiveCamera(FOV_Y_DEG, this.aspect, NEAR, FAR);
    this.camera.position.set(0, 0, CAMERA_DISTANCE);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateMatrixWorld(true);
    this.root.matrixAutoUpdate = false;
    this.scene.add(this.root);
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------
  setSize(cssWidth: number, cssHeight: number) {
    if (this.disposed || cssWidth < 1 || cssHeight < 1) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    this.renderer.setSize(cssWidth, cssHeight, false);
    this.aspect = cssWidth / cssHeight;
    this.camera.aspect = this.aspect;
    this.camera.updateProjectionMatrix();
    this.requestRender();
  }

  setSettings(s: PreviewSettings) {
    this.settings = s;
    this.frameUniforms.uParams.value.set(s.exposure, s.environment);
    this.frameUniforms.uKeyLightDir.value.w = s.keyLight * KEY_LIGHT_SCALE;
    this.requestRender();
  }

  /** Cursor position in canvas pixels (simulates the desktop cursor), or null for rest pose. */
  setCursor(x: number | null, y: number | null) {
    this.cursor = x === null || y === null ? null : [x, y];
    this.requestRender();
  }

  async load(url: string | null): Promise<void> {
    const token = ++this.loadToken;
    this.clearModel();
    this.pose.yaw = this.pose.pitch = 0;
    if (!url) { this.onState({ status: 'idle' }); this.requestRender(); return; }
    const stale = () => this.disposed || token !== this.loadToken;
    try {
      this.onState({ status: 'loading', message: 'Reading model…' });
      const res = await fetch(url);
      if (!res.ok) throw new BakeError('model file could not be opened');
      const buf = await res.arrayBuffer();
      if (stale()) return;
      checkGlbJson(readGlbJson(buf));

      this.onState({ status: 'loading', message: 'Decoding model…' });
      // Only embedded data may be loaded: block any other URL a model might reference.
      const manager = new LoadingManager();
      manager.setURLModifier((u) => (u.startsWith('blob:') || u.startsWith('data:')) ? u : 'data:,');
      const gltf = await new GLTFLoader(manager).parseAsync(buf, '');
      if (stale()) { gltf.scene.clear(); return; }

      this.onState({ status: 'loading', message: 'Preparing geometry…' });
      const baked = await bakeGltf(gltf, stale);
      gltf.scene.clear();
      if (stale()) { releaseTextures(baked.ownedTextures); return; }
      this.build(baked);
      this.onState({
        status: 'ready',
        vertices: baked.positions.length / 3,
        triangles: baked.indices.length / 3,
        warnings: baked.warnings,
      });
    } catch (err) {
      if (stale()) return;
      this.clearModel();
      const msg = err instanceof BakeError ? err.message : friendlyLoaderError(err);
      this.onState({ status: 'error', message: msg });
    }
    this.requestRender();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.loadToken++;
    if (this.frameHandle) cancelAnimationFrame(this.frameHandle);
    this.frameHandle = 0;
    this.clearModel();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
  }

  // -------------------------------------------------------------------------
  // Model construction
  // -------------------------------------------------------------------------
  private build(m: BakedModel) {
    const attrs: Record<string, BufferAttribute> = {
      position: new BufferAttribute(m.positions, 3),
      normal: new BufferAttribute(m.normals, 3),
      tangent: new BufferAttribute(m.tangents, 4),
      uv: new BufferAttribute(m.uv0, 2),
      uv1: new BufferAttribute(m.uv1, 2),
      color: new BufferAttribute(m.colors, 4, true),
    };
    for (const a of Object.values(attrs)) a.onUpload(disposeArray);

    for (const t of m.ownedTextures) {
      t.wrapS = t.wrapT = RepeatWrapping;
      t.minFilter = LinearMipmapLinearFilter;
      t.magFilter = LinearFilter;
      t.generateMipmaps = true;
      t.anisotropy = this.maxAnisotropy;
      t.needsUpdate = true;
      this.textures.push(t);
    }

    const sphere = new Sphere(m.center.clone(), m.radius);
    const materialCache = new Map<string, RawShaderMaterial>();
    const materialFor = (index: number, side: Side, blend: boolean) => {
      const key = `${index}:${side}`;
      let mat = materialCache.get(key);
      if (!mat) {
        mat = this.makeMaterial(m.materials[index], side, blend);
        materialCache.set(key, mat);
        this.materials.push(mat);
      }
      return mat;
    };

    m.groups.forEach((g, gi) => {
      const geo = new BufferGeometry();
      for (const [name, a] of Object.entries(attrs)) geo.setAttribute(name, a);
      const index = new BufferAttribute(m.indices.subarray(g.indexStart, g.indexStart + g.indexCount), 1);
      index.onUpload(disposeArray);
      geo.setIndex(index);
      geo.boundingSphere = sphere; // never recomputed (the CPU arrays are released after upload)
      this.geometries.push(geo);

      const bm = m.materials[g.material];
      const blend = bm.alphaMode === ALPHA_BLEND;
      const doubleSided = (bm.flags & MF.DOUBLE_SIDED) !== 0;
      const add = (side: Side, pass: number) => {
        const mesh = new Mesh(geo, materialFor(g.material, side, blend));
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.renderOrder = gi;
        this.root.add(mesh);
        this.items.push({ mesh, center: g.center, blend, pass });
      };
      if (blend && doubleSided) { add(BackSide, 0); add(FrontSide, 1); }
      else add(doubleSided ? DoubleSide : FrontSide, 1);
    });

    this.modelCenter.copy(m.center);
    this.modelRadius = m.radius;
    this.hasModel = true;
  }

  private makeMaterial(bm: BakedMaterial, side: Side, blend: boolean): RawShaderMaterial {
    const uv: Vector3[] = [];
    for (let s = 0; s < SLOT_COUNT; ++s) {
      const r = bm.uv[s];
      uv.push(new Vector3(r[0], r[1], r[2]), new Vector3(r[3], r[4], r[5]));
    }
    const mat = new RawShaderMaterial({
      glslVersion: GLSL3,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        ...this.frameUniforms, // shared objects: updated once per frame for every material
        uBaseColor: { value: new Vector4(...bm.baseColor) },
        uEmissive: { value: new Vector3(...bm.emissive) },
        uSpecular: { value: new Vector4(bm.specularColor[0], bm.specularColor[1], bm.specularColor[2], bm.specularFactor) },
        uPbr: { value: new Vector4(bm.metallic, bm.roughness, bm.normalScale, bm.occlusionStrength) },
        uPbr2: { value: new Vector4(bm.alphaCutoff, bm.clearcoat, bm.clearcoatRoughness, bm.transmission) },
        uIor: { value: bm.ior },
        uFaceFlip: { value: side === BackSide ? -1 : 1 },
        uFlags: { value: bm.flags },
        uAlphaMode: { value: bm.alphaMode },
        uTexCoordMask: { value: bm.texCoordMask },
        uUv: { value: uv },
        tBase: { value: bm.textures[0] },
        tMR: { value: bm.textures[1] },
        tNormal: { value: bm.textures[2] },
        tOcclusion: { value: bm.textures[3] },
        tEmissive: { value: bm.textures[4] },
      },
      side,
      depthTest: true,
      depthFunc: LessEqualDepth,
      depthWrite: !blend,
      transparent: blend,
    });
    if (blend) {
      // Premultiplied "over", same as the native blend state.
      mat.blending = CustomBlending;
      mat.blendSrc = OneFactor;
      mat.blendDst = OneMinusSrcAlphaFactor;
      mat.blendSrcAlpha = OneFactor;
      mat.blendDstAlpha = OneMinusSrcAlphaFactor;
    } else {
      mat.blending = NoBlending;
    }
    return mat;
  }

  private clearModel() {
    this.hasModel = false;
    this.root.clear();
    this.items = [];
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    releaseTextures(this.textures);
    this.geometries = [];
    this.materials = [];
    this.textures = [];
  }

  // -------------------------------------------------------------------------
  // Frame loop (on demand)
  // -------------------------------------------------------------------------
  requestRender() {
    if (this.disposed || this.frameHandle) return;
    this.frameHandle = requestAnimationFrame(this.frame);
  }

  private frame = (time: number) => {
    this.frameHandle = 0;
    if (this.disposed) return;
    const dt = this.lastTime ? (time - this.lastTime) / 1000 : 0;
    this.lastTime = time;

    let moving = false;
    const s = this.settings;
    if (s) {
      const size = this.renderer.getSize(new Vector2());
      const target = followTarget(
        { x: s.placement.x, y: s.placement.y, yawRange: s.yawRange, pitchRange: s.pitchRange, invert: s.invert },
        this.cursor ? this.cursor[0] : null, this.cursor ? this.cursor[1] : null, size.x, size.y);
      moving = smoothStep(this.pose, target, s.smoothing, dt);
    }

    this.draw();
    if (moving) this.requestRender();
    else this.lastTime = 0; // next burst starts with dt = 0
  };

  private draw() {
    if (this.hasModel && this.settings) {
      modelMatrix(this.root.matrix, this.settings.placement, this.pose.yaw, this.pose.pitch, this.aspect,
        this.modelCenter, this.modelRadius);
      this.root.matrixWorld.copy(this.root.matrix);
      for (const it of this.items) it.mesh.matrixWorld.copy(this.root.matrix);
      this.frameUniforms.uNormalWorld.value.getNormalMatrix(this.root.matrix);

      // Blended groups back to front by view-space depth of their centre.
      this.tmpWorldView.multiplyMatrices(this.camera.matrixWorldInverse, this.root.matrix);
      const blended = this.items.filter(i => i.blend);
      if (blended.length) {
        const order = blended
          .map(it => ({ it, z: this.tmpVec.copy(it.center).applyMatrix4(this.tmpWorldView).z }))
          .sort((a, b) => a.z - b.z);
        // Each group's two passes are adjacent and back faces come first.
        const rank = new Map<Vector3, number>();
        for (const o of order) if (!rank.has(o.it.center)) rank.set(o.it.center, rank.size);
        for (const it of blended) it.mesh.renderOrder = 1_000_000 + rank.get(it.center)! * 2 + it.pass;
      }
    }
    this.renderer.render(this.scene, this.camera);
  }
}

function friendlyLoaderError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/DRACOLoader/i.test(msg)) return 'this model uses Draco mesh compression, which Graffiti cannot read. Re-export it without compression';
  if (/KTX2/i.test(msg)) return 'this model uses KTX2/Basis textures, which Graffiti cannot read. Re-export it with PNG or JPEG textures';
  if (/meshopt/i.test(msg)) return 'this model uses meshopt compression, which Graffiti cannot read. Re-export it without compression';
  return 'the model could not be read (' + msg.slice(0, 160) + ')';
}

/**
 * Disposes textures and closes the decoded images behind them right away
 * (GLTFLoader decodes to ImageBitmaps, which otherwise wait for garbage
 * collection). Clones share one image, so each is closed once.
 */
function releaseTextures(textures: Iterable<Texture>) {
  const images = new Set<unknown>();
  for (const t of textures) {
    images.add(t.source?.data);
    t.dispose();
  }
  for (const img of images) {
    if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) img.close();
  }
}
