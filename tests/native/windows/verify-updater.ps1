param([Parameter(Mandatory = $true)][string]$Updater, [string]$ReleaseZip)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$Updater = (Resolve-Path -LiteralPath $Updater).ProviderPath
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$workspace = Join-Path ([IO.Path]::GetTempPath()) ('SlateRandom smoke ' + [guid]::NewGuid().ToString('N'))
$files = @('resources/app.asar', 'resources/windows/SlateRandom.Privileges.exe', 'resources/windows/SlateRandom.Updater.exe',
    'version', 'locales/en-US.pak', 'locales/zh-CN.pak', 'v8_context_snapshot.bin', 'icudtl.dat', 'resources.pak')
$personal = @('data/roster.json', 'data/.fairness-key', 'data/browser/profile', 'notes.txt', 'other/homework.txt',
    'resources/personal.txt', 'resources/windows/custom.ini', 'locales/extra.txt')

function Write-FixtureFile([string]$Path, [string]$Text) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    [IO.File]::WriteAllText($Path, $Text)
}

function New-ReleaseFixture([string]$Path, [string]$Case) {
    $zip = [IO.Compression.ZipFile]::Open($Path, [IO.Compression.ZipArchiveMode]::Create)
    try {
        $prefix = 'SlateRandom-win32-x64/'
        if ($Case -eq 'wrong-arch') { $prefix = 'SlateRandom-win32-arm64/' }
        # Older Windows PowerShell versions emit backslashes in release ZIPs.
        if ($Case -eq 'success') { $prefix = $prefix.Replace('/', '\') }
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $workspace 'new.exe'), $prefix + 'SlateRandom.exe')
        $entries = $files
        switch ($Case) {
            'traversal' { $entries += 'resources\..\data\roster.json' }
            'data' { $entries += 'data/roster.json' }
            'unknown' { $entries += 'resources/personal.txt' }
            'duplicate' { $entries += 'resources/app.asar' }
            'missing' { $entries = $files | Where-Object { $_ -ne 'resources/app.asar' } }
        }
        foreach ($name in $entries) {
            $member = $prefix + $name
            if ($Case -eq 'success') { $member = $member.Replace('/', '\') }
            $entry = $zip.CreateEntry($member)
            if ($Case -eq 'link' -and $name -eq 'resources/app.asar') { $entry.ExternalAttributes = 0x400 }
            $stream = $entry.Open()
            try {
                $bytes = [Text.Encoding]::UTF8.GetBytes("new $name")
                $stream.Write($bytes, 0, $bytes.Length)
            }
            finally { $stream.Dispose() }
        }
    }
    finally { $zip.Dispose() }
}

function Start-FixtureProcess([string]$FileName, [string]$WorkingDirectory, [string]$CommandLine, [string]$Signal) {
    $start = [Diagnostics.ProcessStartInfo]::new($FileName, $CommandLine)
    $start.WorkingDirectory = $WorkingDirectory
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = $start.StandardErrorEncoding = [Text.UTF8Encoding]::new($false, $true)
    $start.EnvironmentVariables['SLATE_SMOKE_SIGNAL'] = $Signal
    return [Diagnostics.Process]::Start($start)
}

function Read-FixtureLine([Diagnostics.Process]$Process) {
    $line = $Process.StandardOutput.ReadLineAsync()
    if (-not $line.Wait(15000)) { throw 'Timed out waiting for the process handshake.' }
    return $line.Result
}

function Test-PortableUpdate([string]$Case) {
    $folder = Join-Path $workspace $Case
    $live = Join-Path $folder ('Portable ' + [char]0x5ca9)
    $download = Join-Path $folder 'SlateRandom-update-Abcd12'
    $exe = Join-Path $live 'SlateRandom.exe'
    $helper = Join-Path $download 'SlateRandom.Updater.exe'
    $zip = Join-Path $download 'update.zip'
    [void][IO.Directory]::CreateDirectory($download)
    foreach ($name in $files) {
        if ($name -ne 'version') { Write-FixtureFile (Join-Path $live $name) "old $name" }
    }
    foreach ($name in $personal) { Write-FixtureFile (Join-Path $live $name) "keep $name" }
    Copy-Item -LiteralPath (Join-Path $workspace 'old.exe') -Destination $exe
    Copy-Item -LiteralPath $Updater -Destination $helper
    if ($Case -eq 'release') { Copy-Item -LiteralPath $ReleaseZip -Destination $zip }
    else { New-ReleaseFixture $zip $Case }
    $digest = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($Case -eq 'digest') { $digest = '0' * 64 }

    $waitForReady = $Case -in @('success', 'locked', 'no-permission', 'release')
    $restart = $Case -in @('success', 'locked')
    $signalName = 'Local\SlateRandom-' + [guid]::NewGuid().ToString('N')
    $signal = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::ManualReset, $signalName)
    $parent = $worker = $lock = $null
    try {
        if ($Case -eq 'junction') {
            $locales = Join-Path $live 'locales'
            $outside = Join-Path $folder 'external-locales'
            [IO.Directory]::Move($locales, $outside)
            [void](New-Item -ItemType Junction -Path $locales -Target $outside)
        }
        $parent = Start-FixtureProcess $exe $live '--wait' $signalName
        if ((Read-FixtureLine $parent) -cne 'RUNNING') { throw 'Could not start the temporary app.' }
        $parentId = if ($Case -eq 'wrong-pid') { $PID } else { $parent.Id }
        $arguments = '{0} "{1}" "{2}" {3} x64' -f $parentId, $exe, $zip, $digest
        $worker = Start-FixtureProcess $helper $download $arguments $signalName
        $line = Read-FixtureLine $worker
        if ($waitForReady) {
            if ($line -cne 'READY') { throw "$Case failed before READY. $($worker.StandardError.ReadToEnd())" }
            if ($parent.HasExited -or [IO.File]::ReadAllText((Join-Path $live 'resources/app.asar')) -cne 'old resources/app.asar') {
                throw 'The updater changed the running installation before permission.'
            }
            if ($Case -eq 'locked') {
                # The last member stays locked while the updater must undo earlier replacements and a new file.
                $lock = [IO.File]::Open((Join-Path $live 'resources.pak'), 'Open', 'Read', 'None')
            }
            if ($restart) { $worker.StandardInput.WriteLine('INSTALL') }
            $worker.StandardInput.Close()
            $parent.StandardInput.Close()
            if (-not $parent.WaitForExit(5000)) { throw 'The temporary app failed to exit normally.' }
        }
        elseif ($line -ceq 'READY') { throw "$Case was accepted by the updater." }
        if (-not $worker.WaitForExit(15000)) { throw "$Case updater did not finish." }
        if ($lock) { $lock.Dispose() }
        $reason = $worker.StandardError.ReadToEnd()
        if ($Case -eq 'success') {
            if ($worker.ExitCode -ne 0) { throw "Update failed. $reason" }
        }
        elseif ($worker.ExitCode -eq 0 -or [string]::IsNullOrWhiteSpace($reason)) { throw "$Case did not report a failure." }
        if (-not $waitForReady -and $parent.HasExited) { throw "$Case stopped the running app." }
        $edition = if ($Case -eq 'success') { 'new' } else { 'old' }
        $marker = Join-Path $live 'restart.txt'
        if ($restart) {
            if (-not $signal.WaitOne(5000)) { throw "$Case did not restart the app. $reason" }
            $expected = "$edition|$([IO.Path]::GetFullPath($exe))|--slate-updater-cleanup=SlateRandom-update-Abcd12"
            if ($Case -eq 'locked') { $expected += ' --slate-updater-rollback' }
            if ([IO.File]::ReadAllText($marker) -cne $expected) { throw "$Case restarted the wrong executable or used incorrect arguments." }
        }
        elseif ([IO.File]::Exists($marker)) { throw "$Case unexpectedly restarted the app." }
        foreach ($name in $files) {
            $target = Join-Path $live $name
            if ($name -eq 'version' -and $edition -eq 'old') {
                if ([IO.File]::Exists($target)) { throw "$Case left a new file installed." }
            }
            elseif ([IO.File]::ReadAllText($target) -cne "$edition $name") { throw "$Case left an incorrect $name." }
        }
        foreach ($name in $personal) {
            if ([IO.File]::ReadAllText((Join-Path $live $name)) -cne "keep $name") { throw "$Case changed $name." }
        }
        if ([IO.Directory]::GetDirectories($live, '.slate-update-*').Length) { throw "$Case left a swap directory." }
        if ($waitForReady -and [IO.File]::Exists($zip)) { throw "$Case left the download behind." }
        Write-Output "Passed $Case"
    }
    finally {
        if ($lock) { $lock.Dispose() }
        foreach ($process in @($worker, $parent)) {
            if ($null -eq $process) { continue }
            if (-not $process.HasExited) {
                $process.StandardInput.Close()
                [void]$process.WaitForExit(5000)
            }
            $process.Dispose()
        }
        $signal.Dispose()
        if ($Case -eq 'junction' -and [IO.Directory]::Exists($locales)) { [IO.Directory]::Delete($locales) }
    }
}

[void][IO.Directory]::CreateDirectory($workspace)
try {
    $source = Join-Path $workspace 'TemporaryApp.cs'
    Write-FixtureFile $source @'
using System;
using System.IO;
using System.Reflection;
using System.Threading;
class TemporaryApp {
    static void Main(string[] args) {
        if (args.Length == 1 && args[0] == "--wait") {
            Console.WriteLine("RUNNING");
            Console.ReadLine();
            return;
        }
#if OLD
        const string edition = "old";
#else
        const string edition = "new";
#endif
        File.WriteAllText("restart.txt", edition + "|" + Assembly.GetExecutingAssembly().Location + "|" + String.Join(" ", args));
        using (var signal = EventWaitHandle.OpenExisting(Environment.GetEnvironmentVariable("SLATE_SMOKE_SIGNAL"))) signal.Set();
    }
}
'@
    foreach ($edition in @('old', 'new')) {
        $output = Join-Path $workspace "$edition.exe"
        & $compiler /nologo /platform:anycpu /target:exe "/define:$($edition.ToUpperInvariant())" "/out:$output" $source
        if ($LASTEXITCODE -ne 0) { throw 'Failed to build the temporary app.' }
    }
    foreach ($case in @('wrong-pid', 'digest', 'wrong-arch', 'missing', 'traversal', 'data', 'unknown', 'duplicate', 'link', 'junction', 'no-permission', 'locked', 'success')) {
        Test-PortableUpdate $case
    }
    if ($ReleaseZip) { Test-PortableUpdate 'release' }
}
finally {
    [IO.Directory]::Delete($workspace, $true)
}
