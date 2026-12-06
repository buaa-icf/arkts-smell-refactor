#Requires -Version 5.1
<#
.SYNOPSIS
Run one DevEco Code end-to-end Skill session per sample, serially.
.DESCRIPTION
Supply the JSON file via -Dataset. Set workspaceRoot in that file to the
directory containing the source repositories, or pass -Workspace explicitly.
With no range specified, the runner processes the entire dataset.
.PARAMETER Recover
Recover the last interrupted case after confirming that its agent, build and
device processes have all exited. Run this without a dataset or range.
.PARAMETER Config
Optional JSON tool settings for the portable Skill.
.PARAMETER Deveco
Optional path to the DevEco Code executable used for the outer session.
.PARAMETER Model
Optional model ID for the outer DevEco Code session.
.PARAMETER TimeoutSeconds
Maximum wall time per outer session, in seconds.
.EXAMPLE
.\run_batch_100.ps1 -Dataset .\batch-100.json -ListOnly
.EXAMPLE
.\run_batch_100.ps1 -Dataset .\batch-100.json -StartOrdinal 21 -EndOrdinal 40
.EXAMPLE
.\run_batch_100.ps1 -Recover
#>
[CmdletBinding(DefaultParameterSetName = 'Run')]
param(
  [Parameter(Mandatory = $true, ParameterSetName = 'Run')]
  [Alias('DatasetPath')]
  [string]$Dataset,
  [Parameter(ParameterSetName = 'Run')][string]$Workspace,
  [Parameter(ParameterSetName = 'Run')]
  [ValidateRange(1, 2147483647)]
  [int]$StartOrdinal = 1,
  [Parameter(ParameterSetName = 'Run')][ValidateRange(0, 2147483647)]
  [int]$EndOrdinal = 0,
  [Parameter(ParameterSetName = 'Run')][switch]$ListOnly,
  [Parameter(Mandatory = $true, ParameterSetName = 'Recover')][switch]$Recover,
  [string]$SkillDirectory,
  [Parameter(ParameterSetName = 'Run')][Alias('LogDirectory')]
  [string]$OutputDirectory,
  [Parameter(ParameterSetName = 'Run')][string]$Config,
  [Parameter(ParameterSetName = 'Run')][string]$Deveco,
  [Parameter(ParameterSetName = 'Run')][string]$Model,
  [Parameter(ParameterSetName = 'Run')][ValidateRange(1, 2147483)][int]$TimeoutSeconds,
  [string]$NodeExe = 'node'
)

$ErrorActionPreference = 'Stop'
if (-not $SkillDirectory) {
  $SkillDirectory = Join-Path $PSScriptRoot 'arkts-smell-refactor'
  if (-not (Test-Path -LiteralPath (Join-Path $SkillDirectory 'scripts/batch-100-runner.mjs') -PathType Leaf)) {
    $configHome = $env:XDG_CONFIG_HOME
    if (-not $configHome) { $configHome = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.config' }
    $SkillDirectory = Join-Path $configHome 'deveco/skills/arkts-smell-refactor'
  }
}
$runner = Join-Path $SkillDirectory 'scripts/batch-100-runner.mjs'
if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) {
  throw "Batch runner missing at '$runner'. Extract the complete Skill release next to this script, or pass -SkillDirectory."
}
foreach ($module in @('deveco-host.mjs', 'case-evidence.mjs')) {
  if (-not (Test-Path -LiteralPath (Join-Path $SkillDirectory "scripts/e2e_test_skill_ver/$module") -PathType Leaf)) {
    throw "This Skill lacks the DevEco E2E batch runner. Extract the current release or point -SkillDirectory to its arkts-smell-refactor folder."
  }
}
$node = Get-Command $NodeExe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw 'Node.js 20.19 or newer is required. Set PATH or pass -NodeExe.' }

if ($Recover) {
  & $node.Source $runner '--recover'
  exit $LASTEXITCODE
}
$runnerArgs = @($runner, '--dataset', $Dataset, '--skill-dir', $SkillDirectory, '--start', "$StartOrdinal")
if ($EndOrdinal -gt 0) { $runnerArgs += @('--end', "$EndOrdinal") }
if ($Workspace) { $runnerArgs += @('--workspace', $Workspace) }
if ($OutputDirectory) { $runnerArgs += @('--output', $OutputDirectory) }
if ($Config) { $runnerArgs += @('--config', $Config) }
if ($Deveco) { $runnerArgs += @('--deveco', $Deveco) }
if ($Model) { $runnerArgs += @('--model', $Model) }
if ($TimeoutSeconds) { $runnerArgs += @('--timeout-seconds', "$TimeoutSeconds") }
if ($ListOnly) { $runnerArgs += '--list' }
& $node.Source @runnerArgs
exit $LASTEXITCODE
