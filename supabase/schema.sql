-- =====================================================================
-- Amigo Invisible · esquema de base de datos (Supabase / Postgres)
-- Pegar entero en Supabase → SQL Editor → Run.
-- Se puede volver a correr: borra y recrea TODO (¡incluidos los datos!).
--
-- Seguridad:
--  * Todas las tablas tienen RLS activado y NINGUNA política: desde la
--    app (clave publishable / rol anon) no se puede leer ni escribir
--    ninguna tabla directamente.
--  * Todo pasa por funciones SECURITY DEFINER que validan la sesión y
--    aplican las reglas de visibilidad del juego.
--  * PINs y códigos se guardan hasheados (bcrypt). Las sesiones, como
--    sha256 de un token aleatorio.
-- Este archivo NO tiene datos personales: esos van en datos-familia.sql.
-- =====================================================================

create extension if not exists pgcrypto with schema extensions;

drop schema if exists ai cascade;          -- funciones internas (no expuestas)
create schema ai;
revoke all on schema ai from public;

-- borra versiones anteriores de las funciones de la API
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = any(array['login_info','check_code','activate','login','logout',
              'get_state','get_photos','set_photo','save_wish','add_clue','del_clue','change_pin','save_verse',
              'save_riddle','send_msg','answer_riddle','set_bet','add_soplo','mark_seen','admin_draw',
              'admin_next_phase','admin_set_date','admin_new_code','ai_new_profile'])
  loop execute 'drop function ' || f.sig || ' cascade'; end loop;
end $$;

drop table if exists public.bets, public.messages, public.soplos, public.clues,
  public.assignments, public.sessions, public.profiles, public.participants,
  public.settings cascade;

-- ---------------------------------------------------------------- tablas
create table public.participants(
  id            text primary key,
  name          text not null,
  phone         text,
  partner       text,
  is_admin      boolean not null default false,
  ord           int not null default 0,
  pin_hash      text,
  code_hash     text,
  fails         int not null default 0,
  locked_until  timestamptz
);
create table public.profiles(
  id         text primary key references public.participants on delete cascade,
  want text not null default '', need text not null default '', surprise text not null default '',
  verse text not null default '',
  riddle_q text not null default '', riddle_a text not null default '',
  unlocked boolean not null default false,
  tries int not null default 0,
  photo text, photo_v bigint not null default 0,
  seen_feed bigint not null default 0, seen_g bigint not null default 0, seen_r bigint not null default 0
);
create table public.sessions(
  token_hash text primary key,
  pid text not null references public.participants on delete cascade,
  created_at timestamptz not null default now()
);
create table public.settings(
  id int primary key default 1 check (id = 1),
  phase text not null default 'setup' check (phase in ('setup','jugando','navidad','revelado')),
  event_date text not null default '2026-12-24T21:00'
);
create table public.assignments(
  giver    text primary key references public.participants,
  receiver text not null unique references public.participants
);
create table public.clues(
  id bigint generated always as identity primary key,
  author text not null references public.participants on delete cascade,
  text text not null,
  ts bigint not null
);
create table public.soplos(
  id bigint generated always as identity primary key,
  author text not null references public.participants on delete cascade,
  text text not null,
  ts bigint not null
);
create table public.messages(
  id bigint generated always as identity primary key,
  giver text not null references public.participants on delete cascade,  -- el hilo es del que regala
  from_role text not null check (from_role in ('g','r')),
  text text not null,
  ts bigint not null
);
create table public.bets(
  bettor text not null references public.participants on delete cascade,
  x      text not null references public.participants on delete cascade, -- "x le regala a..."
  to_id  text not null references public.participants on delete cascade,
  phase  text not null,
  primary key (bettor, x),
  unique (bettor, to_id)
);
insert into public.settings default values;

create function public.ai_new_profile() returns trigger language plpgsql security definer set search_path = public as
$$ begin insert into public.profiles(id) values (new.id) on conflict do nothing; return new; end $$;
create trigger participants_profile after insert on public.participants
  for each row execute function public.ai_new_profile();

do $$
declare t text;
begin
  foreach t in array array['participants','profiles','sessions','settings','assignments','clues','soplos','messages','bets'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
  end loop;
end $$;

-- ---------------------------------------------------------------- utilidades internas
create function ai.now_ms() returns bigint language sql volatile as
$$ select (extract(epoch from clock_timestamp())*1000)::bigint $$;

create function ai.err(code text) returns void language plpgsql as
$$ begin raise exception '%', code using errcode = 'P0001'; end $$;

create function ai.norm(s text) returns text language sql immutable as $$
  select btrim(regexp_replace(regexp_replace(lower(translate(coalesce(s,''),
    'ÁÀÄÂÃÉÈËÊÍÌÏÎÓÒÖÔÕÚÙÜÛÑÇáàäâãéèëêíìïîóòöôõúùüûñç',
    'AAAAAEEEEIIIIOOOOOUUUUNCaaaaaeeeeiiiiooooouuuunc')),
    '[^a-z0-9 ]', ' ', 'g'), '\s+', ' ', 'g'))
$$;

create function ai.phase() returns text language sql stable as
$$ select phase from public.settings where id = 1 $$;

create function ai.phase_idx(p text) returns int language sql immutable as
$$ select array_position(array['setup','jugando','navidad','revelado'], p) - 1 $$;

create function ai.recv(g text) returns text language sql stable as
$$ select receiver from public.assignments where giver = g $$;

create function ai.giver_of(r text) returns text language sql stable as
$$ select giver from public.assignments where receiver = r $$;

create function ai.drawn() returns boolean language sql stable as
$$ select exists(select 1 from public.assignments) $$;

-- valida el token y devuelve el id del participante
create function ai.me(p_token text) returns text language plpgsql stable as $$
declare v text;
begin
  select pid into v from public.sessions
   where token_hash = encode(extensions.digest(coalesce(p_token,''), 'sha256'), 'hex');
  if v is null then perform ai.err('sin_sesion'); end if;
  return v;
end $$;

create function ai.require_admin(p_token text) returns text language plpgsql stable as $$
declare v text := ai.me(p_token);
begin
  if not (select is_admin from public.participants where id = v) then perform ai.err('solo_admin'); end if;
  return v;
end $$;

create function ai.new_session(p_id text) returns text language plpgsql as $$
declare tok text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  insert into public.sessions(token_hash, pid) values (encode(extensions.digest(tok, 'sha256'), 'hex'), p_id);
  return tok;
end $$;

-- bloqueo progresivo tras intentos fallidos (PIN o código)
create function ai.check_lock(p_id text) returns void language plpgsql as $$
declare lu timestamptz;
begin
  select locked_until into lu from public.participants where id = p_id;
  if lu is not null and lu > now() then
    perform ai.err('bloqueado:' || ceil(extract(epoch from (lu - now()))/60)::int);
  end if;
end $$;

create function ai.fail(p_id text) returns void language plpgsql as $$
declare f int;
begin
  update public.participants set fails = fails + 1 where id = p_id returning fails into f;
  if f >= 5 then
    update public.participants
       set locked_until = now() + least(interval '24 hours', interval '5 minutes' * power(2, f - 5))
     where id = p_id;
  end if;
end $$;

-- genera un código de activación de un solo uso (6 caracteres sin ambiguos)
create function ai.new_code(p_id text) returns text language plpgsql as $$
declare
  alpha text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  b bytea := extensions.gen_random_bytes(6);
  c text := '';
  i int;
begin
  if not exists(select 1 from public.participants where id = p_id) then perform ai.err('no_existe'); end if;
  for i in 0..5 loop c := c || substr(alpha, (get_byte(b, i) % 32) + 1, 1); end loop;
  update public.participants
     set code_hash = extensions.crypt(c, extensions.gen_salt('bf', 8)), fails = 0, locked_until = null
   where id = p_id;
  return c;
end $$;

-- ---------------------------------------------------------------- API pública (sin sesión)
create function public.login_info() returns json
language sql stable security definer set search_path = public, extensions as $$
  select coalesce(json_agg(json_build_object(
    'id', p.id, 'name', p.name,
    'activated', p.pin_hash is not null,
    'photo_v', coalesce(pr.photo_v, 0)) order by p.ord, p.id), '[]'::json)
  from participants p left join profiles pr on pr.id = p.id
$$;

-- verifica un código (paso 1 de la activación) sin consumirlo
create function public.check_code(p_id text, p_code text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare h text;
begin
  perform ai.check_lock(p_id);
  select code_hash into h from participants where id = p_id;
  if h is null or extensions.crypt(upper(btrim(coalesce(p_code,''))), h) <> h then
    perform ai.fail(p_id);
    return json_build_object('ok', false);
  end if;
  return json_build_object('ok', true);
end $$;

-- paso 2: consume el código, guarda el PIN elegido y abre sesión
create function public.activate(p_id text, p_code text, p_pin text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare h text;
begin
  perform ai.check_lock(p_id);
  if coalesce(p_pin,'') !~ '^\d{4}$' then perform ai.err('pin_invalido'); end if;
  select code_hash into h from participants where id = p_id for update;
  if h is null or extensions.crypt(upper(btrim(coalesce(p_code,''))), h) <> h then
    perform ai.fail(p_id);
    return json_build_object('error', 'codigo_incorrecto');   -- sin excepción: así el fallo queda contado
  end if;
  update participants
     set pin_hash = extensions.crypt(p_pin, extensions.gen_salt('bf', 8)),
         code_hash = null, fails = 0, locked_until = null
   where id = p_id;
  delete from sessions where pid = p_id;           -- cualquier sesión anterior queda afuera
  return json_build_object('token', ai.new_session(p_id), 'me', p_id);
end $$;

create function public.login(p_id text, p_pin text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare h text;
begin
  perform ai.check_lock(p_id);
  select pin_hash into h from participants where id = p_id;
  if h is null then perform ai.err('sin_activar'); end if;
  if extensions.crypt(coalesce(p_pin,''), h) <> h then
    perform ai.fail(p_id);
    return json_build_object('error', 'pin_incorrecto');      -- sin excepción: así el fallo queda contado
  end if;
  update participants set fails = 0, locked_until = null where id = p_id;
  return json_build_object('token', ai.new_session(p_id), 'me', p_id);
end $$;

-- ---------------------------------------------------------------- API con sesión
create function public.logout(p_token text) returns json
language plpgsql security definer set search_path = public, extensions as $$
begin
  delete from sessions where token_hash = encode(extensions.digest(coalesce(p_token,''), 'sha256'), 'hex');
  return json_build_object('ok', true);
end $$;

-- Todo lo que la persona puede ver, ya filtrado.
create function public.get_state(p_token text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare
  me text := ai.me(p_token);
  ph text := ai.phase();
  rev boolean := (ph = 'revelado');
  r text := ai.recv(me);
  g text := ai.giver_of(me);
  adm boolean;
  mp profiles; rp profiles; gp profiles;
  res jsonb;
begin
  select is_admin into adm from participants where id = me;
  select * into mp from profiles where id = me;
  select * into rp from profiles where id = r;
  select * into gp from profiles where id = g;

  res := jsonb_build_object(
    'me', me,
    'admin', adm,
    'phase', ph,
    'eventDate', (select event_date from settings where id = 1),
    'drawn', ai.drawn(),
    'people', (select coalesce(jsonb_agg(jsonb_build_object(
                 'id', p.id, 'name', p.name, 'partner', p.partner,
                 'photo_v', coalesce(pr.photo_v, 0)) order by p.ord, p.id), '[]'::jsonb)
               from participants p left join profiles pr on pr.id = p.id),
    'recv', r,
    'myWish', jsonb_build_object('want', mp.want, 'need', mp.need, 'surprise', mp.surprise),
    'recvWish', case when r is null then null else jsonb_build_object('want', rp.want, 'need', rp.need, 'surprise', rp.surprise) end,
    'myClues', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'text', text) order by id), '[]'::jsonb) from clues where author = me),
    'giverClues', (select coalesce(jsonb_agg(jsonb_build_object('text', text, 'ts', ts) order by id), '[]'::jsonb) from clues where author = g),
    'myVerse', mp.verse,
    'myRiddle', jsonb_build_object('q', mp.riddle_q, 'a', mp.riddle_a),
    'recvUnlocked', coalesce(rp.unlocked, false),
    'gift', case when g is null then null else jsonb_build_object(
              'ready', gp.riddle_q <> '' and gp.riddle_a <> '',
              'q', case when gp.riddle_a <> '' then gp.riddle_q else '' end,
              'unlocked', mp.unlocked,
              'tries', mp.tries,
              'verse', case when mp.unlocked then gp.verse else null end,
              'from', case when rev then g else null end) end,
    'msgsG', (select coalesce(jsonb_agg(jsonb_build_object('from', from_role, 'text', text, 'ts', ts) order by id), '[]'::jsonb) from messages where giver = me),
    'msgsR', case when g is null then '[]'::jsonb else
             (select coalesce(jsonb_agg(jsonb_build_object('from', from_role, 'text', text, 'ts', ts) order by id), '[]'::jsonb) from messages where giver = g) end,
    'myBets', (select coalesce(jsonb_object_agg(x, jsonb_build_object('to', to_id, 'ph', ai.phase_idx(phase))), '{}'::jsonb) from bets where bettor = me),
    'soplos', (select coalesce(jsonb_agg(jsonb_build_object('text', text, 'ts', ts, 'mine', author = me,
                 'by', case when rev then author else null end) order by ts desc, id desc), '[]'::jsonb) from soplos),
    'seen', jsonb_build_object('feed', mp.seen_feed, 'g', mp.seen_g, 'r', mp.seen_r),
    'myPhoto', mp.photo is not null
  );

  if rev then
    res := res || jsonb_build_object(
      'assign', (select jsonb_object_agg(giver, receiver) from assignments),
      'scores', (select jsonb_agg(s) from (
         select jsonb_build_object(
           'id', p.id,
           'hits', (select count(*) from bets b join assignments a on a.giver = b.x and a.receiver = b.to_id where b.bettor = p.id),
           'hp',   (select coalesce(sum(case when ai.phase_idx(b.phase) < 2 then 5 else 3 end), 0)
                      from bets b join assignments a on a.giver = b.x and a.receiver = b.to_id where b.bettor = p.id),
           'desp', exists(select 1 from bets b where b.bettor = a2.receiver and b.to_id = a2.receiver and b.x <> p.id),
           'verse', btrim(coalesce(pr.verse,'')) <> '',
           'riddle', coalesce(pr.riddle_q,'') <> '' and coalesce(pr.riddle_a,'') <> '',
           'unlocked', coalesce(pr.unlocked, false)) s
         from participants p
         left join profiles pr on pr.id = p.id
         left join assignments a2 on a2.giver = p.id) q)
    );
  end if;

  if adm then
    res := res || jsonb_build_object('adminPeople', (select jsonb_agg(jsonb_build_object(
      'id', id, 'phone', phone, 'activated', pin_hash is not null, 'pendingCode', code_hash is not null,
      'locked', locked_until is not null and locked_until > now()) order by ord, id) from participants));
  end if;
  return res::json;
end $$;

-- fotos (data URL JPEG), solo las pedidas
create function public.get_photos(p_token text, p_ids json) returns json
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform ai.me(p_token);
  return (select coalesce(json_object_agg(id, json_build_object('v', photo_v, 'src', photo)), '{}'::json)
            from profiles where photo is not null
             and id in (select json_array_elements_text(p_ids)));
end $$;

create function public.set_photo(p_token text, p_data text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token);
begin
  if p_data is null or left(p_data, 23) <> 'data:image/jpeg;base64,' or length(p_data) > 200000 then
    perform ai.err('foto_invalida');
  end if;
  update profiles set photo = p_data, photo_v = ai.now_ms() where id = me;
  return json_build_object('ok', true);
end $$;

create function public.save_wish(p_token text, p_field text, p_value text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token); v text := left(coalesce(p_value,''), 90);
begin
  if p_field = 'want' then update profiles set want = v where id = me;
  elsif p_field = 'need' then update profiles set need = v where id = me;
  elsif p_field = 'surprise' then update profiles set surprise = v where id = me;
  else perform ai.err('campo_invalido'); end if;
  return json_build_object('ok', true);
end $$;

create function public.add_clue(p_token text, p_text text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token); v text := left(btrim(coalesce(p_text,'')), 100);
begin
  if v = '' then perform ai.err('vacio'); end if;
  if (select count(*) from clues where author = me) >= 6 then perform ai.err('max_pistas'); end if;
  insert into clues(author, text, ts) values (me, v, ai.now_ms());
  return json_build_object('ok', true);
end $$;

create function public.del_clue(p_token text, p_id bigint) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token);
begin
  delete from clues where id = p_id and author = me;
  return json_build_object('ok', true);
end $$;

create function public.change_pin(p_token text, p_pin text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token);
begin
  if coalesce(p_pin,'') !~ '^\d{4}$' then perform ai.err('pin_invalido'); end if;
  update participants set pin_hash = extensions.crypt(p_pin, extensions.gen_salt('bf', 8)) where id = me;
  return json_build_object('ok', true);
end $$;

create function public.save_verse(p_token text, p_text text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token);
begin
  if not ai.drawn() then perform ai.err('sin_sorteo'); end if;
  update profiles set verse = left(coalesce(p_text,''), 400) where id = me;
  return json_build_object('ok', true);
end $$;

create function public.save_riddle(p_token text, p_q text, p_a text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token); q text := left(btrim(coalesce(p_q,'')), 160); a text := left(btrim(coalesce(p_a,'')), 80);
begin
  if not ai.drawn() then perform ai.err('sin_sorteo'); end if;
  if q = '' or a = '' then perform ai.err('vacio'); end if;
  update profiles set riddle_q = q, riddle_a = a where id = me;
  return json_build_object('ok', true);
end $$;

create function public.send_msg(p_token text, p_role text, p_text text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token); v text := left(btrim(coalesce(p_text,'')), 140); g text;
begin
  if v = '' then perform ai.err('vacio'); end if;
  if p_role = 'g' then g := me;
  elsif p_role = 'r' then g := ai.giver_of(me);
  else perform ai.err('rol_invalido'); end if;
  if g is null or ai.recv(g) is null then perform ai.err('sin_sorteo'); end if;
  insert into messages(giver, from_role, text, ts) values (g, p_role, v, ai.now_ms());
  return json_build_object('ok', true);
end $$;

-- la respuesta del acertijo nunca sale del servidor
create function public.answer_riddle(p_token text, p_answer text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token); g text := ai.giver_of(me); a text; ok boolean;
begin
  if ai.norm(p_answer) = '' then perform ai.err('vacio'); end if;
  select riddle_a into a from profiles where id = g;
  if g is null or coalesce(a,'') = '' then perform ai.err('sin_acertijo'); end if;
  if (select unlocked from profiles where id = me) then return json_build_object('ok', true); end if;
  ok := exists(select 1 from unnest(string_to_array(a, '/')) x
                where ai.norm(x) <> '' and ai.norm(x) = ai.norm(p_answer));
  update profiles set tries = tries + 1, unlocked = unlocked or ok where id = me;
  return json_build_object('ok', ok);
end $$;

-- apuesta: "p_x le regala a p_to". p_to vacío = borrar.
create function public.set_bet(p_token text, p_x text, p_to text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token); ph text := ai.phase(); cur text;
begin
  if ph not in ('jugando','navidad') then perform ai.err('fase_cerrada'); end if;
  if p_x = me or not exists(select 1 from participants where id = p_x) then perform ai.err('apuesta_invalida'); end if;
  if coalesce(p_to,'') = '' then
    delete from bets where bettor = me and x = p_x;
    return json_build_object('ok', true);
  end if;
  if p_to = p_x
     or not exists(select 1 from participants where id = p_to)
     or p_to = (select partner from participants where id = p_x)
     or p_to = ai.recv(me) then
    perform ai.err('apuesta_invalida');
  end if;
  select to_id into cur from bets where bettor = me and x = p_x;
  if cur = p_to then return json_build_object('ok', true); end if;
  delete from bets where bettor = me and to_id = p_to and x <> p_x;   -- una apuesta por receptor
  insert into bets(bettor, x, to_id, phase) values (me, p_x, p_to, ph)
    on conflict (bettor, x) do update set to_id = excluded.to_id, phase = excluded.phase;
  return json_build_object('ok', true);
end $$;

create function public.add_soplo(p_token text, p_text text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token); v text := left(btrim(coalesce(p_text,'')), 120);
begin
  if ai.phase() not in ('jugando','navidad') then perform ai.err('fase_cerrada'); end if;
  if v = '' then perform ai.err('vacio'); end if;
  if (select count(*) from soplos where author = me) >= 3 then perform ai.err('max_soplos'); end if;
  insert into soplos(author, text, ts) values (me, v, ai.now_ms());
  return json_build_object('ok', true);
end $$;

create function public.mark_seen(p_token text, p_kind text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare me text := ai.me(p_token); t bigint := ai.now_ms();
begin
  if p_kind = 'feed' then update profiles set seen_feed = t where id = me;
  elsif p_kind = 'g' then update profiles set seen_g = t where id = me;
  elsif p_kind = 'r' then update profiles set seen_r = t where id = me;
  else perform ai.err('campo_invalido'); end if;
  return json_build_object('ok', true, 'ts', t);
end $$;

-- ---------------------------------------------------------------- API de Zoe
create function public.admin_draw(p_token text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare ids text[]; perm text[]; n int; i int; ok boolean; t int;
begin
  perform ai.require_admin(p_token);
  perform 1 from settings where id = 1 for update;            -- evita dos sorteos a la vez
  if ai.drawn() then perform ai.err('ya_sorteado'); end if;
  select array_agg(id order by id) into ids from participants;
  n := coalesce(array_length(ids, 1), 0);
  if n < 3 then perform ai.err('pocos_participantes'); end if;
  for t in 1..20000 loop
    select array_agg(x order by extensions.gen_random_bytes(8)) into perm from unnest(ids) x;
    ok := true;
    for i in 1..n loop
      if perm[i] = ids[i] or perm[i] = (select partner from participants where id = ids[i]) then ok := false; exit; end if;
    end loop;
    if ok then
      insert into assignments(giver, receiver) select ids[k], perm[k] from generate_series(1, n) k;
      update settings set phase = 'jugando' where id = 1;
      return json_build_object('ok', true);
    end if;
  end loop;
  perform ai.err('sin_sorteo_valido');
end $$;

create function public.admin_next_phase(p_token text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare ph text;
begin
  perform ai.require_admin(p_token);
  select phase into ph from settings where id = 1 for update;
  if ph = 'jugando' then update settings set phase = 'navidad' where id = 1;
  elsif ph = 'navidad' then update settings set phase = 'revelado' where id = 1;
  else perform ai.err('fase_invalida'); end if;
  return json_build_object('ok', true, 'phase', ai.phase());
end $$;

create function public.admin_set_date(p_token text, p_date text) returns json
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform ai.require_admin(p_token);
  if coalesce(p_date,'') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$' then perform ai.err('fecha_invalida'); end if;
  update settings set event_date = p_date where id = 1;
  return json_build_object('ok', true);
end $$;

-- Zoe genera el código de un solo uso. Si la persona ya tenía PIN, sigue
-- funcionando hasta que alguien use el código (y ahí se cierran sus sesiones).
create function public.admin_new_code(p_token text, p_id text) returns json
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform ai.require_admin(p_token);
  return json_build_object('code', ai.new_code(p_id));
end $$;

-- ---------------------------------------------------------------- permisos
-- Nadie ejecuta nada salvo lo que se habilita explícitamente abajo.
revoke all on all functions in schema ai from public, anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;

grant execute on function
  public.login_info(), public.check_code(text, text), public.activate(text, text, text), public.login(text, text),
  public.logout(text), public.get_state(text), public.get_photos(text, json), public.set_photo(text, text),
  public.save_wish(text, text, text), public.add_clue(text, text), public.del_clue(text, bigint),
  public.change_pin(text, text), public.save_verse(text, text), public.save_riddle(text, text, text),
  public.send_msg(text, text, text), public.answer_riddle(text, text), public.set_bet(text, text, text),
  public.add_soplo(text, text), public.mark_seen(text, text),
  public.admin_draw(text), public.admin_next_phase(text), public.admin_set_date(text, text), public.admin_new_code(text, text)
to anon;

notify pgrst, 'reload schema';
