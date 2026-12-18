// RdlPreview.exe - renders a paginated report (.rdl) to PDF on this machine.
//
// The report's own SQL queries are run against the database in RDLPREVIEW_CONN
// (an environment variable, so the password never appears on the command line).
// Every query runs inside a transaction that is always rolled back, so a preview
// can never change data. Rendering uses Microsoft's ReportViewer engine from lib\.
//
// Usually run through relay preview, which builds the connection string. Direct use:
//   RdlPreview.exe <report.rdl> --out <file.pdf> [--param name=value]... [--png] [--images <dir>]
//
// Lives in tools\lib\ next to the ReportViewer DLLs. Rebuild with build.cmd.

using System;
using System.Collections.Generic;
using System.Data;
using System.Data.SqlClient;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Microsoft.Reporting.WinForms;

static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        // The exe sits in lib\ with the ReportViewer DLLs (the engine's expression sandbox
        // only probes the exe's own folder); this resolver is a fallback.
        string libDir = AppDomain.CurrentDomain.BaseDirectory;
        AppDomain.CurrentDomain.AssemblyResolve += (s, e) =>
        {
            string path = Path.Combine(libDir, new AssemblyName(e.Name).Name + ".dll");
            return File.Exists(path) ? Assembly.LoadFrom(path) : null;
        };
        // Attachment photos are fetched over HTTPS; .NET Framework defaults to old TLS versions.
        System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
        try
        {
            return Run(args);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("ERROR: " + ex.Message);
            for (var inner = ex.InnerException; inner != null; inner = inner.InnerException)
                Console.Error.WriteLine("  " + inner.Message);
            return 1;
        }
    }

    // Kept separate so ReportViewer types load only after the resolver is registered.
    [MethodImpl(MethodImplOptions.NoInlining)]
    static int Run(string[] args)
    {
        var previewer = new Previewer();
        try { return previewer.Main(args); }
        finally { previewer.DeleteTempFiles(); }
    }
}

class ParamDef
{
    public string Name, DataType, DefaultDataSet, DefaultValueField;
    public bool MultiValue, Nullable, HasPrompt;
    public List<string> DefaultValues = new List<string>();
    public bool DefaultIsExpression;
}

class DataSetDef
{
    public string Name, CommandText, CommandType;
    public List<KeyValuePair<string, string>> QueryParams = new List<KeyValuePair<string, string>>();
}

class RdlDef
{
    public string Name, Text;
    public List<ParamDef> Params = new List<ParamDef>();
    public Dictionary<string, DataSetDef> DataSets = new Dictionary<string, DataSetDef>(StringComparer.OrdinalIgnoreCase);
    public List<string> SubreportNames = new List<string>();

    public ParamDef Param(string name)
    {
        return Params.FirstOrDefault(p => string.Equals(p.Name, name, StringComparison.OrdinalIgnoreCase));
    }
}

class Previewer
{
    string connString, imagesDir, reportDir;
    // Report copies for the engine. One folder per run, because reviews run several previews at once.
    readonly string tempDir = Path.Combine(Path.GetTempPath(), "RdlPreview-" + Guid.NewGuid().ToString("N"));
    readonly Dictionary<string, RdlDef> subreports = new Dictionary<string, RdlDef>(StringComparer.OrdinalIgnoreCase);
    readonly Dictionary<string, int> rowCounts = new Dictionary<string, int>();
    int queryCount;

    public void DeleteTempFiles()
    {
        try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true); }
        catch (Exception ex) { Console.Error.WriteLine("WARNING: could not delete the report copies in " + tempDir + ": " + ex.Message); }
    }

    public int Main(string[] args)
    {
        if (args.Length == 0 || args[0].StartsWith("--"))
        {
            Console.Error.WriteLine("Usage: RdlPreview.exe <report.rdl> --out <file.pdf> [--param name=value]... [--png] [--images <dir>]");
            return 2;
        }
        string rdlPath = Path.GetFullPath(args[0]);
        string outPath = Path.ChangeExtension(rdlPath, ".preview.pdf");
        bool png = false;
        var provided = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        imagesDir = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "powerbi_files", "paginated-reports", "images"));
        for (int i = 1; i < args.Length; i++)
        {
            if (args[i] == "--out") outPath = Path.GetFullPath(args[++i]);
            else if (args[i] == "--images") imagesDir = Path.GetFullPath(args[++i]);
            else if (args[i] == "--png") png = true;
            else if (args[i] == "--param")
            {
                string kv = args[++i];
                int eq = kv.IndexOf('=');
                if (eq < 1) throw new ArgumentException("--param needs name=value, got: " + kv);
                string key = kv.Substring(0, eq);
                if (!provided.ContainsKey(key)) provided[key] = new List<string>();
                provided[key].Add(kv.Substring(eq + 1));
            }
            else throw new ArgumentException("Unknown argument: " + args[i]);
        }
        connString = Environment.GetEnvironmentVariable("RDLPREVIEW_CONN");
        if (string.IsNullOrEmpty(connString)) throw new InvalidOperationException("RDLPREVIEW_CONN is not set (run through relay preview).");

        reportDir = Path.GetDirectoryName(rdlPath);
        RdlDef main = Load(rdlPath);
        Console.WriteLine("Report:   " + main.Name);

        var report = CreateReport(main);

        // Parameter values: given on the command line, else the report's own defaults.
        var values = new Dictionary<string, object[]>(StringComparer.OrdinalIgnoreCase);
        foreach (var kv in provided)
        {
            var def = main.Param(kv.Key);
            if (def == null) throw new ArgumentException("Report has no parameter '" + kv.Key + "'. Parameters: " + string.Join(", ", main.Params.Select(p => p.Name)));
            values[def.Name] = kv.Value.Select(v => Convert(v, def.DataType)).ToArray();
        }
        IList<ReportParameterInfo> infos = null;
        try { infos = report.GetParameters(); } catch { }
        ResolveDefaults(main, values, infos);

        var missing = main.Params.Where(p => !values.ContainsKey(p.Name)).Select(p => p.Name).ToList();
        if (missing.Count > 0) throw new InvalidOperationException("No value for parameter(s): " + string.Join(", ", missing) + ". Pass them with --param name=value.");

        // Internal parameters can't be set, and the local engine can't run the queries behind
        // query-based defaults or valid values. Pin the values resolved above into the preview copy.
        if (PinParameters(main, values)) report = CreateReport(main);

        Console.WriteLine("Parameters:");
        foreach (var p in main.Params)
            Console.WriteLine("  " + p.Name + " = " + string.Join(", ", values[p.Name].Select(Show)) + (provided.ContainsKey(p.Name) ? "" : "   (default)"));

        foreach (var ds in main.DataSets.Values)
            report.DataSources.Add(new ReportDataSource(ds.Name, RunDataSet(main, ds, values)));

        report.SetParameters(main.Params.Where(p => p.HasPrompt).Select(p => new ReportParameter(p.Name, values[p.Name].Select(ToParamString).ToArray())));

        Warning[] warnings;
        string[] streams;
        string mime, encoding, ext;
        byte[] pdf = report.Render("PDF", null, out mime, out encoding, out ext, out streams, out warnings);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath));
        File.WriteAllBytes(outPath, pdf);
        // GetTotalPages() is only filled in by the interactive viewer; count the PDF's pages instead.
        int pages = Regex.Matches(Encoding.ASCII.GetString(pdf), @"/Type\s*/Page(?!s)").Count;

        Console.WriteLine("Data:");
        foreach (var kv in rowCounts) Console.WriteLine("  " + kv.Key + ": " + kv.Value + " row(s)");
        Console.WriteLine("Queries run (all rolled back): " + queryCount);
        foreach (var w in warnings ?? new Warning[0])
            Console.WriteLine("WARNING " + w.Severity + " " + w.ObjectName + ": " + w.Message);

        if (png)
        {
            for (int pg = 1; pg <= pages; pg++)
            {
                string deviceInfo = "<DeviceInfo><OutputFormat>PNG</OutputFormat><StartPage>" + pg + "</StartPage><EndPage>" + pg + "</EndPage><DpiX>110</DpiX><DpiY>110</DpiY></DeviceInfo>";
                byte[] img = report.Render("IMAGE", deviceInfo, out mime, out encoding, out ext, out streams, out warnings);
                File.WriteAllBytes(Path.ChangeExtension(outPath, null) + "_p" + pg + ".png", img);
            }
        }
        Console.WriteLine("Pages:    " + pages);
        Console.WriteLine("PDF:      " + outPath);
        return 0;
    }

    LocalReport CreateReport(RdlDef main)
    {
        var report = new LocalReport();
        report.DisplayName = main.Name;
        report.EnableExternalImages = true;
        report.EnableHyperlinks = true;
        // Load from a temp copy named after the report so Globals!ReportName is right.
        Directory.CreateDirectory(tempDir);
        string tempRdl = Path.Combine(tempDir, main.Name + ".rdl");
        File.WriteAllText(tempRdl, main.Text, new UTF8Encoding(false));
        report.ReportPath = tempRdl;
        subreports.Clear();
        foreach (var name in main.SubreportNames) LoadSubreportTree(report, name);
        report.SubreportProcessing += OnSubreportProcessing;
        return report;
    }

    // Preview copy only: internal (prompt-less) parameters get their resolved value as a plain
    // default, and query-based valid-value lists are dropped. Returns true if anything changed.
    bool PinParameters(RdlDef def, Dictionary<string, object[]> values)
    {
        var doc = XDocument.Parse(def.Text);
        XNamespace ns = doc.Root.Name.Namespace;
        bool changed = false;
        foreach (var el in doc.Descendants(ns + "ReportParameter").ToList())
        {
            var p = def.Param((string)el.Attribute("Name"));
            var vv = el.Element(ns + "ValidValues");
            if (vv != null && vv.Element(ns + "DataSetReference") != null) { vv.Remove(); changed = true; }
            if (p == null || p.HasPrompt || (p.DefaultDataSet == null && !p.DefaultIsExpression)) continue;
            var newDefault = new XElement(ns + "DefaultValue",
                new XElement(ns + "Values", values[p.Name].Select(x => new XElement(ns + "Value", ToParamString(x)))));
            var old = el.Element(ns + "DefaultValue");
            if (old != null) old.ReplaceWith(newDefault); else el.Element(ns + "DataType").AddAfterSelf(newDefault);
            changed = true;
        }
        if (changed) def.Text = doc.Declaration + Environment.NewLine + doc.ToString(SaveOptions.DisableFormatting);
        return changed;
    }

    void LoadSubreportTree(LocalReport report, string name)
    {
        if (subreports.ContainsKey(name)) return;
        string path = Path.Combine(reportDir, name + ".rdl");
        if (!File.Exists(path)) throw new FileNotFoundException("Subreport '" + name + "' not found next to the report (" + path + ").");
        var def = Load(path);
        subreports[name] = def;
        FixDataSetDefaults(def);
        // Loaded by file path, the engine resolves subreports from the same (temp) folder.
        // In file mode, local processing looks for subreports as <name>.rdlc.
        File.WriteAllText(Path.Combine(tempDir, name + ".rdlc"), def.Text, new UTF8Encoding(false));
        report.LoadSubreportDefinition(name, new StringReader(def.Text));
        foreach (var child in def.SubreportNames) LoadSubreportTree(report, child);
    }

    // Local processing can't run queries for a subreport's parameter defaults or valid values
    // (the report server does). For the preview copy only, run those lookups once here and
    // write the result in as a plain default, e.g. a time zone from an org dataset.
    void FixDataSetDefaults(RdlDef def)
    {
        var lookups = def.Params.Where(p => p.DefaultDataSet != null).ToList();
        var doc = XDocument.Parse(def.Text);
        XNamespace ns = doc.Root.Name.Namespace;
        bool changed = false;
        if (lookups.Count > 0)
        {
            var values = new Dictionary<string, object[]>(StringComparer.OrdinalIgnoreCase);
            ResolveDefaults(def, values, null);
            foreach (var p in lookups)
            {
                object[] v;
                if (!values.TryGetValue(p.Name, out v) || v.Length == 0) continue;
                var el = doc.Descendants(ns + "ReportParameter").First(x => (string)x.Attribute("Name") == p.Name);
                el.Element(ns + "DefaultValue").ReplaceWith(new XElement(ns + "DefaultValue",
                    new XElement(ns + "Values", v.Select(x => new XElement(ns + "Value", ToParamString(x))))));
                p.DefaultDataSet = null;
                p.DefaultValues = v.Select(ToParamString).ToList();
                p.DefaultIsExpression = false;
                Console.WriteLine("  (preview) " + def.Name + ": " + p.Name + " default looked up once as " + string.Join(", ", v.Select(Show)));
                changed = true;
            }
        }
        foreach (var vv in doc.Descendants(ns + "ReportParameter").Select(x => x.Element(ns + "ValidValues")).Where(x => x != null && x.Element(ns + "DataSetReference") != null).ToList())
        {
            vv.Remove();
            changed = true;
        }
        if (changed) def.Text = doc.Declaration + Environment.NewLine + doc.ToString(SaveOptions.DisableFormatting);
    }

    void OnSubreportProcessing(object sender, SubreportProcessingEventArgs e)
    {
        string key = Path.GetFileNameWithoutExtension(e.ReportPath);
        RdlDef sub;
        if (!subreports.TryGetValue(key, out sub)) throw new InvalidOperationException("Unexpected subreport " + e.ReportPath);
        var values = new Dictionary<string, object[]>(StringComparer.OrdinalIgnoreCase);
        foreach (ReportParameterInfo info in e.Parameters)
        {
            var def = sub.Param(info.Name);
            if (def != null && info.Values != null && info.Values.Count > 0)
                values[def.Name] = info.Values.Select(v => Convert(v, def.DataType)).ToArray();
        }
        ResolveDefaults(sub, values, null);
        foreach (string dsName in e.DataSourceNames)
        {
            DataSetDef ds;
            if (sub.DataSets.TryGetValue(dsName, out ds))
                e.DataSources.Add(new ReportDataSource(dsName, RunDataSet(sub, ds, values)));
        }
    }

    // Fills in any parameter without a value: engine-evaluated defaults (=Today() etc.),
    // literal defaults, then defaults that come from a dataset (e.g. org time zone).
    void ResolveDefaults(RdlDef def, Dictionary<string, object[]> values, IList<ReportParameterInfo> infos)
    {
        foreach (var p in def.Params)
        {
            if (values.ContainsKey(p.Name)) continue;
            var info = infos == null ? null : infos.FirstOrDefault(i => string.Equals(i.Name, p.Name, StringComparison.OrdinalIgnoreCase));
            if (p.DefaultDataSet == null && info != null && info.Values != null && info.Values.Count > 0)
                values[p.Name] = info.Values.Select(v => Convert(v, p.DataType)).ToArray();
            else if (p.DefaultDataSet == null && p.DefaultValues.Count > 0 && !p.DefaultIsExpression)
                values[p.Name] = p.DefaultValues.Select(v => Convert(v, p.DataType)).ToArray();
        }
        for (int pass = 0; pass < 5; pass++)
        {
            bool progress = false;
            foreach (var p in def.Params.Where(x => x.DefaultDataSet != null && !values.ContainsKey(x.Name)))
            {
                DataSetDef ds;
                if (!def.DataSets.TryGetValue(p.DefaultDataSet, out ds)) continue;
                if (!ds.QueryParams.All(q => CanEvaluate(q.Value, values))) continue;
                var table = RunDataSet(def, ds, values);
                var vals = table.Rows.Cast<DataRow>().Select(r => r[p.DefaultValueField]).Where(v => v != DBNull.Value).Select(v => (object)v).ToArray();
                values[p.Name] = p.MultiValue ? vals : vals.Take(1).ToArray();
                progress = true;
            }
            if (!progress) break;
        }
        foreach (var p in def.Params.Where(x => !values.ContainsKey(x.Name) && x.Nullable))
            values[p.Name] = new object[] { null };
    }

    DataTable RunDataSet(RdlDef def, DataSetDef ds, Dictionary<string, object[]> values)
    {
        string sql = ds.CommandText;
        var sqlParams = new List<SqlParameter>();
        foreach (var qp in ds.QueryParams)
        {
            string name = qp.Key.StartsWith("@") ? qp.Key : "@" + qp.Key;
            object[] vals = Evaluate(qp.Value, values, def.Name + "/" + ds.Name);
            if (vals.Length > 1)
            {
                // Multi-value: expand @p into @p_0, @p_1, ... the way the report server does.
                var names = vals.Select((v, i) => name + "_" + i).ToArray();
                sql = Regex.Replace(sql, Regex.Escape(name) + @"(?![\w@#$])", string.Join(", ", names), RegexOptions.IgnoreCase);
                for (int i = 0; i < vals.Length; i++) sqlParams.Add(new SqlParameter(names[i], vals[i] ?? DBNull.Value));
            }
            else
            {
                sqlParams.Add(new SqlParameter(name, vals.Length == 0 || vals[0] == null ? DBNull.Value : vals[0]));
            }
        }

        var table = new DataTable(ds.Name);
        using (var conn = new SqlConnection(connString))
        {
            conn.Open();
            using (var tx = conn.BeginTransaction())
            {
                try
                {
                    using (var cmd = new SqlCommand(sql, conn, tx))
                    {
                        cmd.CommandTimeout = 180;
                        if (string.Equals(ds.CommandType, "StoredProcedure", StringComparison.OrdinalIgnoreCase))
                            cmd.CommandType = System.Data.CommandType.StoredProcedure;
                        cmd.Parameters.AddRange(sqlParams.ToArray());
                        using (var reader = cmd.ExecuteReader()) table.Load(reader);
                    }
                }
                catch (SqlException ex)
                {
                    throw new InvalidOperationException("Query failed in " + def.Name + " / dataset " + ds.Name + ": " + ex.Message, ex);
                }
                finally
                {
                    tx.Rollback();
                }
            }
        }
        queryCount++;
        string key = def.Name + " / " + ds.Name;
        int count;
        rowCounts.TryGetValue(key, out count);
        rowCounts[key] = count + table.Rows.Count;
        return table;
    }

    static readonly Regex ParamRef = new Regex(@"^=\s*Parameters!(\w+)\.Value\s*$", RegexOptions.IgnoreCase);
    static readonly Regex JoinRef = new Regex(@"^=\s*Join\s*\(\s*Parameters!(\w+)\.Value\s*,\s*""([^""]*)""\s*\)\s*$", RegexOptions.IgnoreCase);

    static bool CanEvaluate(string expr, Dictionary<string, object[]> values)
    {
        if (!expr.StartsWith("=")) return true;
        var m = ParamRef.Match(expr);
        if (!m.Success) m = JoinRef.Match(expr);
        return m.Success && values.ContainsKey(m.Groups[1].Value);
    }

    static object[] Evaluate(string expr, Dictionary<string, object[]> values, string where)
    {
        if (!expr.StartsWith("=")) return new object[] { expr };
        object[] v;
        var m = ParamRef.Match(expr);
        if (m.Success)
        {
            if (values.TryGetValue(m.Groups[1].Value, out v)) return v;
            throw new InvalidOperationException(where + ": no value for parameter " + m.Groups[1].Value);
        }
        m = JoinRef.Match(expr);
        if (m.Success && values.TryGetValue(m.Groups[1].Value, out v))
            return new object[] { string.Join(m.Groups[2].Value, v.Select(x => System.Convert.ToString(x, CultureInfo.InvariantCulture))) };
        throw new NotSupportedException(where + ": query parameter expression not supported by preview yet: " + expr);
    }

    static object Convert(string s, string dataType)
    {
        if (s == null) return null;
        switch ((dataType ?? "String").ToLowerInvariant())
        {
            case "datetime":
                DateTime d;
                if (DateTime.TryParse(s, CultureInfo.CurrentCulture, DateTimeStyles.None, out d)) return d;
                return DateTime.Parse(s, CultureInfo.InvariantCulture);
            case "integer": return long.Parse(s, CultureInfo.InvariantCulture);
            case "float": return double.Parse(s, CultureInfo.InvariantCulture);
            case "boolean": return bool.Parse(s);
            default: return s;
        }
    }

    static string ToParamString(object v)
    {
        if (v == null) return null;
        if (v is DateTime) return ((DateTime)v).ToString("s", CultureInfo.InvariantCulture);
        return System.Convert.ToString(v, CultureInfo.InvariantCulture);
    }

    static string Show(object v)
    {
        return v == null ? "(null)" : v is DateTime ? ((DateTime)v).ToString("yyyy-MM-dd HH:mm") : v.ToString();
    }

    RdlDef Load(string path)
    {
        var def = new RdlDef { Name = Path.GetFileNameWithoutExtension(path) };
        string text = File.ReadAllText(path);
        // Unpacked reports (see Unpack-RdlImages.ps1) get their images put back in memory.
        text = Regex.Replace(text, @"<ImageData>images:([^<]+)</ImageData>", m =>
        {
            string file = Path.Combine(imagesDir, m.Groups[1].Value);
            if (!File.Exists(file)) throw new FileNotFoundException("Image for unpacked report not found: " + file);
            return "<ImageData>" + System.Convert.ToBase64String(File.ReadAllBytes(file)) + "</ImageData>";
        });
        def.Text = text;

        var doc = XDocument.Parse(text);
        XNamespace ns = doc.Root.Name.Namespace;
        foreach (var p in doc.Descendants(ns + "ReportParameter"))
        {
            var pd = new ParamDef
            {
                Name = (string)p.Attribute("Name"),
                DataType = (string)p.Element(ns + "DataType"),
                MultiValue = (string)p.Element(ns + "MultiValue") == "true",
                Nullable = (string)p.Element(ns + "Nullable") == "true",
                // A parameter without a prompt is internal (read-only): only its default applies.
                HasPrompt = p.Element(ns + "Prompt") != null,
            };
            var dv = p.Element(ns + "DefaultValue");
            if (dv != null)
            {
                var dsRef = dv.Element(ns + "DataSetReference");
                if (dsRef != null)
                {
                    pd.DefaultDataSet = (string)dsRef.Element(ns + "DataSetName");
                    pd.DefaultValueField = (string)dsRef.Element(ns + "ValueField");
                }
                foreach (var v in dv.Descendants(ns + "Value"))
                {
                    pd.DefaultValues.Add(v.Value);
                    if (v.Value.StartsWith("=")) pd.DefaultIsExpression = true;
                }
            }
            def.Params.Add(pd);
        }
        foreach (var d in doc.Descendants(ns + "DataSet"))
        {
            var q = d.Element(ns + "Query");
            if (q == null) continue;
            var dd = new DataSetDef
            {
                Name = (string)d.Attribute("Name"),
                CommandText = (string)q.Element(ns + "CommandText"),
                CommandType = (string)q.Element(ns + "CommandType"),
            };
            var qps = q.Element(ns + "QueryParameters");
            if (qps != null)
                foreach (var qp in qps.Elements(ns + "QueryParameter"))
                    dd.QueryParams.Add(new KeyValuePair<string, string>((string)qp.Attribute("Name"), (string)qp.Element(ns + "Value")));
            def.DataSets[dd.Name] = dd;
        }
        foreach (var s in doc.Descendants(ns + "Subreport"))
        {
            string name = (string)s.Element(ns + "ReportName");
            if (!string.IsNullOrEmpty(name) && !def.SubreportNames.Contains(name)) def.SubreportNames.Add(name);
        }
        return def;
    }
}
