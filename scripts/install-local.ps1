param(
  [string]$TargetDir = (Join-Path $env:USERPROFILE ".minimax\plugins\commerce-video-studio")
)

$ErrorActionPreference = "Stop"
$SourceDir = Split-Path -Parent $PSScriptRoot

Write-Host "正在安装「带货快拍 (commerce-video-studio)」到 MiniMax Code..." -ForegroundColor Cyan
Write-Host "源目录: $SourceDir"
Write-Host "目标目录: $TargetDir"

if (Test-Path $TargetDir) {
  Remove-Item -Path $TargetDir -Recurse -Force
}
New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

$IncludeItems = @(
  ".minimax-plugin",
  "miniapp",
  "skills",
  "package.json",
  "servers.mcp.json",
  "icon.png",
  "README.md",
  "README.zh-CN.md",
  "LICENSE"
)

foreach ($item in $IncludeItems) {
  $src = Join-Path $SourceDir $item
  if (Test-Path $src) {
    Copy-Item -Path $src -Destination (Join-Path $TargetDir $item) -Recurse -Force
  } else {
    throw "缺少必要文件或目录: $src"
  }
}

Write-Host ""
Write-Host "✅ 安装完成！" -ForegroundColor Green
Write-Host "下一步：重启 MiniMax Code（v3.1.20+），在对话框里直接输入：「打开带货快拍」" -ForegroundColor Yellow
