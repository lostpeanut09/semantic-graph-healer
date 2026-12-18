<#
.SYNOPSIS
    Phase 2 gate for Semantic Graph Healer: the full quality chain plus the
    project policy checks, each check paired with a firing negative control.
.DESCRIPTION
    Runs typecheck (src and tests), lint, dead-code, the test suite, the
    production build, the bundle-size budget (INF-14) and the manifest/README/
    LICENSE/.gitignore policies. Then, unless -SkipNegativeControl is passed,
    it proves every check can fail by feeding it a known-bad input generated at
    runtime under checks/.negative-controls/ (removed afterwards).
    A gate that cannot fail is decoration: every check here has a control that
    shows it firing in the same invocation.
.NOTES
    Run from anywhere:  pwsh -File checks/phase2-checks.ps1 [-SkipNegativeControl]
#>
param([switch]$SkipNegativeControl)

$ErrorActionPreference = 'Stop'

# INF-14 / D-10: soft budget — WARN above 1.5 MiB, FAIL at or above 5,000,000 B
# (Obsidian Sync Standard per-file cliff; spec of 2026-12-16).
$BundleWarnBytes = 1572864
$BundleFailBytes = 5000000

# Resolve the project root from the script location. Never string-replace the
# folder name: if checks/ is renamed or moved, that form silently degrades to
# the script directory and every check runs against the wrong root.
$root = Split-Path $PSScriptRoot -Parent
if (-not (Test-Path (Join-Path $root 'package.json'))) {
    throw "cannot locate the project root: $root has no package.json (script at $PSScriptRoot)"
}

$script:failures = 0

# Runs a probe as a normal check: a thrown exception or a non-zero
# $LASTEXITCODE is a failure. Prints PASS/FAIL and counts failures.
function Invoke-Check {
    param([string]$Name, [scriptblock]$Probe)
    # Reset the sticky automatic variable so a previous native command cannot
    # make a pure-PowerShell probe look failed.
    $global:LASTEXITCODE = 0
    $code = 0
    $ok = $false
    try {
        & $Probe
        $code = $LASTEXITCODE
        $ok = ($code -eq 0)
    } catch {
        $code = if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }
        $ok = $false
    }
    if ($ok) {
        Write-Host "PASS $Name" -ForegroundColor Green
    } else {
        Write-Host "FAIL $Name (exit $code)" -ForegroundColor Red
        $script:failures++
    }
}

# Runs a known-bad input through the same probe shape. FIRED means the probe
# failed (the check can fail); DID NOT FIRE means the check is decoration and
# counts as a failure of the gate itself.
function Invoke-NegativeControl {
    param([string]$Name, [scriptblock]$Probe)
    $global:LASTEXITCODE = 0
    $code = 0
    $fired = $false
    try {
        & $Probe
        $code = $LASTEXITCODE
        $fired = ($code -ne 0)
    } catch {
        $fired = $true
        $code = if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }
    }
    if ($fired) {
        Write-Host "NEGATIVE CONTROL ${Name}: FIRED" -ForegroundColor Green
    } else {
        Write-Host "NEGATIVE CONTROL ${Name}: DID NOT FIRE" -ForegroundColor Red
        $script:failures++
    }
}

# --- policy checks (parameterized by path so a fixture can drive them) ---

function Test-BannedSubstrings {
    param([string]$Path)
    if (-not (Test-Path $Path)) { Write-Warning "banned-substrings: $Path missing"; return $false }
    $text = Get-Content $Path -Raw
    $banned = @('telemetry', 'obfuscate', 'self-update', 'updateURL', 'updateEndpoint')
    $hits = @($banned | Where-Object { $text.Contains($_) })
    if ($hits.Count -gt 0) {
        Write-Warning "banned substrings in ${Path}: $($hits -join ', ')"
        return $false
    }
    return $true
}

function Test-ManifestJson {
    param([string]$Path)
    if (-not (Test-Path $Path)) { Write-Warning "manifest: $Path missing"; return $false }
    $m = Get-Content $Path -Raw | ConvertFrom-Json
    $ok = $true
    if ($m.id -ne 'semantic-graph-healer') { Write-Warning "manifest: id is '$($m.id)'"; $ok = $false }
    if ($m.isDesktopOnly -ne $true) { Write-Warning 'manifest: isDesktopOnly must be true'; $ok = $false }
    if ($m.author -isnot [string]) { Write-Warning 'manifest: author must be a string'; $ok = $false }
    foreach ($field in @('updateURL', 'updateEndpoint')) {
        if ($null -ne $m.PSObject.Properties[$field]) { Write-Warning "manifest: forbidden field $field"; $ok = $false }
    }
    if ($m.minAppVersion -notmatch '^\d+\.\d+\.\d+$') { Write-Warning "manifest: minAppVersion '$($m.minAppVersion)' is not semver"; $ok = $false }
    return $ok
}

function Test-ReadmePolicy {
    param([string]$Path)
    if (-not (Test-Path $Path)) { Write-Warning "readme: $Path missing"; return $false }
    $text = Get-Content $Path -Raw
    $ok = $true
    if ($text -notmatch 'GPL-3\.0|GNU General Public License') { Write-Warning 'readme: missing GPL-3.0'; $ok = $false }
    if ($text -notmatch 'no.network|no-network|offline|local-only|local only') { Write-Warning 'readme: missing no-network statement'; $ok = $false }
    if ($text -notmatch 'test-vault|test vault') { Write-Warning 'readme: missing test-vault statement'; $ok = $false }
    # Derive the floor from manifest.json (the source of truth) instead of a
    # literal, so this legacy gate can never drift from the published value.
    $manifestPath = Join-Path $root 'manifest.json'
    if (-not (Test-Path $manifestPath)) {
        Write-Warning "readme: manifest.json missing at $manifestPath"; $ok = $false
    } else {
        $floor = (Get-Content $manifestPath -Raw | ConvertFrom-Json).minAppVersion
        if ([string]::IsNullOrWhiteSpace($floor)) { Write-Warning 'readme: manifest.json has no minAppVersion'; $ok = $false }
        elseif ($text -notmatch [regex]::Escape($floor)) { Write-Warning "readme: missing minAppVersion $floor floor"; $ok = $false }
    }
    if ($text -notmatch '(?i)\bAI\b') { Write-Warning 'readme: missing AI statement'; $ok = $false }
    elseif ($text -notmatch '(?i)(no AI|deferred|once AI|future AI|AI features|AI and network|network use|AI provider)') { Write-Warning 'readme: AI mention is not an AI disclosure statement'; $ok = $false }
    return $ok
}

function Test-LicensePolicy {
    param([string]$Path)
    if (-not (Test-Path $Path)) { Write-Warning "license: $Path missing"; return $false }
    $text = Get-Content $Path -Raw
    if ($text -notmatch '(?i)GNU General Public License|GPL-3\.0') {
        Write-Warning 'license: does not reference GPL-3.0'
        return $false
    }
    return $true
}

function Test-GitignorePolicy {
    param([string]$Path)
    if (-not (Test-Path $Path)) { Write-Warning "gitignore: $Path missing"; return $false }
    $text = Get-Content $Path -Raw
    $ok = $true
    $entries = [ordered]@{
        'test-vault'   = 'test-vault'
        '.planning'    = '\.planning'
        'main.js'      = 'main\.js'
        'node_modules' = 'node_modules'
        'coverage'     = 'coverage'
    }
    foreach ($entry in $entries.GetEnumerator()) {
        if ($text -notmatch $entry.Value) { Write-Warning "gitignore: missing $($entry.Key)"; $ok = $false }
    }
    return $ok
}

Push-Location $root
try {
    # A crashed earlier run must not poison the main checks.
    Remove-Item (Join-Path $root 'checks/.negative-controls') -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $root 'tests/__negative_control_types__.ts') -Force -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $root 'tests/__negative_control_lint__.ts') -Force -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $root 'tests/__negative_control__.spec.ts') -Force -ErrorAction SilentlyContinue

    # ---------------- the quality chain ----------------
    Invoke-Check -Name 'typecheck-src' -Probe { npx tsc --noEmit -p tsconfig.json }
    Invoke-Check -Name 'typecheck-tests' -Probe { npx tsc --noEmit -p tsconfig.test.json }
    Invoke-Check -Name 'lint' -Probe { npx eslint . }
    Invoke-Check -Name 'knip' -Probe { npx knip --production }
    Invoke-Check -Name 'tests' -Probe { npx vitest run }
    Invoke-Check -Name 'build' -Probe { node esbuild.config.mjs production }
    Invoke-Check -Name 'bundle-size' -Probe { node scripts/check-bundle-size.mjs }

    # ---------------- policy checks ----------------
    Invoke-Check -Name 'banned-substrings' -Probe { if (-not (Test-BannedSubstrings 'main.js')) { throw 'banned substrings found in main.js' } }
    Invoke-Check -Name 'manifest' -Probe { if (-not (Test-ManifestJson 'manifest.json')) { throw 'manifest policy failed' } }
    Invoke-Check -Name 'readme' -Probe { if (-not (Test-ReadmePolicy 'README.md')) { throw 'readme policy failed' } }
    Invoke-Check -Name 'license' -Probe { if (-not (Test-LicensePolicy 'LICENSE')) { throw 'license policy failed' } }
    Invoke-Check -Name 'gitignore' -Probe { if (-not (Test-GitignorePolicy '.gitignore')) { throw 'gitignore policy failed' } }

    # ---------------- negative controls (one per check, after all checks) ----------------
    if (-not $SkipNegativeControl) {
        $ctlRel = 'checks/.negative-controls'
        $ctl = Join-Path $root $ctlRel
        $knipRel = "$ctlRel/knip-project"
        $typeControl = Join-Path $root 'tests/__negative_control_types__.ts'
        $lintControl = Join-Path $root 'tests/__negative_control_lint__.ts'
        $testControl = Join-Path $root 'tests/__negative_control__.spec.ts'

        New-Item -ItemType Directory -Path $ctl -Force | Out-Null
        try {
            # typecheck-src: a file with a type error
            Set-Content (Join-Path $ctl 'bad-types.ts') "export const bad: number = 'not a number';"
            Invoke-NegativeControl -Name 'typecheck-src' -Probe { npx tsc --noEmit --strict --skipLibCheck "$ctlRel/bad-types.ts" }

            # typecheck-tests: a type error inside the test project's include set
            try {
                Set-Content $typeControl "export const bad: number = 'not a number';`n"
                Invoke-NegativeControl -Name 'typecheck-tests' -Probe { npx tsc --noEmit -p tsconfig.test.json }
            } finally {
                Remove-Item $typeControl -Force -ErrorAction SilentlyContinue
            }

            # lint: a file with lint errors. It lives under tests/ rather than
            # checks/.negative-controls/ because only files inside a tsconfig
            # project receive type information - elsewhere the typed rules
            # crash instead of reporting a lint error.
            try {
                Set-Content $lintControl "debugger;`nconst unused: number = 1;`n"
                Invoke-NegativeControl -Name 'lint' -Probe { npx eslint --no-ignore tests/__negative_control_lint__.ts }
            } finally {
                Remove-Item $lintControl -Force -ErrorAction SilentlyContinue
            }

            # knip: a production entry importing an unlisted dependency.
            # (An unused file/export is deliberately NOT used: --production filters
            # unreachable files and export issues, so that control would never fire.)
            New-Item -ItemType Directory -Path (Join-Path $root $knipRel) -Force | Out-Null
            Set-Content (Join-Path $root "$knipRel/package.json") '{ "name": "knip-negative-control", "version": "0.0.0", "type": "module" }'
            Set-Content (Join-Path $root "$knipRel/index.ts") "import 'some-package-that-is-not-listed';`n"
            Invoke-NegativeControl -Name 'knip' -Probe { npx knip --production --directory $knipRel }

            # tests: a spec with a failing expectation
            try {
                @'
import { expect, it } from 'vitest';

it('negative control: must fail', () => {
	expect(1).toBe(2);
});
'@ | Set-Content $testControl
                Invoke-NegativeControl -Name 'tests' -Probe { npx vitest run tests/__negative_control__.spec.ts }
            } finally {
                Remove-Item $testControl -Force -ErrorAction SilentlyContinue
            }

            # build: an entry that imports a module which does not exist
            Set-Content (Join-Path $ctl 'bad-entry.ts') "import { nope } from './does-not-exist';`nconsole.log(nope);`n"
            Invoke-NegativeControl -Name 'build' -Probe { npx esbuild "$ctlRel/bad-entry.ts" --bundle --outfile="$ctlRel/out.js" }

            # bundle-size: one byte over the INF-14 budget
            [System.IO.File]::WriteAllBytes((Join-Path $ctl 'oversized.js'), [byte[]]::new($BundleFailBytes))
            Invoke-NegativeControl -Name 'bundle-size' -Probe { node scripts/check-bundle-size.mjs "$ctlRel/oversized.js" }

            # banned-substrings: a file carrying a forbidden string
            Set-Content (Join-Path $ctl 'bad-banned.txt') 'telemetry'
            Invoke-NegativeControl -Name 'banned-substrings' -Probe { if (-not (Test-BannedSubstrings "$ctlRel/bad-banned.txt")) { throw 'banned substring rejected' } }

            # manifest: required fields missing, forbidden fields present
            @'
{
  "id": "wrong-id",
  "isDesktopOnly": false,
  "author": { "name": "nobody" },
  "minAppVersion": "latest",
  "updateURL": "https://example.com/update.json"
}
'@ | Set-Content (Join-Path $ctl 'bad-manifest.json')
            Invoke-NegativeControl -Name 'manifest' -Probe { if (-not (Test-ManifestJson "$ctlRel/bad-manifest.json")) { throw 'bad manifest rejected' } }

            # readme: no disclosures at all
            Set-Content (Join-Path $ctl 'bad-readme.md') '# README without disclosures'
            Invoke-NegativeControl -Name 'readme' -Probe { if (-not (Test-ReadmePolicy "$ctlRel/bad-readme.md")) { throw 'bad readme rejected' } }

            # license: no GPL text
            Set-Content (Join-Path $ctl 'bad-license.txt') 'All rights reserved.'
            Invoke-NegativeControl -Name 'license' -Probe { if (-not (Test-LicensePolicy "$ctlRel/bad-license.txt")) { throw 'bad license rejected' } }

            # gitignore: missing the required entries
            Set-Content (Join-Path $ctl 'bad-gitignore.txt') 'node_modules'
            Invoke-NegativeControl -Name 'gitignore' -Probe { if (-not (Test-GitignorePolicy "$ctlRel/bad-gitignore.txt")) { throw 'bad gitignore rejected' } }
        } finally {
            # No committed fixtures: every known-bad input is runtime-generated.
            Remove-Item $ctl -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item $typeControl -Force -ErrorAction SilentlyContinue
            Remove-Item $lintControl -Force -ErrorAction SilentlyContinue
            Remove-Item $testControl -Force -ErrorAction SilentlyContinue
        }
    }

    if ($script:failures -gt 0) {
        Write-Host "Phase 2 gate: FAILED ($($script:failures) failure(s))" -ForegroundColor Red
        exit 1
    }
    Write-Host 'Phase 2 gate: PASSED' -ForegroundColor Green
} finally {
    Pop-Location
}
