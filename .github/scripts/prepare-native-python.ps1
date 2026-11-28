param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$Version
)

# 仅在临时 GitHub 托管 runner 中准备原生安装测试；不用于用户机器。
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Native Python baseline preparation requires a GitHub-hosted runner.'
}
$series = ($Version -split '\.')[0..1] -join '.'
$uninstallRoots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($root in $uninstallRoots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $entries = Get-ChildItem -LiteralPath $root | Get-ItemProperty |
        Where-Object { $_.DisplayName -match "^Python $([regex]::Escape($series))\.\d+ \(64-bit\)$" }
    foreach ($entry in $entries) {
        $command = if ($entry.QuietUninstallString) { $entry.QuietUninstallString } else { $entry.UninstallString }
        if ($command -notmatch '^"([^\"]+)"\s+(.+)$') {
            throw "Cannot parse the native Python uninstaller for $series."
        }
        $executable = $Matches[1]
        $arguments = $Matches[2]
        if ($arguments -notmatch '(?i)/quiet\b') { $arguments += ' /quiet' }
        $process = Start-Process -FilePath $executable -ArgumentList $arguments -Wait -PassThru
        if ($process.ExitCode -notin @(0, 1605, 3010)) {
            throw "Native Python uninstall failed with exit code $($process.ExitCode)."
        }
    }
}

# 托管工具缓存也会登记 PythonCore，但未必注册完整安装器。只释放本矩阵系列的登记，
# 保留缓存目录和其他 Python 版本，防止生产代码正确的“已有安装保护”阻塞干净安装测试。
foreach ($root in @('HKCU:\Software\Python\PythonCore', 'HKLM:\Software\Python\PythonCore')) {
    $key = Join-Path $root $series
    if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse -Force }
}
