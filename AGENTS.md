# Instrucciones del repositorio — Puente de IA (`tyoassist-v29`)

Este repositorio corresponde **únicamente al Worker de Cloudflare `tyoassist-v29`** (puente de IA para **TyO Assist** y las **15 especialidades** de `residentassist.app`).

## Fuente de verdad del plan y estado
- Antes de proponer cambios o nuevas versiones, lee los documentos rectores en el repo hermano `C:\Users\52445\residentassist\`:
  - `docs/TRASPASO.md` (estado actual al día)
  - `docs/ROADMAP.md` (Fases 1–4 hasta NOM-024)
  - `docs/PROPUESTA-ESCRIBA-AUDIO.md` (diseño y candados de Escriba 1.1 / v36)
  - `docs/GOBERNANZA-RELEASE.md` (reglas de liberación y puertas humanas)
  - `docs/DECISIONES-MEDICO.md` (aprobaciones clínicas y técnicas del médico)
- **Estado actual (v36):**
  - En `main` de este repo está **v36** (`task: "transcribir"` solo Whisper para Escriba 1.1; 130/130 pruebas).
  - **v34–v36 desplegados en Cloudflare el 9 dic 2026.** Versión activa confirmada: `808f48f3-314f-4262-a989-30da0f0a3367` (100 %). El *dry-run* empaqueta 63.44 KiB (20.34 KiB gzip); bindings AI y Whisper confirmados. `APP_ACCESS_TOKEN` y `GEMINI_API_KEY` constan como Secrets sin leer sus valores. `GEMINI_ACTIVO` permanece en `no`.

## Contratos inquebrantables del puente
1. **Compatibilidad TyO (v31):** cualquier solicitud sin `specialty` ni encabezado `X-RA-Specialty` (o con especialidad no reconocida) debe comportarse exactamente igual que el v31, conservando doble lectura de Rx y candado «no descarta fractura».
2. **Escriba 1.1 (`task: "transcribir"`):** usa **exclusivamente Whisper** de Cloudflare Workers AI (`MODEL_AUDIO` / `MODEL_AUDIO_BACKUP`). Nunca debe llamar a Gemini (aunque `GEMINI_ACTIVO = "si"`), nunca debe loguear audio ni texto transcrito en consola, y debe fallar cerrado (`503`) si falta el enlace `AI` o si `MODEL_AUDIO` no es Whisper.
3. **Privacidad:** no guardes ni registres contenido clínico ni datos identificables de pacientes.
4. **Arquitectura simple:** `index.js` debe mantenerse como un solo archivo sin dependencias externas; modelos y banderas se controlan desde `wrangler.toml`.
5. **Secretos:** `APP_ACCESS_TOKEN` y `GEMINI_API_KEY` van únicamente como **Secrets** en Cloudflare. Nunca los pongas en código, docs ni commits, y nunca leas `.env` o `.dev.vars`.
6. **Despliegue y configuración:** no ejecutes `wrangler deploy` ni cambies `GEMINI_ACTIVO` sin autorización explícita del médico.
7. **Separación de repos:** nunca agregues aquí archivos de las apps/Hub de `residentassist`, ni lleves `index.js`, `wrangler.toml` o `package.json` al repo `residentassist`.

## Verificación obligatoria
- Ejecuta todas las pruebas unitarias con:
  ```powershell
  node --test puente.test.js
  ```
  *(Nota en Windows PowerShell 5.1: `npm` puede fallar si la política de ejecución bloquea `.ps1`; usa `node --test puente.test.js` o `& npm.cmd test`.)*
- Debe pasar el **100 % (130/130, 0 fallas)** antes de cualquier commit.
