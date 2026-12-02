// Base de datos de prueba en memoria (PGlite = Postgres real en WASM) + un
// servidor que imita la API RPC de Supabase, para probar sin tocar producción.
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Gente ficticia con la misma estructura que la familia (3 parejas, 1 admin).
export const PEOPLE = [
  ['ana', 'Ana', null, false], ['bruno', 'Bruno', null, false], ['carla', 'Carla', null, false],
  ['dani', 'Dani', 'fede', false], ['eli', 'Eli', 'gabi', false], ['hugo', 'Hugo', null, false],
  ['fede', 'Fede', 'dani', false], ['gabi', 'Gabi', 'eli', true], ['ines', 'Inés', 'juan', false],
  ['juan', 'Juan', 'ines', false],
];

export async function makeDb() {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create schema if not exists extensions;
    do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
    do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;`);
  await db.exec(fs.readFileSync(path.join(ROOT, 'supabase', 'schema.sql'), 'utf8').replace(/notify pgrst.*$/m, ''));
  const vals = PEOPLE.map(([id, n, p, a], i) => `('${id}','${n}','09900000${i}',${p ? `'${p}'` : 'null'},${a},${i})`).join(',');
  await db.exec(`insert into public.participants(id,name,phone,partner,is_admin,ord) values ${vals};`);
  return db;
}

export async function newCode(db, id) {
  return (await db.query(`select ai.new_code($1) as c`, [id])).rows[0].c;
}

// llama una función como lo haría PostgREST (rol anon, argumentos con nombre)
export async function rpc(db, fn, args = {}) {
  if (!/^[a-z_]+$/.test(fn)) throw new Error('fn');
  const keys = Object.keys(args);
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
  return db.transaction(async (tx) => {
    await tx.exec('set local role anon');
    const res = await tx.query(sql, keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k])));
    return res.rows[0].r;
  });
}

export async function activateAll(db) {
  const tok = {};
  for (const [id] of PEOPLE) {
    const code = await newCode(db, id);
    const r = await rpc(db, 'activate', { p_id: id, p_code: code, p_pin: '1234' });
    tok[id] = r.token;
  }
  return tok;
}

// servidor: sirve index.html y responde POST /rest/v1/rpc/<fn>
export function serve(db, port = 0) {
  const srv = http.createServer(async (req, res) => {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'apikey, content-type, authorization', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const m = req.url.match(/^\/rest\/v1\/rpc\/([a-z_]+)$/);
    if (m && req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      try {
        const out = await rpc(db, m[1], body ? JSON.parse(body) : {});
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(400, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: 'P0001', message: e.message }));
      }
      return;
    }
    const f = req.url === '/' ? 'index.html' : req.url.split('?')[0].replace(/^\//, '');
    const fp = path.join(ROOT, f);
    if (fp.startsWith(ROOT) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      res.writeHead(200, { 'Content-Type': fp.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
      return res.end(fs.readFileSync(fp));
    }
    res.writeHead(404); res.end();
  });
  return new Promise((ok) => srv.listen(port, '127.0.0.1', () => ok({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}

let fails = 0;
export function check(cond, msg) { console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) fails++; }
export function failures() { return fails; }
