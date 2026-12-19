; Installer hooks (bundle.windows.nsis.installerHooks in tauri.conf.json).
;
; Tauri's installer closes the Graffiti app itself, but not the helper programs
; it starts. A running GraffitiRenderer.exe or web_wallpaper.exe locks its file,
; so an update or uninstall would stop with "Error opening file for writing".
; These hooks end the helpers first. Only processes started from this install
; folder are touched, so a development build elsewhere keeps running.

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

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro GRAFFITI_END_HELPERS
!macroend
