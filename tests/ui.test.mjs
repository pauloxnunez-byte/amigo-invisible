// Test end-to-end de la app (navegador real) contra la base de prueba local.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { makeDb, rpc, newCode, activateAll, serve, PEOPLE, check, failures, ROOT } from './lib.mjs';

const OUT = path.join(ROOT, 'tests', 'out'); fs.mkdirSync(OUT, { recursive: true });
const db = await makeDb();
const { srv, url } = await serve(db);
const browser = await chromium.launch();
const errors = [];

async function newPage(vp = { width: 390, height: 860 }) {
  const ctx = await browser.newContext({ viewport: vp });
  await ctx.addInitScript((api) => { window.__API__ = api; }, url);
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => errors.push('PAGEERR ' + e.message));
  pg.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text())) errors.push('CONSOLE ' + m.text()); });
  await pg.goto(url + '/');
  return pg;
}
const text = (pg) => pg.innerText('#app');

console.log('Activación de Gabi (la admin) con código y PIN propio');
const code = await newCode(db, 'gabi');
let pg = await newPage();
await pg.click('[data-a="pick"][data-id="gabi"]');
await pg.fill('#codeIn', 'ZZZZZZ'); await pg.click('[data-a="checkCode"]');
await pg.waitForTimeout(300);
check(await pg.isVisible('#codeIn'), 'código equivocado: se queda en la pantalla del código');
await pg.fill('#codeIn', code.toLowerCase()); await pg.click('[data-a="checkCode"]');
await pg.waitForSelector('#newPin1');
check(true, 'código correcto: lo primero que pide es elegir el PIN');
await pg.fill('#newPin1', '2468'); await pg.fill('#newPin2', '1111'); await pg.click('[data-a="activate"]');
await pg.waitForTimeout(200);
check(await pg.isVisible('#newPin1'), 'si los PIN no coinciden, no avanza');
await pg.fill('#newPin1', '2468'); await pg.fill('#newPin2', '2468'); await pg.click('[data-a="activate"]');
await pg.waitForSelector('nav.bar');
check((await text(pg)).includes('Ho ho ho, Gabi'), 'entra a la app');

console.log('Salir y volver a entrar con el PIN');
await pg.click('[data-a="logout"]');
await pg.click('[data-a="pick"][data-id="gabi"]');
check(await pg.isVisible('#pinIn'), 'ya activada: pide PIN, no código');
await pg.fill('#pinIn', '0000'); await pg.press('#pinIn', 'Enter'); await pg.waitForTimeout(300);
check(await pg.isVisible('#pinIn'), 'PIN equivocado no entra');
await pg.fill('#pinIn', '2468'); await pg.press('#pinIn', 'Enter');
await pg.waitForSelector('nav.bar');
check(true, 'PIN correcto entra');
await pg.reload(); await pg.waitForSelector('nav.bar');
check(true, 'la sesión se mantiene al recargar');

console.log('Panel de la admin');
await pg.click('nav [data-t="admin"]');
let t = await text(pg);
check(t.includes('099000000') && t.includes('Generar código'), 've teléfonos y botones de código');
await pg.click('[data-a="newCode"][data-id="ana"]');
await pg.waitForSelector('a[href^="https://wa.me/598"]');
const wa = await pg.getAttribute('a[href^="https://wa.me/598"]', 'href');
const anaCode = decodeURIComponent(wa).match(/código: ([A-Z0-9]{6})/)[1];
check(wa.startsWith('https://wa.me/59899000000') && decodeURIComponent(wa).includes('pauloxnunez-byte.github.io/amigo-invisible'), 'link de WhatsApp con el número, el código y la dirección de la app');
await pg.click('[data-a="draw"]');
check((await text(pg)).includes('¿Segura?'), 'el sorteo pide confirmación');
await pg.click('[data-a="draw"]');
await pg.waitForSelector('text=Sorteo hecho');
check(true, 'sorteo hecho desde la app');
t = await text(pg);
check(!t.includes('Sortear') && !/le regala a/.test(t), 'la admin no puede ver ni repetir el sorteo');

// el resto se activa por la base (más rápido)
const tok = {};
for (const [id] of PEOPLE) if (!['gabi', 'ana'].includes(id)) {
  tok[id] = (await rpc(db, 'activate', { p_id: id, p_code: await newCode(db, id), p_pin: '1234' })).token;
}
const A = Object.fromEntries((await db.query('select giver, receiver from assignments')).rows.map((r) => [r.giver, r.receiver]));
const giverOf = Object.fromEntries(Object.entries(A).map(([g, r]) => [r, g]));

console.log('Ana entra con el código que le mandó la admin');
const pa = await newPage();
await pa.click('[data-a="pick"][data-id="ana"]');
await pa.fill('#codeIn', anaCode); await pa.press('#codeIn', 'Enter');
await pa.waitForSelector('#newPin1');
await pa.fill('#newPin1', '1357'); await pa.fill('#newPin2', '1357'); await pa.press('#newPin2', 'Enter');
await pa.waitForSelector('nav.bar');
check(!(await pa.isVisible('nav [data-t="admin"]')), 'Ana no tiene pestaña Admin');
await pa.click('[data-a="show"]');
const recvName = PEOPLE.find((p) => p[0] === A.ana)[1];
check((await pa.innerText('.dossier')).includes(recvName), 'Ana ve a quién le regala');

console.log('Pistas, deseos, mensajes y acertijo');
await pa.click('nav [data-t="me"]');
await pa.fill('[data-bind="wish:want"]', 'Un libro de misterio'); await pa.press('[data-bind="wish:want"]', 'Tab');
await pa.waitForTimeout(300);
for (const c of ['PISTA_ANA_1', 'PISTA_ANA_2']) { await pa.fill('#newClue', c); await pa.click('[data-a="addClue"]'); await pa.waitForTimeout(250); }
check((await text(pa)).includes('PISTA_ANA_2'), 'Ana carga pistas');
await pa.click('[data-a="delClue"]'); await pa.waitForTimeout(250);
check(!(await text(pa)).includes('PISTA_ANA_1'), 'Ana borra una pista');
// quien regala a Ana prepara todo por la base
const g = giverOf.ana;
await rpc(db, 'add_clue', { p_token: tok[g] || null, p_text: 'PISTA_DEL_GIVER' }).catch(() => {});
await rpc(db, 'save_riddle', { p_token: tok[g], p_q: '¿Qué tiene agujas y no cose?', p_a: 'reloj / un reloj' }).catch(() => {});
await rpc(db, 'save_verse', { p_token: tok[g], p_text: 'Rosas son rojas' }).catch(() => {});
await rpc(db, 'send_msg', { p_token: tok[g], p_role: 'g', p_text: 'Hola Ana, soy tu amigo invisible' }).catch(() => {});
const gname = PEOPLE.find((p) => p[0] === g)[1];
await pa.click('nav [data-t="home"]'); await pa.reload(); await pa.waitForSelector('nav.bar');
if (g !== 'gabi') {
  check((await pa.innerText('nav [data-t="inbox"]')).includes('1'), 'aviso de mensaje nuevo en el Buzón');
  await pa.click('nav [data-t="inbox"]');
  t = await text(pa);
  check(t.includes('Hola Ana, soy tu amigo invisible') && t.includes('Tu amigo invisible 🤫') && !t.includes(gname), 'el mensaje llega sin nombre');
  await pa.fill('#ans', 'una aguja'); await pa.click('[data-a="answer"]'); await pa.waitForTimeout(300);
  check((await text(pa)).includes('Intentos: 1'), 'respuesta mal: sigue bajo llave');
  await pa.fill('#ans', '¡Un Relój!'); await pa.click('[data-a="answer"]'); await pa.waitForSelector('text=Regalo desbloqueado');
  t = await text(pa);
  check(t.includes('Rosas son rojas') && t.includes('sigue siendo un misterio') && !t.includes(gname), 'desbloquea, ve el verso, no ve quién fue');
  await pa.fill('#msgIn', 'Gracias misterioso!'); await pa.click('[data-a="send"]'); await pa.waitForTimeout(300);
  const sg = await rpc(db, 'get_state', { p_token: tok[g] });
  check(sg.msgsG.some((m) => m.text === 'Gracias misterioso!' && m.from === 'r'), 'la respuesta de Ana le llega a quien le regala');
  await pa.click('nav [data-t="detective"]');
  t = await text(pa);
  check(t.includes('PISTA_DEL_GIVER') && t.includes('sumó una pista nueva'), 'Detective: ve las pistas de su amigo invisible y el aviso');
  const st = await pa.evaluate(() => JSON.stringify({ ...V, people: null, myBets: null }));
  check(!st.includes('reloj') && !st.includes('"' + g + '"'), 'ni la respuesta del acertijo ni el id de quien le regala llegan al navegador' + (st.includes('reloj') ? ' [reloj]' : '') + (st.includes('"' + g + '"') ? ' [id ' + g + ']' : ''));
}

console.log('Apuestas y soplos');
await pa.click('nav [data-t="detective"]');
const sus = PEOPLE.map((p) => p[0]).find((i) => i !== 'ana' && i !== 'dani' && i !== 'fede');
await pa.click(`[data-a="quick"][data-id="${sus}"]`); await pa.waitForTimeout(300);
check((await rpc(db, 'get_state', { p_token: await loginTok('ana', '1357') })).myBets[sus]?.to === 'ana', 'apuesta rápida guardada en el servidor');
await pa.fill('#soploIn', 'SOPLO_DE_ANA'); await pa.click('[data-a="soplo"]'); await pa.waitForTimeout(300);
check((await text(pa)).includes('SOPLO_DE_ANA') && (await text(pa)).includes('(tuyo)'), 'soplo publicado');
const sb = await rpc(db, 'get_state', { p_token: tok.bruno });
check(sb.soplos.some((s) => s.text === 'SOPLO_DE_ANA' && !s.by && !s.mine), 'los demás ven el soplo sin autor');
async function loginTok(id, pin) { return (await rpc(db, 'login', { p_id: id, p_pin: pin })).token; }

console.log('Fotos');
const jpg = path.join(OUT, 'foto.jpg');
await pa.screenshot({ path: jpg, type: 'jpeg', clip: { x: 0, y: 0, width: 300, height: 300 } });
await pa.click('nav [data-t="me"]');
await pa.setInputFiles('#photoIn', jpg); await pa.waitForSelector('.polaroid img');
check(true, 'Ana sube su foto');
await pg.reload(); await pg.waitForSelector('nav.bar');
await pg.click('nav [data-t="detective"]');
check(await pg.isVisible('.row img.av'), 'la foto de Ana le aparece a la admin');

console.log('Actualización automática');
await pa.click('nav [data-t="detective"]');
await rpc(db, 'add_soplo', { p_token: tok.bruno, p_text: 'SOPLO_EN_VIVO' });
await pa.evaluate(() => poll());
await pa.waitForTimeout(400);
check((await text(pa)).includes('SOPLO_EN_VIVO'), 'un soplo nuevo aparece sin recargar');

console.log('Revelación');
await pg.click('nav [data-t="admin"]');
await pg.click('[data-a="phaseNext"]'); await pg.click('[data-a="phaseNext"]'); await pg.waitForSelector('text=Revelar quién es quién');
await pg.click('[data-a="phaseNext"]'); await pg.click('[data-a="phaseNext"]'); await pg.waitForSelector('.pill:has-text("Revelado")');
await pa.evaluate(() => poll()); await pa.waitForTimeout(400);
await pa.click('nav [data-t="detective"]');
t = await text(pa);
check(t.includes('¡La revelación!') && t.includes('Ranking familiar') && t.includes('SOPLO_DE_ANA (tuyo) — Ana'), 'revelación, ranking y autores de soplos'); if(!t.includes('Ranking familiar')) console.log(t.slice(0,600));

console.log('Sesión cerrada desde otro lado');
await db.exec(`delete from sessions where pid='ana'`);
await pa.click('nav [data-t="home"]'); await pa.evaluate(() => poll()); await pa.waitForTimeout(400);
check(await pa.isVisible('[data-a="pick"]'), 'si la sesión deja de valer, vuelve a la pantalla de entrada');

console.log('Diseño en distintos tamaños');
for (const w of [360, 390, 768, 1280]) {
  const p = await newPage({ width: w, height: 860 });
  await p.click('[data-a="pick"][data-id="bruno"]'); await p.fill('#pinIn', '1234'); await p.press('#pinIn', 'Enter');
  await p.waitForSelector('nav.bar');
  for (const tb of ['home', 'me', 'friend', 'inbox', 'detective']) {
    await p.click(`nav [data-t="${tb}"]`); await p.waitForTimeout(150);
    const over = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    if (over) check(false, `desborde horizontal en ${w}px / ${tb}`);
    if (tb === 'home' || tb === 'detective') await p.screenshot({ path: path.join(OUT, `${w}-${tb}.png`), fullPage: true });
  }
  const pos = await p.evaluate(() => getComputedStyle(document.querySelector('nav.bar')).position);
  check(pos === 'fixed', `${w}px: barra inferior fija, sin desbordes`);
  await p.context().close();
}

check(errors.length === 0, 'sin errores de JavaScript' + (errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''));
await browser.close(); srv.close();
console.log(failures() ? `\n❌ ${failures()} fallas` : '\n✅ app OK');
process.exit(failures() ? 1 : 0);
