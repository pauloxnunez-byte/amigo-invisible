# Amigo Invisible 🎄

App familiar de amigo invisible con sorteo, pistas anónimas, mensajes secretos, desafíos y juego de detectives.

- **Frontend:** un solo `index.html` (HTML + CSS + JS, sin build), publicado en GitHub Pages.
- **Backend:** Supabase. Las tablas no se pueden leer desde la app; todo pasa por funciones del servidor que validan la sesión y aplican las reglas de visibilidad (`supabase/schema.sql`).
- **Acceso:** la admin genera un código de un solo uso por persona y lo manda por WhatsApp. Al usarlo, cada uno elige su propio PIN de 4 números (guardado con bcrypt; nadie más lo conoce).

## Instalar la base (una sola vez)
1. Supabase → SQL Editor → pegar `supabase/schema.sql` → Run.
2. Pegar el archivo de participantes (no está en el repo: tiene datos personales) → Run. Muestra el código de la admin.

> Volver a correr `schema.sql` **borra todos los datos**.

## Tests
Corren contra una base Postgres en memoria (PGlite) y un navegador real; no tocan producción.
```bash
cd tests
npm install
npx playwright install chromium
npm test
```
Capturas en `tests/out/`.
