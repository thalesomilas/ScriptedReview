// Starts vitest with normalized paths (npm test / npx vitest both fine elsewhere).
// On Windows a lower-case drive letter (e.g. `d:\repo`, common in VS Code terminals) makes vitest's
// runner load under `d:/…` while test files import `vitest` under `D:/…`: two module instances,
// and every suite fails with "Cannot read properties of undefined (reading 'config')".
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const upperDrive = (p) => p.replace(/^[a-z]:/, (d) => d.toUpperCase());

const cwd = process.cwd();
if (upperDrive(cwd) !== cwd) process.chdir(upperDrive(cwd));

const root = upperDrive(join(dirname(fileURLToPath(import.meta.url)), '..'));
process.argv[1] = join(root, 'node_modules', 'vitest', 'vitest.mjs');
await import(pathToFileURL(process.argv[1]).href);
