# Installs the published stable release, then this build over it while the
# background service runs, as downloading the installer does. Then removes it
# with its data. Unlike check-installed-windows.ps1, it uses the real data folder,
# so it runs only on a disposable machine.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Run this only on a disposable GitHub Actions runner' }
$installers = @(Get-ChildItem "$env:PAP_BUNDLE_DIR/nsis/*.exe")
if ($installers.Count -ne 1) { throw 'Expected one NSIS installer' }
$previousId = 'org.dstack.private-ai-proxy'
$schemes = @('com.phala.app', $previousId)
$installDir = Join-Path $env:RUNNER_TEMP 'Phala Upgrade Check'
$dataDir = Join-Path $env:APPDATA $previousId
if (Test-Path $installDir) { throw 'The upgrade check directory already exists' }
$desktop = "$installDir\private-ai-proxy-desktop.exe"
$cli = "$installDir\private-ai-proxy.exe"
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'Private AI Proxy'
$uninstallRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'

function Run-Setup($executable, $arguments) {
  $process = Start-Process -FilePath $executable -ArgumentList $arguments -PassThru
  if (!$process.WaitForExit(120000)) {
    & taskkill.exe /PID $process.Id /T /F
    throw "$executable timed out"
  }
  if ($process.ExitCode -ne 0) { throw "$executable failed: $($process.ExitCode)" }
}
function Get-Backend { (& $cli --json status | ConvertFrom-Json).backend }
function Wait-Backend {
  for ($attempt = 0; $attempt -lt 60; $attempt++) {
    $backend = Get-Backend
    if ($backend) { return $backend }
    Start-Sleep -Milliseconds 500
  }
  throw 'The background service did not start'
}
function Get-Command-For($scheme) {
  $key = "HKCU:\Software\Classes\$scheme\shell\open\command"
  if (Test-Path $key) { (Get-Item $key).GetValue('') }
}

$pkg = (Get-Content packaging/linux-repository-url.txt -Raw).Trim()
$feed = Invoke-RestMethod "$pkg/desktop/stable/latest.json"
$target = if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'windows-aarch64' } else { 'windows-x86_64' }
$stable = Join-Path $env:RUNNER_TEMP 'stable-setup.exe'
Invoke-WebRequest $feed.platforms.$target.url -OutFile $stable
try {
  Run-Setup $stable "/S /D=$installDir"
  $app = Start-Process -FilePath $desktop -ArgumentList '--autostart' -PassThru
  $before = Wait-Backend
  & $cli --yes settings set notifications.enabled false | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Could not change a setting of the published release' }
  for ($attempt = 0; $attempt -lt 60; $attempt++) {
    $entry = (Get-ItemProperty $runKey -ErrorAction SilentlyContinue).$runName
    if ($entry) { break }
    Start-Sleep -Milliseconds 500
  }
  if (!$entry) { throw 'The published release did not register Open at Login' }
  Stop-Process -Id $app.Id
  $app.WaitForExit()

  Write-Host "Upgrading $($feed.version) to $env:VERSION with its service running"
  Run-Setup $installers[0].FullName "/S /D=$installDir"
  $after = Wait-Backend
  if ($after.instanceId -eq $before.instanceId -or $after.version -ne $env:VERSION) {
    throw 'The installer did not replace the running background service'
  }
  $entries = @(Get-ChildItem $uninstallRoot | Where-Object { "$($_.GetValue('InstallLocation'))".Trim('"') -eq $installDir })
  if ($entries.Count -ne 1 -or $entries[0].GetValue('DisplayName') -ne 'Phala') { throw "Expected one installed app, found $($entries.Count)" }
  if ((Get-ItemProperty $runKey).$runName -ne $entry) { throw 'The upgrade changed the Open at Login entry' }
  foreach ($scheme in $schemes) {
    if ("$(Get-Command-For $scheme)" -notlike "*$desktop*") { throw "$scheme links do not open the app" }
  }
  $settings = (& $cli --json settings show | ConvertFrom-Json).settings
  if ($settings.notifications.enabled -ne $false) { throw 'The upgrade lost a setting' }

  # The new version's app opens on the same data and service.
  $app = Start-Process -FilePath $desktop -PassThru
  Start-Sleep -Seconds 5
  if ($app.HasExited) { throw 'The upgraded app exited' }
  if ((Get-Backend).instanceId -ne $after.instanceId) { throw 'The upgraded app started another service' }
  Stop-Process -Id $app.Id
  $app.WaitForExit()

  Run-Setup "$installDir\uninstall.exe" "/S /DELETEAPPDATA _?=$installDir"
  if (Test-Path $dataDir) { throw 'Uninstall kept the app data it was asked to delete' }
  foreach ($scheme in $schemes) {
    if (Get-Command-For $scheme) { throw "Uninstall left the $scheme links" }
  }
} finally {
  Get-Process private-ai-proxy-desktop, private-ai-proxy-service -ErrorAction SilentlyContinue |
    Where-Object { "$($_.Path)".StartsWith($installDir) } | Stop-Process -Force
  Remove-Item $stable -ErrorAction SilentlyContinue
}
