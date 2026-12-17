#Requires -Version 7.0
[CmdletBinding()]
param(
    [string] $RepoPath = (Join-Path $PSScriptRoot '../../../RedMeridian'),
    [ValidateSet('exploration', 'test-selection')][string] $Task = 'exploration',
    [ValidateNotNullOrEmpty()][string] $Model = 'gpt-6.2-sol',
    [ValidateRange(1, 20)][int] $Pairs = 2,
    [ValidateRange(6000, 100000)][int] $ExploreMaxChars,
    [ValidateRange(1, 2147483647)][int] $MaxTokens = 50000,
    [ValidateRange(5, 3600)][int] $TimeoutSeconds = 300,
    [string] $OutputDirectory,
    [switch] $CheckOnly
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$testSelection = $Task -eq 'test-selection'
if ($testSelection -and !$PSBoundParameters.ContainsKey('RepoPath')) {
    $RepoPath = Join-Path $PSScriptRoot '../../node_modules/.cache/red-meridian-benchmark-505d184/snapshot'
}
$repo = (Resolve-Path -LiteralPath $RepoPath).ProviderPath
$codex = (Get-Command codex -CommandType Application | Select-Object -First 1).Source
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$monitor = Join-Path $PSScriptRoot 'codex-monitor.mjs'
$prompt = 'Find where timed construction starts and completes, and identify the closest test. If the CodeGraph MCP explore tool is available, call it first to locate the construction flow. Use repository reads for missing details or if the tool is unavailable. Cite file paths and method names. Do not edit files or run tests.'
$required = @('Construction.cs', 'CompleteConstruction', 'TimedConstruction')
$prompts = @{ on = $prompt; off = $prompt }
$cap = if ($PSBoundParameters.ContainsKey('ExploreMaxChars')) { $ExploreMaxChars }
$fixtureDiff = $null
$commit = git -C $repo rev-parse --verify HEAD
if ($LASTEXITCODE -ne 0) { throw 'Red Meridian must be a Git checkout.' }

if ($testSelection) {
    if ($null -ne $cap) { throw 'The explore budget applies only to the exploration benchmark.' }
    if ($commit -cnotlike '505d184*') { throw 'Test selection uses the prepared Red Meridian fixture at 505d184.' }
    $fixtureDiff = (git -C $repo diff --no-ext-diff HEAD -- Source/Domain/Construction.cs) -join "`n"
    if ($LASTEXITCODE -ne 0 -or $fixtureDiff -cnotmatch '(?m)^\+ +if \(construction\.Count == 0\) return; // Benchmark probe$') {
        throw 'The prepared CompleteConstruction change is missing from the fixture.'
    }
    $selector = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../dist/bin/codegraph.js')).ProviderPath
    $command = "node '$($selector.Replace("'", "''"))' select-tests --base HEAD --depth 5 --limit 3"
    $prompt = 'Inspect the working-tree diff against HEAD. Which test should be run first for the change? Name the test and its file, and cite the changed method and one relevant assertion or behavior. Do not edit files or run tests.'
    $required = @('Tests/Program.cs', 'CompleteConstruction', 'TimedConstruction')
    $prompts = @{
        off = "$prompt Use Git and repository reads only for this task."
        on = "$prompt First run this PowerShell command from the current directory and use its evidence: $command"
    }
}

function Assert-Target {
    $current = git -C $repo rev-parse --verify HEAD
    if ($LASTEXITCODE -ne 0 -or $current -ne $commit) {
        throw 'Red Meridian HEAD changed during setup or execution.'
    }
    $changes = git -C $repo status --porcelain
    if ($LASTEXITCODE -ne 0) { throw 'Could not verify the working tree.' }
    if ($testSelection) {
        if (@($changes).Count -ne 1 -or $changes -cne ' M Source/Domain/Construction.cs') {
            throw 'The fixture must contain only the unstaged Construction.cs probe.'
        }
        $diff = (git -C $repo diff --no-ext-diff HEAD -- Source/Domain/Construction.cs) -join "`n"
        if ($LASTEXITCODE -ne 0 -or $diff -cne $fixtureDiff) { throw 'The fixture diff changed during the benchmark.' }
    } elseif ($changes) {
        throw 'Use a clean Red Meridian checkout so each run sees the same source.'
    }
}

Assert-Target
if (!(Test-Path -LiteralPath (Join-Path $repo '.codegraph/codegraph.db') -PathType Leaf)) {
    throw 'Index this Red Meridian checkout with CodeGraph before running the benchmark.'
}
if ($testSelection) {
    $evidence = & $node $selector select-tests --path $repo --base HEAD --depth 5 --limit 3
    if ($LASTEXITCODE -ne 0) { throw 'The local test selector failed its fixture check.' }
    $selection = $evidence | ConvertFrom-Json
    if ($selection.changed.Count -ne 1 -or $selection.changed[0].symbols.name -cnotcontains 'CompleteConstruction' -or
        $selection.candidates[0].name -cne 'TimedConstruction' -or !$selection.candidates[0].assertions.Count) {
        throw 'The fixture selector could not verify CompleteConstruction and rank TimedConstruction first.'
    }
}
if (Get-Command -Name agent-tooler, codegraph -CommandType Application -ErrorAction SilentlyContinue) {
    throw 'A standalone Agent Tooler or CodeGraph CLI is on PATH. Use a terminal without either on PATH for both arms.'
}

$sessionConfig = [ordered]@{
    'approval_policy' = 'never'
    'features.memories' = $false
    'memories.use_memories' = $false
    'memories.generate_memories' = $false
    'history.persistence' = 'none'
}
if ($testSelection) {
    # Windows Codex runs shell commands under a sandbox identity. Trust the
    # verified benchmark checkout for these invocations only.
    $sessionConfig['shell_environment_policy.set.GIT_CONFIG_COUNT'] = '1'
    $sessionConfig['shell_environment_policy.set.GIT_CONFIG_KEY_0'] = 'safe.directory'
    $sessionConfig['shell_environment_policy.set.GIT_CONFIG_VALUE_0'] = $repo.Replace('\', '/')
    $sessionConfig['shell_environment_policy.set.GIT_OPTIONAL_LOCKS'] = '0'
}
$sessionArgs = @(foreach ($entry in $sessionConfig.GetEnumerator()) {
    '-c'
    '{0}={1}' -f $entry.Key, (ConvertTo-Json -InputObject $entry.Value -Compress)
})
$armConfig = @{
    off = $sessionArgs + @('-c', 'mcp_servers.codegraph.enabled=false', '-c', 'mcp_servers.codegraph.required=false')
    on = $sessionArgs + @('-c', 'mcp_servers.codegraph.enabled=true',
        '-c', 'mcp_servers.codegraph.required=true', '-c', 'mcp_servers.codegraph.startup_readiness="connection"')
}
if ($testSelection) {
    $armConfig.on = $armConfig.off
} elseif ($null -eq $cap) {
    # The normal client can share an existing writer. Forcing direct mode here
    # makes the server exit before initialize when a daemon owns the index.
    $armConfig.on += @('-c', 'mcp_servers.codegraph.env.CODEGRAPH_NO_DAEMON="0"')
} else {
    # A running daemon retains the environment it was started with. Direct
    # mode is needed for an explicit experiment-specific response budget.
    $armConfig.on += @('-c', 'mcp_servers.codegraph.env.CODEGRAPH_NO_DAEMON="1"')
    $armConfig.on += @('-c', ('mcp_servers.codegraph.env.CODEGRAPH_EXPLORE_MAX_CHARS="{0}"' -f $cap))
    $writerPath = Join-Path $repo '.codegraph/writer.pid'
    if (Test-Path -LiteralPath $writerPath -PathType Leaf) {
        $writer = Get-Content -Raw -LiteralPath $writerPath | ConvertFrom-Json
        if ($writer.pid -gt 0 -and (Get-Process -Id $writer.pid -ErrorAction SilentlyContinue)) {
            throw "A capped run needs its own CodeGraph writer. Close the CodeGraph session for this checkout or let its daemon go idle (PID $($writer.pid)), then retry."
        }
    }
}

Push-Location -LiteralPath $repo
try {
    $codexVersion = (& $codex --version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the Codex CLI version.' }
    foreach ($arm in @('off', 'on')) {
        $config = $armConfig[$arm]
        $catalog = & $codex @config mcp list --json
        if ($LASTEXITCODE -ne 0) { throw "Could not read the Codex MCP configuration for $arm." }
        $server = ($catalog | ConvertFrom-Json) | Where-Object name -CEQ 'codegraph'
        $expectedEnabled = !$testSelection -and $arm -eq 'on'
        if (($expectedEnabled -and @($server).Count -ne 1) -or [bool]$server.enabled -ne $expectedEnabled) {
            throw "CodeGraph MCP is not configured as expected for $arm. Register the server as 'codegraph' first."
        }
        if ($expectedEnabled) {
            $effectiveCap = $server.transport.env.CODEGRAPH_EXPLORE_MAX_CHARS ?? $env:CODEGRAPH_EXPLORE_MAX_CHARS
            $serverRoot = $server.transport.cwd ?? $repo
            $serverArgs = @($server.transport.args)
            for ($i = 0; $i -lt $serverArgs.Count; $i++) {
                if ($serverArgs[$i] -in '--path', '-p') {
                    $serverRoot = [IO.Path]::GetFullPath($serverArgs[$i + 1], $serverRoot)
                    break
                }
                if ($serverArgs[$i] -match '^--path=(.+)$') {
                    $serverRoot = [IO.Path]::GetFullPath($Matches[1], $serverRoot)
                    break
                }
            }
            if ((Resolve-Path -LiteralPath $serverRoot).ProviderPath -ne $repo) {
                throw "The CodeGraph server is configured to read '$serverRoot' instead of '$repo'."
            }
            if ($null -ne $cap -and $effectiveCap -ne [string]$cap) {
                throw 'The CodeGraph server did not receive the requested explore budget.'
            }
        }
    }
}
finally {
    Pop-Location
}

if ($CheckOnly) {
    Write-Host "Preflight passed for $commit with $codexVersion and model $Model."
    return
}

if (!$OutputDirectory) {
    $OutputDirectory = Join-Path ([IO.Path]::GetTempPath()) "red-meridian-ab-$([guid]::NewGuid().ToString('N'))"
}
if (Test-Path -LiteralPath $OutputDirectory) { throw "Output directory already exists: $OutputDirectory" }
$output = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
$manifest = [ordered]@{
    task = $Task; repoPath = $repo; commit = $commit; model = $Model; codexVersion = $codexVersion
    pairs = $Pairs; exploreMaxChars = $cap; configuredExploreMaxChars = $effectiveCap; maxTokens = $MaxTokens
    codegraphMode = if ($testSelection) { 'selector-cli' } elseif ($null -eq $cap) { 'shared-daemon' } else { 'direct' }
    timeoutSeconds = $TimeoutSeconds; prompt = $prompt; prompts = $prompts; requiredMatches = $required
    fixtureDiff = $fixtureDiff; ephemeral = $true; sessionConfig = $sessionConfig; codegraphRequiredOnStartup = !$testSelection
}
$manifest | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'manifest.json') -Encoding utf8
Write-Host "Reports: $output"

$runs = [Collections.Generic.List[object]]::new()
$deltas = [Collections.Generic.List[object]]::new()
for ($pair = 1; $pair -le $Pairs; $pair++) {
    $order = if ($pair % 2 -eq 1) { 'on', 'off' } else { 'off', 'on' }
    $pairRuns = @{}
    foreach ($arm in $order) {
        Assert-Target
        $prefix = Join-Path $output ('pair-{0:D2}-{1}' -f $pair, $arm)
        $rawPath = "$prefix.jsonl"
        $stderrPath = "$prefix.stderr.log"
        Write-Host "Pair $pair/$Pairs, CodeGraph $arm"

        $process = [Diagnostics.Process]::new()
        $process.StartInfo.FileName = $codex
        $process.StartInfo.WorkingDirectory = $repo
        $process.StartInfo.UseShellExecute = $false
        $process.StartInfo.RedirectStandardOutput = $true
        $process.StartInfo.RedirectStandardError = $true
        $process.StartInfo.RedirectStandardInput = $true
        $process.StartInfo.CreateNoWindow = $true
        $execArgs = $armConfig[$arm] + @(
            'exec', '--json', '--ephemeral', '--sandbox', 'read-only',
            '--cd', $repo, '--model', $Model, $prompts[$arm]
        )
        foreach ($arg in $execArgs) { $process.StartInfo.ArgumentList.Add($arg) }

        $stdoutFile = [IO.File]::Create($rawPath)
        $stderrFile = [IO.File]::Create($stderrPath)
        try {
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $null = $process.Start()
            $copyOut = $process.StandardOutput.BaseStream.CopyToAsync($stdoutFile)
            $copyErr = $process.StandardError.BaseStream.CopyToAsync($stderrFile)
            $process.StandardInput.Close()
            $timedOut = !$process.WaitForExit($TimeoutSeconds * 1000)
            if ($timedOut) {
                if (!$process.HasExited) { $process.Kill($true) }
                $process.WaitForExit()
            }
            $clock.Stop()
            $processExit = $process.ExitCode
            $null = $copyOut.GetAwaiter().GetResult()
            $null = $copyErr.GetAwaiter().GetResult()
        }
        finally {
            $process.Dispose()
            $stdoutFile.Dispose()
            $stderrFile.Dispose()
        }

        $mcpArm = if ($testSelection) { 'off' } else { $arm }
        $phase = if ($testSelection) { 'validation' } else { 'exploration' }
        $replayArgs = @('report', '--phase', $phase, '--log', $rawPath,
            '--codegraph-arm', $mcpArm, '--max-tokens', [string]$MaxTokens)
        foreach ($text in $required) { $replayArgs += @('--require', $text) }
        $replay = & $node $monitor @replayArgs
        if (!$replay) { throw "The replay could not produce a report. See $rawPath and $stderrPath." }
        $report = $replay | ConvertFrom-Json
        $report.requestedModel = $Model
        $report.elapsedMs = $clock.ElapsedMilliseconds
        $report.processExitCode = $processExit
        $report.stderrBytes = (Get-Item -LiteralPath $stderrPath).Length
        $report.timedOut = $timedOut
        $report.checks.processSucceeded = !$timedOut -and $processExit -eq 0
        $report | Add-Member -NotePropertyName 'targetCommit' -NotePropertyValue $commit
        $report | Add-Member -NotePropertyName 'benchmarkArm' -NotePropertyValue $arm
        $selectorCalls = 0
        $selectorSucceeded = 0
        $valid = $report.checks.completed -and $report.checks.validJsonLines -and
            $report.checks.usageAvailable -and $report.checks.processSucceeded -and
            $report.checks.codegraphArmMatches -and $report.streamErrors -eq 0 -and
            $report.unfinishedItems -eq 0 -and $report.checks.requiredMatches -notcontains $false

        # List only tool names and sizes in the report. Raw source and tool
        # arguments stay in the local JSONL.
        $calls = @(foreach ($line in [IO.File]::ReadLines($rawPath)) {
            if ($line -notmatch 'mcp_tool_call|select-tests') { continue }
            try { $event = ConvertFrom-Json -InputObject $line -ErrorAction Stop } catch { continue }
            if ($testSelection -and $event.type -ceq 'item.completed' -and
                $event.item.type -ceq 'command_execution' -and $event.item.command -match 'codegraph(?:\.js|\.exe)?\b.*\bselect-tests\b') {
                $selectorCalls++
                if ($event.item.exit_code -eq 0 -and $event.item.aggregated_output -cmatch '"name"\s*:\s*"TimedConstruction"') {
                    $selectorSucceeded++
                }
            }
            if ($event.type -cne 'item.completed' -or
                $event.item.type -cne 'mcp_tool_call' -or $event.item.server -cne 'codegraph') { continue }
            $resultBytes = if ($null -eq $event.item.result) { 0 } else {
                [Text.Encoding]::UTF8.GetByteCount((ConvertTo-Json -InputObject $event.item.result -Depth 100 -Compress))
            }
            [pscustomobject]@{ tool = $event.item.tool; status = $event.item.status; resultBytes = $resultBytes }
        })
        if ($testSelection) {
            $selectorMatches = if ($arm -eq 'on') { $selectorSucceeded -gt 0 } else { $selectorCalls -eq 0 }
            $report | Add-Member -NotePropertyName 'selectorCalls' -NotePropertyValue @{ attempted = $selectorCalls; succeeded = $selectorSucceeded }
            $report.checks | Add-Member -NotePropertyName 'selectorArmMatches' -NotePropertyValue $selectorMatches
            $valid = $valid -and $selectorMatches
        }
        $report.passed = $valid -and $report.checks.withinTokenBudget
        $report | Add-Member -NotePropertyName 'codegraphToolResults' -NotePropertyValue $calls
        $report | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath "$prefix-report.json" -Encoding utf8

        $row = [pscustomobject][ordered]@{
            pair = $pair; arm = $arm; valid = $valid; withinTokenBudget = $report.checks.withinTokenBudget
            totalTokens = $report.totalTokens; uncachedInputTokens = $report.uncachedInputTokens
            cachedInputTokens = $report.usage.cached_input_tokens; outputTokens = $report.usage.output_tokens
            elapsedMs = $report.elapsedMs; codegraphCalls = $report.codegraphCalls.attempted
            selectorCalls = $selectorCalls
            shellReads = [int]$report.activity.repository_read_command.count
            toolResultBytes = [long](($report.activity.PSObject.Properties |
                Where-Object Name -In 'codegraph', 'other_mcp', 'repository_read_command', 'test_command', 'other_command' |
                ForEach-Object { $_.Value.resultBytes } | Measure-Object -Sum).Sum)
        }
        $runs.Add($row)
        $runs | Export-Csv -LiteralPath (Join-Path $output 'runs.csv') -NoTypeInformation -Encoding utf8
        if (!$valid) {
            $reason = if (!$report.checks.processSucceeded) {
                "Codex exited with code $processExit (timed out: $timedOut)."
            } elseif (!$report.checks.codegraphArmMatches) {
                "CodeGraph $arm check failed: $($report.codegraphCalls.attempted) attempted, $($report.codegraphCalls.succeeded) succeeded."
            } elseif ($testSelection -and !$selectorMatches) {
                "Test selector $arm check failed: $selectorCalls attempted, $selectorSucceeded returned the expected candidate."
            } else {
                'The run failed a completion, usage, trace, or answer check.'
            }
            throw "$reason See $prefix-report.json and $stderrPath."
        }
        Assert-Target
        $pairRuns[$arm] = $row
    }

    $off = $pairRuns.off
    $on = $pairRuns.on
    $deltas.Add([pscustomobject][ordered]@{
        pair = $pair; order = $order -join ','
        totalTokensDelta = $on.totalTokens - $off.totalTokens
        uncachedInputTokensDelta = if ($null -ne $on.uncachedInputTokens -and $null -ne $off.uncachedInputTokens) {
            $on.uncachedInputTokens - $off.uncachedInputTokens
        }
        elapsedMsDelta = $on.elapsedMs - $off.elapsedMs
        toolResultBytesDelta = $on.toolResultBytes - $off.toolResultBytes
        shellReadsDelta = $on.shellReads - $off.shellReads
    })
    $deltas | Export-Csv -LiteralPath (Join-Path $output 'paired-deltas.csv') -NoTypeInformation -Encoding utf8
}

$toolColumn = if ($testSelection) { 'selectorCalls' } else { 'codegraphCalls' }
$runs | Format-Table pair, arm, totalTokens, uncachedInputTokens, elapsedMs, $toolColumn, shellReads, withinTokenBudget
Write-Host 'Paired differences are CodeGraph on minus off.'
$deltas | Format-Table
Write-Host "Reports: $output"
