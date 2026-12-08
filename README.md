# Puente de IA de TyO Assist y Resident Assist — v36 (híbrido + calendario del rol + multipack + transcribir Whisper)

Este repositorio es **solo del puente** (Worker `tyoassist-v29` en Cloudflare). Nada de esto va en el repositorio de una app (`tyoassist`, `residentassist`, …).

## Un solo puente para todas las apps (v32–v36)

- **TyO no cambia:** si la solicitud no trae especialidad, el puente hace exactamente lo mismo que el v31 (mismas instrucciones, misma respuesta).
- **Apps de residentassist.app:** MG, Cx, GyO, MI, Pedi, Psiq, Urg, Anest, Geri, ORL, Oftalmo, Radio, Derma y UCI mandan su especialidad (`specialty` en el cuerpo o el encabezado `X-RA-Specialty`).
  - El puente antepone el prompt de esa especialidad (NOM-004 y, según el caso, NOM-007, NOM-006, NOM-025 o NOM-027).
  - Acepta el texto en `prompt`, `note` o `context` (Urg), las instrucciones como texto y la imagen en `imageBase64` con `mimeType` o `imageMimeType` (Geri).
  - Si la app dice qué quiere (`action`/`task`: pulir, visión o entrega), agrega una indicación corta.
  - Responde con `candidates` y además `ok`, `text` y `specialty`.
- **Token:** `X-TyO-Token`, `X-RA-Token` o `Authorization: Bearer`. Sigue siendo obligatorio y es el mismo secreto `APP_ACCESS_TOKEN`.
- **Orígenes:** `wrangler.toml` ya trae `ALLOWED_ORIGINS` con TyO, `https://residentassist.app` y `https://www.residentassist.app`. Si alguna vez publicas una app en otra dirección, agrégala ahí, separada por comas.
- **15 especialidades reconocidas:** traumatología, medicina general, cirugía general, ginecología, medicina interna, pediatría, urgencias, anestesiología, geriatría, otorrinolaringología (v34), oftalmología (v34), radiología (v34), dermatología (v35), medicina crítica (v35) y psiquiatría. «Probar conexión» las lista. Una especialidad desconocida se trata como TyO: sin prompt extra.

## Transcripción segura con Whisper (v36 · Escriba 1.1)

- Cuando la app envía `task: "transcribir"`, el puente enruta directamente a `handleTranscribe` usando **exclusivamente Whisper** de Cloudflare Workers AI (`MODEL_AUDIO` y `MODEL_AUDIO_BACKUP`).
- **Candados:** nunca llama a Gemini (ni aunque `GEMINI_ACTIVO = "si"`), nunca registra audio ni texto transcrito en consola, y falla cerrado (`503`) si falta el enlace `AI` o si `MODEL_AUDIO` no es un modelo Whisper.
- «Probar conexión» (`GET`) reporta `version: "36"` y `transcribirWhisper: true`.

## Qué hace

| Modo | Cuándo | Qué pasa |
|---|---|---|
| **Solo Cloudflare** (por defecto) | `GEMINI_ACTIVO = "no"` | Igual que el v29.2: Workers AI gratis (10,000 neuronas al día; se renuevan a las 18:00 del centro de México), doble lectura de radiografías, candado «no descarta fractura», reparación del JSON y Whisper para el dictado. |
| **Híbrido** | `GEMINI_ACTIVO = "si"` + secreto `GEMINI_API_KEY` | Primero **Gemini 4 Hydrogen** con razonamiento bajo (medio en radiografías). Si Google falla, tarda o pone límite (429), responde **Cloudflare en la misma solicitud**: la app no se entera y la nota sale. |

- La app **no necesita cambios**: misma URL y mismo token en ⚙️ Ajustes.
- El candado de radiografías se aplica con los dos proveedores.
- Si Gemini da un error que se va a repetir (límite, clave inválida, modelo de pago), el puente deja de intentarlo un rato (1 a 15 min) para no hacerte esperar en cada nota.
- El puente no guarda ni registra el contenido clínico.

## Calendario del rol (v31)

`/rol.ics` publica tu rol de guardias para el **Calendario del iPhone** (lo usa la app v65: Rol → Avisos en el Calendario).

- Es la única dirección **sin token**, porque el Calendario no puede mandarlo. No usa la IA y no guarda nada: el rol (nombre de la guardia, cada cuántos días, horario, vacaciones y cambios) viaja dentro del propio enlace que arma la app. No lleva datos de pacientes ni tus notas.
- Publica desde un mes atrás hasta ~13 meses adelante y el rol se repite solo, así que nunca se acaba.
- Avisos que puedes elegir en la app: la noche anterior (20:00) y/o 1 o 3 horas antes.
- Si después cambias guardias o vacaciones, la app te avisa que vuelvas a suscribirte (borras el calendario viejo y tocas «Suscribirme»).

## Archivos

`index.js` (el puente v36) · `wrangler.toml` (configuración) · `package.json` · `puente.test.js` (130 pruebas) · `AGENTS.md` (reglas para agentes) · `README.md` · `LEEME.md`.

## Secretos (Cloudflare → Workers → tyoassist-v29 → Settings → Variables and Secrets, tipo **Secret**)

- `APP_ACCESS_TOKEN` — **obligatorio** (mínimo 16 caracteres). El mismo que pusiste en la app.
- `GEMINI_API_KEY` — solo para el modo híbrido. Nunca en GitHub ni en el chat.

## Encender Gemini (cuando actives la facturación)

1. Activa la facturación en AI Studio (Billing). En el plan gratuito Google puede usar lo que envías, incluido el audio del dictado, para mejorar sus productos.
2. Revisa que exista el secreto `GEMINI_API_KEY` (de la cuenta con facturación).
3. En GitHub abre `wrangler.toml`, cambia `GEMINI_ACTIVO = "no"` por `GEMINI_ACTIVO = "si"` y guarda (Commit changes).
4. Espera **Success** en Cloudflare → Deployments.
5. En la app: ⚙️ Ajustes → **Probar conexión**. Debe decir `Gemini 4 Hydrogen ✓ con respaldo Cloudflare Workers AI`.
   - Si dice `… no responde: <motivo>`, el motivo indica qué falta (límite, facturación, clave). Mientras tanto todo sigue funcionando con Cloudflare.

Para apagarlo, vuelve a poner `"no"`. Para otro modelo cambia `GEMINI_MODELO` (por ejemplo `gemini-4-neon`, que es solo de pago).

## Qué muestra «Probar conexión»

- `Cloudflare Workers AI (plan gratuito; Gemini apagado)` → modo por defecto.
- `Gemini 4 Hydrogen ✓ con respaldo Cloudflare Workers AI` → híbrido funcionando.
- `… Gemini activado pero falta el secreto GEMINI_API_KEY` → falta la clave.

Con Gemini encendido, «Probar conexión» le hace a Google una pregunta mínima («OK») para comprobar que responde de verdad.

## Errores frecuentes

- **401 Token**: el token de la app no coincide con `APP_ACCESS_TOKEN`.
- **429 cuota de Cloudflare**: se agotaron las 10,000 neuronas del día (con Gemini encendido solo pasa si Gemini también falló).
- **503 Falta el enlace AI**: el enlace `AI` viene en `wrangler.toml`; si se borró, vuelve a subir este archivo.

## Pruebas (opcional, en una computadora)

`node --test puente.test.js` (o `npm test`; en Windows PowerShell usa `& npm.cmd test` o `node --test puente.test.js`) → 130 pruebas con IA simulada (no gastan cuota ni llaman a Google), incluidas 14 del calendario, 12 del multipack v32–v33, cobertura v34–v35 y 7 de transcripción Whisper v36.
