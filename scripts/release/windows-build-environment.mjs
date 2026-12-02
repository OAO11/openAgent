// PowerShell consumes only project-owned keys, never a dump of the caller's environment.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { buildTempEnvironment, ensureBuildDir, newBuildTemp } from '../build-temp.mjs';

const group = process.argv[2];
const scratch = group ? mkdtempSync(join(ensureBuildDir('result', group), 'w-')) : newBuildTemp('w-');
console.log(JSON.stringify(buildTempEnvironment({}, scratch)));
