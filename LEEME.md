# Puente TyO Assist / Resident Assist — v36 (guía rápida)

> Este archivo resume el arranque rápido del puente v36. Para el detalle completo de modos, calendario `/rol.ics`, transcripción Whisper y errores frecuentes, consulta [README.md](./README.md).

## Modo de operación
- **Por defecto (`GEMINI_ACTIVO = "no"` en `wrangler.toml`):** usa Cloudflare Workers AI gratis (10,000 neuronas/día, doble lectura de radiografías, candado «no descarta fractura» y Whisper).
- **Híbrido opcional (`GEMINI_ACTIVO = "si"`):** usa primero `GEMINI_MODELO` (`gemini-4-hydrogen`) solo después de activar la facturación en AI Studio y configurar el secreto `GEMINI_API_KEY`; si falla, responde Cloudflare en la misma solicitud.
- **Escriba 1.1 (`task: "transcribir"`):** usa **exclusivamente Whisper** de Cloudflare Workers AI (nunca Gemini y sin logs de audio/texto).

## Configuración en Cloudflare (`tyoassist-v29`)
1. Asegúrate de que el repositorio del puente (`index.js`, `wrangler.toml`, `package.json`) esté conectado al Worker `tyoassist-v29` (nunca al repo de `residentassist`).
2. En **Cloudflare → Workers → tyoassist-v29 → Settings → Variables and Secrets**, configura como **Secret**:
   - `APP_ACCESS_TOKEN` (obligatorio, mínimo 16 caracteres, igual al configurado en ⚙️ Ajustes de las apps).
   - `GEMINI_API_KEY` (solo si activas `GEMINI_ACTIVO = "si"` con facturación).
3. En **Deployments**, confirma que el último despliegue muestre **Success**.
4. En la app (**⚙️ Ajustes → Probar conexión**), verifica la versión (`36`), el proveedor activo y las 15 especialidades soportadas.

## Regla de seguridad
Nunca subas `APP_ACCESS_TOKEN`, `GEMINI_API_KEY`, `.env` ni `.dev.vars` a GitHub ni al chat.
