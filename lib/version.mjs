import { readFileSync } from 'node:fs';

export const { version: bridgeVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
