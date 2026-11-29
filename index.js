// worker/index.js — Puente IA multipack para Cloudflare Workers (v2.1)
// Compatible con TyO Assist v63 y futuras especialidades de Resident Assist.
//
// Variables en Cloudflare (Settings -> Variables and Secrets):
//   GEMINI_API_KEY    (secreto, obligatoria)
//   APP_ACCESS_TOKEN  (secreto, recomendada; la app la envía en X-TyO-Token)
//   ALLOWED_ORIGINS   (texto, opcional; CSV, ej. "https://tyoassistx.edgargm331.workers.dev")
//   GEMINI_MODELS     (texto, opcional; CSV en orden de preferencia, ej. "gemini-2.5-flash,gemini-2.5-flash-lite")
//                     Cambiar esto actualiza el modelo de TODAS las apps sin recompilar.

const WORKER_VERSION = "2.1";
const FALLBACK_MODELS = ["gemini-2.5-flash"];
const MAX_BODY_BYTES = 20 * 1024 * 1024; // fotos/audio en base64
const RETRYABLE = new Set([404, 429, 500, 503]);
const NL = String.fromCharCode(10);

const SPECIALTY_PROMPTS = {
  tyo: "Especialidad: Traumatología y Ortopedia (México). Aplica NOM-004-SSA3-2012, expande abreviaturas TyO (RAFI, RCFI, NVD, FSP, AO, Gustilo), nunca inventes signos vitales, dosis ni lateralidad; marca datos faltantes como [NO REFERIDO].",
  gine: "Especialidad: Ginecología y Obstetricia (México). Aplica NOM-004-SSA3-2012 y NOM-007-SSA2-2016; nunca inventes SDG, FCF, actividad uterina ni dosis; marca datos faltantes como [NO REFERIDO].",
  cirugia: "Especialidad: Cirugía General (México). Aplica NOM-004-SSA3-2012; nunca inventes hallazgos abdominales, signos vitales ni tiempos quirúrgicos; marca datos faltantes como [NO REFERIDO].",
  mi: "Especialidad: Medicina Interna (México). Aplica NOM-004-SSA3-2012; conserva cifras de laboratorio exactas y marca datos faltantes como [NO REFERIDO].",
  pediatria: "Especialidad: Pediatría (México). Aplica NOM-004-SSA3-2012; nunca calcules ni modifiques dosis mg/kg sin indicación explícita; marca datos faltantes como [NO REFERIDO].",
  anestesia: "Especialidad: Anestesiología (México). Aplica NOM-004-SSA3-2012 y NOM-006-SSA3-2011; conserva ASA, vía aérea y monitorización exactas; marca datos faltantes como [NO REFERIDO]."
};

function csv(value) {
  return String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function getModels(env) {
  const list = csv(env.GEMINI_MODELS);
  return list.length ? list : FALLBACK_MODELS;
}

function originAllowed(request, env) {
  const allowList = csv(env.ALLOWED_ORIGINS);
  const origin = request.headers.get("Origin");
  if (allowList.length === 0 || !origin) return true;
  return allowList.includes(origin);
}

function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "*";
  const allowList = csv(env.ALLOWED_ORIGINS);
  const allowedOrigin = allowList.length === 0 ? origin : (allowList.includes(origin) ? origin : allowList[0]);
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-TyO-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

function jsonResponse(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors }
  });
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  if (crypto.subtle && typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(x, y);
  }
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function checkToken(request, env) {
  if (!env.APP_ACCESS_TOKEN) return true;
  const provided = (request.headers.get("X-TyO-Token") || "").trim();
  return provided.length > 0 && safeEqual(provided, env.APP_ACCESS_TOKEN.trim());
}

async function callGemini(model, payload, apiKey) {
  const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent";
  const upstream = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(payload)
  });
  const data = await upstream.json().catch(() => ({}));
  return { status: upstream.status, ok: upstream.ok, data };
}

export default {
  async fetch(request, env) {
    const cors = buildCorsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (!originAllowed(request, env)) {
      return jsonResponse({ ok: false, error: "Origen no permitido." }, 403, cors);
    }
    if (!checkToken(request, env)) {
      return jsonResponse({ ok: false, error: "Token inválido o faltante (X-TyO-Token)." }, 401, cors);
    }

    const models = getModels(env);

    if (request.method === "GET") {
      return jsonResponse({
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

    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "Método no permitido." }, 405, cors);
    }
    if (!env.GEMINI_API_KEY) {
      return jsonResponse({ ok: false, error: "GEMINI_API_KEY no configurada en el Worker." }, 500, cors);
    }

    const len = Number(request.headers.get("Content-Length") || 0);
    if (len > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: "Archivo demasiado grande. Recorta la foto o el audio." }, 413, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: "JSON inválido." }, 400, cors);
    }

    const specialty = SPECIALTY_PROMPTS[body.specialty] ? body.specialty : "tyo";

    const contents = Array.isArray(body.contents)
      ? body.contents
      : [{ role: "user", parts: [{ text: String(body.prompt || body.payload || "") }] }];

    const customSystem = typeof body.systemInstruction === "string"
      ? body.systemInstruction
      : ((body.systemInstruction && body.systemInstruction.parts) || []).map((p) => p.text || "").join(NL);

    const payload = {
      systemInstruction: { parts: [{ text: [SPECIALTY_PROMPTS[specialty], customSystem].filter(Boolean).join(NL + NL) }] },
      contents,
      generationConfig: body.generationConfig || { temperature: 0.1 }
    };
    if (body.safetySettings) payload.safetySettings = body.safetySettings;

    let last = null;
    for (const model of models) {
      try {
        const r = await callGemini(model, payload, env.GEMINI_API_KEY);
        if (r.ok) {
          const parts = (r.data && r.data.candidates && r.data.candidates[0] && r.data.candidates[0].content && r.data.candidates[0].content.parts) || [];
          const text = parts.map((p) => p.text || "").join("");
          // Se conserva la respuesta nativa de Gemini (candidates, usageMetadata...) en el nivel superior
          // para que el código actual de la app siga funcionando, y se añaden campos nuevos.
          return jsonResponse({ ...r.data, ok: true, model, specialty, text }, 200, cors);
        }
        last = r;
        if (!RETRYABLE.has(r.status)) break;
      } catch (err) {
        last = { status: 502, data: { error: { message: "Fallo al contactar proveedor IA: " + err.message } } };
      }
    }
    const status = (last && last.status) || 502;
    const errMsg = (last && last.data && last.data.error && last.data.error.message) || ("Error del proveedor IA (HTTP " + status + ")");
    return jsonResponse({ ok: false, error: errMsg }, status, cors);
  }
};
