<#
.SYNOPSIS
    Moves embedded images out of .rdl files into the shared images folder.

.DESCRIPTION
    Each <EmbeddedImage>'s base64 data is decoded and saved to the images folder
    as <ImageName>-<hash>.<ext>, and replaced in the .rdl with a short placeholder
    (images:<file>). Identical images used by several reports are stored once.

    The report XML is otherwise left exactly as it was. Unpacked reports will NOT
    render in Report Builder or Power BI until you run Pack-RdlImages.ps1.

    Running it again on an already-unpacked report does nothing.

.PARAMETER Path
    One or more .rdl files or folders containing .rdl files.

.PARAMETER Recurse
    Include .rdl files in subfolders.

.PARAMETER ImagesDir
    Where images are stored. Defaults to paginated-reports\images in the powerbi_files folder.

.EXAMPLE
    .\scripts\images\Unpack-RdlImages.ps1 ".\powerbi_files\paginated-reports\local\<folder>"

.EXAMPLE
    .\scripts\images\Unpack-RdlImages.ps1 ".\powerbi_files\paginated-reports\local\<folder>\<report>.rdl"
#>
param(
    [Parameter(Mandatory = $true)][string[]]$Path,
    [switch]$Recurse,
    [string]$ImagesDir
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'RdlImages.Common.ps1')
if (-not $ImagesDir) { $ImagesDir = $DefaultImagesDir }
New-Item -ItemType Directory -Force $ImagesDir | Out-Null

# hash -> file name already in the images folder, so duplicates are reused. Hashes the content, not the
# name: a file that was overwritten to swap an image still has the old hash in its name.
$byHash = @{}
foreach ($f in Get-ChildItem -LiteralPath $ImagesDir -File) {
    $byHash[(Get-ShortHash ([IO.File]::ReadAllBytes($f.FullName)))] = $f.Name
}

foreach ($rdl in Get-RdlFiles -Path $Path -Recurse:$Recurse) {
    $doc = Read-Rdl $rdl.FullName
    $before = $doc.Text.Length
    $results = New-Object System.Collections.ArrayList

    $evaluator = [Text.RegularExpressions.MatchEvaluator] {
        param($m)
        $name = $m.Groups['name'].Value
        $data = $m.Groups['data'].Value
        if ($data.StartsWith($PlaceholderPrefix)) { return $m.Value }

        $bytes = [Convert]::FromBase64String(($data -replace '\s', ''))
        $hash = Get-ShortHash $bytes
        $file = $byHash[$hash]
        if (-not $file) {
            $ext = $MimeExtensions[$m.Groups['mime'].Value.Trim().ToLower()]
            if (-not $ext) { $ext = 'bin' }
            $file = "$name-$hash.$ext"
            # Taken by a swapped image: keep both.
            for ($n = 2; Test-Path -LiteralPath (Join-Path $ImagesDir $file); $n++) { $file = "$name-$n-$hash.$ext" }
            [IO.File]::WriteAllBytes((Join-Path $ImagesDir $file), $bytes)
            $byHash[$hash] = $file
        }
        [void]$results.Add([pscustomobject]@{ Name = $name; File = $file; KB = [math]::Round($bytes.Length / 1KB) })
        $m.Groups['head'].Value + $PlaceholderPrefix + $file + $m.Groups['tail'].Value
    }

    $newText = [regex]::Replace($doc.Text, $EmbeddedImagePattern, $evaluator)

    # Anything the pattern missed (unexpected element order) would still be inline.
    $leftover = [regex]::Matches($newText, '<ImageData>(?!' + [regex]::Escape($PlaceholderPrefix) + ')').Count
    if ($leftover) { Write-Warning "$($rdl.Name): $leftover embedded image(s) not recognised and left inline." }

    if ($results.Count -eq 0) {
        Write-Host "$($rdl.Name): nothing to unpack"
        continue
    }

    Write-Rdl $rdl.FullName $newText $doc.HasBom
    Write-Host ("{0}: unpacked {1} image(s), {2:N0} KB -> {3:N0} KB" -f $rdl.Name, $results.Count, ($before / 1KB), ($newText.Length / 1KB))
    foreach ($r in $results) {
        $flag = if (Test-ImageReferenced $newText $r.Name) { '' } else { '   <-- not referenced in report' }
        Write-Host ("    {0,-36} {1,6} KB  {2}{3}" -f $r.Name, $r.KB, $r.File, $flag)
    }
}
