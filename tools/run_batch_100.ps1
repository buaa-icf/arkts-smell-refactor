#Requires -Version 5.1
<#
.SYNOPSIS
Verify original smells, builds and tests before starting the DevEco Code Skill batch.
.DESCRIPTION
The bundled batch-100.json is used by default. Without a workspace, synchronize
the selected business repositories from main. An explicit workspace stays offline.
With no range specified, the runner processes the entire dataset. Unsigned emulator testing is enabled by default.
.PARAMETER RepoMode
Latest resolves main once per batch. Pinned uses validated commits or -RepoLock.
Local uses -Workspace or workspaceRoot and never contacts the remote.
.PARAMETER RepoRoot
Parent of the managed cache and transient checkouts. Defaults to ~/.arkts-batch.
.PARAMETER RepoLock
Replay the business commits from repos.lock.json using the same dataset and Skill.
.PARAMETER PrepareOnly
Validate source fragments and select business tests without SDK, device or model.
.PARAMETER UpdateTool
Build a separate release from the official tool main branch, then exit.
.PARAMETER Jobs
Maximum concurrent projects. Cases sharing a project run serially.
.PARAMETER PreflightOnly
Run only the three baseline checks without starting a model session.
.PARAMETER SkipPreflight
Skip the batch-wide baseline checks and start the Skill sessions. Each case still verifies its fixed source fragments and must pass normal candidate validation.
.PARAMETER Signed
Use normal signing instead of unsigned emulator testing.
.PARAMETER ShowTrace
Show the overall progress window, including preflight checks and per-sample Skill results. Enabled by default on Windows. Use -ShowTrace:$false to turn it off.
.PARAMETER NativeUI
Open one native DevEco Code terminal per active Skill session after preflight.
.PARAMETER OpenHarmonySdk
Optional standalone OpenHarmony SDK root, which contains API-version directories.
Also accepts the process environment variable OHOS_BASE_SDK_HOME.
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
Session watchdog allowance, in seconds, for workspace preparation and again after readiness.
The benchmark scores refactoring against the fixed 7- or 15-minute limit.
.EXAMPLE
.\run_batch_100.ps1 -Dataset .\batch-100.json -ListOnly
.EXAMPLE
.\run_batch_100.ps1 -Dataset .\batch-100.json -StartOrdinal 21 -EndOrdinal 40
.EXAMPLE
.\run_batch_100.ps1 -Recover
#>
[CmdletBinding(DefaultParameterSetName = 'Run')]
param(
  [Parameter(ParameterSetName = 'Run')]
  [Alias('DatasetPath')]
  [string]$Dataset,
  [Parameter(ParameterSetName = 'Run')][string]$Workspace,
  [Parameter(ParameterSetName = 'Run')][ValidateSet('Latest','Pinned','Local')][string]$RepoMode,
  [Parameter(ParameterSetName = 'Run')][string]$RepoLock,
  [Parameter(ParameterSetName = 'Run')][Parameter(ParameterSetName = 'Update')][string]$RepoRoot,
  [Parameter(ParameterSetName = 'Run')][switch]$PrepareOnly,
  [Parameter(Mandatory = $true, ParameterSetName = 'Update')][switch]$UpdateTool,
  [Parameter(ParameterSetName = 'Run')]
  [ValidateRange(1, 2147483647)]
  [int]$StartOrdinal = 1,
  [Parameter(ParameterSetName = 'Run')][ValidateRange(0, 2147483647)]
  [int]$EndOrdinal = 0,
  [Parameter(ParameterSetName = 'Run')][switch]$ListOnly,
  [Parameter(ParameterSetName = 'Run')][switch]$PreflightOnly,
  [Parameter(ParameterSetName = 'Run')][switch]$SkipPreflight,
  [Parameter(ParameterSetName = 'Run')][switch]$Signed,
  [Parameter(ParameterSetName = 'Run')][switch]$ShowTrace = ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT),
  [Parameter(ParameterSetName = 'Run')][switch]$NativeUI,
  [Parameter(ParameterSetName = 'Run')][ValidateRange(1, 2147483647)][int]$Jobs = 1,
  [Parameter(Mandatory = $true, ParameterSetName = 'Recover')][switch]$Recover,
  [string]$SkillDirectory,
  [Parameter(ParameterSetName = 'Run')][Alias('LogDirectory')]
  [string]$OutputDirectory,
  [Parameter(ParameterSetName = 'Run')][string]$Config,
  [Parameter(ParameterSetName = 'Run')][string]$Deveco,
  [Parameter(ParameterSetName = 'Run')][string]$OpenHarmonySdk,
  [Parameter(ParameterSetName = 'Run')][string]$Model,
  [Parameter(ParameterSetName = 'Run')][ValidateRange(1, 2147483)][int]$TimeoutSeconds,
  [string]$NodeExe = 'node'
)

$ErrorActionPreference = 'Stop'
if ($UpdateTool) {
  if (-not $RepoRoot) { $RepoRoot = Join-Path $HOME '.arkts-batch' }
  $build = Join-Path ($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RepoRoot)) ("releases/" + [guid]::NewGuid().ToString('N').Substring(0,12))
  $source = Join-Path $build 'source'
  $package = Join-Path $build 'pack/arkts-smell-refactor'
  New-Item -ItemType Directory -Path $build -Force | Out-Null
  & git -c core.autocrlf=false clone --depth=1 --branch main --single-branch https://github.com/buaa-icf/arkts-smell-refactor.git $source
  if ($LASTEXITCODE -ne 0) { throw 'Could not fetch the official tool main branch.' }
  Push-Location -LiteralPath $source
  try {
    & npm.cmd ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
    & $NodeExe scripts/package-skill.mjs --output $package
    if ($LASTEXITCODE -ne 0) { throw 'Skill build failed.' }
  } finally { Pop-Location }
  Write-Output ("New launcher: " + (Join-Path $build 'pack/run_batch_100.ps1'))
  exit 0
}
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
if (-not $Recover -and -not $ListOnly -and
    -not (Test-Path -LiteralPath (Join-Path $SkillDirectory 'scripts/e2e_test_skill_ver/batch-repositories.mjs') -PathType Leaf)) {
  throw 'This Skill predates repository synchronization. Repackage the tool or run -UpdateTool and use the new launcher.'
}
foreach ($module in @('deveco-host.mjs', 'case-evidence.mjs', 'batch-preflight.mjs')) {
  if (-not (Test-Path -LiteralPath (Join-Path $SkillDirectory "scripts/e2e_test_skill_ver/$module") -PathType Leaf)) {
    throw "This Skill lacks the DevEco E2E batch runner. Extract the current release or point -SkillDirectory to its arkts-smell-refactor folder."
  }
}
$node = Get-Command $NodeExe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw 'Node.js 22 or newer is required. Set PATH or pass -NodeExe.' }

if ($Recover) {
  & $node.Source $runner '--recover'
  exit $LASTEXITCODE
}
if (-not $Dataset) {
  $Dataset = Join-Path $PSScriptRoot 'batch-100.json'
  if (-not (Test-Path -LiteralPath $Dataset -PathType Leaf)) {
    $Dataset = Join-Path $PSScriptRoot '../data/batch-100.json'
  }
}
$runnerArgs = @($runner, '--dataset', $Dataset, '--skill-dir', $SkillDirectory, '--start', "$StartOrdinal", '--jobs', "$Jobs")
if ($EndOrdinal -gt 0) { $runnerArgs += @('--end', "$EndOrdinal") }
if ($RepoMode) { $runnerArgs += @('--repo-mode', $RepoMode) }
if ($RepoLock) { $runnerArgs += @('--repo-lock', $RepoLock) }
if ($RepoRoot) { $runnerArgs += @('--repo-root', $RepoRoot) }
if ($PrepareOnly) { $runnerArgs += '--prepare-only' }
if ($Workspace) { $runnerArgs += @('--workspace', $Workspace) }
if ($OutputDirectory) { $runnerArgs += @('--output', $OutputDirectory) }
if ($Config) { $runnerArgs += @('--config', $Config) }
if ($Deveco) { $runnerArgs += @('--deveco', $Deveco) }
if ($OpenHarmonySdk) { $runnerArgs += @('--openharmony-sdk', $OpenHarmonySdk) }
if ($Model) { $runnerArgs += @('--model', $Model) }
if ($TimeoutSeconds) { $runnerArgs += @('--timeout-seconds', "$TimeoutSeconds") }
if ($ListOnly) { $runnerArgs += '--list' }
if ($PreflightOnly) { $runnerArgs += '--preflight-only' }
if ($SkipPreflight) { $runnerArgs += '--skip-preflight' }
if ($Signed) { $runnerArgs += '--signed' }
if ($ShowTrace -and -not $ListOnly -and -not $PrepareOnly) { $runnerArgs += '--show-trace' }
if ($NativeUI) { $runnerArgs += '--native-ui' }
& $node.Source @runnerArgs
exit $LASTEXITCODE
