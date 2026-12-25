# Runs on a real Windows machine. Helm needs Ubuntu in WSL 2 there.
$env:WSL_UTF8 = 1
$distro = 'Ubuntu-24.04'
$bad = 0
function Say($ok, $text) { if ($ok) { "$([char]0x2714) $text" } else { "$([char]0x2716) $text"; $script:bad = 1 } }
# Send a script with Linux line ends to a shell in Ubuntu.
function InUbuntu($user, $file, $head = '') {
  $text = ($head + (Get-Content -Raw "$PSScriptRoot/$file")).Replace("`r", '')
  $path = Join-Path $env:RUNNER_TEMP $file
  [IO.File]::WriteAllText($path, $text)
  cmd /c "wsl.exe -d $distro -u $user -- bash -l -s < `"$path`""
  return
}
function Answers($seconds) {
  foreach ($i in 1..$seconds) {
    curl.exe -fsS -m 3 http://127.0.0.1:8787/api/health 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { return $true }
    Start-Sleep 1
  }
  return $false
}
wsl --set-default-version 2 | Out-Null
wsl --install -d $distro --no-launch --web-download
InUbuntu root ubuntu-root.sh
Say ($LASTEXITCODE -eq 0) 'Ubuntu runs in WSL 2 with its services'
$vars = "export REPO='$env:GITHUB_REPOSITORY' SHA='$env:GITHUB_SHA' BRANCH='$env:BRANCH'`n"
InUbuntu tester ubuntu-user.sh $vars
Say ($LASTEXITCODE -eq 0) 'Helm installs and starts in Ubuntu'
Say (Answers 20) 'A Windows browser can reach Helm'
$link = Get-ChildItem ([Environment]::GetFolderPath('Startup')) -Filter 'Helm*.lnk' | Select-Object -First 1
Say ($null -ne $link) 'Helm starts with Windows'
Start-Sleep 30
Say (Answers 3) 'Helm keeps running after the last Ubuntu window closes'
wsl --shutdown
Start-Sleep 3
Say (-not (Answers 2)) 'Helm is off after Ubuntu stops'
if ($link) { Invoke-Item $link.FullName; Say (Answers 90) 'Helm comes back at the next Windows sign-in' }
exit $bad
