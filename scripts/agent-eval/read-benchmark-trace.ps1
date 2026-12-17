#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $RunDirectory
)

$ErrorActionPreference = 'Stop'
$directory = (Resolve-Path -LiteralPath $RunDirectory).ProviderPath
$traces = @(Get-ChildItem -LiteralPath $directory -File -Filter 'pair-*.jsonl' | Sort-Object Name)
if ($traces.Count -eq 0) { throw "No benchmark JSONL traces found in $directory." }

foreach ($trace in $traces) {
    $step = 0
    :traceLines foreach ($line in [IO.File]::ReadLines($trace.FullName)) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        try {
            $event = ConvertFrom-Json -InputObject $line -ErrorAction Stop
        } catch {
            Write-Warning "Skipped invalid JSON in $($trace.Name)."
            continue
        }
        if ($event.type -cne 'item.completed') { continue }

        $item = $event.item
        switch ($item.type) {
            'command_execution' {
                $operation = $item.command
                $result = [string]$item.aggregated_output
                $status = if ($null -ne $item.exit_code) { "exit $($item.exit_code)" } else { $item.status }
            }
            'mcp_tool_call' {
                $operation = "$($item.server)/$($item.tool)"
                $result = if ($null -ne $item.result) {
                    ConvertTo-Json -InputObject $item.result -Depth 100 -Compress
                } else { [string]$item.error.message }
                $status = $item.status
            }
            default { continue traceLines }
        }
        $step++
        [pscustomobject][ordered]@{
            Run = $trace.BaseName
            Step = $step
            Status = $status
            ResultBytes = [Text.Encoding]::UTF8.GetByteCount([string]$result)
            Operation = $operation
        }
    }
}
