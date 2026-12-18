<#
Takes over every semantic model (dataset) and paginated report in the given workspaces as YOU,
so you can edit their deployment pipeline rules (only the owner can).

Runs as the account you sign in with, not the service principal. Needs the Power BI module once:
    Install-Module MicrosoftPowerBIMgmt -Scope CurrentUser

    .\scripts\deploy\Take-OverAsMe.ps1 'Reports Test','Reports Production'          # dry run: lists what it would take over
    .\scripts\deploy\Take-OverAsMe.ps1 'Reports Test','Reports Production' -Apply   # takes them over

Gateway bindings are kept as long as your account is a user on the gateway connections.
#>
param(
	[Parameter(Mandatory = $true)][string[]]$Workspaces,
	[switch]$Apply
)

$ErrorActionPreference = 'Stop'
Import-Module MicrosoftPowerBIMgmt.Profile
Connect-PowerBIServiceAccount | Out-Null

function Get-Pbi($url) { (Invoke-PowerBIRestMethod -Url $url -Method Get | ConvertFrom-Json).value }

$groups = Get-Pbi 'groups'
$done = 0; $failed = @()
foreach ($name in $Workspaces) {
	$g = $groups | Where-Object { $_.name -eq $name }
	if (-not $g) { Write-Warning "workspace not found: $name"; continue }
	Write-Host "`n== $name" -ForegroundColor Cyan

	$items = @()
	foreach ($d in (Get-Pbi "groups/$($g.id)/datasets")) {
		$items += [pscustomobject]@{ Kind = 'dataset'; Name = $d.name; Url = "groups/$($g.id)/datasets/$($d.id)/Default.TakeOver"; Owner = $d.configuredBy }
	}
	foreach ($r in (Get-Pbi "groups/$($g.id)/reports") | Where-Object { $_.reportType -eq 'PaginatedReport' }) {
		$items += [pscustomobject]@{ Kind = 'report'; Name = $r.name; Url = "groups/$($g.id)/reports/$($r.id)/Default.TakeOver"; Owner = '' }
	}

	foreach ($i in $items) {
		$owner = if ($i.Owner) { "  (owner: $($i.Owner))" } else { '' }
		if (-not $Apply) { Write-Host "  would take over $($i.Kind) $($i.Name)$owner"; continue }
		try {
			Invoke-PowerBIRestMethod -Url $i.Url -Method Post -Body '{}' | Out-Null
			Write-Host "  took over $($i.Kind) $($i.Name)" -ForegroundColor Green
			$done++
		} catch {
			$failed += "$name / $($i.Kind) $($i.Name): $($_.Exception.Message)"
			Write-Host "  FAILED $($i.Kind) $($i.Name)" -ForegroundColor Red
		}
	}
}

if (-not $Apply) { Write-Host "`nDry run only. Re-run with -Apply to take these over." -ForegroundColor Yellow }
else {
	Write-Host "`nTook over $done items." -ForegroundColor Green
	if ($failed) { Write-Host "Failures:" -ForegroundColor Red; $failed | ForEach-Object { Write-Host "  $_" } }
}
