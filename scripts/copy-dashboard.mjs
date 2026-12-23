import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [from = path.join(root, 'src', 'dashboard'), to = path.join(root, 'dist', 'dashboard')] = process.argv.slice(2);

fs.rmSync(to, { recursive: true, force: true });
// old.html stays in the source tree and is never published.
fs.cpSync(from, to, { recursive: true, filter: (source) => path.basename(source) !== 'old.html' });
