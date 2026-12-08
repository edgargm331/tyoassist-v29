/**
 * TyO Assist / Resident Assist — Puente de IA v36 (híbrido + calendario del rol + multipack + transcribir Whisper)
 *
 * - Gemini (GEMINI_ACTIVO = "si" + secreto GEMINI_API_KEY): primero Gemini 4 Hydrogen con razonamiento
 *   controlado (bajo; medio en radiografías). Si Google falla, tarda o pone límite (429), responde el
 *   respaldo gratuito de Cloudflare Workers AI en la misma solicitud.
 * - Sin Gemini (GEMINI_ACTIVO = "no", valor por defecto): solo Cloudflare Workers AI, igual que el v29.2
 *   (doble lectura de radiografías, candado «no descarta fractura», reparación del JSON y Whisper).
 * - Un solo archivo y sin dependencias. Habla el formato de la app (contents / generationConfig /
 *   systemInstruction → candidates): la app NO necesita cambios, solo URL y token en ⚙️ Ajustes.
 * - El modelo lo decide este puente (variables), no la app. No guarda ni registra el contenido clínico.
 * - Token obligatorio (secreto APP_ACCESS_TOKEN). La clave de Gemini solo como secreto GEMINI_API_KEY.
 * - v31: /rol.ics publica el rol de guardias para el Calendario del iPhone (sin token, sin IA, sin guardar
 *   nada: el rol viaja en el propio enlace que arma la app).
 * - v32: un solo puente para todas las apps de residentassist.app. Si la app manda su especialidad
 *   (body.specialty o X-RA-Specialty), se antepone el prompt de esa especialidad y la respuesta agrega
 *   ok / text / specialty. Sin especialidad (TyO) todo queda exactamente como en el v31.
 * - v33: Geriatría; texto en «note» / «context» (Urg) e «imageMimeType» (Geri); indicación corta por acción.
 * - v34: Otorrinolaringología, Oftalmología y Radiología (prompts y alias); sin especialidad todo igual que el v31.
 * - v35: Dermatología y Medicina Crítica (prompts y alias); sin especialidad todo igual que el v31.
 * - v36: task:"transcribir" usa únicamente Whisper de Cloudflare Workers AI (nunca Gemini directo ni logs de audio/texto) para Escriba 1.1.
 */

const VERSION = "36";
const SERVICE = "tyo-assist-proxy"; // nombre que espera el botón «Probar conexión» de la app

const DEFAULTS = {
  MODEL_TEXT: "@cf/google/gemma-4-26b-a4b-it",
  MODEL_TEXT_BACKUP: "@cf/meta/llama-4-scout-17b-16e-instruct",
  // Fotos: primero Llama 4 Scout (multimodal, responde sin «pensar»), luego Gemma 4.
  MODEL_VISION: "@cf/meta/llama-4-scout-17b-16e-instruct",
  MODEL_VISION_BACKUP: "@cf/google/gemma-4-26b-a4b-it",
  // Radiografías: doble lectura en paralelo con dos modelos distintos (si cualquiera ve fractura, se reporta).
  MODEL_RX: "@cf/meta/llama-4-scout-17b-16e-instruct",
  MODEL_RX_SECOND: "@cf/moonshotai/kimi-k2.5",
  MODEL_AUDIO: "@cf/openai/whisper-large-v3-turbo",
  MODEL_AUDIO_BACKUP: "@cf/openai/whisper",
  MAX_OUTPUT_TOKENS: 4096
};

// ---------------------------------------------------------------------------
// v32 · Multipack Resident Assist (una app por especialidad, un solo puente)
// Sin especialidad reconocida NO se agrega nada: así TyO recibe exactamente lo mismo que en el v31.
// ---------------------------------------------------------------------------
const SPECIALTY_PROMPTS = {
  traumatologia: "Especialidad: Traumatología y Ortopedia en México (NOM-004-SSA3-2012 y RIS). Respeta lateralidad anatómica, estado neurovascular distal y clasificaciones sin asumir hallazgos no referidos. Marca faltantes como [NO REFERIDO].",
  medicina_general: "Especialidad: Medicina General y primer contacto en México (NOM-004-SSA3-2012 y RIS). Redacción clara, criterios de referencia y abreviaturas expandidas (DM2, HAS, IVU, NAC, EVC, ERC). Marca faltantes como [NO REFERIDO].",
  cirugia_general: "Especialidad: Cirugía General en México (NOM-004-SSA3-2012: preoperatoria 8.5, postoperatoria 8.8; RIS). Nunca inventes conteo de gasas, sangrado ni hallazgos transoperatorios. Marca faltantes como [NO REFERIDO].",
  ginecologia: "Especialidad: Ginecología y Obstetricia en México (NOM-007-SSA2-2016, NOM-004-SSA3-2012 y RIS). Incluye fórmula obstétrica; nunca inventes SDG, FCF ni Apgar. Marca faltantes como [NO REFERIDO].",
  medicina_interna: "Especialidad: Medicina Interna en México (NOM-004-SSA3-2012 y RIS). Organiza por problemas activos, conserva cifras exactas y ajustes renal/hepático. Marca faltantes como [NO REFERIDO].",
  pediatria: "Especialidad: Pediatría en México (NOM-004-SSA3-2012 y RIS). Verifica peso en kg y edad con su unidad; nunca alteres dosis mg/kg. Marca faltantes como [NO REFERIDO].",
  urgencias: "Especialidad: Urgencias Médico-Quirúrgicas en México (NOM-004-SSA3-2012, NOM-027-SSA3-2013 y RIS). Prioriza ABCDE, triage y tiempos críticos. Marca faltantes como [NO REFERIDO].",
  anestesiologia: "Especialidad: Anestesiología en México (NOM-006-SSA3-2011, NOM-004-SSA3-2012 y RIS). Prioriza ASA, vía aérea, monitoreo transanestésico y Aldrete. Marca faltantes como [NO REFERIDO].",
  geriatria: "Especialidad: Geriatría y ortogeriatría en México (NOM-004-SSA3-2012 y RIS). Conserva escalas y cifras exactas (Barthel, Katz, Lawton, CAM, MNA, FRAIL), ajustes por TFG y criterios de Beers/STOPP; nunca inventes datos funcionales ni cognitivos. Marca faltantes como [NO REFERIDO].",
  otorrinolaringologia: "Especialidad: Otorrinolaringología y Cirugía de Cabeza y Cuello en México (NOM-004-SSA3-2012 y RIS). Respeta lateralidad (oído, fosa nasal, hemicuello), conserva cifras y escalas exactas (audiometría en dB, Weber/Rinne, Epworth, SNOT-22, House-Brackmann) y no inventes hallazgos de endoscopia ni de vía aérea. No incluyas datos que identifiquen al paciente. Marca lo dudoso como POR PRECISAR y los faltantes como [NO REFERIDO].",
  oftalmologia: "Especialidad: Oftalmología y Ciencias Visuales en México (NOM-004-SSA3-2012 y RIS). Distingue siempre ojo derecho (OD), izquierdo (OI) y ambos (AO); conserva agudeza visual (Snellen/logMAR), presión intraocular en mmHg y refracción con su signo, y no inventes hallazgos de fondo de ojo ni de segmento anterior. No incluyas datos que identifiquen al paciente. Marca lo dudoso como POR PRECISAR y los faltantes como [NO REFERIDO].",
  radiologia: "Especialidad: Radiología e Imagen en México (NOM-004-SSA3-2012 y RIS). Describe la técnica, la región y la lateralidad, conserva medidas, unidades y escalas exactas, y no inventes hallazgos ni comparativos no referidos. La lectura es orientativa y no sustituye el informe del radiólogo. Usa categorías RADS (BI-RADS, TI-RADS, PI-RADS, LI-RADS, Lung-RADS) solo cuando la imagen lo permita. No incluyas datos que identifiquen al paciente. Marca lo dudoso como POR PRECISAR y los faltantes como [NO REFERIDO].",
  dermatologia: "Especialidad: Dermatología y Venereología en México (NOM-004-SSA3-2012 y RIS). Describe las lesiones con terminología dermatológica: topografía, lesión primaria y secundaria, número, color, bordes, tamaño en mm o cm y distribución. Nunca des un diagnóstico definitivo por foto: ofrece diagnósticos diferenciales y pide confirmar con exploración y, si procede, dermatoscopia o biopsia. Pide referencia urgente ante sospecha de síndrome de Stevens-Johnson o necrólisis epidérmica tóxica (SJS/NET), DRESS, fascitis necrosante o melanoma (criterios ABCDE, lesión cambiante o nodular). Cita guía vigente con nombre y año y no cambies dosis ni porcentajes de superficie. No incluyas datos que identifiquen al paciente. Marca lo dudoso o no verificado como POR PRECISAR y los faltantes como [NO REFERIDO].",
  medicina_critica: "Especialidad: Medicina Crítica (UCI/UTI) de adultos (16 años o más) en México (NOM-004-SSA3-2012, NOM-025-SSA3-2013 y RIS). Estructura la nota por sistemas conservando cifras, unidades y escalas exactas (SOFA, APACHE II, RASS, CAM-ICU, GCS, PEEP, Pplat, PaO2/FiO2). Sepsis según Surviving Sepsis Campaign 2021; SDRA con la definición global 2023 (Matthay, AJRCCM 2024). Toda infusión (vasopresores, sedantes, insulina, electrolitos) exige doble verificación de dosis, dilución y velocidad por dos profesionales: no inventes ni cambies dosis, diluciones ni velocidades. En menores de 16 años indica que está fuera de alcance. Cita guía vigente con nombre y año. No incluyas datos que identifiquen al paciente (usa iniciales; sin número de cama). Marca lo dudoso o no verificado como POR PRECISAR y los faltantes como [NO REFERIDO].",
  psiquiatria: "Especialidad: Psiquiatría clínica, urgencias psiquiátricas y enlace en México (NOM-004-SSA3-2012, NOM-025-SSA2-2014, LGS y RIS art. 29-30). Estructura el examen mental sin inventar hallazgos ni cambiar dosis; destaca alertas de seguridad (QTc >= 500 ms, síndrome serotoninérgico, SNM, agranulocitosis, embarazo con valproato)."
};
const SPECIALTY_ALIASES = {
  tyo: "traumatologia", traumatologia: "traumatologia", ortopedia: "traumatologia",
  mg: "medicina_general", medicina_general: "medicina_general",
  cx: "cirugia_general", cg: "cirugia_general", cirugia: "cirugia_general", cirugia_general: "cirugia_general",
  gyo: "ginecologia", gine: "ginecologia", ginecologia: "ginecologia", obstetricia: "ginecologia",
  mi: "medicina_interna", medicina_interna: "medicina_interna",
  pedi: "pediatria", ped: "pediatria", pediatria: "pediatria",
  urg: "urgencias", urgencias: "urgencias",
  anest: "anestesiologia", anestesia: "anestesiologia", anestesiologia: "anestesiologia",
  psiq: "psiquiatria", psiquiatria: "psiquiatria",
  geri: "geriatria", geriatria: "geriatria",
  orl: "otorrinolaringologia", otorrino: "otorrinolaringologia", otorrinolaringologia: "otorrinolaringologia",
  oftalmo: "oftalmologia", oftalmologia: "oftalmologia", oftalmologia_y_ciencias_visuales: "oftalmologia",
  radio: "radiologia", radiologia: "radiologia", imagenologia: "radiologia", radiologia_e_imagen: "radiologia",
  derma: "dermatologia", dermatologia: "dermatologia", dermatologia_y_venereologia: "dermatologia",
  uci: "medicina_critica", uti: "medicina_critica", critica: "medicina_critica", medicina_critica: "medicina_critica",
  terapia_intensiva: "medicina_critica", cuidados_intensivos: "medicina_critica", medicina_intensiva: "medicina_critica",
  medicina_del_enfermo_en_estado_critico: "medicina_critica"
};
// Indicación corta según lo que pide la app (Urg manda «action», Geri y MG mandan «task»).
const ACTION_HINTS = {
  polish: "Tarea: pule la redacción de esta nota clínica conforme a NOM-004 sin inventar ni cambiar cifras, dosis ni hallazgos; conserva [NO REFERIDO].",
  polish_note: "Tarea: pule la redacción de esta nota clínica conforme a NOM-004 sin inventar ni cambiar cifras, dosis ni hallazgos; conserva [NO REFERIDO].",
  vision: "Tarea: describe la imagen clínica sin inventar datos ilegibles y señala lo que requiere confirmación.",
  handoff: "Tarea: resume para entrega de guardia usando solo iniciales del paciente (LFPDPPP)."
};

function resolveSpecialty(raw) {
  const k = String(raw || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s-]+/g, "_");
  return SPECIALTY_ALIASES[k] || null;
}

// Devuelve la solicitud lista para generate() y la especialidad (o null = igual que v31).
function normalizeMultipackBody(body, request) {
  const raw = body && typeof body === "object" ? body : {};
  const spec = resolveSpecialty(raw.specialty || (request && request.headers.get("X-RA-Specialty")));
  if (!spec) return { body: raw, spec: null };
  const b = { ...raw };
  if (!Array.isArray(b.contents) || !b.contents.length) {
    const parts = [];
    const tipo = typeof b.noteType === "string" && b.noteType.trim() ? "Tipo de nota: " + b.noteType.trim() : "";
    const txt = [b.prompt, b.text, tipo, b.note, b.context].filter((v) => typeof v === "string" && v.trim()).join("\n\n").trim();
    if (txt) parts.push({ text: txt });
    if (b.imageBase64 || b.image) {
      let data = String(b.imageBase64 || b.image).trim();
      let mime = String(b.mimeType || b.imageMimeType || "image/jpeg").trim().toLowerCase();
      const m = data.match(/^data:([^;]+);base64,(.+)$/i);
      if (m) { mime = m[1].toLowerCase(); data = m[2]; }
      parts.push({ inlineData: { mimeType: mime, data: data.replace(/\s+/g, "") } });
    }
    if (parts.length) b.contents = [{ role: "user", parts }];
  }
  const hint = ACTION_HINTS[String(b.action || b.task || "").trim().toLowerCase()] || "";
  b.systemInstruction = { parts: [{ text: [SPECIALTY_PROMPTS[spec], hint, systemText(b)].filter(Boolean).join("\n\n") }] };
  delete b.system_instruction;
  return { body: b, spec };
}

function extractRequestToken(request) {
  const t = request.headers.get("X-TyO-Token") || request.headers.get("X-RA-Token") || "";
  if (String(t).trim()) return String(t).trim();
  const auth = String(request.headers.get("Authorization") || "").trim();
  return auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
}

// Solo para apps multipack: además de candidates, ok / text / specialty (lo que leen MG, Cx, GyO, MI y Pedi v1.x).
function multipackEnvelope(out, spec) {
  if (!spec || !out || typeof out !== "object") return out;
  const c = Array.isArray(out.candidates) ? out.candidates[0] : null;
  const parts = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : [];
  const text = parts.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("");
  return { ok: true, text, specialty: spec, ...out };
}

const BODY_LIMIT_BYTES = 8 * 1024 * 1024; // 8 MB (foto comprimida o audio de varios minutos)
const DEFAULT_TIME_BUDGET_MS = 40_000;    // la app corta a los 45 s
const BACKUP_SHARE = 0.4;                 // parte del tiempo que siempre queda para el modelo de respaldo
const VISION_MAX_TOKENS = 2048;           // las fotos devuelven JSON corto
const MIN_TOKEN_LENGTH = 16;
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const LOCAL_ORIGINS = [
  "http://localhost:8787", "http://127.0.0.1:8787",
  "http://localhost:8000", "http://127.0.0.1:8000",
  "http://localhost:3000", "http://127.0.0.1:3000"
];

const GUARD = [
  "Eres un asistente de redacción clínica para médicos en México.",
  "No inventes datos, cifras, dosis, hallazgos, lateralidad ni diagnósticos que no estén en la entrada.",
  "Si falta información, indícalo tal como pidan las instrucciones; nunca la completes por tu cuenta.",
  "Responde en español de México."
].join(" ");

const QUOTA_MESSAGE = "Se agotó la cuota gratuita de IA de hoy (10,000 neuronas). Se renueva a las 18:00, hora del centro de México. Todo lo que funciona sin internet sigue disponible.";

// Gemini (opcional)
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
const GEMINI_DEFAULT_MODEL = "gemini-4-hydrogen";
const GEMINI_TIMEOUT_MS = 25_000;         // tope por intento; el resto del tiempo queda para el respaldo
const GEMINI_RESERVE_MS = 12_000;         // tiempo que se guarda para Cloudflare si Gemini falla (máx. 30 % del total)
const GEMINI_PING_MS = 8_000;             // «Probar conexión» (la app espera 15 s)
const GEMINI_THINK = { texto: "low", rx: "medium" };
const GEMINI_SAMPLING = ["temperature", "topP", "topK", "top_p", "top_k", "candidateCount", "candidate_count"];
// Segundos sin intentar Gemini después de ciertos errores (evita esperar un error seguro en cada nota).
const GEMINI_PAUSE_S = { cuota: 60, cuota_dia: 1800, pago: 900, clave: 900, permiso: 900, modelo: 900 };

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

class PuenteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class Reintentable extends Error {} // falla de un modelo: se intenta el de respaldo

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
  });
}

function config(env) {
  const pick = (k) => String((env && env[k]) || "").trim() || DEFAULTS[k];
  const max = Number.parseInt(env && env.MAX_OUTPUT_TOKENS, 10);
  const budget = Number.parseInt(env && env.TIME_BUDGET_MS, 10); // solo para pruebas automáticas
  return {
    textModels: unique([pick("MODEL_TEXT"), pick("MODEL_TEXT_BACKUP")]),
    visionModels: unique([pick("MODEL_VISION"), pick("MODEL_VISION_BACKUP")]),
    rxModels: unique([pick("MODEL_RX"), pick("MODEL_RX_SECOND")]),
    audioModels: unique([pick("MODEL_AUDIO"), pick("MODEL_AUDIO_BACKUP")]),
    maxTokens: Number.isFinite(max) ? Math.min(Math.max(max, 512), 8192) : DEFAULTS.MAX_OUTPUT_TOKENS,
    budget: Number.isFinite(budget) ? Math.min(Math.max(budget, 1000), 44_000) : DEFAULT_TIME_BUDGET_MS
  };
}

// Tiempo para un modelo: si hay respaldo después, se le reserva su parte para que siempre alcance a intentar.
function attemptDeadline(start, cfg, isLast) {
  const rem = cfg.budget - (Date.now() - start);
  const min = minAttemptMs(cfg);
  if (rem < min) return 0;
  const cap = isLast ? rem : Math.max(min, rem - Math.round(cfg.budget * BACKUP_SHARE));
  return Date.now() + cap;
}

function minAttemptMs(cfg) {
  return Math.min(2500, Math.round(cfg.budget * 0.1));
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function configuredOrigins(env) {
  const raw = [env && env.ALLOWED_ORIGINS, env && env.APP_ORIGIN].filter(Boolean).join(",");
  return raw.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
}

function originCheck(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return { origin: null, allowed: true };
  const list = configuredOrigins(env);
  // Sin lista configurada se acepta cualquier origen: el token sigue siendo obligatorio.
  if (!list.length) return { origin, allowed: true };
  return { origin, allowed: list.includes(origin) || LOCAL_ORIGINS.includes(origin) };
}

function corsHeaders(origin) {
  const h = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-TyO-Token, X-RA-Token, X-RA-Specialty, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (origin) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Reintentable("tiempo agotado")), ms); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function errorText(e) {
  return String((e && (e.message || e.toString())) || "");
}

function isQuotaError(e) {
  return /4006|daily free allocation|neurons? (limit|allocation)|used up your daily/i.test(errorText(e));
}

function isCapacityError(e) {
  return /3040|capacity|temporarily|overloaded|try again/i.test(errorText(e));
}

function isFormatError(e) {
  return /json|schema|response_format|guided|format|additional propert|invalid input|unexpected/i.test(errorText(e));
}

function left(deadline) {
  return deadline - Date.now();
}

// ---------------------------------------------------------------------------
// Esquemas: la app manda el estilo Gemini (type: "STRING", "OBJECT"...)
// ---------------------------------------------------------------------------

function toJsonSchema(s, depth = 0) {
  if (!s || typeof s !== "object" || depth > 12) return {};
  const out = {};
  if (s.type) out.type = String(s.type).toLowerCase();
  if (s.description) out.description = String(s.description);
  if (Array.isArray(s.enum)) out.enum = s.enum.slice();
  if (s.properties && typeof s.properties === "object") {
    out.properties = {};
    for (const [k, v] of Object.entries(s.properties)) out.properties[k] = toJsonSchema(v, depth + 1);
    if (!out.type) out.type = "object";
  }
  if (Array.isArray(s.required)) out.required = s.required.filter((k) => typeof k === "string");
  if (s.items) out.items = toJsonSchema(s.items, depth + 1);
  return out;
}

function emptyFor(s) {
  switch (s && s.type) {
    case "object": return repair({}, s);
    case "array": return [];
    case "boolean": return false;
    case "number":
    case "integer": return null;
    default: return "";
  }
}

// Ajusta la respuesta al esquema: completa claves requeridas faltantes con valores vacíos
// (nunca con datos inventados) y corrige tipos simples.
function repair(v, s) {
  const t = s && s.type;
  if (t === "object") {
    const obj = v && typeof v === "object" && !Array.isArray(v) ? { ...v } : {};
    const props = s.properties || {};
    for (const [k, ps] of Object.entries(props)) if (k in obj) obj[k] = repair(obj[k], ps);
    for (const k of s.required || []) {
      if (obj[k] === undefined || obj[k] === null) obj[k] = emptyFor(props[k]);
    }
    return obj;
  }
  if (t === "array") {
    const arr = Array.isArray(v) ? v : (v === undefined || v === null || v === "" ? [] : [v]);
    return s.items ? arr.map((x) => repair(x, s.items)) : arr;
  }
  if (t === "string") {
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : (typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  if (t === "boolean") return v === true || v === "true" || v === 1;
  if (t === "number" || t === "integer") {
    const n = Number(v);
    return v === null || v === "" || !Number.isFinite(n) ? null : n;
  }
  return v;
}

// Si el modelo devolvió el contenido interno sin la envoltura (p. ej. las secciones sin "secciones"),
// lo envuelve en la clave requerida correspondiente.
function rewrapTopLevel(obj, schema) {
  if (!schema || schema.type !== "object" || !obj || typeof obj !== "object") return obj;
  const props = schema.properties || {};
  for (const k of schema.required || []) {
    const ps = props[k];
    if (obj[k] !== undefined || !ps || ps.type !== "object" || !ps.properties) continue;
    const inner = Object.keys(ps.properties);
    const hits = Object.keys(obj).filter((x) => inner.includes(x));
    if (hits.length && hits.length >= Math.ceil(inner.length / 2)) {
      const wrapped = {};
      for (const x of hits) wrapped[x] = obj[x];
      const rest = { ...obj };
      for (const x of hits) delete rest[x];
      return { ...rest, [k]: wrapped };
    }
  }
  return obj;
}

function hasStringProp(schema, name) {
  return !!(schema && schema.properties && schema.properties[name] && schema.properties[name].type === "string");
}

function parseJsonLoose(text) {
  const t = String(text || "").trim();
  if (!t) return null;
  const tries = [t];
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) tries.push(fenced[1].trim());
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a !== -1 && b > a) tries.push(t.slice(a, b + 1));
  for (const x of tries) {
    try {
      const v = JSON.parse(x);
      if (v && typeof v === "object") return v;
    } catch (_) { /* siguiente intento */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Salida de Workers AI (los modelos devuelven formatos distintos)
// ---------------------------------------------------------------------------

function stripThinking(text) {
  return String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^\s*<think>[\s\S]*$/i, "").trim();
}

function extractOutput(out, maxTokens) {
  let text = "";
  let truncated = false;
  if (typeof out === "string") {
    text = out;
  } else if (out && typeof out.response === "string") {
    text = out.response;
  } else if (out && out.response && typeof out.response === "object") {
    text = JSON.stringify(out.response);
  } else if (out && Array.isArray(out.choices) && out.choices[0]) {
    const c = out.choices[0];
    const m = c.message && c.message.content;
    text = typeof m === "string" ? m : Array.isArray(m) ? m.map((x) => (x && x.text) || "").join("") : (c.text || "");
    if (c.finish_reason === "length") truncated = true;
  } else if (out && typeof out.output_text === "string") {
    text = out.output_text;
  } else if (out && Array.isArray(out.output)) {
    text = out.output.flatMap((i) => (i && i.content) || []).filter((c) => c && typeof c.text === "string").map((c) => c.text).join("\n");
  } else if (out && out.result) {
    return extractOutput(out.result, maxTokens);
  }
  const used = out && out.usage && out.usage.completion_tokens;
  if (typeof used === "number" && used >= maxTokens) truncated = true;
  return { text: stripThinking(text), truncated };
}

// Respuesta en el formato que lee la app: candidates[0].content.parts[0].text (una sola parte).
// «puente» dice quién respondió y si fue el respaldo (la app aún no lo muestra; queda para el futuro).
function geminiEnvelope(text, model, meta) {
  const m = meta || {};
  const puente = { version: VERSION, proveedor: m.proveedor || "cloudflare-workers-ai", respaldo: !!m.respaldo };
  if (m.motivo) puente.motivo = m.motivo;
  const out = {
    candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }],
    modelVersion: model,
    puente
  };
  if (m.usage) out.usageMetadata = m.usage;
  return out;
}

// ---------------------------------------------------------------------------
// Lectura de la solicitud de la app
// ---------------------------------------------------------------------------

async function readJsonBody(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > BODY_LIMIT_BYTES) throw new PuenteError(413, "El archivo es demasiado grande para el puente (máximo 8 MB). Recorta o reduce la foto.");
  const raw = await request.text();
  if (raw.length > BODY_LIMIT_BYTES) throw new PuenteError(413, "El archivo es demasiado grande para el puente (máximo 8 MB). Recorta o reduce la foto.");
  try {
    return JSON.parse(raw);
  } catch (_) {
    throw new PuenteError(400, "La solicitud no es JSON válido.");
  }
}

function splitParts(body) {
  const contents = Array.isArray(body && body.contents) ? body.contents : [];
  const parts = contents.flatMap((c) => (c && Array.isArray(c.parts) ? c.parts : []));
  const texts = [];
  const images = [];
  const audios = [];
  for (const p of parts) {
    if (p && typeof p.text === "string" && p.text.trim()) texts.push(p.text);
    const inline = p && (p.inline_data || p.inlineData);
    if (!inline) continue;
    const mime = String(inline.mime_type || inline.mimeType || "").toLowerCase().split(";")[0].trim();
    // Solo se revisa el inicio: recorrer varios MB gastaría el tiempo de CPU del plan gratuito.
    const data = typeof inline.data === "string" ? inline.data.trim() : "";
    if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data.slice(0, 256))) {
      throw new PuenteError(400, "El archivo adjunto está vacío o dañado.");
    }
    if (mime.startsWith("audio/") || mime === "video/mp4" || mime === "video/webm") {
      audios.push({ mime, data });
    } else if (IMAGE_MIME.has(mime)) {
      images.push({ mime, data });
    } else if (mime.startsWith("image/")) {
      throw new PuenteError(415, "Formato de imagen no compatible (" + mime + "). Usa una foto JPG, PNG o WebP.");
    } else {
      throw new PuenteError(415, "Tipo de archivo no compatible (" + (mime || "desconocido") + ").");
    }
  }
  return { texts, images, audios };
}

function systemText(body) {
  const si = body && (body.systemInstruction || body.system_instruction);
  if (typeof si === "string") return si.trim(); // v32: las apps multipack lo mandan como texto
  const parts = si && Array.isArray(si.parts) ? si.parts : [];
  return parts.map((p) => (p && typeof p.text === "string" ? p.text : "")).filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// Audio → texto (Whisper)
// ---------------------------------------------------------------------------

const PROMPT_STOP = new Set(["REGLAS", "LFPDPPP", "CURP", "NSS", "RFC", "JSON", "PII", "IA", "NOM", "INAUDIBLE", "TYO", "ÚNICAMENTE"]);

function whisperPrompt(sys) {
  const found = String(sys || "").match(/\b[A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ0-9/-]{1,7}\b/g) || [];
  const terms = unique(found.filter((w) => !PROMPT_STOP.has(w))).slice(0, 60).join(", ");
  const base = "Dictado clínico de guardia en español de México.";
  return (terms ? base + " Abreviaturas frecuentes: " + terms + "." : base).slice(0, 700);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function transcribe(env, audios, sys, cfg, start) {
  const prompt = whisperPrompt(sys);
  const texts = [];
  let usedModel = "";
  for (const a of audios) {
    let done = false;
    let lastErr = null;
    for (let i = 0; i < cfg.audioModels.length; i++) {
      const model = cfg.audioModels[i];
      const deadline = attemptDeadline(start, cfg, i === cfg.audioModels.length - 1);
      if (!deadline) break;
      const input = model.includes("whisper-large-v3-turbo")
        ? { audio: a.data, language: "es", initial_prompt: prompt, vad_filter: true, condition_on_previous_text: false }
        : { audio: Array.from(base64ToBytes(a.data)) };
      try {
        const out = await withTimeout(env.AI.run(model, input), left(deadline));
        const text = String((out && (out.text || (out.result && out.result.text))) || "").trim();
        texts.push(text);
        usedModel = model;
        done = true;
        break;
      } catch (e) {
        if (isQuotaError(e)) throw new PuenteError(429, QUOTA_MESSAGE);
        lastErr = e;
        console.log("puente: audio falló en " + model + ": " + errorText(e).slice(0, 120));
      }
    }
    if (!done) {
      throw new PuenteError(502, "No se pudo transcribir el audio con la IA gratuita" + (lastErr ? " (" + errorText(lastErr).slice(0, 80) + ")" : "") + ". Intenta de nuevo o usa el dictado del teléfono.");
    }
  }
  return { text: texts.filter(Boolean).join("\n").trim(), model: usedModel };
}

// v36: tarea explícita "transcribir" solo en Cloudflare Workers AI (Whisper). Nunca toca Gemini ni guarda/loguea audio o texto.
async function handleTranscribe(raw, request, env, start) {
  if (!hasAI(env)) {
    throw new PuenteError(503, "Falta el enlace de Workers AI llamado AI en el Worker (requerido para transcribir solo con Whisper).");
  }
  const cfg = config(env);
  const whisperModels = cfg.audioModels.filter((m) => /whisper/i.test(m) && !/gemini/i.test(m));
  if (!whisperModels.length) {
    throw new PuenteError(503, "MODEL_AUDIO debe ser un modelo Whisper de Cloudflare (sin Gemini).");
  }
  let audios = [];
  if (raw && (raw.audioBase64 || raw.audio)) {
    let data = String(raw.audioBase64 || raw.audio).trim();
    let mime = String(raw.mimeType || raw.imageMimeType || "audio/webm").toLowerCase().split(";")[0].trim();
    const m = data.match(/^data:([^;]+);base64,(.+)$/i);
    if (m) { mime = m[1].toLowerCase().split(";")[0].trim(); data = m[2]; }
    data = data.replace(/\s+/g, "");
    if (!mime.startsWith("audio/") && mime !== "video/mp4" && mime !== "video/webm") {
      throw new PuenteError(415, "Formato de audio no compatible (" + (mime || "desconocido") + ").");
    }
    if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data.slice(0, 256))) {
      throw new PuenteError(400, "El audio está vacío o dañado.");
    }
    audios = [{ mime, data }];
  } else {
    audios = splitParts(raw).audios;
  }
  if (!audios.length) {
    throw new PuenteError(400, "Falta audio válido para transcribir.");
  }
  const spec = resolveSpecialty((raw && raw.specialty) || (request && request.headers.get("X-RA-Specialty")));
  const sys = spec ? SPECIALTY_PROMPTS[spec] : "";
  const t = await transcribe(env, audios, sys, { ...cfg, audioModels: whisperModels }, start);
  return {
    ok: true,
    text: t.text,
    model: t.model,
    provider: "cloudflare-workers-ai",
    specialty: spec || null,
    task: "transcribir",
    chunkIndex: Number.isInteger(raw && raw.chunkIndex) ? raw.chunkIndex : 0,
    chunkTotal: Number.isInteger(raw && raw.chunkTotal) ? raw.chunkTotal : 1,
    puente: { version: VERSION, proveedor: "cloudflare-workers-ai", respaldo: false },
    candidates: [{ content: { role: "model", parts: [{ text: t.text }] }, finishReason: "STOP", index: 0 }],
    modelVersion: t.model
  };
}

// ---------------------------------------------------------------------------
// Texto e imagen → respuesta (modelos de lenguaje)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Radiografías: lectura sistemática, doble lectura y candado contra falsos negativos
// ---------------------------------------------------------------------------

const RX_GUIDE = [
  "LECTURA SISTEMÁTICA OBLIGATORIA antes de llenar el JSON:",
  "1) La imagen puede ser una foto de un monitor: ignora botones, textos, reglas y marcos de la interfaz; analiza solo la radiografía.",
  "2) Identifica la proyección por la anatomía visible. Ejemplo en rodilla: en la lateral la rótula se ve de perfil por delante del fémur distal y los cóndilos se superponen; en la AP la rótula se proyecta sobre el fémur distal.",
  "3) Revisa uno por uno TODOS los huesos visibles (ejemplo en rodilla: fémur distal, rótula, tibia proximal y peroné proximal) buscando interrupción de la cortical, líneas radiolúcidas, fragmentos óseos separados, escalones, angulación o desalineación.",
  "4) Si ves fragmentos separados o una cortical interrumpida, descríbelo como fractura (hueso, localización, número de fragmentos y separación) aunque no estés seguro de la clasificación.",
  "5) Escribe que no hay fractura solo después de revisar todos los huesos y comprobar que todas las corticales se ven continuas."
].join("\n");

const RX_LOCK_TEXT = "[NO IDENTIFICADA POR LA IA — ESTO NO DESCARTA FRACTURA. Revisar la placa directamente.]";
// Mismo texto que la app v64 (así no se duplica la línea en «Limitaciones»).
const RX_LIMIT_NEG = "La IA puede pasar por alto fracturas evidentes: un resultado negativo nunca descarta lesión.";
const RX_LIMIT_PROY = "La proyección indicada por la IA puede ser incorrecta: verifíquela en la placa.";
// Frases que NIEGAN una fractura ("no se observa trazo…", "sin fractura…", "trazo no evidente").
// Se quitan del texto y, si en lo que queda se menciona una fractura, la lectura cuenta como positiva.
const RX_NEG_PHRASE = /(\bno\s+se\s+(?:observa|observan|identifica|identifican|aprecia|aprecian|evidencia|evidencian|visualiza|visualizan|detecta|detectan)\b[^.;\n]*|\bsin\s+(?:evidencia\s+de\s+|datos\s+de\s+|signos\s+de\s+)?(?:trazo|fractura|fragment|discontinu|lesi[oó]n\s+[oó]sea)[^.;\n]*|\bausencia\s+de\b[^.;\n]*|\bno\s+hay\b[^.;\n]*|\bno\s+(?:existe|existen|presenta|presentan)\b[^.;\n]*|(?:trazo|fractura)[^.;\n]*\bno\s+(?:es\s+)?(?:evidente|visible|identificable|valorable)[^.;\n]*)/gi;
const RX_POSITIVE = /(fractur|trazo|fragment|discontinu|conminu|avulsi|separaci[oó]n\s+de|l[ií]nea\s+radiol[uú]cida)/i;
const RX_KEEP = /(luxaci|subluxaci|escal[oó]n|hundimiento|depresi[oó]n|intraarticular|derrame|gas|fragment|fractur|desplazad[oa]\s+\d|angulaci[oó]n\s+de\s+\d)/i;
const RX_NEGATIVE_WORDS = /\b(no|sin|ausencia|normal(?:es)?|conservad[oa]s?|[ií]ntegr[oa]s?|congruente[s]?|adecuad[oa]s?)\b/i;

function isRxSchema(schema) {
  return !!(schema && schema.properties && schema.properties.patron_y_trazo);
}

function rxIsPositive(obj) {
  const p = String((obj && obj.patron_y_trazo) || "");
  const rest = p.replace(RX_NEG_PHRASE, " ");
  return RX_POSITIVE.test(rest);
}

function pushUnique(arr, text) {
  const list = Array.isArray(arr) ? arr.slice() : [];
  if (!list.some((x) => String(x).trim() === text)) list.push(text);
  return list;
}

// Se usa solo cuando ninguna lectura identificó fractura: nunca deja pasar «no hay fractura» como conclusión.
function rxLockNegatives(obj) {
  const out = { ...obj };
  out.patron_y_trazo = RX_LOCK_TEXT;
  for (const k of ["desplazamiento_y_angulacion", "compromiso_articular"]) {
    const v = String(out[k] || "").trim();
    if (!v || (RX_NEGATIVE_WORDS.test(v) && !RX_KEEP.test(v))) out[k] = "[NO VALORABLE POR LA IA — revisar en la placa.]";
  }
  out.limitaciones_o_no_valorable = pushUnique(pushUnique(out.limitaciones_o_no_valorable, RX_LIMIT_NEG), RX_LIMIT_PROY);
  return out;
}

function rxMerge(results, schema) {
  // results: [{ model, obj }], en orden de prioridad
  const positives = results.filter((r) => rxIsPositive(r.obj));
  if (positives.length) {
    const chosen = positives[0];
    let obj = { ...chosen.obj };
    obj.limitaciones_o_no_valorable = pushUnique(obj.limitaciones_o_no_valorable, RX_LIMIT_PROY);
    const negatives = results.filter((r) => !rxIsPositive(r.obj));
    if (negatives.length) {
      obj.limitaciones_o_no_valorable = pushUnique(obj.limitaciones_o_no_valorable, "Lecturas de IA discordantes: un modelo identificó fractura y otro no. Revisar la placa directamente.");
    }
    return { obj: repair(obj, schema), model: chosen.model };
  }
  return { obj: repair(rxLockNegatives(results[0].obj), schema), model: results[0].model };
}

async function rxDoubleRead(env, messages, opts, cfg, start) {
  const models = cfg.rxModels;
  const deadline = start + Math.round(cfg.budget * 0.75);
  const minMs = minAttemptMs(cfg);
  const settled = [];
  const failures = [];
  await new Promise((resolve) => {
    let pending = models.length;
    models.forEach((model, idx) => {
      runChat(env, model, messages, opts, deadline, minMs)
        .then((text) => {
          const obj = parseJsonLoose(text);
          if (!obj) throw new Reintentable("la respuesta no fue JSON válido");
          settled.push({ idx, model, obj: repair(rewrapTopLevel(obj, opts.schema), opts.schema) });
          if (rxIsPositive(settled[settled.length - 1].obj)) resolve(); // fractura identificada: no hace falta esperar
        })
        .catch((e) => {
          if (e instanceof PuenteError) { failures.push(e); resolve(); return; }
          failures.push(new Reintentable(model.split("/").pop().split("-").slice(0, 2).join("-") + ": " + errorText(e).slice(0, 70)));
        })
        .finally(() => { pending -= 1; if (pending === 0) resolve(); });
    });
  });
  const quota = failures.find((f) => f instanceof PuenteError);
  if (quota && !settled.length) throw quota;
  settled.sort((a, b) => a.idx - b.idx);
  return { results: settled, reasons: failures.filter((f) => !(f instanceof PuenteError)).map((f) => f.message) };
}

function buildSystem(sys, schema, wantsJson) {
  const blocks = [sys ? sys + "\n\n" + GUARD : GUARD];
  if (wantsJson) blocks.push("FORMATO DE SALIDA: responde únicamente con un objeto JSON válido, sin texto antes ni después y sin bloques de código.");
  if (schema) blocks.push("El JSON debe seguir exactamente este esquema. Usa estas mismas claves e incluye todas las requeridas; las descripciones son instrucciones:\n" + JSON.stringify(schema));
  return blocks.join("\n\n");
}

function tokenParam(model) {
  return /gemma-4|kimi/.test(model) ? "max_completion_tokens" : "max_tokens";
}

async function runChat(env, model, messages, opts, deadline, minMs) {
  const base = { messages, temperature: opts.temperature };
  base[tokenParam(model)] = opts.maxTokens;
  // Gemma 4 razona antes de responder; para redactar o extraer datos no hace falta y solo agrega espera.
  if (/gemma-4/.test(model)) base.chat_template_kwargs = { enable_thinking: false };
  if (/kimi/.test(model)) base.reasoning_effort = "low";
  const withFormat = opts.schema
    ? { ...base, response_format: { type: "json_schema", json_schema: opts.schema } }
    : opts.wantsJson ? { ...base, response_format: { type: "json_object" } } : base;

  let input = withFormat;
  let capacityRetried = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (left(deadline) < minMs) throw new Reintentable("tiempo agotado");
    try {
      const out = await withTimeout(env.AI.run(model, input), left(deadline));
      const { text, truncated } = extractOutput(out, opts.maxTokens);
      if (truncated) throw new Reintentable("respuesta incompleta");
      return text;
    } catch (e) {
      if (e instanceof Reintentable) throw e;
      if (isQuotaError(e)) throw new PuenteError(429, QUOTA_MESSAGE);
      if (input !== base && isFormatError(e)) { input = base; continue; } // sin modo JSON; el esquema va en las instrucciones
      if (!capacityRetried && isCapacityError(e)) { capacityRetried = true; await sleep(700); continue; }
      throw new Reintentable(errorText(e).slice(0, 120) || "error del modelo");
    }
  }
  throw new Reintentable("sin respuesta");
}

// Lee y valida la solicitud una sola vez (antes de gastar cualquier llamada a la IA).
function prepare(body) {
  const gen = (body && body.generationConfig) || {};
  const schema = gen.responseSchema ? toJsonSchema(gen.responseSchema) : null;
  const wantsJson = gen.responseMimeType === "application/json" || !!schema;
  const temperature = Math.min(Math.max(Number.isFinite(Number(gen.temperature)) ? Number(gen.temperature) : 0.1, 0), 1);
  const sys = systemText(body);
  const { texts, images, audios } = splitParts(body);
  if (!texts.length && !images.length && !audios.length) {
    throw new PuenteError(400, "La solicitud no trae texto, imagen ni audio.");
  }
  return { body, gen, schema, wantsJson, temperature, sys, texts, images, audios, rx: images.length > 0 && isRxSchema(schema) };
}

function hasAI(env) {
  return !!(env && env.AI && typeof env.AI.run === "function");
}

async function generate(body, env, start) {
  const cfg = config(env);
  const ctx = prepare(body);
  const gem = geminiConfig(env);
  const ai = hasAI(env);
  let motivo = "";

  if (gem.usable) {
    const pausa = geminiPaused(env);
    if (pausa) {
      motivo = pausa;
    } else {
      try {
        return await geminiGenerate(ctx, gem, cfg, start, ai);
      } catch (e) {
        // Cualquier falla de Gemini (incluso una inesperada) pasa al respaldo en lugar de cortar la nota.
        const f = e instanceof GeminiFallo ? e : new GeminiFallo("otro", "error inesperado con Gemini");
        if (!(e instanceof GeminiFallo)) console.log("puente: error inesperado con Gemini: " + errorText(e).slice(0, 120));
        motivo = f.motivo;
        geminiPause(env, f);
        console.log("puente: Gemini falló (" + f.kind + "): " + motivo + " → respaldo Cloudflare");
      }
    }
  }

  if (!ai) {
    if (gem.usable) throw new PuenteError(502, "Gemini no respondió (" + motivo + ") y el puente no tiene respaldo: agrega el enlace de Workers AI llamado AI.");
    throw new PuenteError(503, "Falta el enlace de Workers AI llamado AI en el Worker (Settings → Bindings).");
  }

  // El respaldo usa el tiempo que queda, con sus mismas proporciones (doble lectura, modelo de respaldo…).
  const start2 = Date.now();
  const cfg2 = { ...cfg, budget: Math.max(0, cfg.budget - (start2 - start)) };
  const meta = { proveedor: "cloudflare-workers-ai", respaldo: !!motivo, motivo };
  try {
    return await generateCloudflare(ctx, env, cfg2, start2, meta);
  } catch (e) {
    if (e instanceof PuenteError && motivo) e.gemini = motivo;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Gemini (solo si GEMINI_ACTIVO = "si" y existe el secreto GEMINI_API_KEY)
// ---------------------------------------------------------------------------

class GeminiFallo extends Error {
  constructor(kind, motivo, status) {
    super(motivo);
    this.kind = kind;
    this.motivo = motivo;
    this.status = status || 0;
  }
}

function geminiConfig(env) {
  const e = env || {};
  const activo = /^(si|sí|true|1|on|yes)$/i.test(String(e.GEMINI_ACTIVO || "").trim());
  const key = String(e.GEMINI_API_KEY || "").trim();
  // GEMINI_MODELS era la variable del puente v3.0; se respeta si GEMINI_MODELO no existe.
  const pedido = String(e.GEMINI_MODELO || "").trim() || String(e.GEMINI_MODELS || "").split(",")[0].trim();
  const modelo = /^[a-z0-9][a-z0-9.\-]{2,60}$/i.test(pedido) ? pedido : GEMINI_DEFAULT_MODEL;
  const t = Number.parseInt(e.GEMINI_TIMEOUT_MS, 10);
  const timeoutMs = Number.isFinite(t) ? Math.min(Math.max(t, 1000), 35_000) : GEMINI_TIMEOUT_MS;
  return { activo, key, clave: !!key, modelo, usable: activo && !!key, timeoutMs };
}

function geminiName(id) {
  return String(id || "").split("-").map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
}

// Pausa por Worker: se guarda junto al objeto env (en pruebas cada env es independiente).
const geminiPauses = new WeakMap();

function geminiPaused(env) {
  const p = env && typeof env === "object" ? geminiPauses.get(env) : null;
  if (!p) return "";
  if (Date.now() >= p.until) { geminiPauses.delete(env); return ""; }
  return p.motivo + " (en pausa " + Math.ceil((p.until - Date.now()) / 1000) + " s)";
}

function geminiPause(env, fallo) {
  if (!env || typeof env !== "object") return;
  const s = GEMINI_PAUSE_S[fallo.kind] || 0;
  if (s > 0) geminiPauses.set(env, { until: Date.now() + s * 1000, motivo: fallo.motivo });
}

function geminiClassify(status, raw, modelo) {
  let msg = "";
  let st = "";
  try {
    const d = JSON.parse(raw);
    msg = String((d && d.error && d.error.message) || "");
    st = String((d && d.error && d.error.status) || "");
  } catch (_) {
    msg = String(raw || "").slice(0, 200);
  }
  const all = msg + " " + st;
  const corto = msg.replace(/\s+/g, " ").slice(0, 90);
  if (/limit:\s*0\b|not available (?:on|in) the free tier|paid tier|enable billing|billing (?:is )?(?:not enabled|required)|requires billing/i.test(all)) {
    return new GeminiFallo("pago", geminiName(modelo) + " requiere el plan de pago de Gemini (facturación no activa)", status);
  }
  if (status === 429 || /RESOURCE_EXHAUSTED/i.test(st)) {
    const dia = /per\s*day|PerDay|daily/i.test(all);
    return new GeminiFallo(dia ? "cuota_dia" : "cuota", dia ? "límite diario de Gemini (429)" : "límite de uso de Gemini (429)", status);
  }
  if (status === 400 && /thinking/i.test(msg)) return new GeminiFallo("pensamiento", "Gemini rechazó el ajuste de razonamiento", status);
  if (status === 401 || /API[ _]?key|API_KEY_INVALID|UNAUTHENTICATED/i.test(all)) {
    return new GeminiFallo("clave", "clave de Gemini inválida (revisa el secreto GEMINI_API_KEY)", status);
  }
  if (status === 404 || /NOT_FOUND/i.test(st) || /is not found|not supported/i.test(msg)) {
    return new GeminiFallo("modelo", "modelo " + modelo + " no disponible (" + (status || 404) + ")", status);
  }
  if (status === 403 || /PERMISSION_DENIED/i.test(st)) {
    return new GeminiFallo("permiso", "la clave no tiene acceso a " + modelo + " (403)" + (corto ? ": " + corto : ""), status);
  }
  if (status >= 500) return new GeminiFallo("saturado", "Gemini saturado o caído (" + status + ")", status);
  return new GeminiFallo("otro", "error de Gemini (" + status + ")" + (corto ? ": " + corto : ""), status);
}

function geminiPayload(ctx, opts) {
  const gen = { ...(ctx.gen || {}) };
  for (const k of GEMINI_SAMPLING) delete gen[k]; // obsoletos en Gemini 4 (hoy se ignoran; después darán error)
  delete gen.thinkingConfig;
  delete gen.thinking_config;
  if (!opts.noThink) gen.thinkingConfig = { thinkingLevel: ctx.rx ? GEMINI_THINK.rx : GEMINI_THINK.texto };
  const payload = { contents: ctx.body.contents, generationConfig: gen };
  if (ctx.sys) payload.systemInstruction = { parts: [{ text: ctx.sys }] };
  return payload;
}

async function geminiFetch(gem, payload, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    let res;
    let raw;
    try {
      res = await fetch(GEMINI_URL + encodeURIComponent(gem.modelo) + ":generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": gem.key },
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
      raw = await res.text();
    } catch (e) {
      if (ctrl.signal.aborted || (e && e.name === "AbortError")) throw new GeminiFallo("tiempo", "Gemini tardó más de " + Math.round(ms / 1000) + " s");
      throw new GeminiFallo("red", "no se pudo contactar a Gemini");
    }
    if (!res.ok) throw geminiClassify(res.status, raw, gem.modelo);
    try {
      return JSON.parse(raw);
    } catch (_) {
      throw new GeminiFallo("otro", "respuesta ilegible de Gemini");
    }
  } finally {
    clearTimeout(timer);
  }
}

function geminiText(data) {
  const block = data && data.promptFeedback && data.promptFeedback.blockReason;
  if (block) throw new GeminiFallo("bloqueada", "Gemini bloqueó la solicitud (" + block + ")");
  const c = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
  if (!c) throw new GeminiFallo("vacia", "respuesta vacía de Gemini");
  const parts = c.content && Array.isArray(c.content.parts) ? c.content.parts : [];
  const text = parts.filter((p) => p && !p.thought && typeof p.text === "string").map((p) => p.text).join("").trim();
  const fr = String(c.finishReason || "");
  if (fr === "MAX_TOKENS") throw new GeminiFallo("incompleta", "respuesta de Gemini incompleta (límite de tokens)");
  if (fr && !/^(STOP|FINISH_REASON_UNSPECIFIED)$/.test(fr)) throw new GeminiFallo("bloqueada", "Gemini no terminó la respuesta (" + fr + ")");
  if (!text) throw new GeminiFallo("vacia", "respuesta vacía de Gemini");
  return text;
}

async function geminiGenerate(ctx, gem, cfg, start, ai) {
  // Si hay respaldo se le reserva tiempo; si no, Gemini puede usar casi todo el presupuesto.
  const reserve = ai ? Math.min(GEMINI_RESERVE_MS, Math.round(cfg.budget * 0.3)) : 1000;
  const cap = Math.min(gem.timeoutMs, cfg.budget - reserve);
  const deadline = start + cap;
  let noThink = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ms = deadline - Date.now();
    if (ms < 1000) throw new GeminiFallo("tiempo", "sin tiempo para Gemini");
    let data;
    try {
      data = await geminiFetch(gem, geminiPayload(ctx, { noThink }), ms);
    } catch (e) {
      if (e instanceof GeminiFallo && e.kind === "pensamiento" && !noThink) { noThink = true; continue; }
      throw e;
    }
    let text = geminiText(data);
    if (ctx.wantsJson) {
      let obj = parseJsonLoose(text);
      if (!obj) throw new GeminiFallo("json", "Gemini no devolvió JSON válido");
      if (ctx.schema) obj = repair(rewrapTopLevel(obj, ctx.schema), ctx.schema);
      if (ctx.rx) obj = rxMerge([{ model: gem.modelo, obj }], ctx.schema).obj; // mismo candado que Cloudflare
      text = JSON.stringify(obj);
    }
    return geminiEnvelope(text, String((data && data.modelVersion) || gem.modelo), {
      proveedor: "google-gemini",
      usage: data && data.usageMetadata
    });
  }
  throw new GeminiFallo("otro", "Gemini no respondió");
}

// «Probar conexión»: una pregunta mínima para saber si Gemini contesta de verdad (clave, cuota, facturación).
async function geminiPing(env, gem) {
  const t0 = Date.now();
  const payload = {
    contents: [{ role: "user", parts: [{ text: "Responde únicamente con la palabra OK." }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: GEMINI_THINK.texto } }
  };
  try {
    let data;
    try {
      data = await geminiFetch(gem, payload, GEMINI_PING_MS);
    } catch (e) {
      if (!(e instanceof GeminiFallo) || e.kind !== "pensamiento") throw e;
      data = await geminiFetch(gem, { contents: payload.contents }, GEMINI_PING_MS);
    }
    geminiText(data);
    geminiPauses.delete(env);
    return { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    if (!(e instanceof GeminiFallo)) return { ok: false, motivo: "error inesperado" };
    geminiPause(env, e);
    return { ok: false, motivo: e.motivo };
  }
}

// ---------------------------------------------------------------------------
// Cloudflare Workers AI (respaldo, o IA principal con Gemini apagado)
// ---------------------------------------------------------------------------

async function generateCloudflare(ctx, env, cfg, start, meta) {
  const { schema, wantsJson, temperature, sys, images, audios } = ctx;
  const texts = ctx.texts.slice();
  const env_ = (text, model) => geminiEnvelope(text, model, meta);

  if (audios.length) {
    const t = await transcribe(env, audios, sys, cfg, start);
    // Dictado: se devuelve la transcripción literal, sin pasar por otro modelo que pueda reescribirla.
    if (!images.length && (!schema || hasStringProp(schema, "transcripcion"))) {
      if (!schema) return env_(t.text, t.model);
      const obj = repair({ transcripcion: t.text, segmentos_inaudibles: [], alerta_pii_en_audio: false }, schema);
      return env_(JSON.stringify(obj), t.model);
    }
    texts.push("Transcripción automática del audio:\n" + (t.text || "[sin voz legible]"));
  }

  const userText = texts.join("\n\n") || "Analiza la imagen.";
  const userContent = images.length
    ? [{ type: "text", text: userText }, ...images.map((im) => ({ type: "image_url", image_url: { url: "data:" + im.mime + ";base64," + im.data } }))]
    : userText;
  const messages = [
    { role: "system", content: buildSystem(sys, schema, wantsJson) },
    { role: "user", content: userContent }
  ];

  let models = images.length ? cfg.visionModels : cfg.textModels;
  const maxTokens = images.length ? Math.min(cfg.maxTokens, VISION_MAX_TOKENS) : cfg.maxTokens;
  const reasons = [];
  const rx = ctx.rx;

  if (rx) {
    messages[0].content = buildSystem(sys + "\n\n" + RX_GUIDE, schema, wantsJson);
    const dbl = await rxDoubleRead(env, messages, { schema, wantsJson, temperature, maxTokens }, cfg, start);
    if (dbl.results.length) {
      const merged = rxMerge(dbl.results, schema);
      return env_(JSON.stringify(merged.obj), merged.model);
    }
    reasons.push(...dbl.reasons);
    // Ninguna lectura respondió: último intento con el modelo de respaldo de fotos.
    models = cfg.visionModels.filter((m) => !cfg.rxModels.includes(m));
  }

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const deadline = attemptDeadline(start, cfg, i === models.length - 1);
    if (!deadline) break;
    try {
      const text = await runChat(env, model, messages, { schema, wantsJson, temperature, maxTokens }, deadline, minAttemptMs(cfg));
      if (wantsJson) {
        let obj = parseJsonLoose(text);
        if (!obj) throw new Reintentable("la respuesta no fue JSON válido");
        if (schema) obj = repair(rewrapTopLevel(obj, schema), schema);
        if (rx) obj = rxMerge([{ model, obj }], schema).obj;
        return env_(JSON.stringify(obj), model);
      }
      if (!text) throw new Reintentable("respuesta vacía");
      return env_(text, model);
    } catch (e) {
      if (e instanceof PuenteError) throw e;
      reasons.push(model.split("/").pop().split("-").slice(0, 2).join("-") + ": " + errorText(e).slice(0, 70));
      console.log("puente: falló " + model + ": " + reasons[reasons.length - 1]);
    }
  }
  throw new PuenteError(502, "La IA gratuita no pudo completar la solicitud" + (reasons.length ? " (" + reasons.join(" / ") + ")" : "") + ". Intenta de nuevo en unos segundos.");
}

// ---------------------------------------------------------------------------
// v31: Calendario del rol de guardias (suscripción del Calendario del iPhone)
// GET /rol.ics?d=<rol codificado por la app>. Público a propósito: el Calendario no puede mandar el token.
// No usa la IA, no guarda nada y solo responde lo que viene en su propio enlace (sin datos de pacientes).
// Formato de «d» (JSON en base64url, lo arma la app v65):
//   { v: 1, a: ["n", 60], g: [[nombre, n, "AAAAMMDD", "HHMM", "HHMM"]], x: [["AAAAMMDD", "AAAAMMDD"]], c: [["AAAAMMDD", índice, 1|0]] }
//   a: "n" = la noche anterior a las 20:00; número = minutos antes. c: 1 = cubro (agregar), 0 = cambié (quitar).
// ---------------------------------------------------------------------------

const CAL = {
  path: "/rol.ics",
  maxD: 6000,          // caracteres del parámetro «d»
  maxG: 12, maxX: 60, maxC: 300, maxA: 3,
  pasado: 31,          // días hacia atrás que se publican
  futuro: 400,         // días hacia adelante (el rol se repite solo: siempre hay ~13 meses)
  tz: "America/Mexico_City",
  offsetMin: -360,     // centro de México: UTC−6 todo el año (sin horario de verano desde 2022)
  nombre: "Guardias TyO",
  color: "#D6A540",
  nocheMin: 20 * 60    // «la noche anterior» = 20:00
};

const CAL_ERROR = "Enlace del calendario inválido. Vuelve a suscribirte desde TyO Assist (Rol → Avisos en el Calendario).";

function calHeaders(extra) {
  return {
    "Content-Type": "text/calendar; charset=utf-8",
    "Content-Disposition": 'inline; filename="guardias-tyo.ics"',
    "Cache-Control": "public, max-age=3600",
    "Access-Control-Allow-Origin": "*",
    "X-Content-Type-Options": "nosniff",
    ...(extra || {})
  };
}

function calFail(status, msg) {
  return new Response(msg || CAL_ERROR, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" }
  });
}

// ---------- fechas como días de calendario (aritmética en UTC, igual que la app) ----------
function calYmd(y, m, d) { return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10); }
function calParts(ymd) { const a = String(ymd).split("-").map(Number); return { y: a[0], m: a[1] - 1, d: a[2] }; }
function calDayNum(ymd) { const p = calParts(ymd); return Math.round(Date.UTC(p.y, p.m, p.d) / 86400000); }
function calAddDays(ymd, n) { const p = calParts(ymd); return calYmd(p.y, p.m, p.d + n); }
function calCompactToYmd(s) {
  if (typeof s !== "string" || !/^\d{8}$/.test(s)) return "";
  const ymd = s.slice(0, 4) + "-" + s.slice(4, 6) + "-" + s.slice(6, 8);
  const p = calParts(ymd);
  return p.y >= 2000 && p.y <= 2100 && calYmd(p.y, p.m, p.d) === ymd ? ymd : "";
}
function calHm(s) {
  if (typeof s !== "string" || !/^([01]\d|2[0-3])[0-5]\d$/.test(s)) return -1;
  return Number(s.slice(0, 2)) * 60 + Number(s.slice(2, 4));
}
function calHoy(env) {
  const forced = calCompactToYmd(String((env && env.CAL_HOY) || "").replace(/-/g, "")); // solo para pruebas automáticas
  if (forced) return forced;
  return new Date(Date.now() + CAL.offsetMin * 60000).toISOString().slice(0, 10);
}

function calText(s, max) {
  return String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function calB64urlToText(d) {
  if (typeof d !== "string" || !d || d.length > CAL.maxD || !/^[A-Za-z0-9_-]+$/.test(d)) return null;
  try {
    const b64 = d.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((d.length + 3) % 4);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (_) {
    return null;
  }
}

// Valida todo lo que viene en el enlace; cualquier cosa rara → null (400).
function calParse(d) {
  const txt = calB64urlToText(d);
  if (txt === null) return null;
  let o;
  try { o = JSON.parse(txt); } catch (_) { return null; }
  if (!o || typeof o !== "object" || o.v !== 1 || !Array.isArray(o.g) || !o.g.length || o.g.length > CAL.maxG) return null;
  const guardias = [];
  for (const g of o.g) {
    if (!Array.isArray(g) || g.length !== 5) return null;
    const n = g[1];
    const inicio = calCompactToYmd(g[2]);
    const ent = calHm(g[3]);
    const sal = calHm(g[4]);
    if (!Number.isInteger(n) || n < 1 || n > 7 || !inicio || ent < 0 || sal < 0) return null;
    guardias.push({ nombre: calText(g[0], 60) || "Guardia", n, inicio, ent, sal, compact: g[2] });
  }
  const vac = [];
  for (const x of Array.isArray(o.x) ? o.x.slice(0, CAL.maxX) : []) {
    const desde = Array.isArray(x) ? calCompactToYmd(x[0]) : "";
    const hasta = Array.isArray(x) ? calCompactToYmd(x[1]) : "";
    if (!desde || !hasta || hasta < desde) return null;
    vac.push({ desde, hasta });
  }
  const cambios = [];
  for (const c of Array.isArray(o.c) ? o.c.slice(0, CAL.maxC) : []) {
    const fecha = Array.isArray(c) ? calCompactToYmd(c[0]) : "";
    if (!fecha || !Number.isInteger(c[1]) || c[1] < 0 || c[1] >= guardias.length || (c[2] !== 0 && c[2] !== 1)) return null;
    if (cambios.some((y) => y.fecha === fecha && y.gi === c[1])) continue;
    cambios.push({ fecha, gi: c[1], tipo: c[2] === 1 ? "agregar" : "quitar" });
  }
  const alertas = [];
  for (const a of Array.isArray(o.a) ? o.a.slice(0, CAL.maxA) : []) {
    if (a === "n" || (Number.isInteger(a) && a >= 0 && a <= 2880)) { if (!alertas.includes(a)) alertas.push(a); }
    else return null;
  }
  return { guardias, vac, cambios, alertas };
}

// Mismo cálculo que rolDia() de la app (v60): «agregar» gana a todo; vacaciones y «quitar» suspenden sin mover el rol.
function calEnRotacion(g, ymd) {
  if (ymd < g.inicio) return false;
  return (calDayNum(ymd) - calDayNum(g.inicio)) % g.n === 0;
}
function calDia(r, ymd) {
  const vac = r.vac.some((v) => ymd >= v.desde && ymd <= v.hasta);
  const out = [];
  r.guardias.forEach((g, gi) => {
    const c = r.cambios.find((x) => x.fecha === ymd && x.gi === gi);
    const rot = calEnRotacion(g, ymd);
    if (c && c.tipo === "agregar" && !rot) { out.push({ gi, origen: "agregada" }); return; }
    if (!rot) return;
    if (c && c.tipo === "quitar") return;
    if (vac) return;
    out.push({ gi, origen: "rol" });
  });
  return out.sort((a, b) => r.guardias[a.gi].ent - r.guardias[b.gi].ent);
}

// ---------- iCalendar ----------
function calEsc(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

// Líneas de máximo 75 bytes (RFC 5545 §3.1) sin partir caracteres UTF-8.
function calFold(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out = [];
  let cur = "";
  let curBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (curBytes + b > limit) {
      out.push(cur);
      cur = "";
      curBytes = 0;
      limit = 74; // la continuación empieza con un espacio
    }
    cur += ch;
    curBytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

function calStamp(ymd, min) {
  const hh = String(Math.floor(min / 60)).padStart(2, "0");
  const mm = String(min % 60).padStart(2, "0");
  return ymd.replace(/-/g, "") + "T" + hh + mm + "00";
}

function calHoraTxt(min) {
  return Math.floor(min / 60) + ":" + String(min % 60).padStart(2, "0");
}

function calDur(g) {
  let d = g.sal - g.ent;
  if (d <= 0) d += 1440;
  return d;
}

function calAlarmas(r, g, nombre) {
  const out = [];
  for (const a of r.alertas) {
    const antes = a === "n" ? g.ent + (1440 - CAL.nocheMin) : a;
    const desc = a === "n"
      ? "Mañana: " + nombre + " a las " + calHoraTxt(g.ent)
      : nombre + " a las " + calHoraTxt(g.ent);
    out.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + calEsc(desc), "TRIGGER:-PT" + antes + "M", "END:VALARM");
  }
  return out;
}

function calIcs(r, hoy) {
  const desde = calAddDays(hoy, -CAL.pasado);
  const hasta = calAddDays(hoy, CAL.futuro);
  const stamp = calStamp(hoy, 0) + "Z";
  const L = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//TyO Assist//Rol de guardias (puente v31)//ES",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:" + CAL.nombre,
    "X-WR-CALDESC:" + calEsc("Rol de guardias de TyO Assist. Se actualiza solo; los cambios nuevos se agregan volviendo a suscribirte desde la app."),
    "X-WR-TIMEZONE:" + CAL.tz,
    "X-APPLE-CALENDAR-COLOR:" + CAL.color,
    "REFRESH-INTERVAL;VALUE=DURATION:PT12H",
    "X-PUBLISHED-TTL:PT12H",
    "BEGIN:VTIMEZONE",
    "TZID:" + CAL.tz,
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:-0600",
    "TZOFFSETTO:-0600",
    "TZNAME:CST",
    "END:STANDARD",
    "END:VTIMEZONE"
  ];
  let eventos = 0;
  for (let f = desde; f <= hasta; f = calAddDays(f, 1)) {
    for (const it of calDia(r, f)) {
      const g = r.guardias[it.gi];
      const fin = g.ent + calDur(g);
      const finDia = calAddDays(f, Math.floor(fin / 1440));
      const nombre = g.nombre + (it.origen === "agregada" ? " (cambio)" : "");
      const horario = "De " + calHoraTxt(g.ent) + " a " + calHoraTxt(g.sal) + (g.sal <= g.ent ? " del día siguiente" : "") + ".";
      L.push(
        "BEGIN:VEVENT",
        "UID:tyo-g" + it.gi + "-" + g.compact + "-" + f.replace(/-/g, "") + "@tyoassist",
        "DTSTAMP:" + stamp,
        "DTSTART;TZID=" + CAL.tz + ":" + calStamp(f, g.ent),
        "DTEND;TZID=" + CAL.tz + ":" + calStamp(finDia, fin % 1440),
        "SUMMARY:" + calEsc(nombre),
        "DESCRIPTION:" + calEsc(horario + (it.origen === "agregada" ? " Guardia que cubres (cambio)." : "") + " Rol de TyO Assist."),
        "TRANSP:OPAQUE",
        ...calAlarmas(r, g, nombre),
        "END:VEVENT"
      );
      eventos++;
    }
  }
  for (const v of r.vac) {
    if (v.hasta < desde || v.desde > hasta) continue;
    L.push(
      "BEGIN:VEVENT",
      "UID:tyo-vac-" + v.desde.replace(/-/g, "") + "-" + v.hasta.replace(/-/g, "") + "@tyoassist",
      "DTSTAMP:" + stamp,
      "DTSTART;VALUE=DATE:" + v.desde.replace(/-/g, ""),
      "DTEND;VALUE=DATE:" + calAddDays(v.hasta, 1).replace(/-/g, ""),
      "SUMMARY:Vacaciones",
      "TRANSP:TRANSPARENT",
      "END:VEVENT"
    );
  }
  L.push("END:VCALENDAR");
  return { text: L.map(calFold).join("\r\n") + "\r\n", eventos };
}

function calendarResponse(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") return calFail(405, "Método no permitido.");
  const url = new URL(request.url);
  const r = calParse(url.searchParams.get("d") || "");
  if (!r) return calFail(400);
  const { text, eventos } = calIcs(r, calHoy(env));
  const headers = calHeaders({ "X-TyO-Eventos": String(eventos) });
  return new Response(request.method === "HEAD" ? null : text, { status: 200, headers });
}

// ---------------------------------------------------------------------------
// Estado (botón «Probar conexión»)
// ---------------------------------------------------------------------------

// La app muestra «provider» y los modelos en una línea debajo de «Puente Backend listo».
async function health(env) {
  const cfg = config(env);
  const gem = geminiConfig(env);
  const ai = hasAI(env);
  const gemini = { activo: gem.activo, clave: gem.clave, modelo: gem.modelo };
  let provider = "Cloudflare Workers AI (plan gratuito; Gemini apagado)";
  let gemOk = false;
  if (gem.activo && !gem.clave) {
    provider = "Cloudflare Workers AI (plan gratuito; Gemini activado pero falta el secreto GEMINI_API_KEY)";
  } else if (gem.usable) {
    const r = await geminiPing(env, gem);
    gemini.responde = r.ok;
    if (r.ok) {
      gemOk = true;
      gemini.ms = r.ms;
      provider = geminiName(gem.modelo) + " ✓ con respaldo Cloudflare Workers AI";
      if (!ai) provider = geminiName(gem.modelo) + " ✓ (sin respaldo: falta el enlace AI)";
    } else {
      gemini.motivo = r.motivo;
      provider = "Cloudflare Workers AI (plan gratuito; " + geminiName(gem.modelo) + " no responde: " + r.motivo + ")";
    }
  }
  const pre = (list) => (gem.usable ? unique([gem.modelo, ...list]) : list);
  return {
    ok: true,
    service: SERVICE,
    version: VERSION,
    provider,
    keyConfigured: ai || gemOk,
    tokenProtected: true,
    originsRestricted: configuredOrigins(env).length > 0,
    calendario: true,
    transcribirWhisper: true,
    specialties: Object.keys(SPECIALTY_PROMPTS),
    supportedSpecialties: Object.keys(SPECIALTY_PROMPTS),
    gemini,
    models: { texto: pre(cfg.textModels), imagen: pre(cfg.visionModels), radiografia: pre(cfg.rxModels), audio: pre(cfg.audioModels) }
  };
}

// ---------------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    // Calendario del rol: público (el Calendario del iPhone no manda token) y nunca toca la IA.
    if (new URL(request.url).pathname === CAL.path) return calendarResponse(request, env);

    const { origin, allowed } = originCheck(request, env);
    const cors = corsHeaders(allowed ? origin : null);
    if (!allowed) return json({ error: "Origen no autorizado. Agrega la dirección de tu app en ALLOWED_ORIGINS." }, 403, cors);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const start = Date.now();
    try {
      // Se ignoran espacios y saltos de línea invisibles al inicio o al final (la app también los quita).
      const expected = String((env && env.APP_ACCESS_TOKEN) || "").trim();
      if (expected.length < MIN_TOKEN_LENGTH) {
        throw new PuenteError(503, "Falta configurar el secreto APP_ACCESS_TOKEN en el Worker (mínimo 16 caracteres).");
      }
      if (!safeEqual(extractRequestToken(request), expected)) {
        throw new PuenteError(401, "Token incorrecto o faltante. Debe ser idéntico en ⚙️ Ajustes de la app y en el secreto APP_ACCESS_TOKEN de Cloudflare.");
      }
      if (request.method === "GET") return json(await health(env), 200, cors);
      if (request.method !== "POST") throw new PuenteError(405, "Método no permitido.");
      const rawBody = await readJsonBody(request);
      if (String((rawBody && rawBody.task) || "").trim().toLowerCase() === "transcribir") {
        return json(await handleTranscribe(rawBody, request, env, start), 200, cors);
      }
      if (!hasAI(env) && !geminiConfig(env).usable) {
        throw new PuenteError(503, "Falta el enlace de Workers AI llamado AI en el Worker (Settings → Bindings).");
      }
      const { body, spec } = normalizeMultipackBody(rawBody, request);
      return json(multipackEnvelope(await generate(body, env, start), spec), 200, cors);
    } catch (err) {
      const e = err instanceof PuenteError ? err : new PuenteError(500, "Error interno del puente.");
      if (!(err instanceof PuenteError)) console.log("puente: error interno: " + errorText(err).slice(0, 120));
      const out = { error: e.message };
      if (e.gemini) out.gemini = e.gemini; // por qué no respondió Gemini antes del respaldo
      return json(out, e.status, cors);
    }
  }
};
