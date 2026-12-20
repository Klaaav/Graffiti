; Installer hooks (bundle.windows.nsis.installerHooks in tauri.conf.json).
;
; Tauri's installer closes the Graffiti app itself, but not the helper programs
; it starts. A running GraffitiRenderer.exe or web_wallpaper.exe locks its file,
; so an update or uninstall would stop with "Error opening file for writing".
; These hooks end the helpers first. Only processes started from this install
; folder are touched, so a development build elsewhere keeps running.
;
; The Depth Parallax model (depth_model.onnx, ~95 MB) is not in the installer:
; after the files are copied, fetch_depth_model.ps1 downloads it from the
; Graffiti website and checks its SHA-256. Without a connection setup still
; finishes, and the app downloads the model the first time it is needed.

!macro GRAFFITI_END_HELPERS
  DetailPrint "Closing Graffiti wallpaper processes..."
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Process -Name GraffitiRenderer,web_wallpaper -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith('$INSTDIR\', [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue"`
  Pop $0
  ; Give Windows a moment to release the files.
  Sleep 500
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro GRAFFITI_END_HELPERS
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "Downloading the Depth Parallax model (about 95 MB)..."
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\fetch_depth_model.ps1" -Dest "$INSTDIR\depth_model.onnx"`
  Pop $0
  StrCmp $0 "0" +2 0
    DetailPrint "Graffiti will download the depth model the first time you use Depth Parallax."
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro GRAFFITI_END_HELPERS
  ; The model was downloaded, not installed, so the uninstaller's file list
  ; does not include it. Keep it during an update to avoid downloading again.
  ${If} $UpdateMode <> 1
    Delete "$INSTDIR\depth_model.onnx"
    Delete "$INSTDIR\depth_model.onnx.tmp"
    RMDir /r "$INSTDIR\depth_model.onnx.download"
  ${EndIf}
!macroend
