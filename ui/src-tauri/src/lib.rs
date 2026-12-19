mod depth;
mod ipc_client;
mod model3d;
mod process_control;
mod renderer_ipc;

use tauri::Manager;
use std::path::Path;

#[cfg(windows)]
fn acquire_single_instance() -> bool {
    use std::ptr::null_mut;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(
            lp_mutex_attributes: *mut std::ffi::c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> *mut std::ffi::c_void;
        fn GetLastError() -> u32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }

    const ERROR_ALREADY_EXISTS: u32 = 183;
    let name: Vec<u16> = std::ffi::OsStr::new("Local\\GraffitiDesktopInstance")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe { CreateMutexW(null_mut(), 1, name.as_ptr()) };
    if handle.is_null() {
        return true;
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        unsafe { CloseHandle(handle); }
        return false;
    }

    // The handle is deliberately never closed, so the named mutex lives as
    // long as this process and Windows releases it when the process exits.
    let _ = handle;
    true
}

#[cfg(not(windows))]
fn acquire_single_instance() -> bool { true }

/// Tells WebView2 whether the settings window is on screen. Hidden in the tray,
/// the page is marked invisible (Chromium frees its compositor surfaces) and its
/// memory target is set to Low (it trims caches, GPU ones included). Scripts
/// keep running, so status polling and session logic are unaffected.
fn set_webview_foreground(window: &tauri::WebviewWindow, foreground: bool) {
    #[cfg(windows)]
    {
        let _ = window.with_webview(move |webview| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows_core::Interface;
            let controller = webview.controller();
            let _ = controller.SetIsVisible(foreground);
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                    let level = if foreground {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    };
                    let _ = core19.SetMemoryUsageTargetLevel(level);
                }
            }
        });
    }
    #[cfg(not(windows))]
    let _ = (window, foreground);
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        set_webview_foreground(&window, true);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(windows)]
fn boost_startup_priority() {
    use std::os::raw::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn SetPriorityClass(hProcess: *mut c_void, dwPriorityClass: u32) -> i32;
    }
    const ABOVE_NORMAL_PRIORITY_CLASS: u32 = 0x00008000;
    unsafe {
        let handle = GetCurrentProcess();
        SetPriorityClass(handle, ABOVE_NORMAL_PRIORITY_CLASS);
    }
    println!("[Startup] Process priority set to AboveNormal");
}

#[tauri::command]
fn is_autostart() -> bool {
    std::env::args().any(|arg| arg == "--autostart")
}

#[tauri::command]
async fn file_exists(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || Path::new(&path).exists())
        .await
        .map_err(|e| format!("File existence check failed: {}", e))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if !acquire_single_instance() {
        eprintln!("[Startup] Graffiti is already running; exiting duplicate launch.");
        return;
    }

    // 1-TIME MIGRATION: Rename %APPDATA%\InteractWall to %APPDATA%\Graffiti
    if let Some(appdata) = std::env::var_os("APPDATA") {
        let old_path = std::path::Path::new(&appdata).join("InteractWall");
        let new_path = std::path::Path::new(&appdata).join("Graffiti");
        
        if old_path.exists() && !new_path.exists() {
            println!("[Migration] Renaming legacy 'InteractWall' data folder to 'Graffiti'...");
            if let Err(e) = std::fs::rename(&old_path, &new_path) {
                eprintln!("[Migration] FAILED to rename data folder: {}", e);
            } else {
                println!("[Migration] Successfully migrated data folder.");
            }
        } else if new_path.exists() {
            println!("[Migration] Skipped (already migrated or fresh install).");
        } else {
            println!("[Migration] Skipped (fresh install, no old data found).");
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_autostart::Builder::new().args(vec!["--autostart"]).build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let quit_i = tauri::menu::MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let show_i =
                tauri::menu::MenuItem::with_id(app, "show", "Show Settings", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&show_i, &quit_i])?;

            let _tray = tauri::tray::TrayIconBuilder::new()
                .icon(tauri::include_image!("icons/32x32.png"))
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => {
                        let app = app.clone();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.hide();
                        }
                        tauri::async_runtime::spawn(async move {
                            // Quit means everything stops: ask the renderer to
                            // exit cleanly, then make sure no Graffiti helper
                            // (renderer, web wallpaper) outlives the app, even
                            // one an earlier session started.
                            let _ = ipc_client::stop_web_wallpaper().await;
                            ipc_client::send_quit_command().await;
                            let _ = tauri::async_runtime::spawn_blocking(|| {
                                process_control::end_processes(
                                    &process_control::helper_paths(),
                                    std::time::Duration::from_secs(3),
                                )
                            })
                            .await;
                            app.exit(0);
                        });
                    }
                    "show" => show_main_window(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::DoubleClick { .. } = event {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            if std::env::args().any(|arg| arg == "--autostart") {
                #[cfg(windows)]
                boost_startup_priority();
                // Started hidden in the tray: keep the page's footprint low.
                if let Some(window) = app.get_webview_window("main") {
                    set_webview_foreground(&window, false);
                }
            } else {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                    let _ = window.set_icon(tauri::include_image!("icons/128x128.png"));
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Closing the settings window hides Graffiti in the tray. The
                // renderer and web wallpaper must stay alive so the desktop
                // effect continues running. Full shutdown is reserved for
                // the tray menu's explicit Quit action above.
                api.prevent_close();
                let _ = window.hide();
                if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                    set_webview_foreground(&webview, false);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            ipc_client::apply,
            ipc_client::set_effect,
            ipc_client::remove_effect,
            ipc_client::set_setting,
            ipc_client::set_setting_str,
            ipc_client::set_fps_cap,
            ipc_client::set_resolution_scale,
            ipc_client::set_quality_auto,
            ipc_client::get_status,
            ipc_client::get_adapters,
            ipc_client::import_wallpaper,
            ipc_client::list_wallpapers,
            ipc_client::get_baked_wallpapers_dir,
            ipc_client::save_baked_wallpaper,
            ipc_client::save_baked_project,
            ipc_client::load_baked_project,
            ipc_client::delete_baked_wallpaper,
            ipc_client::clear_wallpaper,
            ipc_client::start_web_wallpaper,
            ipc_client::stop_web_wallpaper,
            ipc_client::is_web_wallpaper_ready,
            ipc_client::get_web_config,
            ipc_client::get_web_assets_dir,
            ipc_client::import_web_asset,
            model3d::import_model,
            model3d::import_model_background,
            model3d::start_model_wallpaper,
            model3d::stop_model_wallpaper,
            model3d::save_model_scene,
            model3d::set_model_setting,
            model3d::get_model_scene,
            depth::generate_depth_map,
            is_autostart,
            file_exists,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
