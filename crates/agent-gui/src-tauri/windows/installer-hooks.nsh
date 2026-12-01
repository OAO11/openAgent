; NSIS installer hooks for the openAgent Windows bundle.
!include "${__FILEDIR__}\shortcut-icons.nsh"

; The stock 2.11.4 template includes utils.nsh before this file, and expands
; CheckIfAppIsRunning in both Install and Uninstall. Replace the macro itself:
; there must never be a by-name kill after our check, even on a process race.
!macroundef CheckIfAppIsRunning
!macro CheckIfAppIsRunning executableName productName
  ; A global NSIS label lets the installer's GUI init call this same check.
  ; At hook include time MAINBINARYNAME and ADDITIONALPLUGINSPATH aren't set.
  !ifndef __UNINSTALL__
    Call :.OpenAgentCheckRunning
    Goto openagent_after_check
    .OpenAgentCheckRunning:
  !endif
  Push $0
  nsis_tauri_utils::FindProcessCurrentUser "${executableName}"
  Pop $0
  ${If} $0 != 1
    DetailPrint 'Close all running copies of ${executableName} (including previews), then try again.'
    MessageBox MB_OK|MB_ICONEXCLAMATION 'Close all running copies of ${executableName} (including previews), then try again. No process was stopped.' /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  Pop $0
  !ifndef __UNINSTALL__
    Return
    openagent_after_check:
  !endif
!macroend

; Interactive/passive maintenance pages can run an older uninstaller before
; reaching Section Install. Silent installs do not display those pages.
!define MUI_CUSTOMFUNCTION_GUIINIT OpenAgentCheckBeforeMaintenance
Function OpenAgentCheckBeforeMaintenance
  Call :.OpenAgentCheckRunning
FunctionEnd

; Installed builds own $INSTDIR\data, not the independent preview's AppData.
Var OpenAgentDeleteAppData
!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $OpenAgentDeleteAppData $DeleteAppDataCheckboxState
  Push $0
  ClearErrors
  ${GetOptions} $CMDLINE "/DELETEAPPDATA" $0
  ${IfNot} ${Errors}
    StrCpy $OpenAgentDeleteAppData 1
  ${EndIf}
  ClearErrors
  Pop $0
  StrCpy $DeleteAppDataCheckboxState 0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $OpenAgentDeleteAppData = 1
  ${AndIf} $UpdateMode <> 1
    Push $1
    ; Retry a few times in case handles are released slightly late.
    StrCpy $1 0
    openagent_rmdir_retry:
      RMDir /r "$INSTDIR\data"
      ${IfNot} ${FileExists} "$INSTDIR\data"
        Goto openagent_rmdir_done
      ${EndIf}
      IntOp $1 $1 + 1
      ${If} $1 < 5
        Sleep 500
        Goto openagent_rmdir_retry
      ${EndIf}
      DetailPrint 'Could not remove "$INSTDIR\data": files may still be in use.'
      MessageBox MB_OK|MB_ICONEXCLAMATION 'openAgent was uninstalled, but some application data could not be deleted from "$INSTDIR\data". Close programs using these files and remove the remaining directory manually.' /SD IDOK
      SetErrorLevel 1
    openagent_rmdir_done:
    ; The stock uninstaller tried this before our data cleanup. Remove only an empty root.
    RMDir "$INSTDIR"
    Pop $1
  ${EndIf}
!macroend
