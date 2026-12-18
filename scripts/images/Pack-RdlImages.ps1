<#
.SYNOPSIS
    Puts images back into .rdl files that were unpacked with Unpack-RdlImages.ps1.

.DESCRIPTION
    Replaces each images:<file> placeholder with the base64 data of that file
    from the images folder, so the report opens in Report Builder and can be
    uploaded to Power BI. Stops without changing a report if any image file is
    missing.

    To swap an image (e.g. a new logo), overwrite the file in the images
    folder, keeping its name, then pack.

.PARAMETER Path
    One or more .rdl files or folders containing .rdl files.

.PARAMETER Recurse
    Include .rdl files in subfolders.

.PARAMETER ImagesDir
    Where images are stored. Defaults to paginated-reports\images in the powerbi_files folder.

.EXAMPLE
    .\scripts\images\Pack-RdlImages.ps1 ".\powerbi_files\paginated-reports\local\<folder>"
#>
param(
    [Parameter(Mandatory = $true)][string[]]$Path,
    [switch]$Recurse,
    [string]$ImagesDir
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'RdlImages.Common.ps1')
if (-not $ImagesDir) { $ImagesDir = $DefaultImagesDir }

foreach ($rdl in Get-RdlFiles -Path $Path -Recurse:$Recurse) {
    $doc = Read-Rdl $rdl.FullName

    $placeholders = [regex]::Matches($doc.Text, '<ImageData>' + [regex]::Escape($PlaceholderPrefix) + '([^<]+)</ImageData>')
    if ($placeholders.Count -eq 0) {
        Write-Host "$($rdl.Name): nothing to pack"
        continue
    }

    $missing = @($placeholders | ForEach-Object { $_.Groups[1].Value } |
        Where-Object { -not (Test-Path -LiteralPath (Join-Path $ImagesDir $_)) } | Select-Object -Unique)
    if ($missing) {
        Write-Error "$($rdl.Name): missing image file(s) in ${ImagesDir}: $($missing -join ', ')" -ErrorAction Continue
        continue
    }

    # Report Builder wraps base64 at 1000 characters using the file's line ending.
    $newline = if ($doc.Text.Contains("`r`n")) { "`r`n" } else { "`n" }
    $evaluator = [Text.RegularExpressions.MatchEvaluator] {
        param($m)
        $bytes = [IO.File]::ReadAllBytes((Join-Path $ImagesDir $m.Groups[1].Value))
        $base64 = [Convert]::ToBase64String($bytes)
        $lines = for ($i = 0; $i -lt $base64.Length; $i += 1000) {
            $base64.Substring($i, [Math]::Min(1000, $base64.Length - $i))
        }
        '<ImageData>' + ($lines -join $newline) + '</ImageData>'
    }
    $pattern = '<ImageData>' + [regex]::Escape($PlaceholderPrefix) + '([^<]+)</ImageData>'
    $newText = [regex]::Replace($doc.Text, $pattern, $evaluator)

    Write-Rdl $rdl.FullName $newText $doc.HasBom
    Write-Host ("{0}: packed {1} image(s), {2:N0} KB" -f $rdl.Name, $placeholders.Count, ($newText.Length / 1KB))
}
