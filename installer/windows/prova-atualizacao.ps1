# Depois de publicar: instala uma versão antiga num Windows de verdade e espera ela chegar à nova pelo
# próprio aplicativo, como nos PCs dos usuários. Com -Sozinho, sem nenhum clique; sem ele, clica em
# "Atualizar agora" se o aplicativo pedir.
param([string]$De, [string]$Para, [switch]$Sozinho)
$ErrorActionPreference = 'Stop'
# Esta máquina não pode falar com o servidor de produção.
Add-Content "$env:SystemRoot\System32\drivers\etc\hosts" "`n127.0.0.1 break-desk.duckdns.org"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$raiz = [System.Windows.Automation.AutomationElement]::RootElement
$tudo = [System.Windows.Automation.Condition]::TrueCondition
function Tela {
  $raiz.FindAll('Children', $tudo) | Where-Object { $_.Current.Name -eq 'BreakDesk' } | ForEach-Object { $_.FindAll('Descendants', $tudo) }
}
function Instalada { (Get-ItemProperty 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\BreakDesk' -ErrorAction SilentlyContinue).DisplayVersion }

curl.exe -sSLf -o antiga.exe "https://github.com/$env:GITHUB_REPOSITORY/releases/download/v$De/BreakDesk-Setup-$De.exe"
Start-Process .\antiga.exe -ArgumentList '/S' -Wait
Write-Host "instalada: $(Instalada)"
if ((Instalada) -ne $De) { throw "a versão $De não instalou" }
Start-Process "$env:ProgramFiles\BreakDesk\BreakDesk.exe"
$limite = (Get-Date).AddMinutes(5); $clicou = $false
# Sozinho, ele só instala sem ninguém usando a janela.
if ($Sozinho) { $limite = $limite.AddMinutes(3) }
while ((Get-Date) -lt $limite -and (Instalada) -ne $Para) {
  Start-Sleep 2
  if ($Sozinho) { continue }
  $botao = Tela | Where-Object { try { $_.Current.Name -eq 'Atualizar agora' } catch { $false } } | Select-Object -First 1
  if ($botao -and -not $clicou) {
    try { $botao.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $clicou = $true; Write-Host "clicou $(Get-Date -Format HH:mm:ss)" } catch { Write-Host "$_" }
  }
}
Write-Host "agora: $(Instalada) $(Get-Date -Format HH:mm:ss), com clique: $clicou"
for ($i = 0; $i -lt 60 -and -not ($p = Get-Process BreakDesk -ErrorAction SilentlyContinue); $i++) { Start-Sleep 1 }
Write-Host "aplicativo aberto: $([bool]$p)"
Get-Content "$env:SystemRoot\System32\config\systemprofile\AppData\Local\BreakDesk\servico.log" -Tail 20
if ((Instalada) -ne $Para) { throw "a $De não chegou à $Para" }
if (-not $p) { throw 'o aplicativo não voltou aberto' }
Write-Host "PASS da $De para a $Para"
