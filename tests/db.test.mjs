// Tests de la base: sorteo, acceso, permisos y reglas de visibilidad.
import { makeDb, rpc, newCode, activateAll, PEOPLE, check, failures } from './lib.mjs';

const db = await makeDb();
const err = async (p) => { try { await p; return null; } catch (e) { return e.message; } };
const anonErr = (sql) => db.transaction(async (tx) => { await tx.exec('set local role anon'); const e = await err(tx.query(sql)); await tx.rollback(); return e; });
const ids = PEOPLE.map((p) => p[0]);
const partner = Object.fromEntries(PEOPLE.map((p) => [p[0], p[2]]));

console.log('Permisos del rol anon');
for (const t of ['participants', 'assignments', 'sessions', 'profiles', 'clues', 'soplos', 'messages', 'bets', 'settings']) {
  const e = await anonErr(`select * from public.${t}`);
  check(e && /permission denied/.test(e), `anon no puede leer la tabla ${t}`);
}
for (const f of ['ai.new_code(\'ana\')', 'ai.recv(\'ana\')']) {
  const e = await anonErr(`select ${f}`);
  check(e && /permission denied/.test(e), `anon no puede llamar ${f}`);
}

console.log('Activación con código de un solo uso');
const code = await newCode(db, 'ana');
check(/^[A-Z2-9]{6}$/.test(code), 'el código tiene 6 caracteres');
check((await rpc(db, 'check_code', { p_id: 'ana', p_code: 'XXXXXX' })).ok === false, 'código incorrecto rechazado');
check((await rpc(db, 'check_code', { p_id: 'ana', p_code: code.toLowerCase() })).ok === true, 'código correcto aceptado (sin importar mayúsculas)');
check(/pin_invalido/.test(await err(rpc(db, 'activate', { p_id: 'ana', p_code: code, p_pin: '12a' }))), 'PIN de formato inválido rechazado');
const act = await rpc(db, 'activate', { p_id: 'ana', p_code: code, p_pin: '4321' });
check(act.token && act.token.length === 64, 'activar devuelve sesión');
check((await rpc(db, 'activate', { p_id: 'ana', p_code: code, p_pin: '9999' })).error === 'codigo_incorrecto', 'el código no se puede usar dos veces');
check((await rpc(db, 'login', { p_id: 'ana', p_pin: '0000' })).error === 'pin_incorrecto', 'PIN incorrecto rechazado');
check(!!(await rpc(db, 'login', { p_id: 'ana', p_pin: '4321' })).token, 'login con el PIN elegido');
const pinHash = (await db.query(`select pin_hash from participants where id='ana'`)).rows[0].pin_hash;
check(pinHash.startsWith('$2') && !pinHash.includes('4321'), 'el PIN se guarda hasheado (bcrypt)');
check(/sin_activar/.test(await err(rpc(db, 'login', { p_id: 'bruno', p_pin: '1234' }))), 'sin activar no se puede entrar con PIN');

console.log('Bloqueo por intentos fallidos');
for (let i = 0; i < 5; i++) await rpc(db, 'login', { p_id: 'ana', p_pin: '0000' });
check(/bloqueado/.test(await err(rpc(db, 'login', { p_id: 'ana', p_pin: '4321' }))), 'tras 5 PIN fallidos queda bloqueado (aunque después ponga el bueno)');
await db.exec(`update participants set locked_until = null, fails = 0 where id='ana'`);

console.log('Reset de PIN con código nuevo cierra sesiones viejas');
const old = (await rpc(db, 'login', { p_id: 'ana', p_pin: '4321' })).token;
const c2 = await newCode(db, 'ana');
check(!!(await rpc(db, 'login', { p_id: 'ana', p_pin: '4321' })).token, 'el PIN viejo sigue andando mientras nadie use el código');
await rpc(db, 'activate', { p_id: 'ana', p_code: c2, p_pin: '5555' });
check(/sin_sesion/.test(await err(rpc(db, 'get_state', { p_token: old }))), 'la sesión vieja quedó cerrada');

const tok = await activateAll(db);

console.log('Sorteo');
check(/solo_admin/.test(await err(rpc(db, 'admin_draw', { p_token: tok.ana }))), 'solo la admin puede sortear');
await rpc(db, 'admin_draw', { p_token: tok.gabi });
check(/ya_sorteado/.test(await err(rpc(db, 'admin_draw', { p_token: tok.gabi }))), 'no se puede sortear dos veces');
const A = Object.fromEntries((await db.query('select giver, receiver from assignments')).rows.map((r) => [r.giver, r.receiver]));
check(Object.keys(A).length === 10 && new Set(Object.values(A)).size === 10, 'todos regalan y todos reciben una vez');
check(ids.every((g) => A[g] !== g && A[g] !== partner[g]), 'nadie se saca a sí mismo ni a su pareja');
const giverOf = Object.fromEntries(Object.entries(A).map(([g, r]) => [r, g]));

// estadística: muchos sorteos válidos y distintos
{
  const seen = new Set(); let bad = 0;
  for (let i = 0; i < 150; i++) {
    await db.exec('delete from assignments');
    await db.exec(`update settings set phase='setup'`);
    await rpc(db, 'admin_draw', { p_token: tok.gabi });
    const a = Object.fromEntries((await db.query('select giver, receiver from assignments')).rows.map((r) => [r.giver, r.receiver]));
    if (!ids.every((g) => a[g] && a[g] !== g && a[g] !== partner[g]) || new Set(Object.values(a)).size !== 10) bad++;
    seen.add(JSON.stringify(ids.map((g) => a[g])));
  }
  check(bad === 0, `150 sorteos, todos válidos (${seen.size} combinaciones distintas)`);
  check(seen.size > 140, 'los sorteos son variados (aleatorios)');
  await db.exec('delete from assignments');
  for (const [g, r] of Object.entries(A)) await db.query('insert into assignments values ($1,$2)', [g, r]);
}

console.log('Visibilidad');
for (const id of ids) await rpc(db, 'add_clue', { p_token: tok[id], p_text: 'PISTA_' + id });
await rpc(db, 'save_wish', { p_token: tok.ana, p_field: 'want', p_value: 'DESEO_ANA' });
await rpc(db, 'save_riddle', { p_token: tok[giverOf.ana], p_q: '¿Qué tiene manos y no aplaude?', p_a: 'reloj / un Relój' });
await rpc(db, 'save_verse', { p_token: tok[giverOf.ana], p_text: 'VERSO_SECRETO' });
await rpc(db, 'send_msg', { p_token: tok[giverOf.ana], p_role: 'g', p_text: 'hola desde las sombras' });
await rpc(db, 'add_soplo', { p_token: tok.bruno, p_text: 'SOPLO_B' });
let leaks = [];
for (const me of ids) {
  const s = await rpc(db, 'get_state', { p_token: tok[me] });
  const txt = JSON.stringify(s);
  if (s.recv !== A[me]) leaks.push(me + ': recv incorrecto');
  for (const o of ids) if (txt.includes('PISTA_' + o) !== (o === me || o === giverOf[me])) leaks.push(`${me} ve pista de ${o}`);
  // el id del que me regala no aparece en ningún lado salvo como persona del listado
  const noPeople = JSON.stringify({ ...s, people: null, myBets: null, adminPeople: null });
  if (giverOf[me] !== A[me] && noPeople.includes('"' + giverOf[me] + '"')) leaks.push(`${me} recibe el id de quien le regala`);
  if (s.assign || s.scores) leaks.push(me + ' ve el sorteo completo');
  if (txt.includes('reloj') && me !== giverOf.ana) leaks.push(me + ' ve la respuesta del acertijo');
  if (me !== 'gabi' && (s.adminPeople || txt.includes('09900000'))) leaks.push(me + ' ve teléfonos');
  if (txt.includes('VERSO_SECRETO') && me !== giverOf.ana) leaks.push(me + ' ve el verso antes de desbloquear');
  if (s.soplos.some((x) => x.by)) leaks.push(me + ' ve autor de soplo');
}
check(leaks.length === 0, 'nadie ve lo que no debe' + (leaks.length ? ': ' + leaks.slice(0, 5).join('; ') : ''));
const sAna = await rpc(db, 'get_state', { p_token: tok.ana });
check(sAna.gift.ready && sAna.gift.q.includes('manos') && sAna.msgsR.length === 1, 'Ana ve el acertijo y el mensaje de su amigo invisible');
check(JSON.stringify(await rpc(db, 'get_state', { p_token: tok[giverOf.ana] })).includes('DESEO_ANA'), 'quien regala a Ana ve su lista de deseos');
check((await rpc(db, 'get_state', { p_token: tok.bruno })).soplos.find((x) => x.text === 'SOPLO_B').mine === true, 'el autor ve "(tuyo)" en su soplo');
check((await rpc(db, 'get_state', { p_token: tok.gabi })).adminPeople.length === 10, 'la admin ve teléfonos y estado de activación');

console.log('Acertijo');
check((await rpc(db, 'answer_riddle', { p_token: tok.ana, p_answer: 'un sol' })).ok === false, 'respuesta mal → no abre');
check((await rpc(db, 'answer_riddle', { p_token: tok.ana, p_answer: '¡UN RELOJ!' })).ok === true, 'respuesta con mayúsculas, tildes y signos → abre');
const sAna2 = await rpc(db, 'get_state', { p_token: tok.ana });
check(sAna2.gift.unlocked && sAna2.gift.verse === 'VERSO_SECRETO' && sAna2.gift.tries === 2 && !sAna2.gift.from, 've el verso, cuenta intentos y sigue sin saber quién fue');

console.log('Apuestas');
const x = ids.find((i) => i !== 'ana');
check(/apuesta_invalida/.test(await err(rpc(db, 'set_bet', { p_token: tok.ana, p_x: 'ana', p_to: 'bruno' }))), 'no se apuesta sobre uno mismo');
check(/apuesta_invalida/.test(await err(rpc(db, 'set_bet', { p_token: tok.dani, p_x: 'ana', p_to: A.dani }))), 'no se apuesta a tu propio receptor para otro');
check(/apuesta_invalida/.test(await err(rpc(db, 'set_bet', { p_token: tok.ana, p_x: 'dani', p_to: 'fede' }))), 'no se apuesta a que alguien le regala a su pareja');
// Ana apuesta bien quién le regala a ella (5 pts en jugando)
await rpc(db, 'set_bet', { p_token: tok.ana, p_x: giverOf.ana, p_to: 'ana' });
// otra apuesta al mismo receptor reemplaza la anterior
const other = ids.find((i) => i !== 'ana' && i !== giverOf.ana && i !== partner.ana);
await rpc(db, 'set_bet', { p_token: tok.ana, p_x: other, p_to: 'ana' });
let bets = (await rpc(db, 'get_state', { p_token: tok.ana })).myBets;
check(Object.keys(bets).length === 1 && bets[other], 'una sola apuesta por receptor');
await rpc(db, 'set_bet', { p_token: tok.ana, p_x: giverOf.ana, p_to: 'ana' });
await rpc(db, 'admin_next_phase', { p_token: tok.gabi });
bets = (await rpc(db, 'get_state', { p_token: tok.ana })).myBets;
check(bets[giverOf.ana].ph === 1, 'la apuesta hecha en "jugando" conserva su valor al pasar a Navidad');

console.log('Revelación');
check((await rpc(db, 'get_state', { p_token: tok.ana })).soplos[0].by == null, 'antes de revelar, soplos sin autor');
await rpc(db, 'admin_next_phase', { p_token: tok.gabi });
const fin = await rpc(db, 'get_state', { p_token: tok.ana });
check(fin.phase === 'revelado' && fin.assign && fin.assign.ana === A.ana, 'al revelar se ve el sorteo completo');
check(fin.soplos[0].by === 'bruno', 'al revelar aparecen los autores de los soplos');
check(fin.gift.from === giverOf.ana, 'al revelar se sabe quién te regaló');
const sc = fin.scores.find((s) => s.id === 'ana');
check(sc.hits === 1 && sc.hp === 5 && sc.unlocked, 'Ana: 1 acierto de 5 pts + desbloqueó');
check(/fase_cerrada/.test(await err(rpc(db, 'set_bet', { p_token: tok.ana, p_x: other, p_to: 'bruno' }))), 'después de revelar no se apuesta');
check(/fase_invalida/.test(await err(rpc(db, 'admin_next_phase', { p_token: tok.gabi }))), 'no hay fase después de revelado');

console.log(failures() ? `\n❌ ${failures()} fallas` : '\n✅ base OK');
process.exit(failures() ? 1 : 0);
