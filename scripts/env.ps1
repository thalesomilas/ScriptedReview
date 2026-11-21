# Dot-source to put the portable Node on PATH:  . .\scripts\env.ps1
$env:Path = (Join-Path $PSScriptRoot '..\.tools\node-v24.22.3-win-x64') + ';' + $env:Path
