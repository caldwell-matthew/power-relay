// Where PowerRelay finds things.
//
// The reports, images, previews, reviews and deploy backups live in the powerbi_files working
// folder in the repo folder, or in the profile's folder when one is picked (gitignored: too big for the
// repo, and it holds real data). Set POWERRELAY_FILES to use a different working folder. Without a
// profile, make it a real environment variable rather than an .env setting, because build.cmd and the
// .ps1 scripts read it too; a profile only takes it from its own .env.
//
//   visual-reports\<env>\      Power BI reports from that environment: <report>.pbix, <report>\ (editable text)
//   paginated-reports\<env>\   paginated reports from that environment: <report>.rdl
//     each also has backups\ (older copies), previews\ and reviews\ (of deploying to it), made as needed
//   paginated-reports\local\   the .rdl files you edit; paginated-reports\images\ the images unpacked from them

import path from 'path';

import { homeDir, repoDir } from './config.mjs';

// Built by build.cmd.
export const previewExe = path.join(repoDir, 'lib', 'RdlPreview.exe');
export const root = process.env.POWERRELAY_FILES || path.join(homeDir, 'powerbi_files');
export const visualDir = path.join(root, 'visual-reports');
export const paginatedDir = path.join(root, 'paginated-reports');
export const imagesDir = path.join(paginatedDir, 'images');
export const rdlDir = path.resolve(paginatedDir, process.env.RDL_DIR || 'local');
