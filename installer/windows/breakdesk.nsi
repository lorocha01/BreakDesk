; Instalador do BreakDesk para Windows 10/11 (64 bits).
; - Instala o aplicativo e, opcionalmente, o servidor da rede local.
; - Cria as regras do Windows Defender Firewall NA INSTALAÇÃO (um único "Sim" de administrador),
;   para que o Windows nunca mais pergunte sobre o Firewall.
; - Instala o serviço (BreakDeskService.exe): telas de administrador, de bloqueio e de login,
;   reinício e atualização sem pedir administrador. Ver docs/SERVICO.md.
; - Instala o WebView2 se estiver faltando (Windows 10 antigo).
; Gerado por installer/windows/build.sh (que prepara a pasta "staging").

; 64 bits: o serviço abre as atualizações de dentro de System32, e o Windows desvia programas de 32
; bits dessa pasta (o instalador não encontrava o próprio arquivo e saía sem instalar nada).
Target amd64-unicode
ManifestDPIAware true
!define APPNAME "BreakDesk"
!ifndef VERSION
  !define VERSION "0.1.0"
!endif
!define PUBLISHER "BreakDesk"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\BreakDesk"
!define WV2KEY "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

Name "${APPNAME}"
; -DSERVER_DEFAULT: mesmo conteúdo, com a parte do servidor já marcada (para o PC servidor).
!ifdef SERVER_DEFAULT
  OutFile "BreakDesk-Setup-SERVIDOR-${VERSION}.exe"
!else
  OutFile "BreakDesk-Setup-${VERSION}.exe"
!endif
InstallDir "$PROGRAMFILES64\BreakDesk"
InstallDirRegKey HKLM "${UNINSTKEY}" "InstallLocation"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "BreakDesk ${VERSION}"

!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "Sections.nsh"

!define MUI_ICON "staging\breakdesk.ico"
!define MUI_UNICON "staging\breakdesk.ico"
!define MUI_ABORTWARNING
!define MUI_COMPONENTSPAGE_SMALLDESC

!define MUI_WELCOMEPAGE_TITLE "Instalar o BreakDesk"
!define MUI_WELCOMEPAGE_TEXT "O BreakDesk permite acessar e controlar outro computador, sempre com autorização de quem está nele.$\r$\n$\r$\nEste instalador também libera o BreakDesk no Firewall do Windows, para que nenhum aviso de Firewall apareça depois.$\r$\n$\r$\nClique em Próximo para continuar."
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN ""
!define MUI_FINISHPAGE_RUN_FUNCTION AbrirBreakDesk
!define MUI_FINISHPAGE_RUN_TEXT "Abrir o BreakDesk agora"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "PortugueseBR"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=${LANG_PORTUGUESEBR} "ProductName" "BreakDesk"
VIAddVersionKey /LANG=${LANG_PORTUGUESEBR} "FileDescription" "Instalador do BreakDesk"
VIAddVersionKey /LANG=${LANG_PORTUGUESEBR} "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_PORTUGUESEBR} "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_PORTUGUESEBR} "CompanyName" "${PUBLISHER}"
VIAddVersionKey /LANG=${LANG_PORTUGUESEBR} "LegalCopyright" "${PUBLISHER}"

!macro FirewallRule NAME PROGRAM
  ; O Windows cria regras de BLOQUEIO quando alguém recusa o aviso do Firewall, e elas vencem
  ; as de liberação: remove todas as regras deste programa antes de criar as nossas.
  nsExec::Exec 'netsh advfirewall firewall delete rule name=all program="${PROGRAM}"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="${NAME}"'
  nsExec::Exec 'netsh advfirewall firewall add rule name="${NAME}" dir=in action=allow program="${PROGRAM}" enable=yes profile=any'
  nsExec::Exec 'netsh advfirewall firewall add rule name="${NAME}" dir=out action=allow program="${PROGRAM}" enable=yes profile=any'
!macroend

Section "BreakDesk (aplicativo)" SecApp
  SectionIn RO
  ; O Nexo é o nome antigo deste programa. O servidor dele ocupa a mesma porta (8080) e recusa
  ; os aplicativos BreakDesk ("Assinatura inválida").
  ${If} ${FileExists} "$PROGRAMFILES64\Nexo\Desinstalar.exe"
    MessageBox MB_YESNO|MB_ICONQUESTION "O Nexo, versão antiga do BreakDesk, ainda está neste computador e impede o BreakDesk de conectar.$\r$\n$\r$\nRemover o Nexo agora?" /SD IDYES IDNO nexo_fica
    DetailPrint "Removendo o Nexo..."
    ; _?= faz o desinstalador rodar no lugar, para a instalação esperar ele terminar.
    ExecWait '"$PROGRAMFILES64\Nexo\Desinstalar.exe" /S _?=$PROGRAMFILES64\Nexo'
    Delete "$PROGRAMFILES64\Nexo\Desinstalar.exe"
    RMDir "$PROGRAMFILES64\Nexo"
    nexo_fica:
  ${EndIf}
  ; Fecha uma versão aberta para poder substituir os arquivos.
  ${If} ${FileExists} "$INSTDIR\BreakDeskService.exe"
    nsExec::Exec '"$INSTDIR\BreakDeskService.exe" stop'
    nsExec::Exec 'taskkill /IM BreakDeskService.exe /F'
  ${EndIf}
  nsExec::Exec 'taskkill /IM BreakDesk.exe /F'
  SetOutPath "$INSTDIR"
  File "staging\app\BreakDesk.exe"
  File "staging\app\BreakDeskService.exe"
  File "staging\app\*.dll"
  File "staging\breakdesk.ico"

  ; WebView2 (já presente no Windows 11 e no Windows 10 atualizado).
  ReadRegStr $0 HKLM "${WV2KEY}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    DetailPrint "Instalando o Microsoft WebView2..."
    SetOutPath "$PLUGINSDIR"
    File "staging\MicrosoftEdgeWebview2Setup.exe"
    ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install'
    SetOutPath "$INSTDIR"
  ${EndIf}

  DetailPrint "Liberando o BreakDesk no Firewall do Windows..."
  !insertmacro FirewallRule "BreakDesk" "$INSTDIR\BreakDesk.exe"
  !insertmacro FirewallRule "BreakDesk Servico" "$INSTDIR\BreakDeskService.exe"

  CreateDirectory "$SMPROGRAMS\BreakDesk"
  CreateShortcut "$SMPROGRAMS\BreakDesk\BreakDesk.lnk" "$INSTDIR\BreakDesk.exe" "" "$INSTDIR\breakdesk.ico"
  CreateShortcut "$DESKTOP\BreakDesk.lnk" "$INSTDIR\BreakDesk.exe" "" "$INSTDIR\breakdesk.ico"
  CreateShortcut "$SMPROGRAMS\BreakDesk\Desinstalar o BreakDesk.lnk" "$INSTDIR\Desinstalar.exe"

  WriteUninstaller "$INSTDIR\Desinstalar.exe"
  WriteRegStr HKLM "${UNINSTKEY}" "DisplayName" "BreakDesk"
  WriteRegStr HKLM "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINSTKEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKLM "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\breakdesk.ico"
  WriteRegStr HKLM "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINSTKEY}" "UninstallString" '"$INSTDIR\Desinstalar.exe"'
  WriteRegDWORD HKLM "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINSTKEY}" "NoRepair" 1
SectionEnd

!ifdef SERVER_DEFAULT
  !define SERVER_OPT ""
!else
  !define SERVER_OPT "/o"
!endif
Section ${SERVER_OPT} "Servidor BreakDesk (apenas 1 computador da rede)" SecServer
  ; Fecha a janela do servidor em uso (senão ela fica aberta, parada, e segura os arquivos).
  nsExec::Exec 'powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name=$\'cmd.exe$\'\" | Where-Object { $$_.CommandLine -like \"*Iniciar servidor BreakDesk*\" } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }"'
  nsExec::Exec 'powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -like \"$INSTDIR\Servidor\*\" } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }; Start-Sleep -Milliseconds 700"'
  nsExec::Exec 'taskkill /IM breakdesk-relay.exe /F'
  SetOutPath "$INSTDIR\Servidor"
  File /r "staging\server\*.*"
  DetailPrint "Liberando o servidor no Firewall do Windows..."
  !insertmacro FirewallRule "BreakDesk Servidor" "$INSTDIR\Servidor\node\node.exe"
  !insertmacro FirewallRule "BreakDesk Relay" "$INSTDIR\Servidor\breakdesk-relay.exe"
  CreateShortcut "$SMPROGRAMS\BreakDesk\Servidor BreakDesk.lnk" "$INSTDIR\Servidor\Iniciar servidor BreakDesk.bat" "" "$INSTDIR\breakdesk.ico"
  CreateShortcut "$SMPROGRAMS\BreakDesk\Configurar acesso pela internet.lnk" "$INSTDIR\Servidor\Configurar acesso pela internet.bat" "" "$INSTDIR\breakdesk.ico"
  CreateShortcut "$DESKTOP\Servidor BreakDesk.lnk" "$INSTDIR\Servidor\Iniciar servidor BreakDesk.bat" "" "$INSTDIR\breakdesk.ico"
  ; O servidor precisa estar sempre disponível: abre minimizado quando o Windows inicia.
  CreateShortcut "$SMSTARTUP\Servidor BreakDesk.lnk" "$INSTDIR\Servidor\Iniciar servidor BreakDesk.bat" "" "$INSTDIR\breakdesk.ico" 0 SW_SHOWMINIMIZED
SectionEnd


Section "-Serviço e servidor ao final"
  ; Depois de todos os arquivos no lugar: ao iniciar, o serviço pode reabrir o aplicativo.
  DetailPrint "Iniciando o serviço do BreakDesk..."
  nsExec::Exec '"$INSTDIR\BreakDeskService.exe" install'
  Pop $0
  ${If} $0 != 0
    DetailPrint "O serviço não iniciou (código $0). O BreakDesk funciona sem ele, com menos recursos."
  ${EndIf}
  ; Instalado pelo serviço, este instalador roda como SYSTEM: é o serviço que abre o servidor,
  ; na conta do usuário.
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/SERVICE" $2
  ${If} ${Errors}
  ${AndIf} ${SectionIsSelected} ${SecServer}
    Exec '"$WINDIR\explorer.exe" "$INSTDIR\Servidor\Iniciar servidor BreakDesk.bat"'
  ${EndIf}
SectionEnd

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "O BreakDesk requer Windows 64 bits."
    Abort
  ${EndIf}
  SetRegView 64
  ReadRegStr $0 HKLM "${UNINSTKEY}" "InstallLocation"
  ${If} $0 != ""
    StrCpy $INSTDIR $0
  ${EndIf}
  ; Atualização num PC que já é servidor: atualiza o servidor também.
  ${If} ${FileExists} "$INSTDIR\Servidor\iniciar.mjs"
    !insertmacro SelectSection ${SecServer}
  ${EndIf}
FunctionEnd

; Pelo Explorer, para o aplicativo não herdar os direitos de administrador do instalador: aberto
; assim, ele não aceitaria os 2 cliques normais depois.
Function AbrirBreakDesk
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\BreakDesk.exe"'
FunctionEnd

; Atualização automática sem o serviço (/S /UPDATE /R): reabre o aplicativo. Com ele (/S /UPDATE
; /SERVICE), quem reabre é o serviço.
Function .onInstSuccess
  ${GetParameters} $0
  ${GetOptions} $0 "/R" $1
  ${IfNot} ${Errors}
    Call AbrirBreakDesk
  ${EndIf}
FunctionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecApp} "O aplicativo BreakDesk. Instale em todos os computadores."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecServer} "Servidor que entrega os IDs e coloca os computadores em contato. Marque em apenas UM computador da rede (ele precisa ficar ligado). Abre sozinho quando o Windows inicia."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  SetRegView 64
  ; Para e apaga o serviço, com a chave deste computador que ele guardava.
  nsExec::Exec '"$INSTDIR\BreakDeskService.exe" uninstall'
  nsExec::Exec 'taskkill /IM BreakDeskService.exe /F'
  nsExec::Exec 'taskkill /IM BreakDesk.exe /F'
  nsExec::Exec 'powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -like \"$INSTDIR\Servidor\*\" } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }; Start-Sleep -Milliseconds 700"'
  nsExec::Exec 'taskkill /IM breakdesk-relay.exe /F'
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "BreakDesk"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BreakDesk"
  nsExec::Exec 'netsh advfirewall firewall delete rule name="BreakDesk"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="BreakDesk Servico"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="BreakDesk Servidor"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="BreakDesk Relay"'
  Delete "$DESKTOP\BreakDesk.lnk"
  Delete "$DESKTOP\Servidor BreakDesk.lnk"
  Delete "$SMSTARTUP\Servidor BreakDesk.lnk"
  RMDir /r "$SMPROGRAMS\BreakDesk"
  RMDir /r /REBOOTOK "$INSTDIR\Servidor"
  Delete "$INSTDIR\BreakDesk.exe"
  Delete "$INSTDIR\BreakDeskService.exe"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\breakdesk.ico"
  Delete "$INSTDIR\Desinstalar.exe"
  RMDir /REBOOTOK "$INSTDIR"
  DeleteRegKey HKLM "${UNINSTKEY}"
SectionEnd
