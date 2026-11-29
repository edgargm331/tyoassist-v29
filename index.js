// index.js — Puente IA TyO Assist v3.0 (Gemini 4 Hydrogen)
// TODO pasa por gemini-4-hydrogen usando TU clave (GEMINI_API_KEY, Secret en Cloudflare).
// La app no puede elegir otro modelo: el Worker ignora cualquier "model" que venga en la petición.
//
// Variables en Cloudflare (Settings -> Variables and Secrets):
//   GEMINI_API_KEY    Secret  (obligatoria) — NUNCA en GitHub
//   APP_ACCESS_TOKEN  Secret  (recomendada; la app la manda en X-TyO-Token) — NUNCA en GitHub
//   ALLOWED_ORIGINS   Text    (en wrangler.toml)
//   GEMINI_MODELS     Text    (en wrangler.toml; por defecto solo "gemini-4-hydrogen")

const WORKER_VERSION = "3.0";
const DEFAULT_MODELS = ["gemini-4-hydrogen"];
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const RETRY_SAME_MODEL = new Set([429, 500, 503]);   // reintenta el mismo modelo 1 vez
const TRY_NEXT_MODEL = new Set([400, 403, 404, 429, 500, 503]); // solo si configuras respaldo
const NL = String.fromCharCode(10);

const SPECIALTY_PROMPTS = {
  tyo: "Especialidad: Traumatología y Ortopedia (México). Aplica NOM-004-SSA3-2012, expande abreviaturas TyO (RAFI, RCFI, NVD, FSP, AO, Gustilo), nunca inventes signos vitales, dosis ni lateralidad; marca datos faltantes como [NO REFERIDO].",
  gine: "Especialidad: Ginecología y Obstetricia (México). Aplica NOM-004-SSA3-2012 y NOM-007-SSA2-2016; nunca inventes SDG, FCF, actividad uterina ni dosis; marca datos faltantes como [NO REFERIDO].",
  cirugia: "Especialidad: Cirugía General (México). Aplica NOM-004-SSA3-2012; nunca inventes hallazgos abdominales, signos vitales ni tiempos quirúrgicos; marca datos faltantes como [NO REFERIDO].",
  mi: "Especialidad: Medicina Interna (México). Aplica NOM-004-SSA3-2012; conserva cifras de laboratorio exactas y marca datos faltantes como [NO REFERIDO].",
  pediatria: "Especialidad: Pediatría (México). Aplica NOM-004-SSA3-2012; nunca calcules ni modifiques dosis mg/kg sin indicación explícita; marca datos faltantes como [NO REFERIDO].",
  anestesia: "Especialidad: Anestesiología (México). Aplica NOM-004-SSA3-2012 y NOM-006-SSA3-2011; conserva ASA, vía aérea y monitorización exactas; marca datos faltantes como [NO REFERIDO]."
};

function csv(v) { return String(v || "").split(",").map((s) => s.trim()).filter(Boolean); }
function getModels(env) { const l = csv(env.GEMINI_MODELS); return l.length ? l : DEFAULT_MODELS; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function originAllowed(request, env) {
  const allow = csv(env.ALLOWED_ORIGINS);
  const origin = request.headers.get("Origin");
  if (allow.length === 0 || !origin) return true;
  return allow.includes(origin);
}

function buildCors(request, env) {
  const origin = request.headers.get("Origin") || "*";
  const allow = csv(env.ALLOWED_ORIGINS);
  const ao = allow.length === 0 ? origin : (allow.includes(origin) ? origin : allow[0]);
  return {
    "Access-Control-Allow-Origin": ao,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-TyO-Token",
    "Access-Control-Expose-Headers": "X-TyO-Model",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

function json(body, status, cors, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors, ...(extra || {}) }
  });
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  if (crypto.subtle && typeof crypto.subtle.timingSafeEqual === "function") return crypto.subtle.timingSafeEqual(x, y);
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
}

function checkToken(request, env) {
  if (!env.APP_ACCESS_TOKEN) return true;
  const p = (request.headers.get("X-TyO-Token") || "").trim();
  return p.length > 0 && safeEqual(p, env.APP_ACCESS_TOKEN.trim());
}

async function callGemini(model, payload, apiKey) {
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent";
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

function friendlyError(status, msg) {
  if (status === 400 && /API key/i.test(msg)) return "Clave de Gemini inválida. Crea otra en AI Studio y guárdala como Secret GEMINI_API_KEY.";
  if (status === 403) return "Tu clave no tiene acceso a gemini-4-hydrogen (403). Revisa en AI Studio que el modelo esté disponible para tu cuenta. Detalle: " + msg;
  if (status === 404) return "Modelo no encontrado (404). Revisa GEMINI_MODELS en wrangler.toml. Detalle: " + msg;
  if (status === 429) return "Límite de uso de Gemini alcanzado (429). Espera un minuto e intenta de nuevo.";
  if (status === 503) return "Gemini está saturado (503). Intenta de nuevo en unos segundos.";
  return msg || ("Error del proveedor IA (HTTP " + status + ")");
}

export default {
  async fetch(request, env) {
    const cors = buildCors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!originAllowed(request, env)) return json({ ok: false, error: "Origen no permitido." }, 403, cors);
    if (!checkToken(request, env)) return json({ ok: false, error: "Token inválido o faltante (X-TyO-Token)." }, 401, cors);

    const models = getModels(env);

    if (request.method === "GET") {
      return json({
        ok: true,
        service: "tyo-assist-proxy",
        version: WORKER_VERSION,
        provider: "Google Gemini",
        keyConfigured: Boolean(env.GEMINI_API_KEY),
        tokenProtected: Boolean(env.APP_ACCESS_TOKEN),
        models: { texto: models, imagen: models, radiografia: models, audio: models },
        specialties: Object.keys(SPECIALTY_PROMPTS)
      }, 200, cors);
    }

    if (request.method !== "POST") return json({ ok: false, error: "Método no permitido." }, 405, cors);
    if (!env.GEMINI_API_KEY) return json({ ok: false, error: "GEMINI_API_KEY no configurada en el Worker." }, 500, cors);

    const len = Number(request.headers.get("Content-Length") || 0);
    if (len > MAX_BODY_BYTES) return json({ ok: false, error: "Archivo demasiado grande. Recorta la foto o el audio." }, 413, cors);

    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: "JSON inválido." }, 400, cors); }

    const specialty = SPECIALTY_PROMPTS[body.specialty] ? body.specialty : "tyo";
    const contents = Array.isArray(body.contents)
      ? body.contents
      : [{ role: "user", parts: [{ text: String(body.prompt || body.payload || "") }] }];
    const customSystem = typeof body.systemInstruction === "string"
      ? body.systemInstruction
      : ((body.systemInstruction && body.systemInstruction.parts) || []).map((p) => p.text || "").join(NL);

    const payload = {
      systemInstruction: { parts: [{ text: [SPECIALTY_PROMPTS[specialty], customSystem].filter(Boolean).join(NL + NL) }] },
      contents
    };
    // Gemini 4: se usa la configuración por defecto del modelo; solo se reenvía la de la app si la manda.
    if (body.generationConfig) payload.generationConfig = body.generationConfig;
    if (body.safetySettings) payload.safetySettings = body.safetySettings;

    let last = null;
    for (const model of models) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await callGemini(model, payload, env.GEMINI_API_KEY);
          if (r.ok) {
            const c = r.data && r.data.candidates && r.data.candidates[0];
            const parts = (c && c.content && c.content.parts) || [];
            const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
            return json({ ...r.data, ok: true, model, specialty, text }, 200, cors, { "X-TyO-Model": model });
          }
          last = r;
          if (attempt === 0 && RETRY_SAME_MODEL.has(r.status)) { await sleep(1200); continue; }
          break;
        } catch (err) {
          last = { status: 502, data: { error: { message: "Fallo al contactar Gemini: " + err.message } } };
          break;
        }
      }
      if (!last || !TRY_NEXT_MODEL.has(last.status)) break;
    }
    const status = (last && last.status) || 502;
    const raw = (last && last.data && last.data.error && last.data.error.message) || "";
    return json({ ok: false, error: friendlyError(status, raw), model: models[0] }, status, cors);
  }
};
