//! Live (video) wallpaper: video import, scene validation and plugin control.
//!
//! The LiveWallpaper renderer plugin only plays files inside
//! %APPDATA%\Graffiti\live, and this module only writes scene paths it rebuilt
//! itself from a bare file name, so the webview cannot point the renderer at
//! an arbitrary file. Videos are hard-linked into that folder when they are on
//! the same drive (instant, no extra disk space) and copied otherwise.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::command;

use crate::ipc_client::{blocking, send_ipc_message, stop_web_wallpaper_process};

const SCENE_VERSION: u32 = 1;
const MAX_VIDEO_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_SCENE_BYTES: u64 = 64 * 1024;
/// Shortest clip the trim timeline allows (seconds).
pub const MIN_CLIP_SECONDS: f64 = 0.5;
/// Containers Media Foundation opens on Windows 10/11. The plugin checks the
/// same list.
const VIDEO_EXTENSIONS: &[&str] = &["mp4", "m4v", "mov", "webm", "mkv"];

// ---------------------------------------------------------------------------
// Folders and files
// ---------------------------------------------------------------------------

fn root_dir() -> Result<PathBuf, String> {
    let app_data = std::env::var("APPDATA").map_err(|_| "Could not find APPDATA".to_string())?;
    Ok(PathBuf::from(app_data).join("Graffiti").join("live"))
}

fn videos_dir() -> Result<PathBuf, String> {
    let dir = root_dir()?.join("videos");
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {}", dir.display(), e))?;
    Ok(dir)
}

fn scene_path() -> Result<PathBuf, String> {
    Ok(root_dir()?.join("scene.json"))
}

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
        out = "video".to_string();
    }
    out
}

fn lower_ext(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

fn check_video(path: &Path) -> Result<u64, String> {
    if !VIDEO_EXTENSIONS.contains(&lower_ext(path).as_str()) {
        return Err("Choose an MP4, MOV, M4V, WebM or MKV video".to_string());
    }
    let meta = fs::metadata(path).map_err(|e| format!("Cannot read the video: {}", e))?;
    if !meta.is_file() {
        return Err("The video path is not a file".to_string());
    }
    if meta.len() == 0 {
        return Err("The video file is empty".to_string());
    }
    if meta.len() > MAX_VIDEO_BYTES {
        return Err("Videos larger than 8 GB are not supported".to_string());
    }
    Ok(meta.len())
}

fn same_file(a: &Path, b: &Path) -> bool {
    matches!((a.canonicalize(), b.canonicalize()), (Ok(x), Ok(y)) if x == y)
}

/// Links (same drive) or copies `source` to `target` through a temp name, so
/// the renderer never sees a half-written file.
fn link_or_copy(source: &Path, target: &Path) -> Result<(), String> {
    let tmp = target.with_extension("part");
    let _ = fs::remove_file(&tmp);
    if fs::hard_link(source, &tmp).is_err() {
        fs::copy(source, &tmp).map_err(|e| format!("Could not import the video: {}", e))?;
    }
    if let Err(e) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not import the video: {}", e));
    }
    Ok(())
}

/// Resolves a video the UI refers to by name inside the live folder.
fn managed_video(name_or_path: &str) -> Result<PathBuf, String> {
    let file_name = Path::new(name_or_path)
        .file_name()
        .ok_or("Invalid video name")?
        .to_string_lossy()
        .to_string();
    let path = videos_dir()?.join(&file_name);
    if !path.is_file() {
        return Err(format!("{} is not in the Graffiti library; choose it again", file_name));
    }
    check_video(&path)?;
    Ok(path)
}

/// Deletes imported videos other than `keep`. Large videos would otherwise
/// pile up; a file the renderer still has open is skipped and retried next
/// time.
fn remove_other_videos(keep: &Path) {
    let Ok(dir) = videos_dir() else { return };
    let Ok(entries) = fs::read_dir(&dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() && !same_file(&path, keep) {
            let _ = fs::remove_file(&path);
        }
    }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/// Brings a video into the live folder and returns its managed path. The
/// original file is never modified.
#[command]
pub async fn import_live_video(file_path: String) -> Result<String, String> {
    blocking(move || {
        let source = PathBuf::from(&file_path);
        let size = check_video(&source)?;
        let dir = videos_dir()?;
        if source.parent().map(|p| same_file(p, &dir)).unwrap_or(false) {
            return Ok(source.to_string_lossy().to_string()); // already ours
        }
        let stem = sanitize_stem(&source.file_stem().unwrap_or_default().to_string_lossy());
        let ext = lower_ext(&source);
        let mut target = dir.join(format!("{}.{}", stem, ext));
        let mut n = 2;
        while target.exists() {
            let same_size = fs::metadata(&target).map(|m| m.len() == size).unwrap_or(false);
            if same_file(&source, &target) || same_size {
                return Ok(target.to_string_lossy().to_string());
            }
            target = dir.join(format!("{} ({}).{}", stem, n, ext));
            n += 1;
            if n > 999 {
                return Err("Too many videos with the same name".to_string());
            }
        }
        link_or_copy(&source, &target)?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
}

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct LiveScene {
    pub version: u32,
    /// Managed video path (inside %APPDATA%\Graffiti\live\videos).
    pub video: String,
    /// The file the user picked, shown in the UI only.
    pub source_name: String,
    /// Trim range in seconds; `end` 0 = to the end of the video.
    pub start: f64,
    pub end: f64,
    /// "fill" crops to cover the screen, "fit" shows the whole frame.
    pub fit: String,
}

impl Default for LiveScene {
    fn default() -> Self {
        Self {
            version: SCENE_VERSION,
            video: String::new(),
            source_name: String::new(),
            start: 0.0,
            end: 0.0,
            fit: "fill".to_string(),
        }
    }
}

fn sanitize_times(start: f64, end: f64) -> Result<(f64, f64), String> {
    const MAX: f64 = 24.0 * 3600.0;
    let start = if start.is_finite() { start.clamp(0.0, MAX) } else { 0.0 };
    let end = if end.is_finite() { end.clamp(0.0, MAX) } else { 0.0 };
    if end > 0.0 && end - start < MIN_CLIP_SECONDS - 1e-6 {
        return Err(format!("The clip must be at least {} seconds long", MIN_CLIP_SECONDS));
    }
    // Millisecond precision keeps the scene file readable.
    let round = |v: f64| (v * 1000.0).round() / 1000.0;
    Ok((round(start), round(end)))
}

fn sanitize_scene(mut s: LiveScene) -> Result<LiveScene, String> {
    s.version = SCENE_VERSION;
    s.video = managed_video(&s.video)?.to_string_lossy().to_string();
    let (start, end) = sanitize_times(s.start, s.end)?;
    s.start = start;
    s.end = end;
    if s.fit != "fit" {
        s.fit = "fill".to_string();
    }
    s.source_name = s.source_name.chars().filter(|c| !c.is_control()).take(200).collect();
    Ok(s)
}

fn write_scene(scene: &LiveScene) -> Result<PathBuf, String> {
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
pub async fn start_live_wallpaper(scene: LiveScene) -> Result<String, String> {
    let (path, video) = blocking(move || {
        let scene = sanitize_scene(scene)?;
        stop_web_wallpaper_process();
        let path = write_scene(&scene)?;
        Ok::<_, String>((path, PathBuf::from(&scene.video)))
    })
    .await?;
    let path_str = path.to_string_lossy().to_string();
    send_ipc_message(&json!({"cmd": "remove_effect"})).await?;
    send_ipc_message(&json!({"cmd": "set_effect", "plugin": "live_wallpaper"})).await?;
    send_ipc_message(&json!({"cmd": "apply_wallpaper", "layerA": path_str, "layerB": ""})).await?;
    // The previous video is closed by now (the plugin switched files).
    let _ = blocking(move || {
        remove_other_videos(&video);
        Ok::<_, String>(())
    })
    .await;
    Ok(path_str)
}

#[command]
pub async fn stop_live_wallpaper() -> Result<(), String> {
    send_ipc_message(&json!({"cmd": "remove_effect"})).await?;
    Ok(())
}

/// Switches between fill and fit on the running wallpaper, and saves it.
#[command]
pub async fn set_live_fit(fit: String) -> Result<(), String> {
    let fit_value = if fit == "fit" { 1.0 } else { 0.0 };
    send_ipc_message(&json!({"cmd": "set_setting", "key": "live.fit", "value": fit_value})).await?;
    blocking(move || {
        let Some(mut scene) = read_scene()? else { return Ok(()) };
        scene.fit = if fit == "fit" { "fit".to_string() } else { "fill".to_string() };
        write_scene(&scene).map(|_| ())
    })
    .await
}

fn read_scene() -> Result<Option<LiveScene>, String> {
    let path = scene_path()?;
    let meta = match fs::metadata(&path) {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };
    if meta.len() > MAX_SCENE_BYTES {
        return Ok(None);
    }
    let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let scene: LiveScene = match serde_json::from_str(&text) {
        Ok(s) => s,
        Err(_) => return Ok(None),
    };
    Ok(sanitize_scene(scene).ok())
}

/// The last saved scene, re-validated (its video must still be in the
/// library).
#[command]
pub async fn get_live_scene() -> Result<Option<LiveScene>, String> {
    blocking(read_scene).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_are_clamped_and_rounded() {
        assert_eq!(sanitize_times(1.23456, 4.0).unwrap(), (1.235, 4.0));
        assert_eq!(sanitize_times(-3.0, 0.0).unwrap(), (0.0, 0.0));
        assert_eq!(sanitize_times(f64::NAN, f64::INFINITY).unwrap(), (0.0, 0.0));
        assert!(sanitize_times(2.0, 2.2).is_err());
        assert!(sanitize_times(2.0, 2.5).is_ok());
    }

    #[test]
    fn stems_are_sanitized() {
        assert_eq!(sanitize_stem("../..\\evil:name"), "______evil_name");
        assert_eq!(sanitize_stem("   "), "video");
        assert_eq!(sanitize_stem("My Clip-01"), "My Clip-01");
    }

    #[test]
    fn unsupported_extensions_are_rejected() {
        assert!(check_video(Path::new("C:\\nope\\clip.exe")).is_err());
        assert!(check_video(Path::new("C:\\nope\\clip.gif")).is_err());
    }

    #[test]
    fn scene_json_round_trips() {
        let s = LiveScene { video: "a.mp4".into(), start: 1.0, end: 3.0, fit: "fit".into(), ..Default::default() };
        let text = serde_json::to_string(&s).unwrap();
        assert!(text.contains("\"start\":1.0") && text.contains("\"fit\":\"fit\""));
        let back: LiveScene = serde_json::from_str(&text).unwrap();
        assert_eq!(back, s);
        // Missing fields take defaults.
        let partial: LiveScene = serde_json::from_str("{\"video\":\"b.mp4\"}").unwrap();
        assert_eq!(partial.fit, "fill");
        assert_eq!(partial.end, 0.0);
    }
}
