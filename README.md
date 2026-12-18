<img src="docs/logo.svg" alt="PowerRelay logo" width="140">

# PowerRelay

Manage Power BI reports and paginated (SSRS) reports from the command line, without Power BI Desktop or the Power BI website: edit reports as text, review every change like a pull request, deploy along the Deployment Pipeline, and manage deployment rules and data sources.

Everything goes through one command, `relay`. Run `relay help` for the list and `relay help <command>` for a command's full usage.

![The review page: what changed, the report before and after, and the changed lines](docs/review-page.png)

*`relay review` on a made-up report: what a deploy would change, before anything is deployed.*

## Commands

| Command | What it does | Changes anything? |
|---|---|---|
| **Power BI reports** | | |
| `relay list` | lists the reports in an environment | no |
| `relay pull` | downloads published `.pbix` files | no |
| `relay get` | downloads a report and its model as text you can edit | no |
| `relay push` | uploads your edited text | with `--yes`; never a customer environment |
| `relay render` | PDF of a **published** report, made by Power BI | no |
| `relay fix-date-slicers` | moves date slicers in your text copy onto a calendar table | only your local files |
| **Review and deploy** | | |
| `relay review` | builds the page above, for Power BI or paginated reports | no |
| `relay deploy` | deploys reports to the next pipeline stage | with `--yes` |
| `relay check` | checks database, gateway and owner after a deploy | only with `--refresh`, which refreshes the data |
| `relay rules` | lists, checks and edits deployment rules | `set` and `delete`, with `--yes` |
| **Paginated reports** | | |
| `relay rdl status`, `diff` | compares your `.rdl` files with the deployed ones | no |
| `relay rdl pull` | downloads a deployed `.rdl` | no |
| `relay rdl deploy` | uploads an `.rdl` | with `--yes` |
| `relay rdl render` | PDF of a **deployed** paginated report, made by Power BI | no |
| `relay preview` | PDF of a **local** `.rdl` you haven't deployed yet (Windows only) | no |
| **Data sources** | | |
| `relay switch-db` | moves reports to a new database address | with `--yes` |

## Quick start

You need Node 20.12 or later, git, and an app registration that can use your workspaces (see Setup).

1. In this folder, run `npm link`. That puts `relay` on your PATH.
2. Copy `.env.example` to `.env`, and fill in the three `POWERBI_...` sign-in settings and `ENVIRONMENTS`. The rest can wait until a command asks for it.
3. Run `relay list --env dev`. You should see your reports:

   ```
   dev: 2 Power BI reports
     Sales Overview                                dataset owner: owner@example.com
     Stock Levels                                  dataset owner: owner@example.com
   ```

4. Run `relay get "Sales Overview" --env dev` to download one as text. Neither command changes anything in Power BI.

## Setup

1. **Node 20.12 or later** and **git** (it makes the diffs), plus network access to your database for local previews.
2. **Settings:** copy `.env.example` to `.env` and fill it in. Everything specific to your tenant, databases and reports goes there; `.env` is gitignored, so never commit it. You need an [app registration (service principal)](https://learn.microsoft.com/power-bi/developer/embedded/embed-service-principal) that is allowed to use the Power BI APIs and is a member of each workspace and of the Deployment Pipeline.
3. **`npm link`** in this folder puts `relay` on your PATH.
4. **`build.cmd`** for paginated reports: downloads the Microsoft ReportViewer engine from nuget.org into `lib\` (about 18 MB, not committed), builds `lib\RdlPreview.exe` for local previews, and builds `RDL Images.exe`.
5. **`python -m pip install pypdfium2 pillow`** for the page images in reviews.

Windows is only needed for `build.cmd`, `relay preview` and `RDL Images.exe`. On macOS or Linux, install [PowerShell](https://learn.microsoft.com/powershell/scripting/install/installing-powershell) (`pwsh`) for `relay rdl deploy`, which uses it to check reports, and for the image scripts.

**The reports themselves are not in the repo.** `.rdl` and `.pbix` files, text copies of Power BI reports, previews, reviews and deploy backups live in the gitignored `powerbi_files` folder, split by kind and then by environment:

```
visual-reports\<env>\          Power BI reports: <report>.pbix, and <report>\ with its editable text
paginated-reports\<env>\       paginated reports pulled from that environment: <report>.rdl
paginated-reports\local\       the .rdl files you edit
paginated-reports\images\      images unpacked from them
```

Each `<env>` folder also gets `backups\` (the older copy whenever one is replaced), `previews\` and `reviews\` (of deploying to that environment) when needed.

Set the `POWERRELAY_FILES` environment variable (not in `.env`: the PowerShell scripts and `build.cmd` read it too) to use a different one.

## Several clients: profiles

Give each client its own folder under `profiles\` (gitignored), with its own copy of `.env.example`:

```
profiles\acme\.env              settings and credentials
profiles\acme\powerbi_files\    visual-reports\ and paginated-reports\ (created as needed)
profiles\globex\.env
```

Pick one per command with `relay --profile acme list --env dev`, or for a whole terminal session by setting `POWERRELAY_PROFILE` (PowerShell: `$env:POWERRELAY_PROFILE = 'acme'`; bash/zsh: `export POWERRELAY_PROFILE=acme`). Every command prints the profile it runs against.

Once any profile exists, commands refuse to run without one, and the `.env` and `powerbi_files` in the repo folder are ignored, so you can't deploy to the wrong client by forgetting the flag. A profile's `.env` wins over variables already set in your shell. When you're done with a client, delete its folder.

`build.cmd` and the image scripts don't know about profiles: set `POWERRELAY_FILES` to the profile's `powerbi_files` folder before running them, or copy `RDL Images.exe` into its `paginated-reports` folder (it uses the `images` folder next to it).

## Environments and safety

`ENVIRONMENTS` in `.env` lists your Deployment Pipeline's stages in order; the examples here use dev → test → production. Mark the ones your customers use with `"customer": true`. Everything is read-only or a dry run until you add `--yes`, and `relay push` never writes to a customer environment. Reports listed in `DEV_ONLY_REPORTS` never leave the first environment.

All environments use the database server in `DB_SERVER`, unless one has its own `"server"`; that one also needs its own `DB_CONNECTION_<NAME>` for local previews.

## Changing a Power BI report

1. **Back up:** `relay pull [report] --env <env|all>` saves the published `.pbix` as `visual-reports\<env>\<report>.pbix`. Exports include the data, so a full pull is large. Reports on the large semantic model format can't be exported this way; `get` still works.
2. **Get:** `relay get <report> --env dev` saves the report (PBIR JSON, one file per page and visual) and its semantic model (TMDL) as text in `visual-reports\<env>\<report>\` (a copy with edits you haven't pushed moves to `backups\`), the same layout as a Desktop `.pbip` project.
3. **Edit** the files.
4. **Push to dev:** `relay push <report>` shows the diff against what's published (add `--env` if you have text copies from several environments). `--yes` uploads the model, refreshes the dataset, uploads the report, and takes back Power BI's stored copy. What was published before goes to `backups\` as text.
5. **Look at it:** `relay render <report> --env dev --as <org>` has Power BI export the report as a PDF into `visual-reports\<env>\previews\`, viewed as that org through row-level security. This needs `RLS_ROLE`, the models' role that filters on the user name. (A service principal can't run DAX against row-level security datasets, so this is how to see what an org sees.)
6. **Review:** `relay review [report ...] --from dev --to test --note "what and why"` builds the review page (below). Do this before anything moves past dev.
7. **Deploy:** `relay deploy <report ...> --from dev --to test` lists exactly what would be deployed, and which other reports use the same datasets; `--yes` deploys it. Then repeat one stage at a time.

## The review page

`relay review` builds `visual-reports\<to>\reviews\<from>-to-<to>_<time>\index.html`, a pull-request style page for every report that differs between two environments:

- **What changed**, in plain terms: tables, columns, measures and calendar formulas, relationships, perspectives, translations (not the synonyms Power BI generates), and which field each visual uses.
- **Output**: the report rendered before (`--to`) and after (`--from`). Each environment has its own orgs, so each side renders as an org with data there: by default the environment's `org` in `ENVIRONMENTS`. Use `--as-base` / `--as-head` to choose, and always for an environment without one.
- **Files changed**: line diffs of the model (TMDL) and each visual, ignoring what is expected to differ between environments (the parameters named by `DATABASE_PARAMETER` / `SERVER_PARAMETER`, the workspace connection) and formatting.

Anything that differs and isn't part of your change shows up too, because a pipeline deploy carries it. `--no-render` skips the pictures; `--images-from <review folder> [--rerender base|head]` reuses an earlier review's.

**Paginated reports** get the same page with `--rdl`, in `paginated-reports\<to>\reviews\`:

- `relay review --rdl <file.rdl|folder ...> --to <env> [--db <env>]` compares local files with what's deployed in `--to`. Files named one by one are always shown; files found in a folder only when they differ.
- `relay review --rdl [report ...] --from <env> --to <env>` compares two environments, including client workspaces.

**What changed** lists data sources, datasets (SQL, query parameters, fields, filters), parameters, embedded images and layout items (tables, textboxes with their text, subreports, charts, page header and footer). **Files changed** shows readable copies: one `.sql` file per dataset, `parameters.txt`, `images.txt` (images as `[image <hash>]` placeholders, packed or unpacked alike), `layout.xml` and `report.xml`. The database name in connection strings is ignored, because deploys set it per environment. Each deployed side's data source binding is listed, with a warning for a wrong database or server or a missing gateway. **Output** is Power BI's render of the deployed report; a local file is rendered by `RdlPreview.exe` against `--db` (default: the `--to` database, read-only). `--param name=value` goes to both renders; otherwise each report's defaults are used.

## Deploying along the pipeline

`relay deploy <report ...|--list file> --from <env> --to <next env> [--yes]` deploys only the named reports and their datasets, one stage at a time, and only over items already paired in the next stage, so report IDs and links to them never change. After deploying it runs `relay check --refresh`: each dataset's database and server parameters, its data source (database and server) and gateway binding, its owner, and a refresh so calculated tables are rebuilt.

## Deployment rules

Microsoft publishes no API for deployment rules, so `relay rules` uses the API the Power BI website itself uses. Only an item's owner can change its rules and that API refuses app sign-ins, so it signs in as you with a device code (it prints a code to enter at microsoft.com/devicelogin). It needs `POWERBI_CLUSTER_URL` and `PIPELINE_NUMBER`; `.env.example` says where to find them. The API is undocumented, so it can change without notice.

- `relay rules list [--stage <stage|all>]`: every rule on every dataset and paginated report.
- `relay rules check`: only rules that look wrong (a missing or wrong `DATABASE_PARAMETER` rule, a `SERVER_PARAMETER` rule that doesn't fit the environment's `server`, a data source rule on `OLD_DB_SERVER`).
- `relay rules set <stage> <item> <parameter>=<value> [--yes]` and `relay rules delete <stage> <item> <parameter> [--yes]`.

## Paginated reports

1. **Check:** `relay rdl status [folder]` compares local reports (default folder: `paginated-reports\local`, or `RDL_DIR`) with what's deployed in the customer environments.
2. **Edit** the `.rdl` in `paginated-reports\local\`. To start from a deployed one, `relay rdl pull <report> --env <env>` downloads it into `paginated-reports\<env>\`; copy it from there. Unpack its images first with `RDL Images.exe` if you're editing the XML directly.
3. **Preview locally:** `relay preview <report.rdl> --db test [--param name=value]` renders a PDF with real data. Every query runs in a transaction that is always rolled back.
4. **Diff and review:** `relay rdl diff <report.rdl> --env test` shows the raw diff against the deployed report; `relay review --rdl <report.rdl> --to test` builds the review page (above). Do the review before anything moves past dev.
5. **Deploy:** `relay rdl deploy <report.rdl> --env test` is a dry run; `--yes` uploads. It validates first (RDL schema plus field, dataset and parameter references), points the report at the target environment's database, backs up the deployed version to `paginated-reports\<env>\backups\`, overwrites it in place (same ID, so links to it don't change), and checks the data source and gateway binding afterwards. For a new report it prints `NEW_REPORT_NOTE`, if set. Every SQL connection in a report is pointed at the one target database, so a report that reads a second, unrelated database is refused.
6. **Check what users get:** `relay rdl render <report> --env test [--param name=value]` has Power BI render the deployed report.

Client-specific reports (names starting with `<client>_` for a client in `CLIENT_WORKSPACES`) go to that client's own workspaces; everything else goes to the pipeline workspaces. If a client has no workspace for a customer environment, `relay rdl deploy` refuses its reports there, so other customers can't see them.

## Other tools

- `relay fix-date-slicers <report ...>` edits text copies from `relay get` so each Between date slicer uses a calendar table instead of the data's own date column. Row-level security limits a slicer on a data column to the org's own first and last dates, so an org whose work is all on one day sees a slicer stuck on that day. The calendar runs from Jan 1 of the first data year to today (or the last data date if later, at most 5 years ahead). It never changes a `DateTable` that loads its data from somewhere or has several relationships.
- `relay switch-db <workspace> [--yes] [--take-over] [--only <name>]` finds reports and datasets still on the old database address (`OLD_DB_SERVER`), or switched to `DB_SERVER` but not bound to the gateway (`GATEWAY_ID`), and fixes them. It waits for the refreshes, and lists anything that failed.
- `scripts\deploy\Take-OverAsMe.ps1 <workspace name>,... [-Apply]` takes over every dataset and paginated report in those workspaces as you, so you can edit their deployment rules in the browser. Needs `Install-Module MicrosoftPowerBIMgmt -Scope CurrentUser`.
- `skills\` holds agent skills for building Power BI reports as PBIP projects.

## When something goes wrong

| What you see | What to do |
|---|---|
| `Power BI sign-in failed` | Check the three `POWERBI_...` settings in `.env`. Client secrets expire. |
| `401`, `403` or `404` from a workspace | Add the app registration to that workspace as a member, and check the workspace id in `ENVIRONMENTS`. A Power BI admin must also allow service principals to use the APIs. |
| `... is not set` | Add that setting to the `.env` file it names; `.env.example` explains each one. |
| `Pick a profile` | You have folders in `profiles\`, so add `--profile <name>` (see Several clients). |
| `requires effective identity` | The report uses row-level security: add `--as <org>` to `relay render`, and set `RLS_ROLE`. |
| `No module named 'pypdfium2'` in a review | Run `python -m pip install pypdfium2 pillow`, with the Python that `python` starts. Homebrew's Python also needs `--break-system-packages`. Or use `--no-render` to skip the pictures. |
| `could not run ... RdlPreview.exe` | Local previews need Windows and `build.cmd`. Elsewhere, deploy to your first environment and use `relay rdl render`. |
| `Power BI is busy, trying again` | Nothing: relay waits and carries on. |

## Files

| Where | What it is |
|---|---|
| `relay.mjs` | the `relay` command: runs the scripts below |
| `.env.example` | every setting |
| `build.cmd` | builds the two Windows programs |
| `docs\` | the pictures in this README |
| `scripts\powerbi\` | Power BI reports: list, pull, get, push, render (`pbi.mjs`), and the calendar-table slicer fix (`fix-date-slicers.mjs`) |
| `scripts\paginated\` | paginated reports: status, pull, diff, deploy, render (`report.mjs`), and their validation (`Test-Rdl.ps1`, `xsd\`) |
| `scripts\review\` | the pull-request style review page: `review.mjs`, its page (`review-template.html`), the list of changes (`compare.mjs`) and page images (`pdf-pages.py`) |
| `scripts\preview\` | local previews of paginated reports: `preview.mjs`, the program it runs (`RdlPreview.cs`) and the ReportViewer download (`Restore-Lib.ps1`) |
| `scripts\images\` | move images out of and back into `.rdl` files: `Unpack-RdlImages.ps1`, `Pack-RdlImages.ps1`, and `RDL Images.exe` (`RdlImagesApp.cs`) |
| `scripts\deploy\` | deploy and check (`pipeline.mjs`), deployment rules (`rules.mjs`), database address and ownership changes (`switch-db-server.mjs`, `Take-OverAsMe.ps1`) |
| `scripts\shared\` | used by all of them: settings (`config.mjs`), folders (`paths.mjs`), small helpers (`util.mjs`), the Power BI and Fabric APIs (`powerbi.mjs`), `.rdl` parsing (`rdl.mjs`) |
| `lib\` | not committed: the ReportViewer engine plus the built `RdlPreview.exe` |

`npm test` runs the tests (`*.test.mjs`). They need no settings and never contact Power BI. The ones for the PowerShell scripts are skipped without PowerShell.

## License

[MIT](LICENSE) for PowerRelay's own code. All `.xsd` files in `scripts\paginated\xsd\` are owned by Microsoft, and `build.cmd` downloads Microsoft packages with their own terms: see [NOTICE](NOTICE). PowerRelay is not affiliated with Microsoft.

## Created By

Matthew Caldwell
