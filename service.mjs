import { cli } from './lib/local-service.mjs';

cli().catch(error => { console.error(error.message); process.exitCode = 1; });
