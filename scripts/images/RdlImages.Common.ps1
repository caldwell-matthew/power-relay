# Shared helpers for Unpack-RdlImages.ps1 and Pack-RdlImages.ps1.
# Dot-source this file; it is not meant to be run directly.

# Images live in paginated-reports\images in the gitignored powerbi_files folder of the repo (set POWERRELAY_FILES to use another one).
$FilesRoot = if ($env:POWERRELAY_FILES) { $env:POWERRELAY_FILES } else { Join-Path $PSScriptRoot '..\..\powerbi_files' }
$DefaultImagesDir = Join-Path $FilesRoot 'paginated-reports\images'

# Placeholder written into <ImageData> when an image is unpacked, e.g.
#   <ImageData>images:CompanyLogo-3f9a1c0b2e.png</ImageData>
$PlaceholderPrefix = 'images:'

# Matches one <EmbeddedImage> and captures its name, MIME type and image data.
# RDL schema order is MIMEType then ImageData.
$EmbeddedImagePattern = '(?s)(?<head><EmbeddedImage\s+Name="(?<name>[^"]+)">\s*<MIMEType>(?<mime>[^<]*)</MIMEType>\s*<ImageData>)(?<data>[^<]*)(?<tail></ImageData>)'

$MimeExtensions = @{
    'image/png'   = 'png'
    'image/x-png' = 'png'
    'image/jpeg'  = 'jpg'
    'image/jpg'   = 'jpg'
    'image/gif'   = 'gif'
    'image/bmp'   = 'bmp'
}

function Get-RdlFiles {
    param([string[]]$Path, [switch]$Recurse)
    foreach ($p in $Path) {
        $item = Get-Item -LiteralPath $p -ErrorAction Stop
        if ($item.PSIsContainer) {
            Get-ChildItem -LiteralPath $item.FullName -Filter *.rdl -File -Recurse:$Recurse
        } elseif ($item.Extension -eq '.rdl') {
            $item
        } else {
            Write-Warning "Skipping non-.rdl file: $($item.FullName)"
        }
    }
}

# Reads an .rdl as text, remembering whether it had a UTF-8 BOM so it can be
# written back byte-for-byte apart from the image data.
function Read-Rdl {
    param([string]$File)
    $bytes = [IO.File]::ReadAllBytes($File)
    $hasBom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
    $offset = if ($hasBom) { 3 } else { 0 }
    [pscustomobject]@{
        Text   = [Text.Encoding]::UTF8.GetString($bytes, $offset, $bytes.Length - $offset)
        HasBom = $hasBom
    }
}

function Write-Rdl {
    param([string]$File, [string]$Text, [bool]$HasBom)
    [IO.File]::WriteAllText($File, $Text, (New-Object Text.UTF8Encoding $HasBom))
}

function Get-ShortHash {
    param([byte[]]$Bytes)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        (-join ($sha.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') })).Substring(0, 10)
    } finally {
        $sha.Dispose()
    }
}

# True if the image name appears anywhere in the report outside the
# <EmbeddedImages> block (an <Image>/<BackgroundImage> <Value>, or a quoted
# name inside an expression).
function Test-ImageReferenced {
    param([string]$Text, [string]$Name)
    $body = [regex]::Replace($Text, '(?s)<EmbeddedImages>.*?</EmbeddedImages>', '')
    $escaped = [regex]::Escape($Name)
    [regex]::IsMatch($body, ">$escaped<|`"$escaped`"")
}
