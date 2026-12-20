import { invoke } from "@tauri-apps/api/core";

export async function applyWallpaper(layerA: string, layerB: string) {
    return invoke("apply", { layerA, layerB });
}

export async function setEffect(plugin: string) {
    return invoke("set_effect", { plugin });
}

export async function removeEffect() {
    return invoke("remove_effect");
}

export async function setSetting(key: string, value: number) {
    return invoke("set_setting", { key, value });
}

export async function setSettingStr(key: string, value: string) {
    return invoke("set_setting_str", { key, value });
}

export async function setFpsCap(fps: number) {
    return invoke("set_fps_cap", { fps });
}

export async function setResolutionScale(scale: number) {
    return invoke("set_resolution_scale", { scale });
}

export async function setQualityAuto() {
    return invoke("set_quality_auto");
}

export async function getStatus(): Promise<any> {
    return invoke("get_status");
}

export async function getAdapters(): Promise<string[]> {
    return invoke("get_adapters");
}

export async function getBakedWallpapersDir(): Promise<string> {
    return invoke("get_baked_wallpapers_dir");
}

export async function importWallpaper(filePath: string): Promise<string> {
    return invoke("import_wallpaper", { filePath });
}

export async function listWallpapers(): Promise<string[]> {
    return invoke("list_wallpapers");
}

export async function generateDepthMap(sourcePath: string): Promise<string> {
    return invoke("generate_depth_map", { sourcePath });
}

/** False until the Depth Parallax model has been downloaded (setup does this; the app retries on demand). */
export async function depthModelInstalled(): Promise<boolean> {
    return invoke("depth_model_installed");
}

export async function saveBakedWallpaper(filename: string, bytes: Uint8Array): Promise<string> {
    return invoke("save_baked_wallpaper", { filename, bytes });
}

export async function deleteBakedWallpaper(path: string): Promise<void> {
    return invoke("delete_baked_wallpaper", { path });
}

export async function saveBakedProject(path: string, project: unknown): Promise<void> {
    return invoke("save_baked_project", { path, project });
}

export async function loadBakedProject(path: string): Promise<any | null> {
    return invoke("load_baked_project", { path });
}

export async function isAutostart(): Promise<boolean> {
    return invoke("is_autostart");
}

export async function fileExists(path: string): Promise<boolean> {
    return invoke("file_exists", { path });
}

export async function clearWallpaper(): Promise<void> {
    return invoke('clear_wallpaper');
}

export async function startWebWallpaper(
    model: string,
    bgType: string,
    bgColor?: string,
    bgImage?: string,
    rotationFactor?: number,
    zoomFactor?: number,
    offsetX?: number,
    offsetY?: number,
    enableVerticalRotation?: boolean,
    initialRotationX?: number,
    initialRotationY?: number
): Promise<void> {
    return invoke("start_web_wallpaper", { model, bgType, bgColor, bgImage, rotationFactor, zoomFactor, offsetX, offsetY, enableVerticalRotation, initialRotationX, initialRotationY });
}

export async function stopWebWallpaper(): Promise<void> {
    return invoke("stop_web_wallpaper");
}

export async function getWebConfig(): Promise<any | null> {
  return invoke("get_web_config");
}

export async function getWebAssetsDir(): Promise<string> {
  return invoke("get_web_assets_dir");
}

export async function isWebWallpaperReady(): Promise<boolean> {
    return invoke("is_web_wallpaper_ready");
}

export async function importWebAsset(filePath: string): Promise<string> {
    return invoke("import_web_asset", { filePath });
}

// ---- Native 3D model wallpaper (Model3D renderer plugin) ----
export interface ModelScene {
    version?: number;
    model: string;
    background: { type: 'color' | 'image'; color: string; image: string };
    transform: { x: number; y: number; scale: number; rotX: number; rotY: number; rotZ: number };
    interaction: { yawRange: number; pitchRange: number; smoothing: number; invert: boolean };
    lighting: { exposure: number; environment: number; keyLight: number };
    /** 3D mode's own settings. fps 0 = follow the display; resolution 0.5..1 of native. */
    performance: { fps: number; resolution: number };
}

export async function importModel(filePath: string): Promise<string> {
    return invoke("import_model", { filePath });
}

export async function importModelBackground(filePath: string): Promise<string> {
    return invoke("import_model_background", { filePath });
}

export async function startModelWallpaper(scene: ModelScene): Promise<string> {
    return invoke("start_model_wallpaper", { scene });
}

export async function saveModelScene(scene: ModelScene): Promise<void> {
    return invoke("save_model_scene", { scene });
}

export async function stopModelWallpaper(): Promise<void> {
    return invoke("stop_model_wallpaper");
}

export async function setModelSetting(key: string, value: number): Promise<void> {
    return invoke("set_model_setting", { key, value });
}

export async function getModelScene(): Promise<ModelScene | null> {
    return invoke("get_model_scene");
}

// ---- Live (video) wallpaper (LiveWallpaper renderer plugin) ----
export interface LiveScene {
    version?: number;
    /** Managed copy inside %APPDATA%\Graffiti\live\videos (from importLiveVideo). */
    video: string;
    /** The file the user picked, for display. */
    sourceName: string;
    /** Trim range in seconds; end 0 = to the end of the video. */
    start: number;
    end: number;
    fit: 'fill' | 'fit';
}

export async function importLiveVideo(filePath: string): Promise<string> {
    return invoke("import_live_video", { filePath });
}

export async function startLiveWallpaper(scene: LiveScene): Promise<string> {
    return invoke("start_live_wallpaper", { scene });
}

export async function stopLiveWallpaper(): Promise<void> {
    return invoke("stop_live_wallpaper");
}

export async function setLiveFit(fit: 'fill' | 'fit'): Promise<void> {
    return invoke("set_live_fit", { fit });
}

export async function getLiveScene(): Promise<LiveScene | null> {
    return invoke("get_live_scene");
}
