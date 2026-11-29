# Puente TyO Assist v3.0 — Gemini 4 Hydrogen

Todo pasa por `gemini-4-hydrogen` con tu propia clave de Gemini.

## Instalar
1. Sube `index.js`, `wrangler.toml` y `.gitignore` a la raíz del repo del puente (el conectado a `tyoassist-v29`). No lo subas al repo de la app.
2. En Cloudflare -> tyoassist-v29 -> Settings -> Variables and Secrets deben existir como Secret: `GEMINI_API_KEY` y `APP_ACCESS_TOKEN`.
3. Borra las variables viejas `MODEL_...` (@cf/...) y cualquier `GEMINI_MODELS` creada en el panel (ahora viene del wrangler.toml).
4. Espera "Success" en Deployments.
5. En la app: Ajustes -> Probar conexión. Debe decir: Notas: gemini-4-hydrogen · Fotos: gemini-4-hydrogen · Rx: gemini-4-hydrogen · Audio: gemini-4-hydrogen.

## Errores
- 403: tu clave no tiene acceso a Hydrogen todavía.
- 429: límite de uso; espera un minuto.
- 401 Token inválido: el token de la app no coincide con APP_ACCESS_TOKEN.

Nunca subas la clave ni el token a GitHub.
