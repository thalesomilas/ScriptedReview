// DD-53: the packaged .vsix must stay under 750 KB. Run after `vsce package` (npm run package).
import { readFileSync, statSync } from 'node:fs';

const MAX_VSIX = 750 * 1024;
const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'));
const file = `${name}-${version}.vsix`;
const size = statSync(file).size;
console.log(`${file}: ${(size / 1024).toFixed(1)} KB`);
if (size > MAX_VSIX) {
  console.error(`VSIX exceeds ${MAX_VSIX} bytes (DD-53)`);
  process.exit(1);
}
