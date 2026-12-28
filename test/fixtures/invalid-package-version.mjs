import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageFile = fileURLToPath(new URL('../../package.json', import.meta.url));
const read = fs.readFileSync;

fs.readFileSync = (file, ...rest) => {
  const content = read(file, ...rest);
  if (typeof file !== 'string' || path.relative(packageFile, file) !== '') return content;
  const text = JSON.stringify({ ...JSON.parse(String(content)), version: 'invalid' });
  return typeof content === 'string' ? text : Buffer.from(text);
};
