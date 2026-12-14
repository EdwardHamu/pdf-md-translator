$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

if (-not (Test-Path (Join-Path $PSScriptRoot "config.json")) -and $args.Count -eq 0) {
    Write-Host "[提示] 未检测到 config.json，将使用默认/环境变量配置。可先执行: copy config.example.json config.json" -ForegroundColor Yellow
}

& node "src/cli.mjs" "run" @args
exit $LASTEXITCODE
