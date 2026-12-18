param([string[]]$Path)
# Validates .rdl files against Microsoft's published RDL schemas (see NOTICE; only add ones that may be shared),
# then checks that every Fields!/DataSet/Parameters! reference resolves.
$xsdDir = Join-Path $PSScriptRoot 'xsd'
$set = New-Object Xml.Schema.XmlSchemaSet
$set.XmlResolver = New-Object Xml.XmlUrlResolver
foreach ($f in Get-ChildItem $xsdDir -Filter *.xsd) {
    $fs = [IO.File]::OpenRead($f.FullName); try { [void]$set.Add([Xml.Schema.XmlSchema]::Read($fs, $null)) } finally { $fs.Close() }
}
$set.Compile()

foreach ($p in $Path) {
    $errors = New-Object System.Collections.ArrayList
    $settings = New-Object Xml.XmlReaderSettings
    $settings.ValidationType = 'Schema'
    $settings.Schemas = $set
    $settings.ValidationFlags = $settings.ValidationFlags -bor [Xml.Schema.XmlSchemaValidationFlags]::ReportValidationWarnings
    $settings.add_ValidationEventHandler({ [void]$errors.Add([string]$args[1].Severity + ' line ' + [string]$args[1].Exception.LineNumber + ': ' + $args[1].Message) }.GetNewClosure())
    $reader = [Xml.XmlReader]::Create($p, $settings)
    try { while ($reader.Read()) {} } catch { [void]$errors.Add("XML: " + $_.Exception.Message) } finally { $reader.Close() }
    $schemaErrors = @($errors | Where-Object { $_ -notmatch '^Warning.*(Could not find schema information|could not be found)' })

    # Reference checks
    $x = [xml][IO.File]::ReadAllText($p)
    $ns = New-Object Xml.XmlNamespaceManager $x.NameTable
    $ns.AddNamespace('r', $x.DocumentElement.NamespaceURI)
    $fieldsByDs = @{}
    foreach ($ds in $x.SelectNodes('//r:DataSets/r:DataSet', $ns)) {
        $fieldsByDs[$ds.Name] = @($ds.SelectNodes('r:Fields/r:Field', $ns) | ForEach-Object { $_.Name })
    }
    $params = @($x.SelectNodes('//r:ReportParameter', $ns) | ForEach-Object { $_.Name })
    $refErrors = New-Object System.Collections.ArrayList
    foreach ($n in $x.SelectNodes('//r:DataSetName', $ns)) { if (-not $fieldsByDs.ContainsKey($n.InnerText)) { [void]$refErrors.Add("Unknown dataset '$($n.InnerText)'") } }
    foreach ($m in [regex]::Matches($x.OuterXml, 'Parameters!(\w+)\.')) { if ($params -notcontains $m.Groups[1].Value) { [void]$refErrors.Add("Unknown parameter '$($m.Groups[1].Value)'") } }
    # Fields!x inside a data region must exist in that region's dataset; First(Fields!x, "ds") in that ds.
    foreach ($m in [regex]::Matches($x.OuterXml, 'Fields!(\w+)\.Value\s*,\s*&quot;(\w+)&quot;|Fields!(\w+)\.Value\s*,\s*"(\w+)"')) {
        $f = $m.Groups[1].Value + $m.Groups[3].Value; $d = $m.Groups[2].Value + $m.Groups[4].Value
        if ($fieldsByDs.ContainsKey($d) -and $fieldsByDs[$d] -notcontains $f) { [void]$refErrors.Add("Field '$f' not in dataset '$d'") }
    }
    # Lookup(...) reads fields of another dataset, so it's left out here. Skips over quoted text and nested brackets.
    $lookup = '(?i)\b(Lookup|LookupSet|MultiLookup)\s*\((?>"[^"]*"|[^()"<]+|\((?<open>)|\)(?<-open>))*(?(open)(?!))\)'
    foreach ($region in $x.SelectNodes('//r:Tablix[r:DataSetName]', $ns)) {
        $d = $region.DataSetName
        foreach ($m in [regex]::Matches([regex]::Replace($region.OuterXml, $lookup, ''), 'Fields!(\w+)\.Value(?!\s*,\s*("|&quot;))')) {
            if ($fieldsByDs[$d] -notcontains $m.Groups[1].Value) { [void]$refErrors.Add("Field '$($m.Groups[1].Value)' used in $($region.Name) not in dataset '$d'") }
        }
    }
    # Report item names must be unique, and group names must be unique; the two don't clash.
    foreach ($kinds in @(@('Textbox','Tablix','Rectangle','Image','Subreport','Line','Chart'), @('Group'))) {
        $names = @($x.SelectNodes('//*[@Name]', $ns) | Where-Object { $_.LocalName -in $kinds } | ForEach-Object { $_.Name })
        $dupes = $names | Group-Object -CaseSensitive | Where-Object Count -gt 1 | ForEach-Object Name
        foreach ($d in $dupes) { [void]$refErrors.Add("Duplicate $($kinds[0] -replace 'Textbox','item') name '$d'") }
    }

    $all = @($schemaErrors) + @($refErrors | Select-Object -Unique)
    $checked = if ($set.Contains($x.DocumentElement.NamespaceURI)) { 'RDL schema + field/dataset/parameter references' } else { "only field/dataset/parameter references: no schema here for $($x.DocumentElement.NamespaceURI)" }
    if ($all.Count -eq 0) { "PASS  $(Split-Path $p -Leaf) ($checked)" } else { "FAIL  $(Split-Path $p -Leaf)"; $all | Select-Object -First 15 | ForEach-Object { "      $_" } }
}
