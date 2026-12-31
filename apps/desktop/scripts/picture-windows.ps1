# Pictures of the desktop app's Chat with its sample data, light and dark:
#   scripts/picture-windows.ps1 <directory for pictures>
# For a disposable Windows only: it starts the app's service and changes the system's appearance.
param([Parameter(Mandatory)][string]$Shots)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location (Join-Path $PSScriptRoot '..')
New-Item -ItemType Directory -Force $Shots | Out-Null
Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes

node scripts/bundle-sidecars.mjs --debug --with-chat
$app = Start-Process nsh -ArgumentList 'run', 'AppWithChat.tsx' -NoNewWindow -PassThru

function Find([string]$name, [int]$seconds = 20) {
  $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $name)
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    $found = [Windows.Automation.AutomationElement]::RootElement.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
    if ($found) { return $found }
    if ($app.HasExited) { throw 'the app ended' }
    Start-Sleep 1
  }
  throw "no '$name' on screen"
}
function Press([string]$name) {
  (Find $name).GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
  Start-Sleep 1
}
function Picture([string]$name) {
  $screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bitmap = [Drawing.Bitmap]::new($screen.Width, $screen.Height)
  [Drawing.Graphics]::FromImage($bitmap).CopyFromScreen($screen.Location, [Drawing.Point]::Empty, $screen.Size)
  $bitmap.Save((Join-Path $Shots "$name.png"))
}

try {
  # The first start compiles the program that opens the window, for about ten minutes on a small machine.
  Find 'New chat' 2400 | Out-Null
  $theme = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
  foreach ($light in 1, 0) {
    Set-ItemProperty $theme AppsUseLightTheme $light -Type DWord
    Set-ItemProperty $theme SystemUsesLightTheme $light -Type DWord
    # Tells the windows that are open.
    rundll32.exe 'user32.dll,UpdatePerUserSystemParameters'
    Start-Sleep 5
    Picture "chat-$(if ($light) { 'light' } else { 'dark' })"
  }
  Press 'Account: Alex Chen, Pro, Personal'
  Press 'Settings'
  Picture 'settings'
  Press 'Chat'
  Picture 'settings-chat'
} catch {
  # What ran and which windows were open, for whoever looks into it.
  Get-Process | Where-Object StartTime -ge $app.StartTime | Format-Table Id, ProcessName, Responding, MainWindowTitle | Out-Host
  [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition) |
    ForEach-Object { "$($_.Current.ProcessId) $($_.Current.ClassName) '$($_.Current.Name)' $($_.Current.BoundingRectangle)" } | Out-Host
  Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 2; StartTime = $app.StartTime } -ErrorAction SilentlyContinue | Select-Object -First 5 | Format-List TimeCreated, Message | Out-Host
  throw
} finally {
  Picture 'last'
  Stop-Process -Id $app.Id -Force -ErrorAction SilentlyContinue
}
