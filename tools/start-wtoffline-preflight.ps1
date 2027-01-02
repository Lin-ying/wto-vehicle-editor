param(
    [switch]$NoLaunch,
    [switch]$DryRun,
    [switch]$NoPause,
    [switch]$Force,
    [string]$Launcher
)

$ErrorActionPreference = 'Stop'
$modRoot = Split-Path -Parent $PSScriptRoot
$preflightScript = Join-Path $modRoot 'scripts\preflight-mod-vehicles.mjs'

function Find-LauncherPath {
    param([string]$Preferred)

    if ($Preferred) {
        if (Test-Path -LiteralPath $Preferred -PathType Leaf) {
            return (Resolve-Path -LiteralPath $Preferred).Path
        }
        throw "指定的启动器不存在：$Preferred"
    }
    if ($env:WTO_LAUNCHER) {
        if (Test-Path -LiteralPath $env:WTO_LAUNCHER -PathType Leaf) {
            return (Resolve-Path -LiteralPath $env:WTO_LAUNCHER).Path
        }
        Write-Host "WTO_LAUNCHER 指向的文件不存在：$env:WTO_LAUNCHER" -ForegroundColor Yellow
    }

    $windowProcess = Get-Process -Name 'WTOffline Launcher' -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } |
        Select-Object -First 1
    if ($windowProcess -and $windowProcess.Path) { return $windowProcess.Path }

    $mainProcess = Get-CimInstance Win32_Process -Filter "Name = 'WTOffline Launcher.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=' } |
        Select-Object -First 1
    if ($mainProcess -and $mainProcess.ExecutablePath) { return $mainProcess.ExecutablePath }

    $searchRoots = @()
    foreach ($drive in @(Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue)) {
        if ($drive.Root) { $searchRoots += $drive.Root }
    }
    if ($env:LOCALAPPDATA) { $searchRoots += (Join-Path $env:LOCALAPPDATA 'Programs') }
    if ($env:ProgramFiles) { $searchRoots += $env:ProgramFiles }
    if (${env:ProgramFiles(x86)}) { $searchRoots += ${env:ProgramFiles(x86)} }
    if ($env:USERPROFILE) { $searchRoots += $env:USERPROFILE }

    foreach ($root in $searchRoots) {
        if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
        $folders = Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match 'wtoffline.*launcher' }
        foreach ($folder in $folders) {
            $candidate = Join-Path $folder.FullName 'WTOffline Launcher.exe'
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
    return $null
}

function Test-Node24 {
    param(
        [Parameter(Mandatory = $true)][string]$ExePath,
        [switch]$Electron
    )
    $outFile = Join-Path ([System.IO.Path]::GetTempPath()) ("wto-preflight-version-" + [guid]::NewGuid().ToString('N') + ".out")
    $errFile = $outFile + ".err"
    $previous = $env:ELECTRON_RUN_AS_NODE
    try {
        if ($Electron) {
            $env:ELECTRON_RUN_AS_NODE = '1'
        } else {
            Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        }
        $arguments = @('-e', 'process.stdout.write(process.version)')
        $process = Start-Process -FilePath $ExePath -ArgumentList $arguments -Wait -PassThru -NoNewWindow -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        if ($process.ExitCode -ne 0) { return $false }
        $versionText = Get-Content -LiteralPath $outFile -Encoding UTF8 -ErrorAction SilentlyContinue
        $versionString = (($versionText -join '') + '').Trim()
        if ($versionString -match '^v(\d+)\.') {
            return ([int]$Matches[1] -ge 24)
        }
        return $false
    } catch {
        return $false
    } finally {
        if ($null -eq $previous) {
            Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        } else {
            $env:ELECTRON_RUN_AS_NODE = $previous
        }
        Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-PreflightEntry {
    param(
        [switch]$NoLaunch,
        [switch]$DryRun,
        [switch]$Force,
        [string]$Launcher
    )

    if (-not (Test-Path -LiteralPath $preflightScript -PathType Leaf)) {
        throw "未找到启动前清理脚本：$preflightScript"
    }

    $gameProcess = Get-Process -Name 'aces' -ErrorAction SilentlyContinue
    if ($gameProcess) {
        Write-Host '游戏正在运行（aces.exe）。请先退出游戏，再运行启动前清理。' -ForegroundColor Yellow
        return 1
    }

    $runningLauncher = Get-Process -Name 'WTOffline Launcher' -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } |
        Select-Object -First 1
    $launcherExe = Find-LauncherPath -Preferred $Launcher

    $runtimeExe = $null
    $runtimeIsElectron = $false
    $runtimeProblems = @()

    if ($launcherExe) {
        if (Test-Node24 -ExePath $launcherExe -Electron) {
            $runtimeExe = $launcherExe
            $runtimeIsElectron = $true
        } else {
            $runtimeProblems += '启动器自带的 Node 运行时低于 24。'
        }
    }

    if (-not $runtimeExe) {
        $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($nodeCommand) {
            if (Test-Node24 -ExePath $nodeCommand.Source) {
                $runtimeExe = $nodeCommand.Source
            } else {
                $runtimeProblems += 'PATH 中的 node.exe 低于 24。'
            }
        } else {
            $runtimeProblems += '未在 PATH 中找到 node.exe。'
        }
    }

    if (-not $runtimeExe) {
        $detail = ($runtimeProblems -join ' ')
        throw "没有可用的 Node.js 24+ 运行时。$detail 请更新 WTOffline Launcher，或安装 Node.js 24+；也可以用 node scripts\preflight-mod-vehicles.mjs 手动运行。"
    }

    $outFile = Join-Path ([System.IO.Path]::GetTempPath()) ("wto-preflight-" + [guid]::NewGuid().ToString('N') + ".out")
    $errFile = $outFile + ".err"
    $previous = $env:ELECTRON_RUN_AS_NODE
    try {
        if ($runtimeIsElectron) {
            $env:ELECTRON_RUN_AS_NODE = '1'
        } else {
            Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        }
        $arguments = @('"' + $preflightScript + '"')
        if ($DryRun) { $arguments += '--dry-run' }
        if ($Force) { $arguments += '--force' }
        Write-Host "正在运行启动前清理（$runtimeExe）..." -ForegroundColor Cyan
        $process = Start-Process -FilePath $runtimeExe -ArgumentList $arguments -Wait -PassThru -NoNewWindow -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        $exitCode = $process.ExitCode
        Get-Content -LiteralPath $outFile -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
        Get-Content -LiteralPath $errFile -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ -ForegroundColor Yellow }
    } finally {
        if ($null -eq $previous) {
            Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        } else {
            $env:ELECTRON_RUN_AS_NODE = $previous
        }
        Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
    }

    if ($exitCode -ne 0) {
        Write-Host "启动前清理失败（退出码 $exitCode）。未启动启动器。" -ForegroundColor Red
        return $exitCode
    }

    if ($DryRun) {
        Write-Host '试运行完成：未修改任何文件，也未启动启动器。' -ForegroundColor Green
        return 0
    }

    Write-Host '启动前清理完成。存档中的载具修改保持不变。' -ForegroundColor Green

    if ($NoLaunch) { return 0 }

    if ($runningLauncher) {
        $activated = $false
        try {
            $shell = New-Object -ComObject WScript.Shell
            $activated = $shell.AppActivate([int]$runningLauncher.Id)
            if (-not $activated) { $activated = $shell.AppActivate('WTOffline') }
        } catch {
            $activated = $false
        }
        if ($activated) {
            Write-Host '已把 WTOffline Launcher 切到前台。请点击启动按钮。' -ForegroundColor Cyan
        } else {
            Write-Host 'WTOffline Launcher 已在运行，请切换到它并点击启动按钮。' -ForegroundColor Cyan
        }
        return 0
    }

    if ($launcherExe -and (Test-Path -LiteralPath $launcherExe -PathType Leaf)) {
        Start-Process -FilePath $launcherExe -WorkingDirectory (Split-Path -Parent $launcherExe)
        Write-Host '正在打开 WTOffline Launcher，请点击启动按钮。' -ForegroundColor Cyan
        return 0
    }

    Write-Host '清理完成，但未找到 WTOffline Launcher 可执行文件。请手动打开启动器后点击启动按钮。' -ForegroundColor Yellow
    return 0
}

$exitCode = 0
try {
    $exitCode = Invoke-PreflightEntry -NoLaunch:$NoLaunch -DryRun:$DryRun -Force:$Force -Launcher $Launcher
} catch {
    Write-Host ''
    Write-Host "启动前清理失败：$($_.Exception.Message)" -ForegroundColor Red
    $exitCode = 1
} finally {
    if (-not $NoPause) {
        Write-Host ''
        try { [void](Read-Host '按 Enter 键关闭窗口') } catch { }
    }
}
exit ([int]$exitCode)
