// "RDL Images.exe" - a click-to-run front end for Unpack-RdlImages.ps1 and
// Pack-RdlImages.ps1. The scripts do the actual work; this just picks the
// reports, runs the script and shows its output.
//
// Rebuild with build.cmd in the repo folder.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    [STAThread]
    static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new MainForm());
    }
}

class MainForm : Form
{
    const string UnpackScript = "Unpack-RdlImages.ps1";
    const string PackScript = "Pack-RdlImages.ps1";

    readonly string baseDir = AppDomain.CurrentDomain.BaseDirectory;
    readonly string scriptsDir;

    TextBox folderBox;
    CheckBox subfoldersBox;
    ListView reportList;
    TextBox logBox;
    Button unpackButton, packButton, refreshButton, browseButton;

    public MainForm()
    {
        scriptsDir = new[] { BuildInfo.ToolsDir, Path.Combine(baseDir, "scripts"), baseDir }
            .FirstOrDefault(d => File.Exists(Path.Combine(d, UnpackScript)));

        Text = "RDL Images - unpack / pack report images";
        Font = new Font("Segoe UI", 9.5f);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(860, 640);
        MinimumSize = new Size(600, 420);
        StartPosition = FormStartPosition.CenterScreen;

        BuildLayout();

        folderBox.Text = new[] {
            Path.Combine(baseDir, "local"),
            baseDir
        }.First(Directory.Exists).TrimEnd('\\');

        if (scriptsDir == null)
        {
            Shown += delegate
            {
                MessageBox.Show(this,
                    "Could not find " + UnpackScript + " in " + BuildInfo.ToolsDir + ", next to this program, or in a 'scripts' folder beside it.",
                    Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
            };
            return;
        }

        RefreshList();
        Log("Unpack: moves images out of the reports into the images folder so they are small and easy to edit.");
        Log("Pack:   puts the images back. Always pack before opening in Report Builder or uploading to Power BI.");
        Log("Select reports to act on just those; with nothing selected, the buttons act on every report listed.");
        Log("");
    }

    void BuildLayout()
    {
        var root = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4, Padding = new Padding(10) };
        root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        root.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        root.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        // Folder picker
        var folderRow = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 3, AutoSize = true };
        folderRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        folderRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        folderRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        folderRow.Controls.Add(new Label { Text = "Reports folder:", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 0);
        folderBox = new TextBox { Dock = DockStyle.Fill };
        folderBox.KeyDown += (s, e) => { if (e.KeyCode == Keys.Enter) { RefreshList(); e.SuppressKeyPress = true; } };
        folderRow.Controls.Add(folderBox, 1, 0);
        browseButton = new Button { Text = "Browse...", AutoSize = true };
        browseButton.Click += delegate { Browse(); };
        folderRow.Controls.Add(browseButton, 2, 0);
        root.Controls.Add(folderRow, 0, 0);

        // Options
        var optionsRow = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, WrapContents = false };
        subfoldersBox = new CheckBox { Text = "Include subfolders", AutoSize = true, Margin = new Padding(3, 7, 12, 3) };
        subfoldersBox.CheckedChanged += delegate { RefreshList(); };
        optionsRow.Controls.Add(subfoldersBox);
        refreshButton = new Button { Text = "Refresh", AutoSize = true };
        refreshButton.Click += delegate { RefreshList(); };
        optionsRow.Controls.Add(refreshButton);
        root.Controls.Add(optionsRow, 0, 1);

        // Report list above, output log below
        var split = new SplitContainer { Dock = DockStyle.Fill, Orientation = Orientation.Horizontal, SplitterDistance = 300 };
        reportList = new ListView { Dock = DockStyle.Fill, View = View.Details, FullRowSelect = true, HideSelection = false };
        reportList.Columns.Add("Report", 360);
        reportList.Columns.Add("Status", 110);
        reportList.Columns.Add("Size", 90, HorizontalAlignment.Right);
        reportList.Columns.Add("Folder", 240);
        reportList.SelectedIndexChanged += delegate { UpdateButtonText(); };
        split.Panel1.Controls.Add(reportList);
        logBox = new TextBox
        {
            Dock = DockStyle.Fill, Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Both,
            WordWrap = false, Font = new Font("Consolas", 9f), BackColor = SystemColors.Window
        };
        split.Panel2.Controls.Add(logBox);
        root.Controls.Add(split, 0, 2);

        // Actions
        var buttonRow = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, FlowDirection = FlowDirection.RightToLeft };
        packButton = new Button { AutoSize = true, Padding = new Padding(12, 4, 12, 4) };
        packButton.Click += delegate { RunScript(PackScript); };
        unpackButton = new Button { AutoSize = true, Padding = new Padding(12, 4, 12, 4) };
        unpackButton.Click += delegate { RunScript(UnpackScript); };
        buttonRow.Controls.Add(packButton);
        buttonRow.Controls.Add(unpackButton);
        root.Controls.Add(buttonRow, 0, 3);

        Controls.Add(root);
        UpdateButtonText();
    }

    void Browse()
    {
        using (var dialog = new FolderBrowserDialog { SelectedPath = folderBox.Text, Description = "Choose the folder with your .rdl reports" })
        {
            if (dialog.ShowDialog(this) == DialogResult.OK)
            {
                folderBox.Text = dialog.SelectedPath;
                RefreshList();
            }
        }
    }

    void RefreshList()
    {
        reportList.BeginUpdate();
        reportList.Items.Clear();
        string folder = folderBox.Text.Trim();
        if (Directory.Exists(folder))
        {
            var option = subfoldersBox.Checked ? SearchOption.AllDirectories : SearchOption.TopDirectoryOnly;
            foreach (var file in Directory.GetFiles(folder, "*.rdl", option).OrderBy(f => f, StringComparer.OrdinalIgnoreCase))
            {
                var info = new FileInfo(file);
                string text = File.ReadAllText(file);
                string status;
                Color color = SystemColors.WindowText;
                if (text.Contains("<ImageData>images:")) { status = "Unpacked"; color = Color.DarkOrange; }
                else if (text.Contains("<ImageData>")) { status = "Packed"; color = Color.ForestGreen; }
                else { status = "No images"; color = SystemColors.GrayText; }

                string relFolder = Path.GetDirectoryName(file).Substring(folder.TrimEnd('\\').Length).TrimStart('\\');
                var item = new ListViewItem(new[] { info.Name, status, FormatSize(info.Length), relFolder });
                item.UseItemStyleForSubItems = false;
                item.SubItems[1].ForeColor = color;
                item.Tag = file;
                reportList.Items.Add(item);
            }
        }
        reportList.EndUpdate();
        UpdateButtonText();
    }

    void UpdateButtonText()
    {
        string which = reportList.SelectedItems.Count > 0 ? "selected (" + reportList.SelectedItems.Count + ")" : "all";
        unpackButton.Text = "Unpack " + which;
        packButton.Text = "Pack " + which;
        bool any = reportList.Items.Count > 0;
        unpackButton.Enabled = any;
        packButton.Enabled = any;
    }

    void RunScript(string script)
    {
        var items = reportList.SelectedItems.Count > 0
            ? reportList.SelectedItems.Cast<ListViewItem>()
            : reportList.Items.Cast<ListViewItem>();
        var files = items.Select(i => (string)i.Tag).ToList();
        if (files.Count == 0) return;

        string scriptPath = Path.Combine(scriptsDir, script);
        string pathArg = string.Join(",", files.Select(Quote));
        string command = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; & " + Quote(scriptPath) + " -Path " + pathArg
            + " -ImagesDir " + Quote(Path.Combine(baseDir, "images")); // this program sits in paginated-reports

        var psi = new ProcessStartInfo("powershell.exe",
            "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"" + command + "\"")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = scriptsDir
        };

        SetBusy(true);
        Log("=== " + (script == UnpackScript ? "Unpacking" : "Packing") + " " + files.Count + " report(s) - " + DateTime.Now.ToString("HH:mm:ss") + " ===");

        new Thread(() =>
        {
            int exitCode = -1;
            try
            {
                using (var process = new Process { StartInfo = psi })
                {
                    process.OutputDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
                    process.ErrorDataReceived += (s, e) => { if (e.Data != null) Log("ERROR: " + e.Data); };
                    process.Start();
                    process.BeginOutputReadLine();
                    process.BeginErrorReadLine();
                    process.WaitForExit();
                    exitCode = process.ExitCode;
                }
            }
            catch (Exception ex)
            {
                Log("ERROR: could not start PowerShell: " + ex.Message);
            }
            BeginInvoke((Action)delegate
            {
                Log(exitCode == 0 ? "Done." : "Finished with errors - see above.");
                if (exitCode == 0 && script == UnpackScript)
                    Log("Remember to Pack before opening these in Report Builder or uploading them.");
                Log("");
                SetBusy(false);
                RefreshList();
            });
        }) { IsBackground = true }.Start();
    }

    static string Quote(string path)
    {
        return "'" + path.Replace("'", "''") + "'";
    }

    void SetBusy(bool busy)
    {
        foreach (Control c in new Control[] { unpackButton, packButton, refreshButton, browseButton, folderBox, subfoldersBox, reportList })
            c.Enabled = !busy;
        UseWaitCursor = busy;
    }

    void Log(string line)
    {
        if (InvokeRequired) { BeginInvoke((Action<string>)Log, line); return; }
        logBox.AppendText(line + Environment.NewLine);
    }

    static string FormatSize(long bytes)
    {
        return bytes >= 1024 * 1024
            ? (bytes / 1024.0 / 1024.0).ToString("0.0") + " MB"
            : (bytes / 1024.0).ToString("0") + " KB";
    }
}
