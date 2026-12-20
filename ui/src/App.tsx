import { useState, useEffect, useRef, useCallback, useLayoutEffect, lazy, Suspense } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { load } from '@tauri-apps/plugin-store';
import { enable as enableAuto, disable as disableAuto, isEnabled as isAutoEnabled } from '@tauri-apps/plugin-autostart';
import { convertFileSrc } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import './shell/shell.css';
import { Expandable, closeDrawer, isDrawerOpen } from './shell/Expandable';
import { Icon, Scroll, Seg, Slider, ToggleRow, fmtNum } from './shell/controls';
import { Dock, type DesktopStatus, type ThemeHandle } from './shell/Dock';
import { SettingsSheet } from './shell/SettingsSheet';
import { Tour } from './shell/Tour';
import EffectPreview from './shell/EffectPreview';
import LiveCard from './shell/LiveCard';
import { applyTheme } from './shell/theme';
// Loaded on demand so three.js stays out of the startup bundle.
const ModelCard = lazy(() => import('./shell/ModelCard'));

import {
  setSetting,
  setFpsCap,
  setResolutionScale,
  setQualityAuto,
  importWallpaper,
  getModelScene,
  startModelWallpaper,
  stopModelWallpaper,
  getLiveScene,
  startLiveWallpaper,
  stopLiveWallpaper,
  type LiveScene,
  generateDepthMap,
  depthModelInstalled,
  getStatus,
  getAdapters,
  getBakedWallpapersDir,
  listWallpapers,
  saveBakedWallpaper,
  saveBakedProject,
  loadBakedProject,
  deleteBakedWallpaper,
  fileExists,
} from './ipc';
import { applyWallpaper, setEffect as applyEffectEngine, removeEffect } from './wallpaperManager';
import { desktopRestoreAllowed, finishStartupRestore } from './uiLifecycle';
import {
  loadStartupState,
  saveSettings,
  applySettingsToBackend,
  AppSettings,
  defaultSettings,
  resetToDefaults,
  saveActiveSession,
  saveEffectSettings,
  saveQualitySetting,
  saveResolutionMode,
  saveSelectedEffect,
  saveWallpaperPairing,
} from './store';

// ───────────────────────────────────────────────────────────────────
// Master parameter specifications for all 6 native effects
// Each entry matches the original Effects.tsx slider ranges exactly
// ───────────────────────────────────────────────────────────────────
const EFFECTS_DATA: Record<string, Array<{ name: string; key: string; min: number; max: number; step: number; val: number; unit: string }>> = {
  'Cursor Reveal': [
    { name: 'Brush Size',     key: 'brushSize',     min: 50,    max: 300,  step: 0.1,   val: 160,   unit: 'px' },
    { name: 'Brush Hardness', key: 'brushHardness',  min: 0,     max: 1,    step: 0.001, val: 0.20,  unit: '' },
    { name: 'Trail Length',   key: 'trailLength',    min: 0,     max: 5,    step: 0.01,  val: 1.0,   unit: 's' },
    { name: 'Fade Out Speed', key: 'fadeSpeed',      min: 0.005, max: 0.1,  step: 0.001, val: 0.035, unit: '' },
  ],
  'Gravity Lens': [
    { name: 'Lens Strength',        key: 'lensStrength',  min: 0,    max: 20,   step: 0.01,  val: 5.0,  unit: '' },
    { name: 'Lens Radius',          key: 'lensRadius',    min: 0.02, max: 0.25, step: 0.001, val: 0.08, unit: '' },
    { name: 'Spring Stiffness',     key: 'stiffness',     min: 10,   max: 200,  step: 0.1,   val: 50,   unit: '' },
    { name: 'Spring Damping',       key: 'damping',       min: 0.70, max: 0.99, step: 0.001, val: 0.90, unit: '' },
    { name: 'Chromatic Dispersion', key: 'dispersion',    min: 0,    max: 0.1,  step: 0.001, val: 0.02, unit: '' },
    { name: 'Core Darkening',       key: 'coreDarkening', min: 0,    max: 1,    step: 0.001, val: 0.50, unit: '' },
    { name: 'Trail Length',          key: 'trailLength',   min: 0,    max: 5,    step: 0.01,  val: 1.0,  unit: 's' },
    { name: 'Fade Speed',           key: 'fadeDecay',     min: 0.80, max: 1.0,  step: 0.001, val: 0.92, unit: '' },
  ],
  'Glass Lens': [
    { name: 'Press Depth',          key: 'pressDepth',       min: 0,    max: 0.15, step: 0.001, val: 0.03,  unit: '' },
    { name: 'Press Radius',         key: 'pressRadius',      min: 0.02, max: 0.25, step: 0.001, val: 0.08,  unit: '' },
    { name: 'Spring Stiffness',     key: 'stiffness',        min: 10,   max: 200,  step: 0.1,   val: 50,    unit: '' },
    { name: 'Spring Damping',       key: 'damping',          min: 0.70, max: 0.99, step: 0.001, val: 0.90,  unit: '' },
    { name: 'Chromatic Dispersion', key: 'dispersion',       min: 0,    max: 0.1,  step: 0.001, val: 0.02,  unit: '' },
    { name: 'Core Darkening',       key: 'coreDarkening',    min: 0,    max: 1,    step: 0.001, val: 0.15,  unit: '' },
    { name: 'Directional Shading',  key: 'shadingStrength',  min: 0,    max: 1,    step: 0.001, val: 0.50,  unit: '' },
    { name: 'Trail Length',          key: 'trailLength',      min: 0,    max: 5,    step: 0.01,  val: 1.0,   unit: 's' },
    { name: 'Fade Speed',           key: 'fadeDecay',        min: 0.80, max: 1.0,  step: 0.001, val: 0.92,  unit: '' },
  ],
  'Space Ball': [
    { name: 'Press Depth',          key: 'pressDepth',          min: 0,    max: 10,   step: 0.01,  val: 2.0,  unit: '' },
    { name: 'Press Radius',         key: 'pressRadius',         min: 0.01, max: 1.0,  step: 0.001, val: 0.30, unit: '' },
    { name: 'Spring Stiffness',     key: 'stiffness',           min: 10,   max: 300,  step: 0.1,   val: 50,   unit: '' },
    { name: 'Spring Damping',       key: 'damping',             min: 0.70, max: 0.99, step: 0.001, val: 0.90, unit: '' },
    { name: 'Depth Darkening',      key: 'depthDarkening',      min: 0,    max: 1,    step: 0.001, val: 0.0,  unit: '' },
    { name: 'Directional Shading',  key: 'directionalShading',  min: 0,    max: 1,    step: 0.001, val: 0.0,  unit: '' },
    { name: 'Parallax Strength',    key: 'parallaxStrength',    min: 0,    max: 1,    step: 0.001, val: 0.20, unit: '' },
  ],
  'Brick Outline': [
    { name: 'Brick Width',     key: 'brickWidth',     min: 10,   max: 300, step: 0.1,   val: 100,  unit: 'px' },
    { name: 'Brick Height',    key: 'brickHeight',    min: 10,   max: 300, step: 0.1,   val: 50,   unit: 'px' },
    { name: 'Line Thickness',  key: 'lineThickness',  min: 0.5,  max: 10,  step: 0.01,  val: 3.0,  unit: 'px' },
    { name: 'Effect Radius',   key: 'effectRadius',   min: 0.01, max: 1.0, step: 0.001, val: 0.20, unit: '' },
    { name: 'Edge Softness',   key: 'edgeSoftness',   min: 0,    max: 0.5, step: 0.001, val: 0.10, unit: '' },
    { name: 'Glow Intensity',  key: 'glowIntensity',  min: 0,    max: 3,   step: 0.01,  val: 1.0,  unit: '' },
  ],
  'Depth Parallax': [
    { name: 'Parallax Strength', key: 'parallaxStrength', min: 0.01, max: 0.2, step: 0.001, val: 0.05, unit: '' },
  ],
};

const EFFECT_TO_ENGINE_ID: Record<string, string> = {
  'Cursor Reveal': 'cursor_reveal',
  'Gravity Lens': 'gravity_lens',
  'Glass Lens': 'gravity_lens_transparent',
  'Space Ball': 'stone_press_v2',
  'Brick Outline': 'brick_outline',
  'Depth Parallax': 'depth_parallax',
};

const ENGINE_ID_TO_DISPLAY: Record<string, string> = {
  cursor_reveal: 'Cursor Reveal',
  gravity_lens: 'Gravity Lens',
  gravity_lens_transparent: 'Glass Lens',
  stone_press_v2: 'Space Ball',
  brick_outline: 'Brick Outline',
  depth_parallax: 'Depth Parallax',
};

// Per-effect image key configuration
const EFFECT_IMAGE_KEYS: Record<string, string[]> = {
  'Cursor Reveal': ['layerA', 'layerB'],
  'Gravity Lens': ['baseImage'],
  'Glass Lens': ['baseImage'],
  'Space Ball': ['baseImage'],
  'Brick Outline': ['baseImage'],
  'Depth Parallax': ['testWallpaper'],
};

const EFFECT_IMAGE_LABELS: Record<string, Record<string, string>> = {
  'Cursor Reveal': { layerA: 'Layer A — Background', layerB: 'Layer B — Reveal' },
  'Gravity Lens': { baseImage: 'Base Wallpaper' },
  'Glass Lens': { baseImage: 'Base Wallpaper' },
  'Space Ball': { baseImage: 'Base Wallpaper' },
  'Brick Outline': { baseImage: 'Base Wallpaper' },
  'Depth Parallax': { testWallpaper: 'Test Wallpaper' },
};

interface Transform {
  panX: number;
  panY: number;
  zoom: number;
  rotate: number;
}

interface Shape {
  id: string;
  name: string;
  vertices: [number, number][];
  imagePath: string | null;
  transform: Transform;
  color?: string;
  overlayOpacity?: number;
}

interface Background {
  type: 'color' | 'image';
  value: string;
  fit: 'cover' | 'contain' | 'stretch' | 'tile';
}

interface Project {
  version: string;
  background: Background;
  shapes: Shape[];
  aspectRatio?: 'auto' | '16:9' | '16:10' | '21:9' | '3:2' | '4:3' | string;
}

const DEFAULT_PROJECT: Project = {
  version: "1.0",
  background: { type: 'color', value: '#242825', fit: 'cover' },
  shapes: [],
  aspectRatio: 'auto'
};

const normalizeProject = (stored: Project): Project => ({
  ...stored,
  version: stored.version || '1.0',
  background: {
    type: stored.background?.type === 'image' ? 'image' : 'color',
    value: stored.background?.value || '#242825',
    fit: stored.background?.fit || 'cover',
  },
  shapes: (stored.shapes || []).map((shape, index) => ({
    ...shape,
    id: shape.id || `shape-${Date.now()}-${index}`,
    name: shape.name || `Shape ${index + 1}`,
    vertices: shape.vertices?.length >= 3 ? shape.vertices : [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]],
    imagePath: shape.imagePath || null,
    color: shape.color || '#efff1b',
    overlayOpacity: typeof shape.overlayOpacity === 'number' ? shape.overlayOpacity : 0.18,
    transform: {
      panX: Number(shape.transform?.panX ?? 0),
      panY: Number(shape.transform?.panY ?? 0),
      zoom: Number(shape.transform?.zoom ?? 1),
      rotate: Number(shape.transform?.rotate ?? 0),
    },
  })),
});

const getPathFileName = (path: string): string => path.split(/[\\/]/).pop() || path;

const hexToRgb = (hex: string): [number, number, number] | null => {
  const value = hex.trim().replace('#', '');
  const expanded = value.length === 3 ? value.split('').map((part) => part + part).join('') : value;
  if (!/^[0-9a-f]{6}$/i.test(expanded)) return null;
  return [
    parseInt(expanded.slice(0, 2), 16),
    parseInt(expanded.slice(2, 4), 16),
    parseInt(expanded.slice(4, 6), 16),
  ];
};

const resolveShapeColor = (shape: Shape, accentColor: string): string => {
  const storedColor = shape.color?.trim();
  if (!storedColor) return accentColor;
  const normalized = storedColor.toLowerCase();
  return normalized === '#efff1b' || normalized === '#dfff4f' ? accentColor : storedColor;
};

const createBakedImageProject = (path: string, aspectRatio: Project['aspectRatio'] = 'auto'): Project => ({
  ...DEFAULT_PROJECT,
  aspectRatio: aspectRatio || 'auto',
  background: { ...DEFAULT_PROJECT.background },
  shapes: [{
    id: `baked-image-${Date.now()}`,
    name: getPathFileName(path).replace(/\.[^/.]+$/, '') || 'Baked image',
    vertices: [[0.04, 0.04], [0.96, 0.04], [0.96, 0.96], [0.04, 0.96]],
    imagePath: path,
    transform: { panX: 0, panY: 0, zoom: 1, rotate: 0 },
    color: '#efff1b',
    overlayOpacity: 0,
  }],
});

const getMonitorAspect = (): { ratio: number; label: string } => {
  const w = (typeof window !== 'undefined' && window.screen?.width) ? window.screen.width : 1920;
  const h = (typeof window !== 'undefined' && window.screen?.height) ? window.screen.height : 1080;
  const ratio = (w > 0 && h > 0) ? (w / h) : (16 / 9);

  let label = `${w}×${h}`;
  if (Math.abs(ratio - 16 / 9) < 0.05) label = `16:9 (${w}×${h})`;
  else if (Math.abs(ratio - 16 / 10) < 0.05) label = `16:10 (${w}×${h})`;
  else if (Math.abs(ratio - 21 / 9) < 0.08 || Math.abs(ratio - 2.37) < 0.08) label = `21:9 Ultrawide (${w}×${h})`;
  else if (Math.abs(ratio - 32 / 9) < 0.1) label = `32:9 Super Ultrawide (${w}×${h})`;
  else if (Math.abs(ratio - 3 / 2) < 0.05) label = `3:2 (${w}×${h})`;
  else if (Math.abs(ratio - 4 / 3) < 0.05) label = `4:3 (${w}×${h})`;
  else label = `${ratio.toFixed(2)}:1 (${w}×${h})`;

  return { ratio, label };
};

const resolveProjectAspectRatio = (projAspect?: string): number => {
  if (!projAspect || projAspect === 'auto') {
    return getMonitorAspect().ratio;
  }
  if (projAspect === '16:9') return 16 / 9;
  if (projAspect === '16:10') return 16 / 10;
  if (projAspect === '21:9') return 21 / 9;
  if (projAspect === '3:2') return 3 / 2;
  if (projAspect === '4:3') return 4 / 3;
  const parsed = parseFloat(projAspect);
  return (!isNaN(parsed) && parsed > 0.3 && parsed < 4.0) ? parsed : (16 / 9);
};

// Simple utility to check if a point is inside a polygon (normalized [0..1] coordinates)
function isPointInPolygon(point: [number, number], vs: [number, number][]) {
  const x = point[0], y = point[1];
  let inside = false;
  for (let i = 0, j = vs.length - 1; i < vs.length; j = i++) {
    const xi = vs[i][0], yi = vs[i][1];
    const xj = vs[j][0], yj = vs[j][1];
    const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

// Compute center of a polygon (bounding box center in normalized [0..1] space)
function getPolygonCenter(vs: [number, number][]): [number, number] {
  if (vs.length === 0) return [0.5, 0.5];
  let minX = vs[0][0], maxX = vs[0][0], minY = vs[0][1], maxY = vs[0][1];
  for (let i = 1; i < vs.length; i++) {
    minX = Math.min(minX, vs[i][0]);
    maxX = Math.max(maxX, vs[i][0]);
    minY = Math.min(minY, vs[i][1]);
    maxY = Math.max(maxY, vs[i][1]);
  }
  return [(minX + maxX) / 2, (minY + maxY) / 2];
}

// Compute normalized bounding box of a polygon
function getPolygonBounds(vs: [number, number][]) {
  if (vs.length === 0) return { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  let minX = vs[0][0], maxX = vs[0][0], minY = vs[0][1], maxY = vs[0][1];
  for (let i = 1; i < vs.length; i++) {
    minX = Math.min(minX, vs[i][0]);
    maxX = Math.max(maxX, vs[i][0]);
    minY = Math.min(minY, vs[i][1]);
    maxY = Math.max(maxY, vs[i][1]);
  }
  return { minX, maxX, minY, maxY };
}

const noop = () => {};

export default function App() {
  // ─── Splash ─────────────────────────────────
  const [showSplash, setShowSplash] = useState(true);

  // ─── Quality & Engine ───────────────────────
  const resolutions = ['Native', '75%', 'Half', 'Auto'];
  const resolutionModes = ['native', '75', 'half', 'auto'];
  const resScales = [1.0, 0.75, 0.5, 1.0];
  const fpsOptions = ['60', 'Max', '30'];
  const fpsValues = [60, 0, 30];
  const [resIdx, setResIdx] = useState(0);
  const [fpsIdx, setFpsIdx] = useState(0);
  const [liveFps, setLiveFps] = useState(0);

  // ─── Effect Selection ───────────────────────
  const [selectedEffect, setSelectedEffect] = useState<string>('Cursor Reveal');
  const [activeEffect, setActiveEffect] = useState<string | null>(null);
  const [isActivatingEffect, setIsActivatingEffect] = useState(false);

  // ─── Per-Effect Images ──────────────────────
  const [effectImages, setEffectImages] = useState<Record<string, Record<string, string | null>>>({
    'Cursor Reveal': { layerA: null, layerB: null },
    'Gravity Lens': { baseImage: null },
    'Glass Lens': { baseImage: null },
    'Space Ball': { baseImage: null },
    'Brick Outline': { baseImage: null },
    'Depth Parallax': { testWallpaper: null, depthMap: null },
  });

  // ─── Per-Effect Slider Parameters ───────────
  const [effectParams, setEffectParams] = useState<Record<string, Record<string, number>>>({});

  // ─── Effect-Specific States ─────────────────
  const [boOutlineColor, setBOOutlineColor] = useState('#ffffff');
  const [crFadeWhenResting, setCRFadeWhenResting] = useState(true);
  const [isGeneratingDepth, setIsGeneratingDepth] = useState(false);
  const [isDownloadingDepthModel, setIsDownloadingDepthModel] = useState(false);
  const [depthError, setDepthError] = useState<string | null>(null);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const initGenerationRef = useRef(0);
  const desktopOperationRef = useRef(0);

  // ─── Side Popup ─────────────────────────────

  // ─── Modals ─────────────────────────────────
  const [collageName, setCollageName] = useState<string | null>(null);

  // ─── Wallpaper Picker ───────────────────────
  const [showWallpaperPicker, setShowWallpaperPicker] = useState(false);
  const [pickerWallpapers, setPickerWallpapers] = useState<string[]>([]);
  const [pickerTarget, setPickerTarget] = useState<{ effect: string; imageKey: string } | null>(null);

  // ─── 3D Model Wallpaper (native Model3D plugin) ───
  const [modelName, setModelName] = useState<string | null>(null);
  const [modelStatus, setModelStatus] = useState<string>('Standby');
  const [modelActive, setModelActive] = useState(false);

  // ─── Live (video) Wallpaper (native LiveWallpaper plugin) ───
  const [liveName, setLiveName] = useState<string | null>(null);
  const [liveActive, setLiveActive] = useState(false);

  // ─── App Settings ───────────────────────────
  const [appSettings, setAppSettings] = useState<AppSettings>(defaultSettings);
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [autostartError, setAutostartError] = useState<string | null>(null);
  const [gpuAdapters, setGpuAdapters] = useState<string[]>([]);

  // ─── Theme ──────────────────────────────────
  const [highlightColor, setHighlightColor] = useState('#dfff4f');
  const [secondaryColor, setSecondaryColor] = useState('#f4f6f4');

  useEffect(() => { applyTheme(highlightColor, secondaryColor); }, [highlightColor, secondaryColor]);

  // ─── Gallery / Canvas Studio ───────────────────────
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const [project, setProject] = useState<Project>(DEFAULT_PROJECT);
  const projectRef = useRef<Project>(DEFAULT_PROJECT);
  const [selectedShapeId, setSelectedShapeId] = useState<string | null>(null);
  const [editorState, setEditorState] = useState<'IDLE' | 'DRAWING'>('IDLE');
  const [drawingShape, setDrawingShape] = useState<[number, number][]>([]);
  const [previewCursor, setPreviewCursor] = useState<{ x: number; y: number; snapX: boolean; snapY: boolean } | null>(null);
  const [realBakedWallpapers, setRealBakedWallpapers] = useState<string[]>([]);
  const [bakedWallpapersDir, setBakedWallpapersDir] = useState<string>('');
  const [isBaking, setIsBaking] = useState(false);
  const [hasPreviousCanvas, setHasPreviousCanvas] = useState(false);
  const [canvasTick, setCanvasTick] = useState(0);
  const [canvasResizeCount, setCanvasResizeCount] = useState(0);
  const imageCache = useRef<Record<string, HTMLImageElement>>({});

  // History State
  const history = useRef<Project[]>([]);
  const historyIndex = useRef<number>(-1);

  const commitHistory = (p: Project) => {
    history.current = history.current.slice(0, historyIndex.current + 1);
    history.current.push(JSON.parse(JSON.stringify(p)));
    historyIndex.current++;
  };

  const handleUndo = () => {
    if (historyIndex.current > 0) {
      historyIndex.current--;
      const prev = history.current[historyIndex.current];
      setProject(prev);
      projectRef.current = prev;
      saveProject(prev);
    }
  };

  const handleRedo = () => {
    if (historyIndex.current < history.current.length - 1) {
      historyIndex.current++;
      const next = history.current[historyIndex.current];
      setProject(next);
      projectRef.current = next;
      saveProject(next);
    }
  };

  // Interaction ref for dragging vertex, panning image, or moving shape
  const dragRef = useRef<{
    active: boolean;
    mode: 'pan' | 'vertex' | 'move-shape';
    startX?: number;
    startY?: number;
    initialPanX?: number;
    initialPanY?: number;
    shapeId?: string;
    vertexIdx?: number;
    initialVertices?: [number, number][];
  } | null>(null);


  // ─── Refs ───────────────────────────────────
  const debounceTimer = useRef<number | null>(null);
  const depthGenerationPromisesRef = useRef<Record<string, Promise<string>>>({});

  const getDepthMapPath = (imagePath: string): string =>
    imagePath.replace(/\.[^/.]+$/, '') + '_depth.png';

  const retryStartupCommand = async <T,>(label: string, operation: () => Promise<T>, attempts = 5): Promise<T> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await operation();
      } catch (err) {
        lastError = err;
        if (attempt < attempts) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 250 * attempt));
        }
      }
    }
    throw new Error(`${label} failed after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  };

  const ensureDepthMap = async (imagePath: string, knownDepthPath?: string | null): Promise<string> => {
    const candidates = [knownDepthPath, getDepthMapPath(imagePath)].filter(
      (candidate, index, all): candidate is string => Boolean(candidate) && all.indexOf(candidate) === index,
    );

    for (const candidate of candidates) {
      if (await fileExists(candidate)) {
        setEffectImages((prev) => ({
          ...prev,
          'Depth Parallax': { ...prev['Depth Parallax'], testWallpaper: imagePath, depthMap: candidate },
        }));
        return candidate;
      }
    }

    const existingGeneration = depthGenerationPromisesRef.current[imagePath];
    if (existingGeneration) return existingGeneration;

    const generation = (async () => {
      setIsGeneratingDepth(true);
      setDepthError(null);
      try {
        // The model is downloaded on first use when setup could not fetch it.
        if (!(await depthModelInstalled().catch(() => true))) setIsDownloadingDepthModel(true);
        const generatedPath = await generateDepthMap(imagePath);
        if (!generatedPath || !(await fileExists(generatedPath))) {
          throw new Error('The depth generator returned no usable depth-map file.');
        }
        setEffectImages((prev) => ({
          ...prev,
          'Depth Parallax': { ...prev['Depth Parallax'], testWallpaper: imagePath, depthMap: generatedPath },
        }));
        return generatedPath;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setDepthError(message);
        setEffectImages((prev) => ({
          ...prev,
          'Depth Parallax': { ...prev['Depth Parallax'], testWallpaper: imagePath, depthMap: null },
        }));
        throw new Error(message);
      } finally {
        setIsGeneratingDepth(false);
        setIsDownloadingDepthModel(false);
      }
    })();

    depthGenerationPromisesRef.current[imagePath] = generation;
    try {
      return await generation;
    } finally {
      if (depthGenerationPromisesRef.current[imagePath] === generation) {
        delete depthGenerationPromisesRef.current[imagePath];
      }
    }
  };

  useEffect(() => {
    projectRef.current = project;
  }, [project]);

  const getImage = (path: string, onLoaded?: () => void): HTMLImageElement => {
    if (imageCache.current[path]) return imageCache.current[path];
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = convertFileSrc(path);
    img.onload = () => {
      imageCache.current[path] = img;
      setCanvasTick(t => t + 1);
      if (onLoaded) onLoaded();
    };
    img.onerror = (e) => {
      console.error("Failed to load image via convertFileSrc:", path, e);
    };
    imageCache.current[path] = img;
    return img;
  };

  // ═══════════════════════════════════════════════════════════════
  // 1. INIT: Load all persisted settings, restore session
  // ═══════════════════════════════════════════════════════════════
  useEffect(() => {
    const generation = ++initGenerationRef.current;
    let cancelled = false;
    const isCurrent = () => !cancelled && initGenerationRef.current === generation;
    const initialDesktopOperation = desktopOperationRef.current;
    const canRestoreDesktop = () => isCurrent() && desktopOperationRef.current === initialDesktopOperation;
    const splashTimer = setTimeout(() => setShowSplash(false), 1100);

    // Restore theme
    const savedHL = localStorage.getItem('graffiti_theme_highlight');
    const savedSec = localStorage.getItem('graffiti_theme_secondary');
    if (savedHL) { setHighlightColor(savedHL); document.documentElement.style.setProperty('--highlight', savedHL); }
    if (savedSec) { setSecondaryColor(savedSec); document.documentElement.style.setProperty('--secondary', savedSec); }

    void (async () => {
      try {
        const enabled = await isAutoEnabled();
        if (isCurrent()) setAutostartEnabled(enabled);
      } catch (err) {
        console.warn('Unable to read Windows startup registration:', err);
        if (isCurrent()) setAutostartError('Windows startup registration is unavailable.');
      }
    })();

    getBakedWallpapersDir().then((dir) => { if (isCurrent()) setBakedWallpapersDir(dir); }).catch(() => {});

    // Load real baked wallpapers from %APPDATA%\Graffiti\baked_wallpapers
    listWallpapers().then(wps => {
      if (!isCurrent()) return;
      setRealBakedWallpapers(wps);
      if (wps.length > 0) {
        const lastSlash = Math.max(wps[0].lastIndexOf('\\'), wps[0].lastIndexOf('/'));
        if (lastSlash >= 0) setBakedWallpapersDir(wps[0].substring(0, lastSlash + 1));
      }
    }).catch(console.error);

    // Load per-effect settings from store
    const loadAllEffectSettings = async () => {
      try {
        const startup = await loadStartupState();
        const { quality, effects, settings } = startup;
        if (!isCurrent()) return;
        setAppSettings(settings);
        if (quality.fpsCap !== null) {
          const fIdx = fpsValues.indexOf(quality.fpsCap);
          if (fIdx >= 0) setFpsIdx(fIdx);
        }
        if (quality.resolutionMode) {
          const rIdx = resolutionModes.indexOf(quality.resolutionMode);
          if (rIdx >= 0) setResIdx(rIdx);
        } else if (quality.resolutionScale !== null) {
          const rIdx = resScales.indexOf(quality.resolutionScale);
          if (rIdx >= 0) setResIdx(rIdx);
        }

        // Populate initial params from defaults
        const initialParams: Record<string, Record<string, number>> = {};
        Object.entries(EFFECTS_DATA).forEach(([effName, paramsList]) => {
          initialParams[effName] = {};
          paramsList.forEach(p => { initialParams[effName][p.key] = p.val; });
        });

        // Load saved per-effect settings and images
        const newImages: Record<string, Record<string, string | null>> = Object.fromEntries(
          Object.entries(effectImages).map(([effect, images]) => [effect, { ...images }]),
        );

        // Cursor Reveal
        const crSettings = effects.cursor_reveal;
        initialParams['Cursor Reveal'].fadeWhenResting = crSettings?.fadeWhenResting != null
          ? (crSettings.fadeWhenResting > 0.5 ? 1 : 0)
          : 1;
        if (crSettings) {
          if (crSettings.layerA) newImages['Cursor Reveal'].layerA = crSettings.layerA;
          if (crSettings.layerB) newImages['Cursor Reveal'].layerB = crSettings.layerB;
          if (crSettings.brushSize != null) initialParams['Cursor Reveal'].brushSize = crSettings.brushSize;
          if (crSettings.brushHardness != null) initialParams['Cursor Reveal'].brushHardness = crSettings.brushHardness;
          if (crSettings.trailLength != null) initialParams['Cursor Reveal'].trailLength = crSettings.trailLength;
          if (crSettings.fadeSpeed != null) initialParams['Cursor Reveal'].fadeSpeed = crSettings.fadeSpeed;
          if (crSettings.fadeWhenResting != null) {
            initialParams['Cursor Reveal'].fadeWhenResting = crSettings.fadeWhenResting > 0.5 ? 1 : 0;
            if (isCurrent()) setCRFadeWhenResting(crSettings.fadeWhenResting > 0.5);
          }
        }

        // Gravity Lens
        const glSettings = effects.gravity_lens;
        if (glSettings) {
          if (glSettings.baseImage) newImages['Gravity Lens'].baseImage = glSettings.baseImage;
          ['lensStrength', 'lensRadius', 'stiffness', 'damping', 'dispersion', 'coreDarkening', 'trailLength', 'fadeDecay'].forEach(k => {
            if (glSettings[k] != null) initialParams['Gravity Lens'][k] = glSettings[k];
          });
        }

        // Glass Lens
        const gltSettings = effects.gravity_lens_transparent;
        if (gltSettings) {
          if (gltSettings.baseImage) newImages['Glass Lens'].baseImage = gltSettings.baseImage;
          ['pressDepth', 'pressRadius', 'stiffness', 'damping', 'dispersion', 'coreDarkening', 'shadingStrength', 'trailLength', 'fadeDecay'].forEach(k => {
            if (gltSettings[k] != null) initialParams['Glass Lens'][k] = gltSettings[k];
          });
        }

        // Space Ball
        const sp2Settings = effects.stone_press_v2;
        if (sp2Settings) {
          if (sp2Settings.baseImage) newImages['Space Ball'].baseImage = sp2Settings.baseImage;
          ['pressDepth', 'pressRadius', 'stiffness', 'damping', 'depthDarkening', 'directionalShading', 'parallaxStrength'].forEach(k => {
            if (sp2Settings[k] != null) initialParams['Space Ball'][k] = sp2Settings[k];
          });
        }

        // Brick Outline
        const boSettings = effects.brick_outline;
        const savedOutlineColor = boSettings?.outlineColor || '#ffffff';
        const defaultOutline = hexToRgb(savedOutlineColor) || [255, 255, 255];
        initialParams['Brick Outline'].outlineColorR = defaultOutline[0] / 255;
        initialParams['Brick Outline'].outlineColorG = defaultOutline[1] / 255;
        initialParams['Brick Outline'].outlineColorB = defaultOutline[2] / 255;
        if (boSettings) {
          if (boSettings.baseImage) newImages['Brick Outline'].baseImage = boSettings.baseImage;
          ['brickWidth', 'brickHeight', 'lineThickness', 'effectRadius', 'edgeSoftness', 'glowIntensity'].forEach(k => {
            if (boSettings[k] != null) initialParams['Brick Outline'][k] = boSettings[k];
          });
          if (boSettings.outlineColor && isCurrent()) setBOOutlineColor(boSettings.outlineColor);
          if (boSettings.outlineColor) {
            const outline = hexToRgb(boSettings.outlineColor);
            if (outline) {
              initialParams['Brick Outline'].outlineColorR = outline[0] / 255;
              initialParams['Brick Outline'].outlineColorG = outline[1] / 255;
              initialParams['Brick Outline'].outlineColorB = outline[2] / 255;
            }
          }
        }

        // Depth Parallax
        const dpSettings = effects.depth_parallax;
        if (dpSettings) {
          if (dpSettings.testWallpaper) newImages['Depth Parallax'].testWallpaper = dpSettings.testWallpaper;
          if (dpSettings.depthMap) newImages['Depth Parallax'].depthMap = dpSettings.depthMap;
          if (dpSettings.parallaxStrength != null) initialParams['Depth Parallax'].parallaxStrength = dpSettings.parallaxStrength;
        }

        if (!isCurrent()) return;
        setEffectImages(newImages);
        setEffectParams(initialParams);

        // Restore selected effect
        const lastSelected = startup.selectedEffect;
        if (!isCurrent()) return;
        if (lastSelected && ENGINE_ID_TO_DISPLAY[lastSelected]) {
          setSelectedEffect(ENGINE_ID_TO_DISPLAY[lastSelected]);
        }

        // The UI is ready now, even on a cold renderer launch. Restore the
        // desktop afterwards, and let a user action supersede this restore.
        setSettingsLoaded(true);
        if (!canRestoreDesktop()) return;
        if (!(await desktopRestoreAllowed)) {
          // Reopened from the tray: the renderer is still running the saved
          // session with these settings, so only bring the UI up to date (the
          // status poll fills in the active effect).
          void getAdapters().then(adapters => {
            if (isCurrent()) setGpuAdapters(adapters);
          }).catch(() => {});
          if (startup.session?.effect === 'model3d') {
            const scene = await getModelScene().catch(() => null);
            if (isCurrent() && scene?.model) setModelName(scene.model.split(/[\\/]/).pop() || null);
          } else if (startup.session?.effect === 'live') {
            const scene = await getLiveScene().catch(() => null);
            if (isCurrent() && scene?.video) setLiveName(scene.sourceName || scene.video.split(/[\\/]/).pop() || null);
          }
          return;
        }
        try {
          await retryStartupCommand('Startup settings', () => applySettingsToBackend(settings, false));
          if (!canRestoreDesktop()) return;
          if (quality.fpsCap !== null) await setFpsCap(quality.fpsCap);
          if (!canRestoreDesktop()) return;
          if (quality.resolutionMode === 'auto') {
            await setQualityAuto();
          } else {
            const rIdx = quality.resolutionMode ? resolutionModes.indexOf(quality.resolutionMode) : -1;
            const scale = rIdx >= 0 ? resScales[rIdx] : quality.resolutionScale;
            if (scale !== null) await setResolutionScale(scale);
          }
        } catch (err) {
          console.warn('Failed to restore renderer configuration:', err);
        }
        if (!canRestoreDesktop()) return;
        void getAdapters().then(adapters => {
          if (isCurrent()) setGpuAdapters(adapters);
        }).catch(() => {});

        // Restore the actual desktop session, not only the UI badge. This is
        // especially important for Windows autostart, where the app starts
        // hidden and must re-attach the native renderer or Web wallpaper.
        const session = startup.session;
        if (!canRestoreDesktop()) return;
        if (session) {
          try {
            if (session.effect === 'model3d') {
              const scene = await getModelScene();
              if (!scene || !scene.model) throw new Error('Saved 3D model scene is missing.');
              if (!canRestoreDesktop()) return;
              await startModelWallpaper(scene);
              if (!canRestoreDesktop()) return;
              setModelName(scene.model.split(/[\\/]/).pop() || null);
              setModelActive(true);
            } else if (session.effect === 'live') {
              const scene = await getLiveScene();
              if (!scene || !scene.video) throw new Error('Saved live wallpaper video is missing.');
              if (!canRestoreDesktop()) return;
              await startLiveWallpaper(scene);
              if (!canRestoreDesktop()) return;
              setLiveName(scene.sourceName || scene.video.split(/[\\/]/).pop() || null);
              setLiveActive(true);
            } else if (session.effect === 'web-wallpaper') {
              // The WebView2 wallpaper was replaced by the native 3D renderer.
              // Do not relaunch it; the user can set the model again.
              await saveActiveSession(null);
            } else if (session.isGalleryCollage || session.effect === 'none') {
              await removeEffect();
              if (!canRestoreDesktop()) return;
              if (session.layerA && await fileExists(session.layerA)) {
                await applyWallpaper(session.layerA, '');
                const fn = getPathFileName(session.layerA);
                if (isCurrent()) setCollageName(fn.toLowerCase() === 'active-collage.png' ? 'Last applied canvas' : fn.replace(/\.[^/.]+$/, ''));
              }
              setActiveEffect(null);
            } else {
              const displayEffect = session.effect ? ENGINE_ID_TO_DISPLAY[session.effect] : undefined;
              if (!displayEffect) throw new Error(`Unknown saved effect: ${session.effect}`);

              let layerA = session.layerA || '';
              let layerB = session.layerB || '';
              const savedImages = newImages[displayEffect] || {};

              if (displayEffect === 'Cursor Reveal') {
                layerA = layerA || savedImages.layerA || '';
                layerB = layerB || savedImages.layerB || '';
              } else if (displayEffect === 'Depth Parallax') {
                layerA = layerA || savedImages.testWallpaper || '';
                if (layerA) {
                  layerB = await ensureDepthMap(layerA, layerB || savedImages.depthMap);
                  newImages['Depth Parallax'] = { ...savedImages, testWallpaper: layerA, depthMap: layerB };
                  await saveEffectSettings('depth_parallax', { testWallpaper: layerA, depthMap: layerB });
                }
              } else {
                layerA = layerA || savedImages.baseImage || '';
              }

              if (!layerA || !(await fileExists(layerA))) {
                throw new Error(`Saved wallpaper is missing for ${displayEffect}.`);
              }
              if (layerB && !(await fileExists(layerB))) {
                throw new Error(`Saved secondary wallpaper is missing for ${displayEffect}.`);
              }

              if (!canRestoreDesktop()) return;
              await applyEffectEngine(session.effect);
              if (!canRestoreDesktop()) return;
              await applyWallpaper(layerA, layerB);
              const params = initialParams[displayEffect] || {};
              for (const [key, value] of Object.entries(params)) {
                if (!canRestoreDesktop()) return;
                await setSetting(key, value);
              }
              if (canRestoreDesktop()) {
                setActiveEffect(displayEffect);
                await saveActiveSession({ effect: session.effect, layerA, layerB });
              }
            }
          } catch (restoreError) {
            console.warn('Saved desktop session could not be restored:', restoreError);
          }
        }

        if (!isCurrent()) return;
        setSettingsLoaded(true);
      } catch (err) {
        if (!isCurrent()) return;
        console.error('Failed to load effect settings:', err);
        // Still populate defaults
        const initialParams: Record<string, Record<string, number>> = {};
        Object.entries(EFFECTS_DATA).forEach(([effName, paramsList]) => {
          initialParams[effName] = {};
          paramsList.forEach(p => { initialParams[effName][p.key] = p.val; });
        });
        setEffectParams(initialParams);
        setSettingsLoaded(true);
      }
    };
    // Lets the app release a hidden window (Windows autostart) once the desktop
    // is restored, and holds a tray release until then.
    void loadAllEffectSettings().finally(() => {
      if (isCurrent()) finishStartupRestore();
    });

    return () => {
      cancelled = true;
      clearTimeout(splashTimer);
    };
  }, []);

  // ═══════════════════════════════════════════════════════════════
  // 2. LIVE FPS + STATUS POLLING (every 1s)
  // ═══════════════════════════════════════════════════════════════
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const fetchStatus = async () => {
      const desktopOperation = desktopOperationRef.current;
      try {
        if (document.hidden) return;
        const status = await getStatus();
        if (!cancelled && desktopOperationRef.current === desktopOperation && status) {
          if (status.fps !== undefined) setLiveFps(status.fps);
          const isModel3D = typeof status.activePlugin === 'string' && /model3d/i.test(status.activePlugin);
          const isLive = typeof status.activePlugin === 'string' && /livewallpaper/i.test(status.activePlugin);
          setModelActive(isModel3D);
          setLiveActive(isLive);
          if (isModel3D || isLive) {
            const ps = typeof status.pluginStatus === 'string' ? status.pluginStatus : '';
            setModelStatus(ps.startsWith('ready') ? (isLive ? 'Video playing on desktop' : 'Running on desktop')
              : ps.startsWith('loading') ? (isLive ? 'Loading video…' : 'Loading model…')
              : ps.startsWith('error') ? 'Error: ' + ps.replace(/^error:\s*/, '')
              : 'Starting…');
          } else {
            setModelStatus('Standby');
          }
          if (status.activePlugin) {
            let uiName = status.activePlugin
              .replace('.dll', '')
              .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
              .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
              .toLowerCase();
            const knownEffects = ['cursor_reveal', 'gravity_lens', 'gravity_lens_transparent', 'stone_press_v2', 'depth_parallax', 'brick_outline'];
            if (!knownEffects.includes(uiName)) uiName = 'none';
            const newActive = uiName === 'none' ? null : ENGINE_ID_TO_DISPLAY[uiName] || null;
            setActiveEffect(newActive);
          }
        }
      } catch (_) { /* status polling failure is non-fatal */ } finally {
        if (!cancelled) timer = window.setTimeout(fetchStatus, 1000);
      }
    };
    fetchStatus();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  // Load gallery project on mount
  useEffect(() => {
    const loadStoredProject = async () => {
      try {
        const store = await load('gallery-project.json');
        const proj = await store.get<Project>('project');
        if (proj && proj.shapes) {
          const normalizedProj = normalizeProject(proj);
          setProject(normalizedProj);
          projectRef.current = normalizedProj;
          commitHistory(normalizedProj);
          if (normalizedProj.shapes.length > 0) {
            setSelectedShapeId(normalizedProj.shapes[0].id);
          }
        } else {
          commitHistory(DEFAULT_PROJECT);
        }
        const prev = await store.get<Project>('canvas_previous_project');
        if (prev && prev.shapes && prev.shapes.length > 0) {
          setHasPreviousCanvas(true);
        }
      } catch (err) {
        console.error("Failed to load gallery-project.json:", err);
        commitHistory(DEFAULT_PROJECT);
      }
    };
    loadStoredProject();

    const handleResize = () => setCanvasResizeCount(c => c + 1);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Keyboard Shortcuts for Undo/Redo inside Canvas Studio
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (navRef.current !== 3 || (e.target as HTMLElement | null)?.closest?.('input, select, textarea')) return;
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndo();
      } else if ((e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'z') || (e.ctrlKey && e.key.toLowerCase() === 'y')) {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // ═══════════════════════════════════════════════════════════════
  // 3. CANVAS DRAW (when canvas modal is open)
  // ═══════════════════════════════════════════════════════════════
  useEffect(() => {
    if (!canvasRef.current) return;
    const canvas = canvasRef.current;
    const container = canvasContainerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rect = container.getBoundingClientRect();
    const targetAspect = resolveProjectAspectRatio(project.aspectRatio);

    const padX = 0;
    const padY = 0;
    let availW = Math.max(100, rect.width - padX);
    let availH = Math.max(100, rect.height - padY);

    let cw = availW;
    let ch = availH;
    if (cw / ch > targetAspect) {
      cw = ch * targetAspect;
    } else {
      ch = cw / targetAspect;
    }

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    canvas.style.width = `${Math.round(cw)}px`;
    canvas.style.height = `${Math.round(ch)}px`;

    ctx.scale(dpr, dpr);

    const toPx = (nx: number, ny: number): [number, number] => [nx * cw, ny * ch];

    // 1. Draw Background
    const defaultBgColor = '#242825';
    const accentColor = highlightColor;
    const lightColor = secondaryColor;
    if (project.background.type === 'color') {
      ctx.fillStyle = project.background.value || defaultBgColor;
      ctx.fillRect(0, 0, cw, ch);
    } else if (project.background.type === 'image' && project.background.value) {
      const img = imageCache.current[project.background.value] || getImage(project.background.value);
      if (img && img.complete && img.naturalWidth > 0) {
        if (project.background.fit === 'cover' || project.background.fit === 'contain') {
          const imgAspect = img.naturalWidth / img.naturalHeight;
          let drawW = cw, drawH = ch;
          if (project.background.fit === 'cover') {
            if (cw / ch > imgAspect) drawH = cw / imgAspect;
            else drawW = ch * imgAspect;
          } else {
            if (cw / ch > imgAspect) drawW = ch * imgAspect;
            else drawH = cw / imgAspect;
          }
          const dx = (cw - drawW) / 2;
          const dy = (ch - drawH) / 2;
          ctx.drawImage(img, dx, dy, drawW, drawH);
        } else if (project.background.fit === 'stretch') {
          ctx.drawImage(img, 0, 0, cw, ch);
        } else if (project.background.fit === 'tile') {
          const pat = ctx.createPattern(img, 'repeat');
          if (pat) {
            ctx.fillStyle = pat;
            ctx.fillRect(0, 0, cw, ch);
          }
        }
      } else {
        ctx.fillStyle = defaultBgColor;
        ctx.fillRect(0, 0, cw, ch);
      }
    } else {
      ctx.fillStyle = defaultBgColor;
      ctx.fillRect(0, 0, cw, ch);
    }

    // 2. Draw Shapes
    const effectiveSelectedShapeId = (selectedShapeId && project.shapes.some(s => s.id === selectedShapeId))
      ? selectedShapeId
      : (project.shapes[0]?.id || null);

    project.shapes.forEach((shape) => {
      if (shape.vertices.length < 3) return;

      ctx.save();
      ctx.beginPath();
      const start = toPx(shape.vertices[0][0], shape.vertices[0][1]);
      ctx.moveTo(start[0], start[1]);
      for (let i = 1; i < shape.vertices.length; i++) {
        const pt = toPx(shape.vertices[i][0], shape.vertices[i][1]);
        ctx.lineTo(pt[0], pt[1]);
      }
      ctx.closePath();
      ctx.clip();

      if (shape.imagePath) {
        const img = imageCache.current[shape.imagePath] || getImage(shape.imagePath);
        if (img && img.complete && img.naturalWidth > 0) {
          const center = getPolygonCenter(shape.vertices);
          const cPx = toPx(center[0], center[1]);

          ctx.translate(cPx[0] + shape.transform.panX * cw, cPx[1] + shape.transform.panY * ch);
          ctx.rotate(shape.transform.rotate);
          ctx.scale(shape.transform.zoom, shape.transform.zoom);

          const bounds = getPolygonBounds(shape.vertices);
          const shapeW = (bounds.maxX - bounds.minX) * cw;
          const shapeH = (bounds.maxY - bounds.minY) * ch;
          const scaleX = shapeW / img.naturalWidth;
          const scaleY = shapeH / img.naturalHeight;
          const defaultScale = Math.max(scaleX, scaleY) || 1;

           const scaledW = img.naturalWidth * defaultScale;
           const scaledH = img.naturalHeight * defaultScale;

           ctx.drawImage(img, -scaledW / 2, -scaledH / 2, scaledW, scaledH);
            const shapeColor = resolveShapeColor(shape, accentColor);
            const overlayOpacity = Math.max(0, Math.min(1, shape.overlayOpacity ?? 0));
            if (overlayOpacity > 0 && shapeColor) {
              ctx.globalAlpha = overlayOpacity;
              ctx.fillStyle = shapeColor;
              ctx.fillRect(-cw, -ch, cw * 2, ch * 2);
              ctx.globalAlpha = 1;
            }
          } else {
           ctx.fillStyle = resolveShapeColor(shape, accentColor) || (shape.id === effectiveSelectedShapeId ? accentColor : lightColor);
           ctx.fill();
         }
       } else {
         ctx.fillStyle = resolveShapeColor(shape, accentColor) || (shape.id === effectiveSelectedShapeId ? accentColor : lightColor);
         ctx.fill();
       }

      ctx.restore();

      // Stroke
      ctx.beginPath();
      ctx.moveTo(start[0], start[1]);
      for (let i = 1; i < shape.vertices.length; i++) {
        const pt = toPx(shape.vertices[i][0], shape.vertices[i][1]);
        ctx.lineTo(pt[0], pt[1]);
      }
      ctx.closePath();
      ctx.lineWidth = shape.id === effectiveSelectedShapeId ? 3.5 : 2;
       ctx.strokeStyle = shape.id === effectiveSelectedShapeId ? lightColor : resolveShapeColor(shape, accentColor);
      ctx.stroke();

      // Vertex handles on selected shape in IDLE mode
      if (shape.id === effectiveSelectedShapeId && editorState === 'IDLE') {
        shape.vertices.forEach(v => {
          const [vx, vy] = toPx(v[0], v[1]);
          ctx.beginPath();
          ctx.arc(vx, vy, 6, 0, Math.PI * 2);
           ctx.fillStyle = lightColor;
           ctx.fill();
           ctx.strokeStyle = 'rgba(0, 0, 0, 0.82)';
          ctx.lineWidth = 2;
          ctx.stroke();
        });
      }

    });

    // 3. Draw Snapping Indicators
    if (previewCursor && (previewCursor.snapX || previewCursor.snapY) && (editorState === 'DRAWING' || dragRef.current?.active)) {
      ctx.save();
       ctx.strokeStyle = accentColor;
      ctx.lineWidth = 2;
      ctx.beginPath();
      const px = previewCursor.x * cw;
      const py = previewCursor.y * ch;
      if (previewCursor.snapX) {
        ctx.moveTo(px, 0);
        ctx.lineTo(px, ch);
      }
      if (previewCursor.snapY) {
        ctx.moveTo(0, py);
        ctx.lineTo(cw, py);
      }
      ctx.stroke();

       ctx.fillStyle = accentColor;
      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 4. Draw Active Drawing Shape
    if (editorState === 'DRAWING' && drawingShape.length > 0) {
      ctx.save();
      ctx.beginPath();
      const start = toPx(drawingShape[0][0], drawingShape[0][1]);
      ctx.moveTo(start[0], start[1]);
      for (let i = 1; i < drawingShape.length; i++) {
        const pt = toPx(drawingShape[i][0], drawingShape[i][1]);
        ctx.lineTo(pt[0], pt[1]);
      }
      if (previewCursor) {
        const pt = toPx(previewCursor.x, previewCursor.y);
        ctx.lineTo(pt[0], pt[1]);
      }

      ctx.lineWidth = 2.5;
       ctx.strokeStyle = accentColor;
      ctx.setLineDash([6, 6]);
      ctx.stroke();
      ctx.setLineDash([]);

      for (let i = 0; i < drawingShape.length; i++) {
        const pt = toPx(drawingShape[i][0], drawingShape[i][1]);
         ctx.fillStyle = i === 0 ? lightColor : accentColor;
        ctx.fillRect(pt[0] - 5, pt[1] - 5, 10, 10);
         ctx.strokeStyle = 'rgba(0, 0, 0, 0.82)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(pt[0] - 5, pt[1] - 5, 10, 10);
      }
      ctx.restore();
    }

    // 5. Crisp canvas perimeter border so user clearly sees where canvas ends
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(0.75, 0.75, cw - 1.5, ch - 1.5);
    ctx.restore();

    // 6. Watermark hint if canvas has no shapes
    if (project.shapes.length === 0 && project.background.type === 'color') {
      ctx.save();
      ctx.fillStyle = 'rgba(255, 255, 255, 0.4)';
      ctx.font = '600 13px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Use + Draw shape or + Image shape to begin', cw / 2, ch / 2);
      ctx.restore();
    }
   }, [project, drawingShape, editorState, selectedShapeId, previewCursor, canvasTick, canvasResizeCount, highlightColor, secondaryColor]);

  // ═══════════════════════════════════════════════════════════════
  // 4. QUALITY HANDLERS
  // ═══════════════════════════════════════════════════════════════
  const handleCycleRes = async () => {
    const nextIdx = (resIdx + 1) % resolutions.length;
    setResIdx(nextIdx);
    if (resolutions[nextIdx] === 'Auto') {
      await setQualityAuto();
    } else {
      const scale = resScales[nextIdx];
      await setResolutionScale(scale);
      await saveQualitySetting('resolutionScale', scale);
    }
    await saveResolutionMode(resolutionModes[nextIdx]);
  };

  const handleCycleFps = async () => {
    const nextIdx = (fpsIdx + 1) % fpsOptions.length;
    setFpsIdx(nextIdx);
    const fps = fpsValues[nextIdx];
    await setFpsCap(fps);
    await saveQualitySetting('fpsCap', fps);
  };

  // ═══════════════════════════════════════════════════════════════
  // 5. IMAGE IMPORT (per-effect)
  // ═══════════════════════════════════════════════════════════════
  const handleImportImage = async (effect: string, imageKey: string) => {
    // Show picker: either browse or pick from saved wallpapers
    setPickerTarget({ effect, imageKey });
    try {
      const list = await listWallpapers();
      setPickerWallpapers(list);
    } catch { setPickerWallpapers([]); }
    setShowWallpaperPicker(true);
  };

  const executeDirectImport = async (effect: string, imageKey: string) => {
    try {
      const selected = await open({
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
        multiple: false,
      });
      if (typeof selected === 'string') {
        const imported = await importWallpaper(selected);
        await applyImageToEffect(effect, imageKey, imported);
      }
    } catch (err) {
      console.error('Failed to import image:', err);
    }
  };

  const applyImageToEffect = async (effect: string, imageKey: string, path: string) => {
    const engineId = EFFECT_TO_ENGINE_ID[effect];

    if (effect === 'Depth Parallax' && imageKey === 'testWallpaper') {
      setEffectImages(prev => ({
        ...prev,
        [effect]: { ...prev[effect], testWallpaper: path, depthMap: null },
      }));
      try {
        const depthMap = await ensureDepthMap(path);
        if (engineId) {
          await saveEffectSettings(engineId, { testWallpaper: path, depthMap });
        }
      } catch (err) {
        console.error('Depth generation failed:', err);
      }
      return;
    }

    setEffectImages(prev => ({
      ...prev,
      [effect]: { ...prev[effect], [imageKey]: path },
    }));

    if (engineId) {
      await saveEffectSettings(engineId, { [imageKey]: path });
    }
  };

  // ═══════════════════════════════════════════════════════════════
  // 6. SLIDER HANDLERS (with debounced IPC)
  // ═══════════════════════════════════════════════════════════════
  const handleSliderChange = (paramKey: string, value: number) => {
    setEffectParams(prev => ({
      ...prev,
      [selectedEffect]: {
        ...(prev[selectedEffect] || {}),
        [paramKey]: value,
      }
    }));

    // Only push live values to the renderer when this is the effect currently
    // running. A selected-but-inactive effect must not mutate another plugin's
    // global setting before the user activates it.
    if (activeEffect === selectedEffect) {
      if (debounceTimer.current) window.clearTimeout(debounceTimer.current);
      debounceTimer.current = window.setTimeout(() => {
        void setSetting(paramKey, value).catch((err) => {
          console.warn(`Failed to update ${selectedEffect} parameter ${paramKey}:`, err);
        });
      }, 50);
    }

    const engineId = EFFECT_TO_ENGINE_ID[selectedEffect];
    if (engineId) {
      // Persist only the changed key here. The store serializes these writes,
      // so rapid slider events cannot overwrite one another with stale state.
      void saveEffectSettings(engineId, { [paramKey]: value }).catch((err) => {
        console.warn(`Failed to persist ${selectedEffect} parameter ${paramKey}:`, err);
      });
    }
  };

  const handleOutlineColorChange = (hex: string) => {
    setBOOutlineColor(hex);
    if (debounceTimer.current) window.clearTimeout(debounceTimer.current);
    if (activeEffect === 'Brick Outline') {
      debounceTimer.current = window.setTimeout(() => {
        void Promise.all([
          setSetting('outlineColorR', parseInt(hex.slice(1, 3), 16) / 255.0),
          setSetting('outlineColorG', parseInt(hex.slice(3, 5), 16) / 255.0),
          setSetting('outlineColorB', parseInt(hex.slice(5, 7), 16) / 255.0),
        ]).catch((err) => console.warn('Failed to update Brick Outline color:', err));
      }, 50);
    }
    void saveEffectSettings('brick_outline', { outlineColor: hex }).catch((err) => {
      console.warn('Failed to persist Brick Outline color:', err);
    });
  };

  const handleFadeWhenRestingChange = (checked: boolean) => {
    setCRFadeWhenResting(checked);
    if (activeEffect === 'Cursor Reveal') {
      void setSetting('fadeWhenResting', checked ? 1 : 0).catch((err) => {
        console.warn('Failed to update Cursor Reveal resting behavior:', err);
      });
    }
    void saveEffectSettings('cursor_reveal', { fadeWhenResting: checked ? 1 : 0 }).catch((err) => {
      console.warn('Failed to persist Cursor Reveal resting behavior:', err);
    });
  };

  const handleSelectEffect = (effect: string) => {
    if (debounceTimer.current) {
      window.clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    setSelectedEffect(effect);
  };

  // ═══════════════════════════════════════════════════════════════
  // 7. ACTIVATE EFFECT (per-effect logic)
  // ═══════════════════════════════════════════════════════════════
  const handleActivateEffect = async () => {
    if (isActivatingEffect || !settingsLoaded) return;
    if (debounceTimer.current) {
      window.clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    const engineId = EFFECT_TO_ENGINE_ID[selectedEffect];
    if (!engineId) return;

    const images = effectImages[selectedEffect] || {};

    desktopOperationRef.current++;
    setIsActivatingEffect(true);
    try {
      // ── Per-effect layerA / layerB logic ──
      if (selectedEffect === 'Cursor Reveal') {
        if (!images.layerA || !images.layerB) {
          alert('Please import both Layer A and Layer B images.');
          return;
        }
        if (!(await fileExists(images.layerA)) || !(await fileExists(images.layerB))) {
          alert('One or both wallpaper files are missing. Please import them again.');
          return;
        }
      } else if (selectedEffect === 'Depth Parallax') {
        if (!images.testWallpaper) {
          alert('Please import a wallpaper image first.');
          return;
        }
        if (!(await fileExists(images.testWallpaper))) {
          alert('Wallpaper file is missing or was deleted. Please import it again.');
          return;
        }
        const depthImage = await ensureDepthMap(images.testWallpaper, images.depthMap);
        images.depthMap = depthImage;
      } else {
        // Single-image effects
        const baseImage = images.baseImage;
        if (!baseImage) {
          alert('Please import a wallpaper image first.');
          return;
        }
        if (!(await fileExists(baseImage))) {
          alert('Wallpaper file is missing or was deleted. Please import it again.');
          return;
        }
      }

      // Select the plugin before applying textures so the renderer always
      // receives the new wallpaper through the correct effect.
      await applyEffectEngine(engineId);

      if (selectedEffect === 'Cursor Reveal') {
        await applyWallpaper(images.layerA!, images.layerB!);
      } else if (selectedEffect === 'Depth Parallax') {
        await applyWallpaper(images.testWallpaper!, images.depthMap!);
      } else {
        await applyWallpaper(images.baseImage!, '');
      }

      // ── Push all slider parameters to backend ──
      const params = effectParams[selectedEffect] || {};
      for (const [k, v] of Object.entries(params)) {
        await setSetting(k, v);
      }

      // ── Special: Brick Outline color ──
      if (selectedEffect === 'Brick Outline') {
        const hex = boOutlineColor;
        const r = parseInt(hex.slice(1, 3), 16) / 255.0;
        const g = parseInt(hex.slice(3, 5), 16) / 255.0;
        const b = parseInt(hex.slice(5, 7), 16) / 255.0;
        await setSetting('outlineColorR', r);
        await setSetting('outlineColorG', g);
        await setSetting('outlineColorB', b);
      }

      // ── Special: Cursor Reveal fade when resting ──
      if (selectedEffect === 'Cursor Reveal') {
        await setSetting('fadeWhenResting', crFadeWhenResting ? 1 : 0);
      }

      setActiveEffect(selectedEffect);
      await saveSelectedEffect(engineId);

      // Build session for persistence
      const layerA = selectedEffect === 'Cursor Reveal' ? images.layerA || '' :
                     selectedEffect === 'Depth Parallax' ? images.testWallpaper || '' :
                     images.baseImage || '';
      const layerB = selectedEffect === 'Cursor Reveal' ? images.layerB || '' :
                     selectedEffect === 'Depth Parallax' ? images.depthMap || '' :
                     '';
      await saveActiveSession({ effect: engineId, layerA, layerB });

      // Save complete effect settings
      await saveEffectSettings(engineId, { ...params, ...images });

      // Save wallpaper pairing
      await saveWallpaperPairing(layerA, engineId, params);

    } catch (err) {
      console.error('Failed to activate effect:', err);
      alert('Failed to activate effect: ' + err);
    } finally {
      setIsActivatingEffect(false);
    }
  };

  const handleStopEffect = async () => {
    desktopOperationRef.current++;
    try {
      await removeEffect();
      setActiveEffect(null);
      await saveActiveSession(null);
    } catch (err) {
      console.error('Failed to stop effect:', err);
    }
  };

  // ═══════════════════════════════════════════════════════════════
  // 8. 3D MODEL WALLPAPER HANDLERS
  // ═══════════════════════════════════════════════════════════════
  useEffect(() => {
    getModelScene()
      .then(scene => { if (scene?.model) setModelName(scene.model.split(/[\\/]/).pop() || null); })
      .catch(() => {});
  }, []);

  const handleModelActivated = async (scenePath: string, scene: { model: string }) => {
    desktopOperationRef.current++;
    setModelName(scene.model.split(/[\\/]/).pop() || null);
    setModelActive(true);
    setLiveActive(false);
    setModelStatus('Running on desktop');
    setActiveEffect(null);
    try {
      await saveActiveSession({ effect: 'model3d', layerA: scenePath, layerB: '' });
    } catch (err) {
      console.error('Failed to save 3D session:', err);
    }
  };

  const handleModelStopped = async () => {
    desktopOperationRef.current++;
    setModelActive(false);
    setModelStatus('Standby');
    try {
      await saveActiveSession(null);
    } catch (err) {
      console.error('Failed to clear 3D session:', err);
    }
  };

  const handleStop3D = async () => {
    try {
      if (liveActive) {
        await stopLiveWallpaper();
        await handleLiveStopped();
      } else {
        await stopModelWallpaper();
        await handleModelStopped();
      }
    } catch (err) {
      console.error('Failed to stop the wallpaper:', err);
    }
  };

  // ─── Live (video) wallpaper ───
  useEffect(() => {
    getLiveScene()
      .then(scene => { if (scene?.video) setLiveName(scene.sourceName || scene.video.split(/[\\/]/).pop() || null); })
      .catch(() => {});
  }, []);

  const handleLiveActivated = async (scenePath: string, scene: LiveScene) => {
    desktopOperationRef.current++;
    setLiveName(scene.sourceName || scene.video.split(/[\\/]/).pop() || null);
    setLiveActive(true);
    setModelActive(false);
    setModelStatus('Video playing on desktop');
    setActiveEffect(null);
    try {
      await saveActiveSession({ effect: 'live', layerA: scenePath, layerB: '' });
    } catch (err) {
      console.error('Failed to save live wallpaper session:', err);
    }
  };

  const handleLiveStopped = async () => {
    desktopOperationRef.current++;
    setLiveActive(false);
    setModelStatus('Standby');
    try {
      await saveActiveSession(null);
    } catch (err) {
      console.error('Failed to clear live wallpaper session:', err);
    }
  };

  // ═══════════════════════════════════════════════════════════════
  // 9. THEME HANDLERS
  // ═══════════════════════════════════════════════════════════════
  const handleHighlightChange = (color: string) => {
    setHighlightColor(color);
    document.documentElement.style.setProperty('--highlight', color);
    localStorage.setItem('graffiti_theme_highlight', color);
  };
  const handleSecondaryChange = (color: string) => {
    setSecondaryColor(color);
    document.documentElement.style.setProperty('--secondary', color);
    localStorage.setItem('graffiti_theme_secondary', color);
  };
  const handleResetTheme = () => { handleHighlightChange('#dfff4f'); handleSecondaryChange('#f4f6f4'); };

  // ═══════════════════════════════════════════════════════════════
  // 10. SETTINGS HANDLERS
  // ═══════════════════════════════════════════════════════════════
  const handleToggleAutostart = async () => {
    try {
      setAutostartError(null);
      if (autostartEnabled) await disableAuto();
      else await enableAuto();
      setAutostartEnabled(await isAutoEnabled());
    } catch (err) {
      console.error('Failed to toggle autostart:', err);
      setAutostartError('Could not update Windows startup registration.');
    }
  };

  const handleUpdateSetting = async (key: keyof AppSettings, val: any) => {
    const updated = { ...appSettings, [key]: val };
    setAppSettings(updated);
    await saveSettings(updated);
  };

  const handleResetDefaults = async () => {
    if (confirm('Reset all settings to defaults? This will restart the renderer engine.')) {
      await resetToDefaults();
      setAppSettings(defaultSettings);
    }
  };

  // ═══════════════════════════════════════════════════════════════
  // 11. CANVAS STUDIO & BAKED WALLPAPERS HANDLERS
  // ═══════════════════════════════════════════════════════════════
  const saveProject = async (projToSave: Project) => {
    try {
      const store = await load('gallery-project.json');
      await store.set('project', projToSave);
      await store.save();
    } catch (err) {
      console.error("Failed to save gallery project:", err);
    }
  };

  const getNormalizedMousePos = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const canvas = canvasRef.current;
    if (!canvas) return [0, 0];
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return [x, y];
  };

  const SNAP_THRESHOLD_PX = 15;
  const getSnappedNormalizedMousePos = (e: React.PointerEvent<HTMLCanvasElement>): [number, number, boolean, boolean] => {
    const canvas = canvasRef.current;
    if (!canvas) return [0, 0, false, false];
    const rect = canvas.getBoundingClientRect();
    let x = e.clientX - rect.left;
    let y = e.clientY - rect.top;

    let snapX = false;
    let snapY = false;

    if (x < SNAP_THRESHOLD_PX) { x = 0; snapX = true; }
    else if (x > rect.width - SNAP_THRESHOLD_PX) { x = rect.width; snapX = true; }

    if (y < SNAP_THRESHOLD_PX) { y = 0; snapY = true; }
    else if (y > rect.height - SNAP_THRESHOLD_PX) { y = rect.height; snapY = true; }

    return [
      Math.max(0, Math.min(1, x / rect.width)),
      Math.max(0, Math.min(1, y / rect.height)),
      snapX,
      snapY
    ];
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const [snappedNx, snappedNy] = getSnappedNormalizedMousePos(e);
    const [rawNx, rawNy] = getNormalizedMousePos(e);

    if (editorState === 'DRAWING') {
      // Connect to start point if clicking close to vertex 0
      if (drawingShape.length >= 3) {
        const startX = drawingShape[0][0];
        const startY = drawingShape[0][1];
        const dist = Math.hypot(snappedNx - startX, snappedNy - startY);
        if (dist < 0.04) {
          finishDrawingShape();
          return;
        }
      }
      setDrawingShape(prev => [...prev, [snappedNx, snappedNy]]);
      return;
    }

    // IDLE MODE:
    const activeShapeId = (selectedShapeId && project.shapes.some(s => s.id === selectedShapeId))
      ? selectedShapeId
      : (project.shapes[0]?.id || null);

    // 1. Check if clicking on a vertex handle of the selected shape
    if (activeShapeId && canvasRef.current) {
      const selShape = project.shapes.find(s => s.id === activeShapeId);
      if (selShape) {
        const rect = canvasRef.current.getBoundingClientRect();
        const hitIdx = selShape.vertices.findIndex(v => {
          const vxPx = v[0] * rect.width;
          const vyPx = v[1] * rect.height;
          const mxPx = (e.clientX - rect.left);
          const myPx = (e.clientY - rect.top);
          return Math.hypot(vxPx - mxPx, vyPx - myPx) <= 12;
        });

        if (hitIdx !== -1) {
          dragRef.current = {
            active: true,
            mode: 'vertex',
            shapeId: activeShapeId,
            vertexIdx: hitIdx
          };
          return;
        }
      }
    }

    // 2. Shape selection hit test (top to bottom)
    let clickedShapeId: string | null = null;
    for (let i = project.shapes.length - 1; i >= 0; i--) {
      if (isPointInPolygon([rawNx, rawNy], project.shapes[i].vertices)) {
        clickedShapeId = project.shapes[i].id;
        break;
      }
    }

    if (clickedShapeId) {
      setSelectedShapeId(clickedShapeId);
    }

    // 3. Image layers use direct mouse gestures by default. Hold Alt/Ctrl to
    // move the polygon mask instead of the image inside it.
    if (clickedShapeId) {
      const clickedShape = project.shapes.find(s => s.id === clickedShapeId);
      if (clickedShape) {
        if (clickedShape.imagePath && !e.altKey && !e.ctrlKey) {
          dragRef.current = {
            active: true,
            mode: 'pan',
            shapeId: clickedShapeId,
            startX: rawNx,
            startY: rawNy,
            initialPanX: clickedShape.transform.panX,
            initialPanY: clickedShape.transform.panY
          };
        } else {
          dragRef.current = {
            active: true,
            mode: 'move-shape',
            shapeId: clickedShapeId,
            startX: rawNx,
            startY: rawNy,
            initialVertices: clickedShape.vertices.map(v => [v[0], v[1]])
          };
        }
      }
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const [snappedNx, snappedNy, snapX, snapY] = getSnappedNormalizedMousePos(e);
    const [rawNx, rawNy] = getNormalizedMousePos(e);

    setPreviewCursor({ x: snappedNx, y: snappedNy, snapX, snapY });

    if (!dragRef.current?.active) return;

    if (dragRef.current.mode === 'vertex' && dragRef.current.shapeId) {
      setProject(prev => ({
        ...prev,
        shapes: prev.shapes.map(s => {
          if (s.id === dragRef.current!.shapeId) {
            const newVertices = [...s.vertices];
            newVertices[dragRef.current!.vertexIdx!] = [snappedNx, snappedNy];
            return { ...s, vertices: newVertices };
          }
          return s;
        })
      }));
      projectRef.current = {
        ...projectRef.current,
        shapes: projectRef.current.shapes.map(s => {
          if (s.id !== dragRef.current!.shapeId) return s;
          const newVertices = [...s.vertices];
          newVertices[dragRef.current!.vertexIdx!] = [snappedNx, snappedNy];
          return { ...s, vertices: newVertices };
        }),
      };
      return;
    }

    if (dragRef.current.mode === 'pan' && dragRef.current.shapeId) {
      const dx = rawNx - dragRef.current.startX!;
      const dy = rawNy - dragRef.current.startY!;
      setProject(prev => ({
        ...prev,
        shapes: prev.shapes.map(s => {
          if (s.id === dragRef.current!.shapeId) {
            return {
              ...s,
              transform: {
                ...s.transform,
                panX: dragRef.current!.initialPanX! + dx,
                panY: dragRef.current!.initialPanY! + dy
              }
            };
          }
          return s;
        })
      }));
      projectRef.current = {
        ...projectRef.current,
        shapes: projectRef.current.shapes.map(s => s.id === dragRef.current!.shapeId
          ? { ...s, transform: { ...s.transform, panX: dragRef.current!.initialPanX! + dx, panY: dragRef.current!.initialPanY! + dy } }
          : s),
      };
      return;
    }

    if (dragRef.current.mode === 'move-shape' && dragRef.current.shapeId && dragRef.current.initialVertices) {
      const dx = rawNx - dragRef.current.startX!;
      const dy = rawNy - dragRef.current.startY!;
      setProject(prev => ({
        ...prev,
        shapes: prev.shapes.map(s => {
          if (s.id === dragRef.current!.shapeId) {
            const moved = dragRef.current!.initialVertices!.map(([vx, vy]) => [
              Math.max(0, Math.min(1, vx + dx)),
              Math.max(0, Math.min(1, vy + dy))
            ] as [number, number]);
            return { ...s, vertices: moved };
          }
          return s;
        })
      }));
      projectRef.current = {
        ...projectRef.current,
        shapes: projectRef.current.shapes.map(s => {
          if (s.id !== dragRef.current!.shapeId) return s;
          const moved = dragRef.current!.initialVertices!.map(([vx, vy]) => [
            Math.max(0, Math.min(1, vx + dx)),
            Math.max(0, Math.min(1, vy + dy))
          ] as [number, number]);
          return { ...s, vertices: moved };
        }),
      };
      return;
    }
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current?.active) {
      dragRef.current.active = false;
      commitHistory(projectRef.current);
      saveProject(projectRef.current);
    }
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleCanvasPointerLeave = () => {
    if (dragRef.current?.active) {
      dragRef.current.active = false;
      commitHistory(projectRef.current);
      saveProject(projectRef.current);
    }
    setPreviewCursor(null);
  };

  const handleCanvasWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || project.shapes.length === 0) return;

    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const rawNx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const rawNy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));

    let targetShapeId = selectedShapeId;
    for (let i = project.shapes.length - 1; i >= 0; i--) {
      if (isPointInPolygon([rawNx, rawNy], project.shapes[i].vertices)) {
        targetShapeId = project.shapes[i].id;
        break;
      }
    }
    if (!targetShapeId && project.shapes.length > 0) {
      targetShapeId = project.shapes[0].id;
    }
    if (!targetShapeId) return;

    const targetShape = project.shapes.find(s => s.id === targetShapeId);
    if (!targetShape || !targetShape.imagePath) return;

    setSelectedShapeId(targetShapeId);

    if (e.shiftKey) {
      // Shift + Wheel = Rotate image
      const step = (e.deltaY > 0 ? -1 : 1) * (5 * Math.PI / 180);
      let newRotate = targetShape.transform.rotate + step;
      while (newRotate > Math.PI) newRotate -= Math.PI * 2;
      while (newRotate < -Math.PI) newRotate += Math.PI * 2;
      updateShapeTransform(targetShapeId, { rotate: newRotate });
    } else {
      // Normal Wheel = Zoom image
      const zoomDelta = e.deltaY * -0.0015;
      const newZoom = Math.max(0.1, Math.min(8.0, Number((targetShape.transform.zoom + zoomDelta).toFixed(2))));
      updateShapeTransform(targetShapeId, { zoom: newZoom });
    }
  };

  const startDrawing = () => {
    setEditorState('DRAWING');
    setSelectedShapeId(null);
    setDrawingShape([]);
  };

  const cancelDrawing = () => {
    setEditorState('IDLE');
    setDrawingShape([]);
  };

  const finishDrawingShape = () => {
    if (drawingShape.length < 3) return;
    const newShape: Shape = {
      id: `shape-${Date.now()}`,
      name: `Shape ${projectRef.current.shapes.length + 1}`,
      vertices: drawingShape,
      imagePath: null,
      transform: { panX: 0, panY: 0, zoom: 1, rotate: 0 },
      color: highlightColor,
      overlayOpacity: 0.18,
    };
    const nextProj: Project = {
      ...projectRef.current,
      shapes: [...projectRef.current.shapes, newShape]
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    commitHistory(nextProj);
    saveProject(nextProj);
    setSelectedShapeId(newShape.id);
    setDrawingShape([]);
    setEditorState('IDLE');
  };

  const importShapeImage = async (): Promise<string | null> => {
    try {
      const selected = await open({
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
        multiple: false,
      });
      if (typeof selected === 'string') {
        return await importWallpaper(selected);
      }
    } catch (err) {
      console.error('Failed to import shape image:', err);
    }
    return null;
  };

  const handleAssignShapeImage = async (shapeId: string) => {
    const imported = await importShapeImage();
    if (!imported) return;
    const nextProj: Project = {
      ...projectRef.current,
      shapes: projectRef.current.shapes.map(s =>
        s.id === shapeId ? { ...s, imagePath: imported, overlayOpacity: s.overlayOpacity ?? 0.18 } : s
      )
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    commitHistory(nextProj);
    saveProject(nextProj);
  };

  const handleAddImageShape = async () => {
    const imported = await importShapeImage();
    if (!imported) return;
    const count = projectRef.current.shapes.length;
    const inset = Math.min(0.08 + count * 0.025, 0.24);
    const newShape: Shape = {
      id: `shape-${Date.now()}`,
      name: `Image ${count + 1}`,
      vertices: [[inset, inset], [1 - inset, inset], [1 - inset, 1 - inset], [inset, 1 - inset]],
      imagePath: imported,
      transform: { panX: 0, panY: 0, zoom: 1, rotate: 0 },
      color: highlightColor,
      overlayOpacity: 0,
    };
    const nextProj: Project = { ...projectRef.current, shapes: [...projectRef.current.shapes, newShape] };
    setProject(nextProj);
    projectRef.current = nextProj;
    commitHistory(nextProj);
    await saveProject(nextProj);
    setSelectedShapeId(newShape.id);
  };

  const handleClearShapeImage = (shapeId: string) => {
    const nextProj: Project = {
      ...projectRef.current,
      shapes: projectRef.current.shapes.map(s =>
        s.id === shapeId ? { ...s, imagePath: null } : s
      )
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    commitHistory(nextProj);
    saveProject(nextProj);
  };

  const handleDeleteShape = (shapeId: string) => {
    const nextProj: Project = {
      ...projectRef.current,
      shapes: projectRef.current.shapes.filter(s => s.id !== shapeId)
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    commitHistory(nextProj);
    saveProject(nextProj);
    if (selectedShapeId === shapeId) {
      setSelectedShapeId(nextProj.shapes[0]?.id || null);
    }
  };

  const handleUpdateShapeColor = (shapeId: string, color: string) => {
    const nextProj: Project = {
      ...projectRef.current,
      shapes: projectRef.current.shapes.map(s =>
        s.id === shapeId ? { ...s, color } : s
      )
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    saveProject(nextProj);
  };

  const handleUpdateShapeOverlay = (shapeId: string, overlayOpacity: number) => {
    const nextProj: Project = {
      ...projectRef.current,
      shapes: projectRef.current.shapes.map(s =>
        s.id === shapeId ? { ...s, overlayOpacity } : s
      )
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    saveProject(nextProj);
  };

  const updateShapeTransform = (shapeId: string, partial: Partial<Transform>) => {
    setProject(prev => {
      const nextProj: Project = {
        ...prev,
        shapes: prev.shapes.map(s =>
           s.id === shapeId ? { ...s, transform: { ...s.transform, ...partial } } : s
         )
       };
       projectRef.current = nextProj;
       saveProject(nextProj);
      return nextProj;
    });
  };

  const handleImportCanvasBackground = async () => {
    try {
      const selected = await open({
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
        multiple: false,
      });
      if (typeof selected === 'string') {
        const imported = await importWallpaper(selected);
        const nextProj: Project = {
          ...projectRef.current,
          background: { ...projectRef.current.background, type: 'image', value: imported }
        };
        setProject(nextProj);
        projectRef.current = nextProj;
        commitHistory(nextProj);
        saveProject(nextProj);
      }
    } catch (err) {
      console.error('Failed to import canvas background image:', err);
    }
  };

  const handleSetBgType = (type: 'color' | 'image') => {
    const nextProj: Project = {
      ...projectRef.current,
      background: { ...projectRef.current.background, type }
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    commitHistory(nextProj);
    saveProject(nextProj);
  };

  const handleSetBgColor = (color: string) => {
    const nextProj: Project = {
      ...projectRef.current,
      background: { ...projectRef.current.background, type: 'color', value: color }
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    saveProject(nextProj);
  };

  const handleSetBgFit = (fit: 'cover' | 'contain' | 'stretch' | 'tile') => {
    const nextProj: Project = {
      ...projectRef.current,
      background: { ...projectRef.current.background, fit }
    };
    setProject(nextProj);
    projectRef.current = nextProj;
    commitHistory(nextProj);
    saveProject(nextProj);
  };

  const handleClearAllCanvas = async () => {
    if (confirm("Clear the canvas background and all image/shape layers?")) {
      const current = projectRef.current;
      const clearedProject: Project = {
        ...DEFAULT_PROJECT,
        aspectRatio: current.aspectRatio || DEFAULT_PROJECT.aspectRatio,
        background: { ...DEFAULT_PROJECT.background },
        shapes: [],
      };
      setProject(clearedProject);
      projectRef.current = clearedProject;
      commitHistory(clearedProject);
      saveProject(clearedProject);
      setSelectedShapeId(null);
      setDrawingShape([]);
      setEditorState('IDLE');
      setPreviewCursor(null);
      dragRef.current = null;
      setHasPreviousCanvas(false);
      setCanvasTick(t => t + 1);
      try {
        const store = await load('gallery-project.json');
        await store.delete('canvas_previous_project');
        await store.save();
      } catch (err) {
        console.error('Failed to clear previous canvas backup:', err);
      }
    }
  };

  const bakeCanvas = async (): Promise<Uint8Array> => {
    let maxSourceWidth = 0;

    if (project.background.type === 'image' && project.background.value) {
      const bgImg = imageCache.current[project.background.value] || getImage(project.background.value);
      if (bgImg && bgImg.complete) maxSourceWidth = Math.max(maxSourceWidth, bgImg.naturalWidth);
    }

    project.shapes.forEach(shape => {
      if (shape.imagePath) {
        const img = imageCache.current[shape.imagePath] || getImage(shape.imagePath);
        if (img && img.complete) maxSourceWidth = Math.max(maxSourceWidth, img.naturalWidth);
      }
    });

    if (maxSourceWidth === 0) maxSourceWidth = 1920;

    const targetAspect = resolveProjectAspectRatio(project.aspectRatio);
    const targetWidth = Math.min(3840, Math.max(1920, maxSourceWidth), window.screen.width * (window.devicePixelRatio || 1) || 1920);
    const targetHeight = Math.round(targetWidth / targetAspect);

    const offCanvas = document.createElement('canvas');
    offCanvas.width = targetWidth;
    offCanvas.height = targetHeight;
    const ctx = offCanvas.getContext('2d');
    if (!ctx) throw new Error('Failed to get offscreen 2D canvas context');

    const cw = targetWidth;
    const ch = targetHeight;
    const toPx = (nx: number, ny: number): [number, number] => [nx * cw, ny * ch];

    // 1. Draw Background
    const defaultBgColor = '#242825';
    const accentColor = highlightColor;
    if (project.background.type === 'color') {
      ctx.fillStyle = project.background.value || defaultBgColor;
      ctx.fillRect(0, 0, cw, ch);
    } else if (project.background.type === 'image' && project.background.value) {
      const img = imageCache.current[project.background.value] || getImage(project.background.value);
      if (img && img.complete && img.naturalWidth > 0) {
        if (project.background.fit === 'cover' || project.background.fit === 'contain') {
          const imgAspect = img.naturalWidth / img.naturalHeight;
          let drawW = cw, drawH = ch;
          if (project.background.fit === 'cover') {
            if (cw / ch > imgAspect) drawH = cw / imgAspect;
            else drawW = ch * imgAspect;
          } else {
            if (cw / ch > imgAspect) drawW = ch * imgAspect;
            else drawH = cw / imgAspect;
          }
          const dx = (cw - drawW) / 2;
          const dy = (ch - drawH) / 2;
          ctx.drawImage(img, dx, dy, drawW, drawH);
        } else if (project.background.fit === 'stretch') {
          ctx.drawImage(img, 0, 0, cw, ch);
        } else if (project.background.fit === 'tile') {
          const pat = ctx.createPattern(img, 'repeat');
          if (pat) {
            ctx.fillStyle = pat;
            ctx.fillRect(0, 0, cw, ch);
          }
        }
      } else {
        ctx.fillStyle = defaultBgColor;
        ctx.fillRect(0, 0, cw, ch);
      }
    } else {
      ctx.fillStyle = defaultBgColor;
      ctx.fillRect(0, 0, cw, ch);
    }

    // 2. Draw Shapes
    project.shapes.forEach((shape) => {
      if (shape.vertices.length < 3) return;

      ctx.save();
      ctx.beginPath();
      const start = toPx(shape.vertices[0][0], shape.vertices[0][1]);
      ctx.moveTo(start[0], start[1]);
      for (let i = 1; i < shape.vertices.length; i++) {
        const pt = toPx(shape.vertices[i][0], shape.vertices[i][1]);
        ctx.lineTo(pt[0], pt[1]);
      }
      ctx.closePath();
      ctx.clip();

      if (shape.imagePath) {
        const img = imageCache.current[shape.imagePath] || getImage(shape.imagePath);
        if (img && img.complete && img.naturalWidth > 0) {
          const center = getPolygonCenter(shape.vertices);
          const cPx = toPx(center[0], center[1]);

          ctx.translate(cPx[0] + shape.transform.panX * cw, cPx[1] + shape.transform.panY * ch);
          ctx.rotate(shape.transform.rotate);
          ctx.scale(shape.transform.zoom, shape.transform.zoom);

          const bounds = getPolygonBounds(shape.vertices);
          const shapeW = (bounds.maxX - bounds.minX) * cw;
          const shapeH = (bounds.maxY - bounds.minY) * ch;
          const scaleX = shapeW / img.naturalWidth;
          const scaleY = shapeH / img.naturalHeight;
          const defaultScale = Math.max(scaleX, scaleY) || 1;

          const scaledW = img.naturalWidth * defaultScale;
          const scaledH = img.naturalHeight * defaultScale;

           ctx.drawImage(img, -scaledW / 2, -scaledH / 2, scaledW, scaledH);
            const shapeColor = resolveShapeColor(shape, accentColor);
            const overlayOpacity = Math.max(0, Math.min(1, shape.overlayOpacity ?? 0));
            if (overlayOpacity > 0 && shapeColor) {
              ctx.globalAlpha = overlayOpacity;
              ctx.fillStyle = shapeColor;
              ctx.fillRect(-cw, -ch, cw * 2, ch * 2);
              ctx.globalAlpha = 1;
            }
          } else {
           ctx.fillStyle = resolveShapeColor(shape, accentColor);
           ctx.fill();
         }
       } else {
         ctx.fillStyle = resolveShapeColor(shape, accentColor);
         ctx.fill();
       }

      ctx.restore();

      // Stroke
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(start[0], start[1]);
      for (let i = 1; i < shape.vertices.length; i++) {
        const pt = toPx(shape.vertices[i][0], shape.vertices[i][1]);
        ctx.lineTo(pt[0], pt[1]);
      }
      ctx.closePath();
      ctx.lineWidth = 3;
       ctx.strokeStyle = resolveShapeColor(shape, accentColor);
      ctx.stroke();
      ctx.restore();
    });

    const blob = await new Promise<Blob | null>(res => offCanvas.toBlob(res, 'image/png'));
    if (!blob) throw new Error('Failed to encode canvas to PNG');
    const buffer = await blob.arrayBuffer();
    return new Uint8Array(buffer);
  };

  const handleActivateCanvas = async () => {
    desktopOperationRef.current++;
    try {
      setIsBaking(true);
      const bytes = await bakeCanvas();
      const savedPath = await saveBakedWallpaper('active-collage.png', bytes);
      const savedProject = normalizeProject(projectRef.current);
      projectRef.current = savedProject;
      const store = await load('gallery-project.json');
      await store.set('project', savedProject);
      if (savedPath) {
        await saveBakedProject(savedPath, savedProject);
        await store.set(`baked_proj_${savedPath}`, savedProject);
        await store.set(`baked_proj_${getPathFileName(savedPath)}`, savedProject);
      }
      await store.set('baked_proj_active-collage.png', savedProject);
      await store.save();
      await saveActiveSession({ layerA: savedPath, layerB: '', effect: 'none', isGalleryCollage: true });
      await removeEffect();
      await applyWallpaper(savedPath, '');
      setActiveEffect(null);
      setIsBaking(false);
      setCollageName('Current canvas');
      const updated = await listWallpapers();
      setRealBakedWallpapers(updated);
    } catch (err: any) {
      setIsBaking(false);
      console.error('Failed to activate canvas collage:', err);
      alert(`Failed to activate canvas: ${err?.message || err}`);
    }
  };

  const handleSaveCanvasToBaked = async () => {
    try {
      setIsBaking(true);
      const bytes = await bakeCanvas();
      const filename = `gallery-${Date.now()}.png`;
      const savedPath = await saveBakedWallpaper(filename, bytes);
      const savedProject = normalizeProject(projectRef.current);
      projectRef.current = savedProject;
      const store = await load('gallery-project.json');
      await store.set('project', savedProject);
      await store.set(`baked_proj_${filename}`, savedProject);
      if (savedPath) {
        await saveBakedProject(savedPath, savedProject);
        await store.set(`baked_proj_${savedPath}`, savedProject);
        await store.set(`baked_proj_${getPathFileName(savedPath)}`, savedProject);
      }
      await store.save();
      const updated = await listWallpapers();
      setRealBakedWallpapers(updated);
      setIsBaking(false);
      closeDrawer(true);
      setGalleryTab('library');
    } catch (err: any) {
      setIsBaking(false);
      console.error('Failed to save baked wallpaper:', err);
      alert(`Failed to save wallpaper: ${err?.message || err}`);
    }
  };

  const handleActivateBakedWallpaper = async (path: string) => {
    desktopOperationRef.current++;
    try {
      await saveActiveSession({ layerA: path, layerB: '', effect: 'none', isGalleryCollage: true });
      await removeEffect();
      await applyWallpaper(path, '');
      setActiveEffect(null);
      setCollageName(bakedTitle(path, 0).title);
    } catch (err: any) {
      console.error('Failed to activate wallpaper:', err);
      alert(`Failed to activate: ${err?.message || err}`);
    }
  };

  const handleDeleteBakedWallpaper = async (path: string) => {
    if (!confirm('Are you sure you want to delete this baked wallpaper from your library?')) return;
    try {
      const filename = getPathFileName(path);
      const store = await load('gallery-project.json');
      await store.delete(`baked_proj_${path}`);
      if (filename) await store.delete(`baked_proj_${filename}`);
      await store.save();
      await deleteBakedWallpaper(path);
      const updated = await listWallpapers();
      setRealBakedWallpapers(updated);
    } catch (err: any) {
      console.error('Failed to delete wallpaper:', err);
      alert(`Failed to delete: ${err?.message || err}`);
    }
  };

  // ═══════════════════════════════════════════════════════════════
  // 11. WORKSPACE: rail navigation, wheel, keyboard, overlays, tour
  // ═══════════════════════════════════════════════════════════════
  const CARD_COUNT = 4;
  const [nav, setNav] = useState(0);
  const navRef = useRef(0);
  navRef.current = nav;
  const trackRef = useRef<HTMLDivElement | null>(null);
  const notchRef = useRef<HTMLElement | null>(null);
  const notchPillRef = useRef<HTMLSpanElement | null>(null);
  const instantNavRef = useRef(true);
  const [winSize, setWinSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [sheetOpen, setSheetOpen] = useState(false);
  const sheetOpenRef = useRef(false);
  sheetOpenRef.current = sheetOpen;
  const themeRef = useRef<ThemeHandle | null>(null);
  const [tourOpen, setTourOpen] = useState(false);
  const tourOpenRef = useRef(false);
  tourOpenRef.current = tourOpen;
  const pickerOpenRef = useRef(false);
  pickerOpenRef.current = showWallpaperPicker;
  const [galleryTab, setGalleryTab] = useState<'canvas' | 'library'>('canvas');
  const [fxTouched, setFxTouched] = useState(false);
  const [appVersion, setAppVersion] = useState('2.5.0');

  useEffect(() => { getVersion().then(setAppVersion).catch(() => {}); }, []);

  // Any desktop change other than a collage clears the collage label.
  useEffect(() => {
    if (activeEffect || modelActive || liveActive) setCollageName(null);
  }, [activeEffect, modelActive, liveActive]);

  const go = useCallback((i: number) => {
    closeDrawer(true);
    setNav(Math.max(0, Math.min(CARD_COUNT - 1, i)));
  }, []);

  const bump = (dir: number) => {
    const track = trackRef.current;
    if (!track || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const m = /translate3d\((-?[\d.]+)px/.exec(track.style.transform);
    const x = m ? parseFloat(m[1]) : 0;
    track.animate([
      { transform: `translate3d(${x}px,0,0)` },
      { transform: `translate3d(${x - dir * 26}px,0,0)` },
      { transform: `translate3d(${x}px,0,0)` },
    ], { duration: 380, easing: 'cubic-bezier(.25,1,.5,1)' });
  };
  const step = (dir: number) => {
    const n = navRef.current + dir;
    if (n < 0 || n >= CARD_COUNT) bump(dir); else go(n);
  };
  const stepRef = useRef(step);
  stepRef.current = step;

  const desktopOwner = activeEffect ? 0 : liveActive ? 1 : modelActive ? 2 : collageName ? 3 : -1;

  // Place the track and the notch pill (after layout, so card widths are known).
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const cards = Array.from(track.children) as HTMLElement[];
    if (!cards.length) return;
    const side = parseFloat(getComputedStyle(track).paddingLeft) || 0;
    const last = cards[cards.length - 1];
    const x = Math.max(0, Math.min(cards[nav].offsetLeft - side, last.offsetLeft + last.offsetWidth + side - window.innerWidth));
    const instant = instantNavRef.current;
    track.style.transition = instant ? 'none' : '';
    track.style.transform = `translate3d(${-x}px,0,0)`;
    const tab = notchRef.current?.querySelector<HTMLElement>(`[data-go="${nav}"]`), pill = notchPillRef.current;
    if (tab && pill) {
      pill.style.transition = instant ? 'none' : '';
      pill.style.left = `${tab.offsetLeft}px`;
      pill.style.width = `${tab.offsetWidth}px`;
    }
    instantNavRef.current = false;
  }, [nav, winSize, desktopOwner]);

  // Resizing re-places the track at once and closes floating panels.
  useEffect(() => {
    let last = { w: window.innerWidth, h: window.innerHeight };
    const onResize = () => {
      if (window.innerWidth === last.w && window.innerHeight === last.h) return;
      last = { w: window.innerWidth, h: window.innerHeight };
      // ("still" is only set by the development screenshot hook, whose capture resizes the window.)
      if (!document.documentElement.classList.contains('still')) {
        closeDrawer(true);
        themeRef.current?.close(true);
      }
      instantNavRef.current = true;
      setWinSize(last);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /* Wheel: one deliberate gesture = one card.
     - A scroll area under the pointer (sliders, lists) always keeps the wheel, even at its ends.
     - Trackpads: small movements are ignored (about 60px in one gesture is needed). After a move the
       inertia tail of that swipe is ignored, but a fresh swipe re-arms at once: inertia only ever
       decays, so a clear rise in speed (or a short pause) means the fingers moved again.
     - Mouse wheels: one notch moves; a fast continuous spin moves at most once every 260ms. */
  useEffect(() => {
    const scrollerFrom = (el: Element | null): Element | null => {
      for (; el && el !== document.body; el = el.parentElement) {
        const oy = getComputedStyle(el).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1) return el;
      }
      return null;
    };
    const W = { acc: 0, last: -1e9, locked: false, lockAt: 0, prev: 0, floor: 1e9 };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) { e.preventDefault(); return; } // no page zoom
      const target = e.target instanceof Element ? e.target : null;
      const overlay = sheetOpenRef.current || themeRef.current?.isOpen() || pickerOpenRef.current;
      if (overlay || isDrawerOpen()) { if (!scrollerFrom(target)) e.preventDefault(); return; }
      if (scrollerFrom(target)) return;
      e.preventDefault();
      // The Gallery canvas uses the wheel itself (zoom / rotate an image): never change section from it.
      if (tourOpenRef.current || target?.closest('.board-box')) return;
      const t = e.timeStamp, gap = t - W.last;
      W.last = t;
      const horiz = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      let d = horiz ? e.deltaX : e.deltaY;
      if (e.deltaMode === 1) d *= 40; else if (e.deltaMode === 2) d *= 400;
      const mouse = e.deltaMode !== 0 || (!horiz && e.deltaX === 0 && Math.abs(d) >= 50 && Number.isInteger(d) && d % 10 === 0);
      const a = Math.abs(d), prev = W.prev;
      W.prev = a;
      if (W.locked) {
        W.floor = Math.min(W.floor, a);
        const fresh = !mouse && t - W.lockAt > 90 && a > W.floor * 2 + 6 && a > prev * 1.35;
        if (gap > 140 || (mouse && t - W.lockAt > 260) || fresh) { W.locked = false; W.acc = 0; } else return;
      }
      if (gap > 140) W.acc = 0;
      W.acc += d;
      if (!mouse && Math.abs(W.acc) < 60) return;
      const dir = Math.sign(W.acc);
      W.acc = 0; W.locked = true; W.lockAt = t; W.floor = a;
      stepRef.current(dir);
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, []);

  const startTour = useCallback(() => {
    closeDrawer(true);
    themeRef.current?.close(true);
    setSheetOpen(false);
    const wait = navRef.current === 0 ? 0 : 650;
    if (navRef.current !== 0) setNav(0);
    window.setTimeout(() => setTourOpen(true), wait);
  }, []);
  const endTour = useCallback(() => {
    setTourOpen(false);
    localStorage.setItem('graffiti_tour_v25', 'done');
  }, []);

  // First run: show the walkthrough once the workspace is up.
  useEffect(() => {
    if (showSplash || !settingsLoaded || localStorage.getItem('graffiti_tour_v25') === 'done') return;
    const t = window.setTimeout(startTour, 500);
    return () => window.clearTimeout(t);
  }, [showSplash, settingsLoaded, startTour]);

  // Keyboard: ← → move between sections; Esc closes the topmost layer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (tourOpenRef.current) endTour();
        else if (pickerOpenRef.current) setShowWallpaperPicker(false);
        else if (themeRef.current?.isOpen()) themeRef.current.close();
        else if (isDrawerOpen()) closeDrawer();
        else if (sheetOpenRef.current) setSheetOpen(false);
        else if (editorStateRef.current === 'DRAWING') cancelDrawingRef.current();
        return;
      }
      const t = e.target as HTMLElement | null;
      if (t?.closest('input, select, textarea, [role=slider]') || sheetOpenRef.current || themeRef.current?.isOpen()
        || pickerOpenRef.current || tourOpenRef.current || e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') { stepRef.current(1); e.preventDefault(); }
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') { stepRef.current(-1); e.preventDefault(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [endTour]);

  const openSheet = () => { closeDrawer(true); themeRef.current?.close(true); setSheetOpen(true); };

  // Reset the selected effect's sliders to their defaults.
  const handleResetSliders = () => {
    const spec = EFFECTS_DATA[selectedEffect] || [];
    const defaults = Object.fromEntries(spec.map(p => [p.key, p.val]));
    setEffectParams(prev => ({ ...prev, [selectedEffect]: { ...(prev[selectedEffect] || {}), ...defaults } }));
    if (activeEffect === selectedEffect) {
      for (const [k, v] of Object.entries(defaults)) void setSetting(k, v).catch(() => {});
    }
    const engineId = EFFECT_TO_ENGINE_ID[selectedEffect];
    if (engineId) void saveEffectSettings(engineId, defaults).catch(() => {});
  };

  const openBakedInCanvas = async (path: string) => {
    try {
      const store = await load('gallery-project.json');
      const filename = getPathFileName(path);
      const currentProject = normalizeProject(projectRef.current);
      // Save older canvas shapes state so user can always restore them!
      await store.set('canvas_previous_project', currentProject);
      setHasPreviousCanvas(true);
      // Prefer metadata stored beside the PNG; fall back to legacy store entries.
      let bakedProj: Project | null = null;
      try { bakedProj = await loadBakedProject(path) as Project | null; } catch (_) { /* older builds */ }
      if (!bakedProj) bakedProj = (await store.get<Project>(`baked_proj_${path}`)) ?? null;
      if (!bakedProj && filename) bakedProj = (await store.get<Project>(`baked_proj_${filename}`)) ?? null;
      let nextProj: Project;
      if (bakedProj) {
        const normalizedBaked = normalizeProject(bakedProj);
        // A metadata record with no layers still represents a flattened baked image.
        nextProj = normalizedBaked.shapes.length > 0
          ? normalizedBaked
          : createBakedImageProject(path, normalizedBaked.aspectRatio || currentProject.aspectRatio);
      } else {
        // Legacy builds did not write a project manifest. For files created by
        // Graffiti, the current saved project is the best recoverable source.
        const looksLikeGraffitiBake = /^gallery-\d+\.[^/.]+$/i.test(filename) || filename.toLowerCase() === 'active-collage.png';
        nextProj = looksLikeGraffitiBake && currentProject.shapes.length > 1
          ? currentProject
          : createBakedImageProject(path, currentProject.aspectRatio);
      }
      setProject(nextProj);
      projectRef.current = nextProj;
      commitHistory(nextProj);
      await saveProject(nextProj);
      await store.save();
      setSelectedShapeId(nextProj.shapes[0]?.id || null);
      closeDrawer(true);
      setGalleryTab('canvas');
    } catch (err) {
      console.error('Failed to open baked wallpaper in canvas:', err);
    }
  };

  const restorePreviousCanvas = async () => {
    try {
      const store = await load('gallery-project.json');
      const prev = await store.get<Project>('canvas_previous_project');
      if (prev) {
        const current = normalizeProject(projectRef.current);
        const restored = normalizeProject(prev);
        await store.set('canvas_previous_project', current);
        setProject(restored);
        projectRef.current = restored;
        commitHistory(restored);
        await saveProject(restored);
        await store.save();
        setSelectedShapeId(restored.shapes[0]?.id || null);
      }
    } catch (err) {
      console.error('Failed to restore previous canvas shapes:', err);
    }
  };

  const bakedTitle = (path: string, idx: number) => {
    const fn = getPathFileName(path) || `Wallpaper ${idx + 1}`;
    let title = fn.replace(/\.[^/.]+$/, '');
    let date = '';
    const m = fn.match(/(\d{13})/);
    if (m) {
      const d = new Date(Number(m[1]));
      if (!isNaN(d.getTime())) { date = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); title = `Collage ${date}`; }
    }
    if (fn.toLowerCase() === 'active-collage.png') title = 'Last applied canvas';
    return { title, date };
  };
  // Development-only URL hooks for screenshot checks (stripped from release builds).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const q = new URLSearchParams(window.location.search);
    if (q.has('notour')) localStorage.setItem('graffiti_tour_v25', 'done');
    if (q.has('still')) document.documentElement.classList.add('still');
    const t = window.setTimeout(() => {
      if (q.has('hl')) handleHighlightChange('#' + q.get('hl'));
      if (q.has('sec')) handleSecondaryChange('#' + q.get('sec'));
      if (q.has('fx')) setSelectedEffect(q.get('fx')!);
      if (q.has('at')) { instantNavRef.current = true; setNav(Number(q.get('at'))); }
      if (q.has('lib')) setGalleryTab('library');
    }, 1300);
    const reopen = () => {
      if (q.has('drawer')) document.querySelector<HTMLButtonElement>(`#${q.get('drawer')}`)?.closest('.xslot')?.querySelector<HTMLButtonElement>('.expand')?.click();
      if (q.has('theme')) document.querySelector<HTMLButtonElement>('.theme')?.click();
      if (q.has('sheet')) setSheetOpen(true);
    };
    const t2 = window.setTimeout(reopen, 1800);
    return () => { window.clearTimeout(t); window.clearTimeout(t2); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const editorStateRef = useRef(editorState);
  editorStateRef.current = editorState;
  const cancelDrawingRef = useRef(cancelDrawing);
  cancelDrawingRef.current = cancelDrawing;

  // The gallery canvas follows its box (window and layout changes).
  useEffect(() => {
    const el = canvasContainerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setCanvasResizeCount(c => c + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ═══════════════════════════════════════════════════════════════
  // HELPERS
  // ═══════════════════════════════════════════════════════════════
  const getEffectImagePath = (effect: string, key: string): string | null => {
    return effectImages[effect]?.[key] || null;
  };

  const isActivateDisabled = (): boolean => {
    if (!settingsLoaded) return true;
    const images = effectImages[selectedEffect] || {};
    if (selectedEffect === 'Cursor Reveal') return !images.layerA || !images.layerB;
    if (selectedEffect === 'Depth Parallax') return !images.testWallpaper || isGeneratingDepth;
    return !images.baseImage;
  };

  const monitorInfo = getMonitorAspect();
  const effectiveSelectedShapeId = (selectedShapeId && project.shapes.some(s => s.id === selectedShapeId))
    ? selectedShapeId
    : (project.shapes[0]?.id || null);
  const selectedShape = project.shapes.find(s => s.id === effectiveSelectedShapeId) || null;

  const fxImages = effectImages[selectedEffect] || {};
  const fxImageA = selectedEffect === 'Cursor Reveal' ? fxImages.layerA ?? null
    : selectedEffect === 'Depth Parallax' ? fxImages.testWallpaper ?? null : fxImages.baseImage ?? null;
  const fxImageB = selectedEffect === 'Cursor Reveal' ? fxImages.layerB ?? null
    : selectedEffect === 'Depth Parallax' ? fxImages.depthMap ?? null : null;
  const sentence = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

  const primaryImageOf = (effect: string) => {
    const imgs = effectImages[effect] || {};
    return effect === 'Cursor Reveal' ? imgs.layerA : effect === 'Depth Parallax' ? imgs.testWallpaper : imgs.baseImage;
  };
  const desktopStatus: DesktopStatus | null = activeEffect
    ? { name: activeEffect, owner: 0, canStop: true, engine: 'Running',
        meta: [getPathFileName(primaryImageOf(activeEffect) || ''), `${resolutions[resIdx]} · ${fpsOptions[fpsIdx]} fps cap`, liveFps > 0 ? `${Math.round(liveFps)} fps` : ''] }
    : liveActive ? { name: 'Live wallpaper', owner: 1, canStop: true, engine: modelStatus, meta: [liveName ?? 'Video'] }
    : modelActive ? { name: '3D wallpaper', owner: 2, canStop: true, engine: modelStatus, meta: [modelName ?? 'Model'] }
    : collageName ? { name: 'Collage', owner: 3, canStop: false, engine: 'Set as wallpaper', meta: [collageName, 'Static wallpaper'] }
    : null;
  const stopDesktop = () => { if (activeEffect) void handleStopEffect(); else void handleStop3D(); };

  const card = (i: number, label: string, outer: string, inner: string, children: React.ReactNode) => {
    const away = nav !== i;
    return (
      <section key={i} className={`card ${outer}${away ? ' away' : ''}`} aria-label={label} aria-hidden={away}
        onClick={away ? () => go(i) : undefined}>
        <div className={`card-in ${inner}`} inert={away}>{children}</div>
      </section>
    );
  };

  const TABS = ['Effects', 'Live wallpaper', '3D wallpaper', 'Gallery'];

  return (
    <>
      {/* ─── SPLASH ─── */}
      <div id="splash-screen" className={showSplash ? '' : 'hidden'} aria-hidden={!showSplash}>
        <img src="/logos/Graffiti_New_Logo_Transparent.png" alt="Graffiti wall" />
      </div>

      {/* ─── TOP ─── */}
      <div className="brand"><span className="mark"><img src="/logos/logo-mark.png" alt="" /></span><span className="word">Graffiti wall</span></div>
      <div className="notch-wrap">
        <nav className="notch" id="notch" ref={notchRef} aria-label="Sections">
          <span className="cam" aria-hidden="true" />
          <span className="npill" ref={notchPillRef} aria-hidden="true" />
          {TABS.map((t, i) => (
            <button key={t} type="button" className="ntab" data-go={i} aria-current={nav === i} onClick={() => go(i)}>
              {t}{desktopOwner === i && <span className="live" title="On your desktop" />}
            </button>
          ))}
        </nav>
      </div>
      <div className="arrows">
        <button type="button" className="round" aria-label="Previous section" disabled={nav === 0} onClick={() => step(-1)}><Icon name="left" /></button>
        <button type="button" className="round" aria-label="Next section" disabled={nav === CARD_COUNT - 1} onClick={() => step(1)}><Icon name="right" /></button>
      </div>

      {/* ─── RAIL ─── */}
      <main className="rail" aria-label="Graffiti wall workspace">
        <div className="track" ref={trackRef}>
          {card(0, 'Effects', 'pal-hl has-cutout', 'c-effects', <>
            <div className="cutout">
              <button type="button" className="circ" onClick={handleCycleRes} title={`Render resolution for effects: ${resolutions[resIdx]} (click to change)`}>
                <small>RES</small><b>{resolutions[resIdx]}</b>
              </button>
              <button type="button" className="circ" onClick={handleCycleFps} title={`Frame-rate cap for effects: ${fpsOptions[fpsIdx]} (click to change)`}>
                <small>FPS</small><b>{fpsOptions[fpsIdx]}</b>
              </button>
            </div>
            <div className="col fx-left">
              <div className="tagline">
                <span className={`dot${activeEffect ? ' on' : ''}`} />
                <span>{activeEffect ? `Active: ${activeEffect}${liveFps > 0 ? ` · ${Math.round(liveFps)} fps` : ''}` : 'Native GPU ready'}</span>
              </div>
              <div><h1 className="card-title">Effects Studio</h1><p className="card-sub">Real-time interactive desktop shaders</p></div>
              <div className="fx-list" id="fx-list">
                {Object.keys(EFFECTS_DATA).map((name, i) => (
                  <button key={name} type="button" className="pill" aria-pressed={selectedEffect === name} onClick={() => handleSelectEffect(name)}>
                    <span className="n">0{i + 1}</span>{name}{activeEffect === name && <span className="live-d" title="On your desktop" />}
                  </button>
                ))}
              </div>
              <div className="fx-imgs">
                {(EFFECT_IMAGE_KEYS[selectedEffect] || []).map(imgKey => {
                  const path = getEffectImagePath(selectedEffect, imgKey);
                  const label = EFFECT_IMAGE_LABELS[selectedEffect]?.[imgKey] || imgKey;
                  return (
                    <button key={imgKey} type="button" className="pill" onClick={() => handleImportImage(selectedEffect, imgKey)}>
                      <span className="grow"><span className="k">{label}</span><span className="v">{path ? getPathFileName(path) : 'Choose image…'}</span></span>
                      <span className="act">{path ? 'Change' : 'Browse'}</span>
                    </button>
                  );
                })}
              </div>
              {selectedEffect === 'Depth Parallax' && isGeneratingDepth && (
                <div className="depth-note busy"><i /><span>{isDownloadingDepthModel ? 'Downloading the depth model (one time, about 95 MB)…' : 'Generating the depth map…'}</span></div>
              )}
              {selectedEffect === 'Depth Parallax' && !isGeneratingDepth && depthError && <p className="err">{depthError}</p>}
              {selectedEffect === 'Depth Parallax' && !isGeneratingDepth && !depthError && fxImages.depthMap && (
                <div className="depth-note"><i /><span>Depth map ready</span></div>
              )}
              <div className="row" style={{ marginTop: 'auto' }}>
                <button type="button" id="btn-activate" className="btn-solid" onClick={handleActivateEffect} disabled={isActivateDisabled() || isActivatingEffect}>
                  {isActivatingEffect ? 'Applying…'
                    : isGeneratingDepth && selectedEffect === 'Depth Parallax' ? 'Generating…'
                    : activeEffect === selectedEffect ? 'Re-apply' : 'Activate'}
                </button>
                <button type="button" className="btn-line" onClick={handleStopEffect} disabled={isActivatingEffect || !activeEffect}>Stop effect</button>
              </div>
            </div>
            <div className="stage">
              <div id="fx-screen" className={`screen${fxTouched ? ' touched' : ''}`}>
                <EffectPreview effect={selectedEffect} imageA={fxImageA} imageB={fxImageB}
                  params={effectParams[selectedEffect] || {}} outlineColor={boOutlineColor} onTouched={() => setFxTouched(true)} />
                {fxImageA ? <div className="hint">Move your cursor here to try it</div>
                  : <div className="empty">Choose a picture to preview {selectedEffect}</div>}
              </div>
              <div className="stage-foot"><span>Live preview</span><span>{selectedEffect}</span></div>
            </div>
            <div className="col fx-right" style={{ gap: 6 }}>
              <div className="row between"><span className="lbl">Sliders</span><button type="button" className="link" onClick={handleResetSliders}>Reset</button></div>
              <Expandable id="fx-sliders" pal="pal-hl">
                {(EFFECTS_DATA[selectedEffect] || []).map(p => (
                  <Slider key={`${selectedEffect}-${p.key}`} label={sentence(p.name)} min={p.min} max={p.max} step={p.step}
                    value={effectParams[selectedEffect]?.[p.key] ?? p.val}
                    format={v => fmtNum(v, p.step, p.unit)}
                    onChange={v => handleSliderChange(p.key, v)} onReset={() => handleSliderChange(p.key, p.val)} />
                ))}
                {selectedEffect === 'Cursor Reveal' && (
                  <ToggleRow label="Disappear when the cursor rests" checked={crFadeWhenResting} onChange={handleFadeWhenRestingChange} />
                )}
                {selectedEffect === 'Brick Outline' && (
                  <div className="check-row"><span>Outline colour</span>
                    <input type="color" className="field" value={boOutlineColor} aria-label="Outline colour" onChange={e => handleOutlineColorChange(e.target.value)} /></div>
                )}
              </Expandable>
            </div>
          </>)}

          {card(1, 'Live wallpaper', 'pal-dark', 'c-live',
            <Suspense fallback={null}>
              <LiveCard active={liveActive} visible={nav === 1} status={modelStatus} onActivated={handleLiveActivated} onStopped={handleLiveStopped} />
            </Suspense>)}

          {card(2, '3D wallpaper', 'pal-sec has-cutout', 'c-model',
            <Suspense fallback={<div className="col m-left"><h2 className="card-title">3D wallpaper</h2><p className="card-sub">Loading…</p></div>}>
              <ModelCard active={modelActive} visible={nav === 2} status={modelStatus} onActivated={handleModelActivated} onStopped={handleModelStopped} />
            </Suspense>)}

          {card(3, 'Gallery', 'pal-sec', 'c-gallery', <>
            <div className="canvas-area">
              <div className="row between" style={{ alignItems: 'flex-start', flexWrap: 'wrap', rowGap: 10 }}>
                <div><h2 className="card-title">Gallery</h2><p className="card-sub">Draw shapes, fill them with colour or images, save collages</p></div>
                <div className="row">
                  <button type="button" className="pill sm" onClick={handleSaveCanvasToBaked} disabled={isBaking || editorState === 'DRAWING'}>{isBaking ? 'Saving…' : 'Save to library'}</button>
                  <button type="button" className="btn-solid sm" onClick={handleActivateCanvas} disabled={isBaking || editorState === 'DRAWING'}>{isBaking ? 'Baking…' : 'Set as wallpaper'}</button>
                </div>
              </div>
              <div className="board-box" ref={canvasContainerRef}>
                <div className="board-fit">
                <canvas ref={canvasRef} id="collage-canvas"
                  style={{ cursor: editorState === 'DRAWING' ? 'crosshair' : (dragRef.current?.active ? 'grabbing' : (selectedShape?.imagePath ? 'grab' : 'default')) }}
                  onPointerDown={handleCanvasPointerDown} onPointerMove={handleCanvasPointerMove} onPointerUp={handleCanvasPointerUp}
                  onPointerLeave={handleCanvasPointerLeave} onWheel={handleCanvasWheel} />
                </div>
              </div>
              <div className="toolbar">
                {editorState === 'DRAWING' ? (
                  <>
                    <span className="draw-msg">Click to place points ({drawingShape.length}). Click the first point or Complete to close the shape.</span>
                    <button type="button" className="btn-solid sm" onClick={finishDrawingShape} disabled={drawingShape.length < 3}>Complete shape</button>
                    <button type="button" className="pill sm" onClick={cancelDrawing}>Cancel</button>
                  </>
                ) : (
                  <>
                    <button type="button" className="pill sm" onClick={startDrawing}>+ Draw shape</button>
                    <button type="button" className="pill sm" onClick={handleAddImageShape}>+ Image shape</button>
                    <button type="button" className="pill sm" onClick={handleUndo} disabled={historyIndex.current <= 0} title="Undo (Ctrl+Z)">Undo</button>
                    <button type="button" className="pill sm" onClick={handleRedo} disabled={historyIndex.current >= history.current.length - 1} title="Redo (Ctrl+Y)">Redo</button>
                    {hasPreviousCanvas && <button type="button" className="pill sm" onClick={restorePreviousCanvas} title="Bring back the shapes that were on the canvas before you opened a saved wallpaper">Restore shapes</button>}
                    <button type="button" className="pill sm" onClick={handleClearAllCanvas} disabled={project.shapes.length === 0}>Clear all</button>
                  </>
                )}
              </div>
            </div>
            <div className="col g-ctrl" style={{ gap: 10 }}>
              <Seg label="Gallery panel" value={galleryTab} onChange={v => { closeDrawer(true); setGalleryTab(v); }}
                options={[{ v: 'canvas', label: 'Canvas' }, { v: 'library', label: `Library · ${realBakedWallpapers.length}` }]} />
              <div className="col grow" style={{ gap: 6 }} hidden={galleryTab !== 'canvas'}>
                <Expandable id="g-panel" pal="pal-sec" sticky noun="panel">
                  <div className="row between">
                    <span className="lbl">Canvas ratio</span>
                    <select className="field" aria-label="Canvas ratio" value={project.aspectRatio || 'auto'}
                      onChange={e => { const next: Project = { ...projectRef.current, aspectRatio: e.target.value }; setProject(next); projectRef.current = next; commitHistory(next); saveProject(next); }}>
                      <option value="auto">Auto ({monitorInfo.label})</option>
                      <option value="16:9">16:9</option>
                      <option value="16:10">16:10</option>
                      <option value="21:9">21:9</option>
                      <option value="3:2">3:2</option>
                      <option value="4:3">4:3</option>
                    </select>
                  </div>
                  <div className="lbl group-h">Background</div>
                  <Seg label="Canvas background" style={{ marginTop: 6 }} value={project.background.type as 'color' | 'image'}
                    onChange={v => handleSetBgType(v)} options={[{ v: 'color', label: 'Solid' }, { v: 'image', label: 'Image' }]} />
                  {project.background.type === 'color' ? (
                    <div className="row" style={{ marginTop: 8 }}>
                      <input type="color" className="field" value={project.background.value} aria-label="Canvas background colour" onChange={e => handleSetBgColor(e.target.value)} />
                      <span className="note">Behind every shape</span>
                    </div>
                  ) : (
                    <div style={{ marginTop: 8 }}>
                      <button type="button" className="pill" style={{ width: '100%' }} onClick={handleImportCanvasBackground}>
                        <span className="grow"><span className="k">Image</span><span className="v">{project.background.value ? getPathFileName(project.background.value) : 'Choose image…'}</span></span>
                        <span className="act">Browse</span>
                      </button>
                      <div className="row between" style={{ marginTop: 8 }}>
                        <span className="note">Fit mode</span>
                        <select className="field" aria-label="Background fit" value={project.background.fit} onChange={e => handleSetBgFit(e.target.value as any)}>
                          <option value="cover">Cover</option><option value="contain">Contain</option><option value="stretch">Stretch</option><option value="tile">Tile</option>
                        </select>
                      </div>
                    </div>
                  )}
                  <div className="lbl group-h">Shapes ({project.shapes.length})</div>
                  {project.shapes.length === 0 ? (
                    <p className="note" style={{ marginTop: 6 }}>No shapes yet. Use + Draw shape to draw a mask, or + Image shape to add a picture.</p>
                  ) : (
                    <div className="shape-list" style={{ marginTop: 6 }}>
                      {project.shapes.map(s => (
                        <button key={s.id} type="button" aria-pressed={s.id === effectiveSelectedShapeId} onClick={() => setSelectedShapeId(s.id)}>
                          <i style={{ background: resolveShapeColor(s, highlightColor) }} /><b className="nm" title={s.name}>{s.name}</b><span>{s.imagePath ? 'Image' : 'Solid'}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {selectedShape && (
                    <>
                      <div className="row between group-h">
                        <span className="lbl nm" title={selectedShape.name}>{selectedShape.name}</span>
                        <button type="button" className="link" onClick={() => handleDeleteShape(selectedShape.id)}>Delete shape</button>
                      </div>
                      <div className="sub-panel" style={{ marginTop: 6 }}>
                        <div className="row between">
                          <span style={{ fontSize: 13, fontWeight: 600 }}>Fill colour</span>
                          <input type="color" className="field" value={resolveShapeColor(selectedShape, highlightColor)} aria-label="Fill colour"
                            onChange={e => handleUpdateShapeColor(selectedShape.id, e.target.value)} />
                        </div>
                        {selectedShape.imagePath && (
                          <Slider label="Colour overlay" min={0} max={1} step={0.01} value={selectedShape.overlayOpacity ?? 0}
                            format={v => `${Math.round(v * 100)}%`} onChange={v => handleUpdateShapeOverlay(selectedShape.id, v)}
                            onReset={() => handleUpdateShapeOverlay(selectedShape.id, 0)} />
                        )}
                        <button type="button" className="pill" onClick={() => handleAssignShapeImage(selectedShape.id)}>
                          <span className="grow"><span className="k">Image</span><span className="v">{selectedShape.imagePath ? getPathFileName(selectedShape.imagePath) : 'Add image…'}</span></span>
                          <span className="act">Browse</span>
                        </button>
                        {selectedShape.imagePath && (
                          <>
                            <button type="button" className="link" style={{ justifySelf: 'start' }} onClick={() => handleClearShapeImage(selectedShape.id)}>Remove image</button>
                            <Slider label="Rotation" min={-180} max={180} step={1}
                              value={Math.round(selectedShape.transform.rotate * (180 / Math.PI))} format={v => `${Math.round(v)}°`}
                              onChange={v => updateShapeTransform(selectedShape.id, { rotate: (v * Math.PI) / 180 })}
                              onReset={() => updateShapeTransform(selectedShape.id, { rotate: 0 })} />
                            <button type="button" className="link" style={{ justifySelf: 'start' }} onClick={() => updateShapeTransform(selectedShape.id, { rotate: 0 })}>Reset rotation</button>
                            <p className="note">Drag the image to place it, scroll to zoom, Shift + scroll to rotate. Hold Alt and drag to move the shape; drag corners to reshape it.</p>
                          </>
                        )}
                      </div>
                    </>
                  )}
                </Expandable>
              </div>
              <div className="col grow" style={{ gap: 8 }} hidden={galleryTab !== 'library'}>
                <div className="row between">
                  <span className="lbl">Baked wallpapers · {realBakedWallpapers.length} saved</span>
                  {realBakedWallpapers[0] && <button type="button" className="link" onClick={() => void revealItemInDir(realBakedWallpapers[0]).catch(() => {})}>Open folder</button>}
                </div>
                <Scroll className="grow">
                  {realBakedWallpapers.length === 0 ? (
                    <div className="empty-lib">
                      <b>No saved collages yet</b>
                      <p className="note">Make one on the canvas, then use Save to library.</p>
                      <button type="button" className="pill sm" onClick={() => setGalleryTab('canvas')}>Open the canvas</button>
                    </div>
                  ) : (
                    <div className="baked">
                      {realBakedWallpapers.map((path, idx) => {
                        const { title, date } = bakedTitle(path, idx);
                        return (
                          <div key={path} className="bk">
                            <div className="im"><img src={convertFileSrc(path)} alt="" loading="lazy" /></div>
                            <div className="t"><b title={title}>{title}</b>{date && !title.includes(date) && <span>{date}</span>}</div>
                            <div className="a">
                              <button type="button" className="go" title="Set as wallpaper" onClick={() => handleActivateBakedWallpaper(path)}>Set</button>
                              <button type="button" className="ed" title="Open in canvas to edit it" onClick={() => void openBakedInCanvas(path)}>Edit</button>
                              <button type="button" className="del" aria-label={`Delete ${title}`} title="Delete from disk" onClick={() => handleDeleteBakedWallpaper(path)}><Icon name="trash" size={14} /></button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Scroll>
                <div className="path" title={bakedWallpapersDir}>{bakedWallpapersDir || '%APPDATA%\\Graffiti\\baked_wallpapers\\'}</div>
              </div>
            </div>
          </>)}
        </div>
      </main>

      {/* ─── DOCK ─── */}
      <Dock ref={themeRef} status={desktopStatus} onStop={stopDesktop} onGo={go} onSettings={openSheet} onWalkthrough={startTour}
        highlight={highlightColor} secondary={secondaryColor} onHighlight={handleHighlightChange} onSecondary={handleSecondaryChange}
        onResetTheme={handleResetTheme} onThemeOpen={noop} />

      <SettingsSheet open={sheetOpen} onClose={() => setSheetOpen(false)} settings={appSettings}
        onSetting={(k, v) => void handleUpdateSetting(k, v)} autostart={autostartEnabled} autostartError={autostartError}
        onToggleAutostart={handleToggleAutostart} gpus={gpuAdapters} onReset={handleResetDefaults} version={appVersion} />

      <Tour open={tourOpen} onEnd={endTour} />

      {/* ─── WALLPAPER PICKER ─── */}
      {showWallpaperPicker && pickerTarget && (
        <div className="dlg-back" onMouseDown={e => { if (e.target === e.currentTarget) setShowWallpaperPicker(false); }}>
          <div className="dlg pal-sec" role="dialog" aria-label="Choose a picture">
            <div className="row between">
              <h2>Choose a picture</h2>
              <button type="button" className="x" aria-label="Close" onClick={() => setShowWallpaperPicker(false)}><Icon name="x" /></button>
            </div>
            <button type="button" className="pill" autoFocus onClick={async () => {
              setShowWallpaperPicker(false);
              if (pickerTarget) await executeDirectImport(pickerTarget.effect, pickerTarget.imageKey);
            }}>
              <span className="grow"><span className="v">Browse your files…</span></span><span className="act">Open</span>
            </button>
            {pickerWallpapers.length > 0 && (
              <>
                <div className="lbl">Used before · {pickerWallpapers.length}</div>
                <div className="grid">
                  {pickerWallpapers.map(wp => {
                    let src: string;
                    try { src = convertFileSrc(wp); } catch { src = wp; }
                    return (
                      <button key={wp} type="button" title={getPathFileName(wp)} onClick={() => {
                        if (pickerTarget) applyImageToEffect(pickerTarget.effect, pickerTarget.imageKey, wp);
                        setShowWallpaperPicker(false);
                      }}>
                        <img src={src} alt="" loading="lazy" /><span>{getPathFileName(wp)}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
