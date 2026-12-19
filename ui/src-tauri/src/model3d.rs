//! Native 3D model wallpaper: asset import, scene validation and plugin control.
//!
//! Everything the renderer plugin reads lives under %APPDATA%\Graffiti\model3d.
//! The plugin refuses any path outside that folder, and this module only ever
//! writes paths it rebuilt itself from a bare file name, so a crafted scene
//! object from the webview cannot point the renderer anywhere else.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::command;

use crate::ipc_client::{blocking, send_ipc_message, stop_web_wallpaper_process};

const SCENE_VERSION: u32 = 2;
const MAX_MODEL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_SCENE_BYTES: u64 = 1024 * 1024;
const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp"];

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

fn root_dir() -> Result<PathBuf, String> {
    let app_data = std::env::var("APPDATA").map_err(|_| "Could not find APPDATA".to_string())?;
    Ok(PathBuf::from(app_data).join("Graffiti").join("model3d"))
}

fn sub_dir(name: &str) -> Result<PathBuf, String> {
    let dir = root_dir()?.join(name);
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {}", dir.display(), e))?;
    Ok(dir)
}

fn scene_path() -> Result<PathBuf, String> {
    Ok(root_dir()?.join("scene.json"))
}

/// Keeps a file name readable but safe: no separators, no reserved characters,
/// no leading dots, bounded length.
fn sanitize_stem(stem: &str) -> String {
    let mut out: String = stem
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ' ' { c } else { '_' })
        .collect::<String>()
        .trim()
        .trim_start_matches('.')
        .to_string();
    out.truncate(80);
    if out.is_empty() {
        out = "model".to_string();
    }
    out
}

fn lower_ext(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

/// Copies through a temp file so a half-written asset is never visible to the
/// renderer under its final name.
fn copy_atomic(source: &Path, target: &Path) -> Result<(), String> {
    if let (Ok(a), Ok(b)) = (source.canonicalize(), target.canonicalize()) {
        if a == b {
            return Ok(()); // re-importing the managed copy itself
        }
    }
    let tmp = target.with_extension("part");
    fs::copy(source, &tmp).map_err(|e| format!("Copy failed: {}", e))?;
    if let Err(e) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Copy failed: {}", e));
    }
    Ok(())
}

/// Resolves a file the UI refers to by name inside one of our folders.
fn managed_file(dir_name: &str, name_or_path: &str) -> Result<PathBuf, String> {
    let file_name = Path::new(name_or_path)
        .file_name()
        .ok_or("Invalid file name")?
        .to_string_lossy()
        .to_string();
    let path = sub_dir(dir_name)?.join(&file_name);
    if !path.is_file() {
        return Err(format!("{} is not in the Graffiti library; import it again", file_name));
    }
    Ok(path)
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

fn check_glb(path: &Path) -> Result<u64, String> {
    if lower_ext(path) != "glb" {
        return Err("Only binary glTF (.glb) models are supported".to_string());
    }
    let meta = fs::metadata(path).map_err(|e| format!("Cannot read model: {}", e))?;
    if !meta.is_file() {
        return Err("Model path is not a file".to_string());
    }
    if meta.len() > MAX_MODEL_BYTES {
        return Err("Model is larger than 512 MB".to_string());
    }
    let mut header = [0u8; 12];
    File::open(path)
        .and_then(|mut f| f.read_exact(&mut header))
        .map_err(|_| "File is too small to be a .glb model".to_string())?;
    if &header[0..4] != b"glTF" {
        return Err("File is not a binary glTF model".to_string());
    }
    let version = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
    if version != 2 {
        return Err(format!("glTF version {} is not supported (need 2.0)", version));
    }
    let declared = u32::from_le_bytes([header[8], header[9], header[10], header[11]]) as u64;
    if declared > meta.len() {
        return Err("Model file is truncated".to_string());
    }
    Ok(meta.len())
}

#[command]
pub async fn import_model(file_path: String) -> Result<String, String> {
    blocking(move || {
        let source = PathBuf::from(&file_path);
        let size = check_glb(&source)?;
        let stem = sanitize_stem(&source.file_stem().unwrap_or_default().to_string_lossy());
        let dir = sub_dir("models")?;
        // Same name but different content gets a numbered sibling instead of
        // silently replacing a model another scene may still reference.
        let mut target = dir.join(format!("{}.glb", stem));
        let mut n = 2;
        while target.exists() {
            let same_file = matches!(
                (source.canonicalize(), target.canonicalize()),
                (Ok(a), Ok(b)) if a == b
            );
            let same_size = fs::metadata(&target).map(|m| m.len() == size).unwrap_or(false);
            if same_file || same_size {
                break;
            }
            target = dir.join(format!("{} ({}).glb", stem, n));
            n += 1;
            if n > 999 {
                return Err("Too many models with the same name".to_string());
            }
        }
        copy_atomic(&source, &target)?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
}

#[command]
pub async fn import_model_background(file_path: String) -> Result<String, String> {
    blocking(move || {
        let source = PathBuf::from(&file_path);
        let ext = lower_ext(&source);
        if !IMAGE_EXTENSIONS.contains(&ext.as_str()) {
            return Err("Background must be a PNG, JPEG, WebP or BMP image".to_string());
        }
        let meta = fs::metadata(&source).map_err(|e| format!("Cannot read image: {}", e))?;
        if !meta.is_file() || meta.len() > MAX_IMAGE_BYTES {
            return Err("Background image is missing or larger than 64 MB".to_string());
        }
        let stem = sanitize_stem(&source.file_stem().unwrap_or_default().to_string_lossy());
        let target = sub_dir("backgrounds")?.join(format!("{}.{}", stem, ext));
        copy_atomic(&source, &target)?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
}

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(default)]
pub struct Background {
    #[serde(rename = "type")]
    pub kind: String,
    pub color: String,
    pub image: String,
}
impl Default for Background {
    fn default() -> Self {
        Self { kind: "color".into(), color: "#0b0a08".into(), image: String::new() }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Transform {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    pub rot_x: f64,
    pub rot_y: f64,
    pub rot_z: f64,
}
impl Default for Transform {
    fn default() -> Self {
        Self { x: 0.0, y: 0.0, scale: 0.7, rot_x: 0.0, rot_y: 0.0, rot_z: 0.0 }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Interaction {
    pub yaw_range: f64,
    pub pitch_range: f64,
    pub smoothing: f64,
    pub invert: bool,
}
impl Default for Interaction {
    fn default() -> Self {
        Self { yaw_range: 25.0, pitch_range: 12.0, smoothing: 0.5, invert: false }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(default)]
pub struct Lighting {
    pub exposure: f64,
    pub environment: f64,
    #[serde(rename = "keyLight")]
    pub key_light: f64,
}
impl Default for Lighting {
    fn default() -> Self {
        Self { exposure: 1.0, environment: 1.0, key_light: 1.0 }
    }
}

/// 3D mode's own performance settings (they override the global FPS cap and
/// resolution scale while the 3D wallpaper runs).
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(default)]
pub struct Performance {
    /// 0 = follow the display (VSync); otherwise frames per second, 15..240.
    pub fps: f64,
    /// Fraction of native resolution, 0.5..1.
    pub resolution: f64,
}
impl Default for Performance {
    fn default() -> Self {
        Self { fps: 0.0, resolution: 1.0 }
    }
}

fn clamp_fps(v: f64) -> f64 {
    if !v.is_finite() || v < 1.0 { 0.0 } else { v.clamp(15.0, 240.0).round() }
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Scene {
    pub version: u32,
    pub model: String,
    pub background: Background,
    pub transform: Transform,
    pub interaction: Interaction,
    pub lighting: Lighting,
    pub performance: Performance,
}

fn clamp(v: f64, lo: f64, hi: f64, fallback: f64) -> f64 {
    if v.is_finite() { v.clamp(lo, hi) } else { fallback }
}

fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

/// Returns a scene that is safe to hand to the renderer: numbers clamped to the
/// plugin's ranges and every path rebuilt inside our own folders.
fn sanitize_scene(mut s: Scene) -> Result<Scene, String> {
    s.version = SCENE_VERSION;
    let model = managed_file("models", &s.model)?;
    check_glb(&model)?;
    s.model = model.to_string_lossy().to_string();

    if !is_hex_color(&s.background.color) {
        s.background.color = Background::default().color;
    }
    if s.background.kind == "image" {
        let img = managed_file("backgrounds", &s.background.image)?;
        if !IMAGE_EXTENSIONS.contains(&lower_ext(&img).as_str()) {
            return Err("Unsupported background image type".to_string());
        }
        s.background.image = img.to_string_lossy().to_string();
    } else {
        s.background.kind = "color".into();
        s.background.image.clear();
    }

    let d = Transform::default();
    let t = &mut s.transform;
    t.x = clamp(t.x, -1.5, 1.5, d.x);
    t.y = clamp(t.y, -1.5, 1.5, d.y);
    t.scale = clamp(t.scale, 0.05, 3.0, d.scale);
    t.rot_x = clamp(t.rot_x, -180.0, 180.0, 0.0);
    t.rot_y = clamp(t.rot_y, -180.0, 180.0, 0.0);
    t.rot_z = clamp(t.rot_z, -180.0, 180.0, 0.0);

    let d = Interaction::default();
    let i = &mut s.interaction;
    i.yaw_range = clamp(i.yaw_range, 0.0, 90.0, d.yaw_range);
    i.pitch_range = clamp(i.pitch_range, 0.0, 60.0, d.pitch_range);
    i.smoothing = clamp(i.smoothing, 0.0, 1.0, d.smoothing);

    let l = &mut s.lighting;
    l.exposure = clamp(l.exposure, 0.1, 4.0, 1.0);
    l.environment = clamp(l.environment, 0.0, 4.0, 1.0);
    l.key_light = clamp(l.key_light, 0.0, 8.0, 1.0);

    let p = &mut s.performance;
    p.fps = clamp_fps(p.fps);
    p.resolution = clamp(p.resolution, 0.5, 1.0, 1.0);
    Ok(s)
}

fn write_scene(scene: &Scene) -> Result<PathBuf, String> {
    let path = scene_path()?;
    fs::create_dir_all(path.parent().ok_or("Invalid scene folder")?).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(scene).map_err(|e| e.to_string())?;
    {
        let mut f = File::create(&tmp).map_err(|e| format!("Could not write scene: {}", e))?;
        f.write_all(text.as_bytes()).map_err(|e| format!("Could not write scene: {}", e))?;
        f.sync_all().map_err(|e| format!("Could not write scene: {}", e))?;
    }
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Could not save scene: {}", e)
    })?;
    Ok(path)
}

#[command]
pub async fn start_model_wallpaper(scene: Scene) -> Result<String, String> {
    let path = blocking(move || {
        let scene = sanitize_scene(scene)?;
        stop_web_wallpaper_process();
        write_scene(&scene)
    })
    .await?;
    let path_str = path.to_string_lossy().to_string();
    send_ipc_message(&json!({"cmd": "remove_effect"})).await?;
    send_ipc_message(&json!({"cmd": "set_effect", "plugin": "model3d"})).await?;
    send_ipc_message(&json!({"cmd": "apply_wallpaper", "layerA": path_str, "layerB": ""})).await?;
    Ok(path_str)
}

/// Persists live tweaks so a renderer restart (or the next login) shows the
/// scene as last adjusted. Does not touch the running wallpaper.
#[command]
pub async fn save_model_scene(scene: Scene) -> Result<(), String> {
    blocking(move || {
        let scene = sanitize_scene(scene)?;
        write_scene(&scene).map(|_| ())
    })
    .await
}

#[command]
pub async fn stop_model_wallpaper() -> Result<(), String> {
    send_ipc_message(&json!({"cmd": "remove_effect"})).await?;
    Ok(())
}

/// Live tweak while the wallpaper is running. Only the plugin's own numeric
/// keys are forwarded; the scene file is updated on the next "Set".
#[command]
pub async fn set_model_setting(key: String, value: f32) -> Result<(), String> {
    const KEYS: &[&str] = &[
        "x", "y", "scale", "rotX", "rotY", "rotZ", "yawRange", "pitchRange",
        "smoothing", "invert", "exposure", "environment", "keyLight", "fps", "resolution",
    ];
    if !KEYS.contains(&key.as_str()) || !value.is_finite() {
        return Err("Unknown model setting".to_string());
    }
    send_ipc_message(&json!({"cmd": "set_setting", "key": format!("model3d.{}", key), "value": value}))
        .await?;
    Ok(())
}

/// The last saved scene, if any, re-validated so a stale or edited file never
/// reaches the UI with paths outside our folders.
#[command]
pub async fn get_model_scene() -> Result<Option<Scene>, String> {
    blocking(move || {
        let path = scene_path()?;
        let meta = match fs::metadata(&path) {
            Ok(m) => m,
            Err(_) => return Ok(None),
        };
        if meta.len() > MAX_SCENE_BYTES {
            return Ok(None);
        }
        let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let scene: Scene = match serde_json::from_str(&text) {
            Ok(s) => s,
            Err(_) => return Ok(None),
        };
        Ok(sanitize_scene(scene).ok())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_stem_strips_traversal() {
        assert_eq!(sanitize_stem("../../evil"), "______evil");
        assert!(!sanitize_stem("..\\..\\x").contains('\\'));
        assert!(!sanitize_stem("a/b:c").contains('/'));
        assert_eq!(sanitize_stem(""), "model");
        assert_eq!(sanitize_stem("...."), "____");
        assert_eq!(sanitize_stem("My Car-1"), "My Car-1");
    }

    #[test]
    fn hex_color() {
        assert!(is_hex_color("#0b0A08"));
        assert!(!is_hex_color("0b0a08"));
        assert!(!is_hex_color("#0b0a0z"));
        assert!(!is_hex_color("#0b0a08ff"));
    }

    #[test]
    fn performance_is_clamped() {
        assert_eq!(clamp_fps(f64::NAN), 0.0);
        assert_eq!(clamp_fps(0.4), 0.0);
        assert_eq!(clamp_fps(5.0), 15.0);
        assert_eq!(clamp_fps(59.6), 60.0);
        assert_eq!(clamp_fps(1000.0), 240.0);
        let s: Scene = serde_json::from_str(r#"{"performance":{"fps":30,"resolution":0.1}}"#).unwrap();
        assert_eq!(s.performance.fps, 30.0);
        let old: Scene = serde_json::from_str(r#"{"version":2}"#).unwrap();
        assert_eq!(old.performance.fps, 0.0);
        assert_eq!(old.performance.resolution, 1.0);
    }

    #[test]
    fn clamp_handles_nan() {
        assert_eq!(clamp(f64::NAN, 0.0, 1.0, 0.5), 0.5);
        assert_eq!(clamp(9.0, 0.0, 1.0, 0.5), 1.0);
    }
}
