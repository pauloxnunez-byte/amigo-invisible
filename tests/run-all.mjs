// Corre todos los tests (base y app) contra una base de prueba local. No toca Supabase.
import { spawnSync } from 'node:child_process';
let bad = 0;
for (const f of ['db.test.mjs', 'ui.test.mjs']) {
  console.log(`\n=== ${f} ===`);
  bad += spawnSync(process.execPath, [new URL(f, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], { stdio: 'inherit' }).status ? 1 : 0;
}
process.exit(bad);
