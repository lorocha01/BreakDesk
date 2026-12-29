# Prova do instalador e do serviço num Windows de verdade (máquina descartável do GitHub Actions).
$ErrorActionPreference = 'Stop'
$falhas = 0
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Conferir($nome, $ok) {
  if ($ok) { Write-Host "PASS $nome" } else { Write-Host "FAIL $nome"; $script:falhas++ }
}
function Esperar($segundos, $teste) {
  for ($i = 0; $i -lt $segundos * 2; $i++) { if (& $teste) { return $true }; Start-Sleep -Milliseconds 500 }
  return $false
}
New-Item -ItemType Directory -Force provas | Out-Null
# Esta máquina não pode falar com o servidor de produção.
Add-Content "$env:SystemRoot\System32\drivers\etc\hosts" "`n127.0.0.1 break-desk.duckdns.org"
query session

$pasta = "$env:ProgramFiles\BreakDesk"
$dados = "$env:SystemRoot\System32\config\systemprofile\AppData\Local\BreakDesk"
$log = "$dados\servico.log"
$instalador = (Get-ChildItem baixado\BreakDesk-Setup-SERVIDOR-*.exe)[0].FullName
$servico = { (Get-Service BreakDesk -ErrorAction SilentlyContinue).Status -eq 'Running' }

Start-Process $instalador -ArgumentList '/S' -Wait
Conferir 'o instalador cria e inicia o serviço' (Esperar 20 $servico)
Conferir 'o serviço abre com o Windows' ((Get-Service BreakDesk -ErrorAction SilentlyContinue).StartType -eq 'Automatic')
Conferir 'o servidor abre' (Esperar 60 { try { (Invoke-RestMethod http://localhost:8080/healthz).ok } catch { $false } })
Conferir 'auxiliar na sessão do usuário' (Esperar 20 { (Get-CimInstance Win32_Process -Filter "Name='BreakDeskService.exe'").CommandLine -match 'helper' })

$p = Start-Process "$pasta\BreakDesk.exe" -PassThru
Start-Sleep 8
Conferir 'o aplicativo abre e continua aberto' (-not $p.HasExited)
if ($p.HasExited) { Get-WinEvent -LogName Application -MaxEvents 30 | Where-Object Id -eq 1000 | Select-Object -First 1 | ForEach-Object Message }
Stop-Process -Name BreakDesk -Force -ErrorAction SilentlyContinue
Start-Sleep 1

# No lugar do aplicativo, porque o serviço só atende o BreakDesk.exe da pasta dele.
Rename-Item "$pasta\BreakDesk.exe" real.exe
Copy-Item baixado\prova.exe "$pasta\BreakDesk.exe"
& "$pasta\BreakDesk.exe"
Conferir 'provas do serviço' ($LASTEXITCODE -eq 0)
Copy-Item baixado\prova.exe "$pasta\Intruso.exe"
$saida = & "$pasta\Intruso.exe" | Select-String 'o serviço responde'
Conferir 'outro programa é recusado' ("$saida" -match 'FAIL')
Remove-Item "$pasta\Intruso.exe", "$pasta\BreakDesk.exe"
Rename-Item "$pasta\real.exe" BreakDesk.exe

# A tela de login: aqui não dá para sair do Windows, então o mesmo programa roda como SYSTEM na
# sessão 0, que também não tem usuário.
schtasks /Create /F /TN ProvaLogin /SC ONCE /ST 00:00 /RU SYSTEM /TR "`"$pasta\BreakDeskService.exe`" login" | Out-Null
schtasks /Run /TN ProvaLogin | Out-Null
Conferir 'a tela de login se registra no servidor' (Esperar 30 { (Get-Content $log -Raw -ErrorAction SilentlyContinue) -match 'signaling (connected|ready|online)' })
schtasks /End /TN ProvaLogin | Out-Null
schtasks /Delete /F /TN ProvaLogin | Out-Null

# Atualização: o instalador comum como SYSTEM e na pasta do serviço, do jeito que ele faz, e confere
# quem volta aberto. A pasta importa: fica em System32, que o Windows esconde de programas de 32 bits.
New-Item -ItemType Directory -Force "$dados\atualizacao" | Out-Null
$instalador = (Copy-Item (Get-ChildItem baixado\BreakDesk-Setup-[0-9]*.exe)[0] "$dados\atualizacao" -PassThru).FullName
$sessao = (Get-Process -Id $PID).SessionId
schtasks /Create /F /TN ProvaAtualiza /SC ONCE /ST 00:00 /RU SYSTEM /TR "cmd /c echo $sessao >`"$dados\reabrir.json`" & `"$instalador`" /S /UPDATE /SERVICE" | Out-Null
$antes = Get-Date
schtasks /Run /TN ProvaAtualiza | Out-Null
Start-Sleep 5
Conferir 'a atualização instala' (Esperar 60 { (Get-Item "$pasta\BreakDeskService.exe").CreationTime -gt $antes -or (Get-Item "$pasta\Desinstalar.exe").LastWriteTime -gt $antes })
Conferir 'a atualização termina' (Esperar 90 { (schtasks /Query /TN ProvaAtualiza /FO CSV | ConvertFrom-Csv).Status -notmatch 'Running|execu' })
Conferir 'o serviço volta depois dela' (Esperar 20 $servico)
$app = { Get-CimInstance Win32_Process -Filter "Name='BreakDesk.exe'" }
Conferir 'o aplicativo volta aberto' (Esperar 30 { & $app })
function Dono($processo) { if ($processo) { (Invoke-CimMethod $processo -MethodName GetOwner).User } }
$dono = Dono (& $app | Select-Object -First 1)
Write-Host "  dono do aplicativo: $dono"
Conferir 'com os direitos do usuário, não os do sistema' ($dono -eq $env:USERNAME)
Conferir 'o servidor volta aberto' (Esperar 60 { try { (Invoke-RestMethod http://localhost:8080/healthz).ok } catch { $false } })
$node = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object ExecutablePath -like "$pasta*" | Select-Object -First 1
Conferir 'o servidor é outro, aberto depois da atualização' ($node.CreationDate -gt $antes)
Conferir 'o servidor é do usuário' ((Dono $node) -eq $env:USERNAME)
Start-Sleep 5
# Como administrador (o caso desta máquina) a entrada vai para HKLM; para os demais, HKCU.
$run = 'HKCU', 'HKLM' | ForEach-Object { (Get-ItemProperty "${_}:\Software\Microsoft\Windows\CurrentVersion\Run" -ErrorAction SilentlyContinue).BreakDesk }
Write-Host "  abre com o Windows: $run"
Conferir 'o aplicativo passa a abrir com o Windows' ("$run" -match 'BreakDesk.exe --minimized')
$conf = Get-Content "$dados\computador.json" -Raw -ErrorAction SilentlyContinue
Conferir 'o aplicativo configurou o serviço' ($conf -and $conf -notmatch '"Prova"')
Copy-Item "$env:APPDATA\br.com.breakdesk.app\breakdesk.log" provas -ErrorAction SilentlyContinue
Copy-Item $log provas -ErrorAction SilentlyContinue

function Bloqueados($navegador) {
  $k = Get-Item "HKLM:\SOFTWARE\Policies\$navegador" -ErrorAction SilentlyContinue
  if ($k) { $k.GetValueNames() | ForEach-Object { $k.GetValue($_) } }
}
$listas = 'Google\Chrome\URLBlocklist', 'Microsoft\Edge\URLBlocklist', 'Mozilla\Firefox\WebsiteFilter\Block'
Conferir 'os sites bloqueados continuam depois da atualização' (-not ($listas | Where-Object { "$(Bloqueados $_)" -notmatch 'fica\.example\.com' }))

Start-Process "$pasta\Desinstalar.exe" -ArgumentList '/S' -Wait
Conferir 'a desinstalação apaga o serviço' (Esperar 30 { -not (Get-Service BreakDesk -ErrorAction SilentlyContinue) })
Conferir 'e a chave que ele guardava' (Esperar 10 { -not (Test-Path $dados) })
Conferir 'e libera os sites' (-not ($listas | Where-Object { "$(Bloqueados $_)" -match 'fica\.example\.com' }))
Conferir 'menos os que a empresa bloqueou' ("$(Bloqueados $listas[0])" -match 'da-empresa')
Get-Content provas\breakdesk.log -ErrorAction SilentlyContinue
if ($falhas) { throw "$falhas falha(s)" }
