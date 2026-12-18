<#
Downloads the Microsoft ReportViewer engine (and SQL Server types) from nuget.org into lib\.
build.cmd runs this when lib\ is missing; lib\ is not committed because it is ~18 MB.
#>
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$lib = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\lib'))
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('rdl-nuget-' + [guid]::NewGuid())
New-Item -ItemType Directory -Force $lib, (Join-Path $lib 'SqlServerTypes\x64') | Out-Null

$packages = @(
	@{ Id = 'Microsoft.ReportingServices.ReportViewerControl.Winforms'; Version = '150.1652.0' },
	@{ Id = 'Microsoft.SqlServer.Types'; Version = '14.0.1016.290' }
)
try {
	foreach ($p in $packages) {
		$zip = Join-Path $tmp "$($p.Id).zip"
		$dir = Join-Path $tmp $p.Id
		New-Item -ItemType Directory -Force $tmp | Out-Null
		Write-Host "Downloading $($p.Id) $($p.Version)"
		Invoke-WebRequest "https://www.nuget.org/api/v2/package/$($p.Id)/$($p.Version)" -OutFile $zip -UseBasicParsing
		Expand-Archive $zip $dir -Force
		Copy-Item (Join-Path $dir 'lib\net40\*.dll') $lib -Force
		$native = Join-Path $dir 'nativeBinaries\x64'
		if (Test-Path $native) { Copy-Item (Join-Path $native '*') (Join-Path $lib 'SqlServerTypes\x64') -Force }
	}
} finally {
	if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
}
Write-Host "Restored $((Get-ChildItem $lib -Filter *.dll).Count) DLLs into $lib"
