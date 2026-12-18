#!/usr/bin/env node
// relay: one command for PowerRelay. Each subcommand runs one of the files in scripts\ with the
// rest of the arguments; `relay help <command>` shows the comment at the top of that script. --profile <name> works
// with every command and is passed on as POWERRELAY_PROFILE.

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));

// subcommand -> [script, arguments put in front of the user's]
const COMMANDS = {
	// Power BI reports
	list: ['powerbi/pbi.mjs', ['list']],
	pull: ['powerbi/pbi.mjs', ['pull']],
	get: ['powerbi/pbi.mjs', ['get']],
	push: ['powerbi/pbi.mjs', ['push']],
	render: ['powerbi/pbi.mjs', ['render']],
	'fix-date-slicers': ['powerbi/fix-date-slicers.mjs', []],
	// review and deploy
	review: ['review/review.mjs', []],
	deploy: ['deploy/pipeline.mjs', ['deploy']],
	check: ['deploy/pipeline.mjs', ['check']],
	rules: ['deploy/rules.mjs', []],
	// paginated reports
	rdl: ['paginated/report.mjs', []],
	preview: ['preview/preview.mjs', []],
	// data sources
	'switch-db': ['deploy/switch-db-server.mjs', []],
};

const HELP = `relay: manage Power BI and paginated reports from the command line.

Power BI reports
  relay list --env <env|all>                  reports in a pipeline workspace, with dataset owners
  relay pull [report] --env <env|all>         back up published .pbix files
  relay get <report> --env dev                save a report and its model as editable text
  relay push <report> [--env <env>] [--yes]   upload edited text (dry run without --yes; never a customer environment)
  relay render <report> --env <env> [--as <org>]   PDF of the published report, as an org sees it
  relay fix-date-slicers <report ...> [--env <env>]   move Between date slicers onto a calendar table

Review and deploy
  relay review [report ...] [--from dev] [--to test] [--note "..."]   pull-request style review page
  relay review --rdl <file.rdl|folder ...> --to <env>               the same for paginated reports (local files)
  relay review --rdl [report ...] --from <env> --to <env>           paginated reports, environment to environment
  relay deploy <report ...|--list file> --from <env> --to <next env> [--yes]   deploy along the pipeline
  relay check <report ...|--list file> --env <env> [--refresh]       parameters, data source, gateway, owner
  relay rules list|check|set|delete ...       deployment pipeline rules (signs in as you)

Paginated reports
  relay rdl status|pull|diff|deploy|render ...   compare, deploy and render .rdl reports
  relay preview <report.rdl> --db <env>       local PDF preview with real data (read-only)

Data sources
  relay switch-db <workspace> [--yes]         move items off the old database address

  relay help <command>                        that command's full usage

Settings come from .env next to this script: copy .env.example to start. With several clients, use
profiles/<name>/.env for each and add --profile <name> to any command (or set POWERRELAY_PROFILE).`;

const argv = process.argv.slice(2);
const at = argv.indexOf('--profile');
if (at >= 0) {
	const [, name] = argv.splice(at, 2);
	if (!name || name.startsWith('-')) { console.error('--profile needs a name'); process.exit(1); }
	process.env.POWERRELAY_PROFILE = name;
}
const [cmd, ...rest] = argv;
if (!cmd || cmd === 'help' && !rest.length || cmd === '--help' || cmd === '-h') {
	console.log(HELP);
	process.exit(0);
}
const target = COMMANDS[cmd === 'help' ? rest[0] : cmd];
if (!target) {
	console.error(`Unknown command "${cmd === 'help' ? rest[0] : cmd}". Run relay help for the list.`);
	process.exit(1);
}
const [script, prefix] = target;
if (cmd === 'help') {
	// Not by running the script: review without arguments reviews every report.
	const lines = fs.readFileSync(path.join(here, 'scripts', script), 'utf8').split(/\r?\n/);
	console.log(lines.slice(0, lines.findIndex(l => !l.startsWith('//'))).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
	process.exit(0);
}
const { checkProfile, profile } = await import('./scripts/shared/config.mjs');
checkProfile();
if (profile) console.error(`Profile: ${profile}\n`); // stderr, so piped output stays clean
const r = spawnSync(process.execPath, [path.join(here, 'scripts', script), ...prefix, ...rest], { stdio: 'inherit' });
process.exit(r.status ?? 1);
