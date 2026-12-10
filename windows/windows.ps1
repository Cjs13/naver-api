param([ValidateSet('setup','start','stop','stopall','status','list','connector','check')][string]$Action='start',[string]$Instance,[int]$Port)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
function Invoke-Checked([string]$Program,[string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed: $LASTEXITCODE" }
}
try {
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $version = & $node -p 'process.versions.node'
    if ([version]$version -lt [version]'20.0.0') { throw 'Install Node.js >= 20.' }
    switch ($Action) {
        'connector' { Invoke-Checked $node @('platform-client/browser-connector.mjs') }
        'check' { Invoke-Checked $node @('--test','windows/compatibility.test.mjs') }
        default {
            $manageArgs = @('windows/manage.mjs', $Action)
            if ($PSBoundParameters.ContainsKey('Instance')) { $manageArgs += $Instance }
            if ($PSBoundParameters.ContainsKey('Port')) { $manageArgs += $Port }
            Invoke-Checked $node $manageArgs
        }
    }
} catch { Write-Error $_; exit 1 }
