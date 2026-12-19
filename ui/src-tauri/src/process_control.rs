//! Ends Graffiti's helper processes (renderer, web wallpaper) by executable
//! path. Used on Quit, so nothing keeps running after the app exits, including
//! a helper started by an earlier app session that this process never spawned.
//! Only processes whose image path equals one of the given paths are touched.

use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(windows)]
mod win {
    use std::ffi::c_void;

    pub type Handle = *mut c_void;
    pub const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
    pub const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    pub const PROCESS_TERMINATE: u32 = 0x0001;
    pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    pub const SYNCHRONIZE: u32 = 0x0010_0000;
    pub const WAIT_OBJECT_0: u32 = 0;
    pub const MAX_PATH: usize = 260;

    #[repr(C)]
    pub struct ProcessEntry32W {
        pub dw_size: u32,
        pub cnt_usage: u32,
        pub th32_process_id: u32,
        pub th32_default_heap_id: usize,
        pub th32_module_id: u32,
        pub cnt_threads: u32,
        pub th32_parent_process_id: u32,
        pub pc_pri_class_base: i32,
        pub dw_flags: u32,
        pub sz_exe_file: [u16; MAX_PATH],
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
        pub fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        pub fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        pub fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        pub fn QueryFullProcessImageNameW(process: Handle, flags: u32, name: *mut u16, size: *mut u32) -> i32;
        pub fn WaitForSingleObject(handle: Handle, millis: u32) -> u32;
        pub fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
        pub fn CloseHandle(handle: Handle) -> i32;
        pub fn GetCurrentProcessId() -> u32;
    }
}

fn normalize(path: &Path) -> String {
    // Paths come from current_exe() and the OS; compare case-insensitively
    // without resolving anything on disk.
    path.to_string_lossy().replace('/', "\\").to_lowercase()
}

/// Paths of the helper executables that ship next to the app.
pub fn helper_paths() -> Vec<PathBuf> {
    let Ok(exe) = std::env::current_exe() else { return Vec::new() };
    let Some(dir) = exe.parent() else { return Vec::new() };
    ["GraffitiRenderer.exe", "web_wallpaper.exe"]
        .iter()
        .map(|name| dir.join(name))
        .collect()
}

/// Waits up to `grace` for every running process whose executable is one of
/// `paths` to exit on its own, then terminates the ones still running.
/// Returns how many had to be terminated.
#[cfg(windows)]
pub fn end_processes(paths: &[PathBuf], grace: Duration) -> usize {
    use win::*;
    if paths.is_empty() {
        return 0;
    }
    let targets: Vec<String> = paths.iter().map(|p| normalize(p)).collect();
    let deadline = std::time::Instant::now() + grace;
    let mut terminated = 0;

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return 0;
        }
        let me = GetCurrentProcessId();
        let mut entry: ProcessEntry32W = std::mem::zeroed();
        entry.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
        let mut ok = Process32FirstW(snapshot, &mut entry);
        while ok != 0 {
            let pid = entry.th32_process_id;
            if pid != 0 && pid != me {
                let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE, 0, pid);
                if !process.is_null() {
                    let mut buf = [0u16; 1024];
                    let mut len = buf.len() as u32;
                    if QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) != 0 {
                        let image = String::from_utf16_lossy(&buf[..len as usize]).to_lowercase();
                        if targets.iter().any(|t| *t == image) {
                            let left = deadline.saturating_duration_since(std::time::Instant::now());
                            let wait_ms = left.as_millis().min(u32::MAX as u128) as u32;
                            if WaitForSingleObject(process, wait_ms) != WAIT_OBJECT_0 {
                                println!("[process_control] Terminating {} (PID {})", image, pid);
                                if TerminateProcess(process, 0) != 0 {
                                    WaitForSingleObject(process, 2000);
                                    terminated += 1;
                                }
                            }
                        }
                    }
                    CloseHandle(process);
                }
            }
            ok = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
    terminated
}

#[cfg(not(windows))]
pub fn end_processes(_paths: &[PathBuf], _grace: Duration) -> usize {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helper_paths_sit_next_to_the_exe() {
        let exe_dir = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
        for p in helper_paths() {
            assert_eq!(p.parent().unwrap(), exe_dir);
        }
    }

    #[test]
    fn unknown_path_terminates_nothing() {
        let n = end_processes(&[PathBuf::from(r"C:\definitely\not\running\nothing.exe")], Duration::from_millis(10));
        assert_eq!(n, 0);
    }

    #[test]
    fn normalize_is_case_and_slash_insensitive() {
        assert_eq!(normalize(Path::new("C:/A/B.exe")), normalize(Path::new(r"c:\a\b.EXE")));
    }
}
