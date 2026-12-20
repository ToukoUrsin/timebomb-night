// Paths as a person reads them in output, logs and reports: relative to the repository root, never this
// machine's absolute paths (".try/runs/morning-report.md").
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const shownPath = (path: string): string => relative(REPO_ROOT, path) || '.';
