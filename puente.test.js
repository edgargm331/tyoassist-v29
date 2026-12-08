import test from "node:test";
import assert from "node:assert/strict";
import worker from "./index.js";

const TOKEN = "token-de-prueba-0123456789";
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const APP = "https://tyoassistx.edgargm331.workers.dev";
const URL_PUENTE = "https://puente.test/";

// IA simulada: cada prueba define qué responde cada modelo.
function fakeAI(handler) {
  const calls = [];
  return {
    calls,
    async run(model, input) {
      calls.push({ model, input });
      return handler(model, input, calls.length);
    }
  };
}

function env(ai, extra = {}) {
  return { APP_ACCESS_TOKEN: TOKEN, ALLOWED_ORIGINS: APP, AI: ai, ...extra };
}

function post(body, headers = {}) {
  return new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: APP, "Content-Type": "application/json", "X-TyO-Token": TOKEN, ...headers },
    body: JSON.stringify(body)
  });
}

// Lo mismo que hace la app en callGemini() + lectura de candidates[0].content.parts[0].text
async function comoLaApp(res) {
  assert.equal(res.status, 200, await res.clone().text());
  const data = await res.json();
  const text = data.candidates[0].content.parts[0].text;
  assert.equal(typeof text, "string");
  return text;
}

// Esquema NOM-004 como lo construye buildNom004ResponseSchema() en la app (estilo Gemini)
const ESQUEMA_NOTA = {
  type: "OBJECT",
  properties: {
    secciones: {
      type: "OBJECT",
      properties: {
        s_8_1_1: { type: "STRING", description: "Motivo. Si no existe dato escribir [NO REFERIDO]." },
        s_8_1_2: { type: "STRING", description: "Exploración. Si no existe dato escribir [NO REFERIDO]." }
      },
      required: ["s_8_1_1", "s_8_1_2"]
    },
    abreviaturas_expandidas: { type: "ARRAY", items: { type: "STRING" } }
  },
  required: ["secciones"]
};

function solicitudNota(extra = {}) {
  return {
    model: "gemini-2.5-flash", // la app lo manda; el puente lo ignora
    contents: [{ parts: [{ text: "Estructura: masculino 45 años, dolor en tobillo derecho." }] }],
    generationConfig: { temperature: 0.05, responseMimeType: "application/json", responseSchema: ESQUEMA_NOTA },
    systemInstruction: { parts: [{ text: "Eres auditor NOM-004." }] },
    ...extra
  };
}

// ---------------------------------------------------------------------------
// Conexión, token y orígenes
// ---------------------------------------------------------------------------

test("«Probar conexión»: GET con token responde lo que espera la app", async () => {
  const res = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP, "X-TyO-Token": TOKEN } }), env(fakeAI(() => ({}))));
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.ok, true);
  assert.equal(d.service, "tyo-assist-proxy");
  assert.equal(d.keyConfigured, true);
  assert.equal(d.tokenProtected, true);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), APP);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("sin token o con token incorrecto → 401 con mensaje en español", async () => {
  for (const headers of [{ Origin: APP }, { Origin: APP, "X-TyO-Token": "otro-token-cualquiera-123" }]) {
    const res = await worker.fetch(new Request(URL_PUENTE, { headers }), env(fakeAI(() => ({}))));
    assert.equal(res.status, 401);
    assert.match((await res.json()).error, /Token/);
  }
});

test("espacios o saltos de línea invisibles en el secreto o en la app no rompen el token", async () => {
  for (const secreto of [TOKEN + " ", TOKEN + "\n", "  " + TOKEN]) {
    const res = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP, "X-TyO-Token": TOKEN } }), env(fakeAI(() => ({})), { APP_ACCESS_TOKEN: secreto }));
    assert.equal(res.status, 200, JSON.stringify(secreto));
  }
  const res2 = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP, "X-TyO-Token": " " + TOKEN + " " } }), env(fakeAI(() => ({}))));
  assert.equal(res2.status, 200);
  const res3 = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP, "X-TyO-Token": TOKEN.slice(0, -1) } }), env(fakeAI(() => ({}))));
  assert.equal(res3.status, 401, "un token distinto sigue rechazado");
  assert.match((await res3.json()).error, /idéntico/);
});

test("llamada directa sin Origin (curl) y sin token no llega a la IA", async () => {
  const ai = fakeAI(() => ({ response: "{}" }));
  const req = new Request(URL_PUENTE, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(solicitudNota()) });
  const res = await worker.fetch(req, env(ai));
  assert.equal(res.status, 401);
  assert.equal(ai.calls.length, 0);
});

test("si falta configurar APP_ACCESS_TOKEN, el puente se niega (falla cerrado)", async () => {
  const ai = fakeAI(() => ({ response: "{}" }));
  const res = await worker.fetch(post(solicitudNota()), env(ai, { APP_ACCESS_TOKEN: "" }));
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /APP_ACCESS_TOKEN/);
  assert.equal(ai.calls.length, 0);
});

test("preflight del navegador acepta la cabecera X-TyO-Token", async () => {
  const req = new Request(URL_PUENTE, {
    method: "OPTIONS",
    headers: { Origin: APP, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,x-tyo-token" }
  });
  const res = await worker.fetch(req, env(fakeAI(() => ({}))));
  assert.equal(res.status, 204);
  assert.match(res.headers.get("Access-Control-Allow-Headers"), /X-TyO-Token/);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), APP);
});

test("origen ajeno → 403; sin ALLOWED_ORIGINS se acepta cualquier origen con token", async () => {
  const ajeno = new Request(URL_PUENTE, { headers: { Origin: "https://sitio-ajeno.example", "X-TyO-Token": TOKEN } });
  assert.equal((await worker.fetch(ajeno, env(fakeAI(() => ({}))))).status, 403);
  const ajeno2 = new Request(URL_PUENTE, { headers: { Origin: "https://usuario.github.io", "X-TyO-Token": TOKEN } });
  const res = await worker.fetch(ajeno2, env(fakeAI(() => ({})), { ALLOWED_ORIGINS: "" }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).originsRestricted, false);
});

test("sin el enlace de Workers AI → 503 explicativo", async () => {
  const res = await worker.fetch(post(solicitudNota()), env(undefined));
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /Workers AI/);
});

// ---------------------------------------------------------------------------
// Notas (JSON con esquema)
// ---------------------------------------------------------------------------

test("nota NOM-004: convierte el esquema, usa el modelo del puente y responde como Gemini", async () => {
  const ai = fakeAI(() => ({ response: JSON.stringify({ secciones: { s_8_1_1: "Dolor en tobillo derecho", s_8_1_2: "[NO REFERIDO]" }, abreviaturas_expandidas: [] }) }));
  const text = await comoLaApp(await worker.fetch(post(solicitudNota()), env(ai)));
  const obj = JSON.parse(text);
  assert.equal(obj.secciones.s_8_1_1, "Dolor en tobillo derecho");
  assert.equal(ai.calls.length, 1);
  const { model, input } = ai.calls[0];
  assert.equal(model, "@cf/google/gemma-4-26b-a4b-it", "ignora el modelo que manda la app");
  assert.equal(input.response_format.type, "json_schema");
  assert.equal(input.response_format.json_schema.type, "object");
  assert.equal(input.response_format.json_schema.properties.secciones.properties.s_8_1_1.type, "string");
  assert.equal(input.temperature, 0.05);
  assert.equal(input.max_completion_tokens, 4096);
  assert.match(input.messages[0].content, /auditor NOM-004/);
  assert.match(input.messages[0].content, /No inventes/);
});

test("respuesta con bloque ```json y claves faltantes → se repara sin inventar datos", async () => {
  const ai = fakeAI(() => ({ response: "Aquí está:\n```json\n{\"secciones\":{\"s_8_1_1\":\"Caída\"}}\n```" }));
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudNota()), env(ai))));
  assert.equal(obj.secciones.s_8_1_1, "Caída");
  assert.equal(obj.secciones.s_8_1_2, "", "la clave faltante queda vacía; la app la muestra como [NO REFERIDO]");
});

test("si el modelo omite la envoltura «secciones», se vuelve a envolver", async () => {
  const ai = fakeAI(() => ({ response: JSON.stringify({ s_8_1_1: "Caída", s_8_1_2: "Edema" }) }));
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudNota()), env(ai))));
  assert.deepEqual(obj.secciones, { s_8_1_1: "Caída", s_8_1_2: "Edema" });
});

test("formato OpenAI (choices) y texto de razonamiento <think> también se leen", async () => {
  const ai = fakeAI(() => ({ choices: [{ message: { content: "<think>pensando…</think>{\"secciones\":{\"s_8_1_1\":\"A\",\"s_8_1_2\":\"B\"}}" }, finish_reason: "stop" }] }));
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudNota()), env(ai))));
  assert.equal(obj.secciones.s_8_1_2, "B");
});

test("si el modo JSON no se puede cumplir, reintenta el mismo modelo sin modo JSON", async () => {
  const ai = fakeAI((model, input) => {
    if (input.response_format) throw new Error("JSON Mode couldn't be met");
    return { response: "{\"secciones\":{\"s_8_1_1\":\"X\",\"s_8_1_2\":\"Y\"}}" };
  });
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudNota()), env(ai))));
  assert.equal(obj.secciones.s_8_1_1, "X");
  assert.equal(ai.calls.length, 2);
  assert.equal(ai.calls[1].model, ai.calls[0].model);
  assert.equal(ai.calls[1].input.response_format, undefined);
  assert.match(ai.calls[1].input.messages[0].content, /"s_8_1_1"/, "el esquema va en las instrucciones");
});

test("modelo principal saturado → espera, reintenta y luego usa el de respaldo", async () => {
  const ai = fakeAI((model) => {
    if (model.includes("gemma")) throw new Error("3040: Capacity temporarily exceeded, please try again");
    return { response: "{\"secciones\":{\"s_8_1_1\":\"R\",\"s_8_1_2\":\"S\"}}" };
  });
  const res = await worker.fetch(post(solicitudNota()), env(ai));
  const obj = JSON.parse(await comoLaApp(res));
  assert.equal(obj.secciones.s_8_1_1, "R");
  assert.deepEqual(ai.calls.map((c) => c.model.split("/").pop()), ["gemma-4-26b-a4b-it", "gemma-4-26b-a4b-it", "llama-4-scout-17b-16e-instruct"]);
  assert.equal(ai.calls[2].input.max_tokens, 4096, "Llama usa max_tokens");
});

test("respuesta cortada (límite de tokens) no se entrega como completa: pasa al respaldo", async () => {
  const ai = fakeAI((model) => model.includes("gemma")
    ? { choices: [{ message: { content: "{\"secciones\":{\"s_8_1_1\":\"Paciente de 45 a" }, finish_reason: "length" }] }
    : { response: "{\"secciones\":{\"s_8_1_1\":\"Completa\",\"s_8_1_2\":\"Sí\"}}" });
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudNota()), env(ai))));
  assert.equal(obj.secciones.s_8_1_1, "Completa");
});

test("si ambos modelos fallan → 502 con mensaje claro (nunca texto a medias)", async () => {
  const ai = fakeAI(() => ({ response: "esto no es JSON" }));
  const res = await worker.fetch(post(solicitudNota()), env(ai));
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /IA gratuita no pudo completar/);
});

test("cuota diaria agotada → 429 con hora de renovación y sin probar el respaldo", async () => {
  const ai = fakeAI(() => { throw new Error("4006: you have used up your daily free allocation of 10,000 neurons"); });
  const res = await worker.fetch(post(solicitudNota()), env(ai));
  assert.equal(res.status, 429);
  assert.match((await res.json()).error, /18:00/);
  assert.equal(ai.calls.length, 1);
});

test("los modelos se cambian con variables, sin tocar el código", async () => {
  const ai = fakeAI(() => ({ response: "{\"secciones\":{}}" }));
  await worker.fetch(post(solicitudNota()), env(ai, { MODEL_TEXT: "@cf/openai/gpt-oss-120b" }));
  assert.equal(ai.calls[0].model, "@cf/openai/gpt-oss-120b");
});

// ---------------------------------------------------------------------------
// Fotos
// ---------------------------------------------------------------------------

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("foto de laboratorio: se envía como image_url con data URI junto con el texto", async () => {
  const ai = fakeAI(() => ({ response: "{\"estudios\":[]}" }));
  const body = {
    contents: [{ parts: [{ text: "Extrae los valores." }, { inline_data: { mime_type: "image/png", data: PNG_1PX } }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: { type: "OBJECT", properties: { estudios: { type: "ARRAY", items: { type: "STRING" } } }, required: ["estudios"] } },
    systemInstruction: { parts: [{ text: "Extractor de laboratorio." }] }
  };
  await comoLaApp(await worker.fetch(post(body), env(ai)));
  const content = ai.calls[0].input.messages[1].content;
  assert.equal(content[0].type, "text");
  assert.equal(content[1].type, "image_url");
  assert.equal(content[1].image_url.url, "data:image/png;base64," + PNG_1PX);
});

test("foto HEIC o archivo raro → 415 con mensaje útil, sin gastar cuota", async () => {
  const ai = fakeAI(() => ({ response: "{}" }));
  const body = { contents: [{ parts: [{ text: "x" }, { inline_data: { mime_type: "image/heic", data: PNG_1PX } }] }] };
  const res = await worker.fetch(post(body), env(ai));
  assert.equal(res.status, 415);
  assert.match((await res.json()).error, /JPG, PNG o WebP/);
  assert.equal(ai.calls.length, 0);
});

test("archivo de más de 8 MB → 413", async () => {
  const big = "A".repeat(8 * 1024 * 1024 + 10);
  const body = { contents: [{ parts: [{ inline_data: { mime_type: "image/jpeg", data: big } }] }] };
  const res = await worker.fetch(post(body), env(fakeAI(() => ({}))));
  assert.equal(res.status, 413);
});

test("fotos: primero Llama 4 Scout con límite de 2048 tokens; Gemma va sin razonamiento extra", async () => {
  const ai = fakeAI((model) => {
    if (model.includes("llama")) throw new Error("5007: model error");
    return { response: "{\"estudios\":[]}" };
  });
  const body = {
    contents: [{ parts: [{ text: "Describe la Rx." }, { inline_data: { mime_type: "image/jpeg", data: PNG_1PX } }] }],
    generationConfig: { responseMimeType: "application/json", responseSchema: { type: "OBJECT", properties: { estudios: { type: "ARRAY", items: { type: "STRING" } } } } }
  };
  await comoLaApp(await worker.fetch(post(body), env(ai)));
  assert.equal(ai.calls[0].model, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assert.equal(ai.calls[0].input.max_tokens, 2048);
  const gemma = ai.calls.find((c) => c.model.includes("gemma"));
  assert.ok(gemma, "el respaldo de fotos es Gemma 4");
  assert.deepEqual(gemma.input.chat_template_kwargs, { enable_thinking: false });
  assert.equal(gemma.input.max_completion_tokens, 2048);
});

test("si el primer modelo se queda colgado, el de respaldo SIEMPRE alcanza a responder a tiempo", async () => {
  const ai = fakeAI((model) => model.includes("llama")
    ? new Promise(() => {}) // nunca responde (como la foto que agotó el tiempo)
    : { response: "{\"estudios\":[\"ok\"]}" });
  const body = {
    contents: [{ parts: [{ text: "Rx" }, { inline_data: { mime_type: "image/jpeg", data: PNG_1PX } }] }],
    generationConfig: { responseMimeType: "application/json", responseSchema: { type: "OBJECT", properties: { estudios: { type: "ARRAY", items: { type: "STRING" } } } } }
  };
  const t0 = Date.now();
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(body), env(ai, { TIME_BUDGET_MS: "3000" }))));
  const ms = Date.now() - t0;
  assert.deepEqual(obj.estudios, ["ok"]);
  assert.ok(ms < 3000, "terminó dentro del presupuesto (" + ms + " ms)");
  assert.ok(ms >= 1500, "el primer modelo tuvo su turno antes de pasar al respaldo (" + ms + " ms)");
});

test("si ambos modelos se cuelgan → 502 antes de que la app corte, nombrando qué falló", async () => {
  const ai = fakeAI(() => new Promise(() => {}));
  const t0 = Date.now();
  const res = await worker.fetch(post(solicitudNota()), env(ai, { TIME_BUDGET_MS: "2000" }));
  assert.equal(res.status, 502);
  assert.ok(Date.now() - t0 < 2400);
  const msg = (await res.json()).error;
  assert.match(msg, /gemma-4: tiempo agotado/);
  assert.match(msg, /llama-4: tiempo agotado/);
});

test("«Probar conexión» informa también los modelos de fotos", async () => {
  const res = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP, "X-TyO-Token": TOKEN } }), env(fakeAI(() => ({}))));
  const d = await res.json();
  assert.equal(d.version, "36");
  assert.deepEqual(d.models.radiografia, ["@cf/meta/llama-4-scout-17b-16e-instruct", "@cf/moonshotai/kimi-k2.5"]);
  assert.deepEqual(d.models.imagen, ["@cf/meta/llama-4-scout-17b-16e-instruct", "@cf/google/gemma-4-26b-a4b-it"]);
});

// ---------------------------------------------------------------------------
// Radiografías: doble lectura y candado contra falsos negativos
// ---------------------------------------------------------------------------

// Esquema real de la app v27 (buildRxVisionResponseSchema)
const ESQUEMA_RX = {
  type: "OBJECT",
  properties: {
    proyeccion: { type: "STRING" }, calidad_tecnica: { type: "STRING" }, calidad_inadecuada: { type: "BOOLEAN" },
    hueso_y_segmento: { type: "STRING" }, patron_y_trazo: { type: "STRING" }, desplazamiento_y_angulacion: { type: "STRING" },
    compromiso_articular: { type: "STRING" }, tejidos_blandos_y_material: { type: "STRING" }, clasificacion_orientativa: { type: "STRING" },
    banderas_rojas_rx: { type: "ARRAY", items: { type: "STRING" } }, proyecciones_o_estudios_sugeridos: { type: "ARRAY", items: { type: "STRING" } },
    limitaciones_o_no_valorable: { type: "ARRAY", items: { type: "STRING" } }
  },
  required: ["proyeccion", "calidad_tecnica", "calidad_inadecuada", "hueso_y_segmento", "patron_y_trazo", "desplazamiento_y_angulacion", "compromiso_articular", "tejidos_blandos_y_material", "clasificacion_orientativa", "banderas_rojas_rx", "proyecciones_o_estudios_sugeridos", "limitaciones_o_no_valorable"]
};

function solicitudRx() {
  return {
    contents: [{ parts: [{ text: "Analiza esta radiografía ortopédica." }, { inline_data: { mime_type: "image/jpeg", data: PNG_1PX } }] }],
    generationConfig: { temperature: 0.05, responseMimeType: "application/json", responseSchema: ESQUEMA_RX },
    systemInstruction: { parts: [{ text: "Eres un asistente de descripción radiográfica sistemática." }] }
  };
}

function lecturaRx(patron, extra = {}) {
  return { response: JSON.stringify({ proyeccion: "Lateral de rodilla", calidad_tecnica: "Adecuada", calidad_inadecuada: false, hueso_y_segmento: "Rodilla", patron_y_trazo: patron, desplazamiento_y_angulacion: "No se observa desplazamiento.", compromiso_articular: "Sin compromiso articular.", tejidos_blandos_y_material: "Sin alteraciones.", clasificacion_orientativa: "[NO APLICA]", banderas_rojas_rx: [], proyecciones_o_estudios_sugeridos: [], limitaciones_o_no_valorable: ["Sin marcador de lateralidad."], ...extra }) };
}

const NEG = "No se observa trazo de fractura evidente.";
const POS = "Fractura transversa de rótula con separación de fragmentos.";
const LOCK = /NO IDENTIFICADA POR LA IA — ESTO NO DESCARTA FRACTURA/;

test("Rx: si ningún modelo ve fractura, la app NUNCA recibe «no se observa fractura» (candado)", async () => {
  const ai = fakeAI(() => lecturaRx(NEG));
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudRx()), env(ai))));
  assert.match(obj.patron_y_trazo, LOCK);
  assert.match(obj.desplazamiento_y_angulacion, /NO VALORABLE POR LA IA/);
  assert.match(obj.compromiso_articular, /NO VALORABLE POR LA IA/);
  assert.ok(obj.limitaciones_o_no_valorable.some((x) => /un resultado negativo nunca descarta/.test(x)));
  assert.ok(obj.limitaciones_o_no_valorable.some((x) => /proyección indicada por la IA puede ser incorrecta/.test(x)));
  assert.ok(obj.limitaciones_o_no_valorable.includes("Sin marcador de lateralidad."), "conserva las limitaciones del modelo");
  assert.equal(new Set(ai.calls.map((c) => c.model)).size, 2, "se hicieron dos lecturas con modelos distintos");
});

test("Rx: doble lectura — si el segundo modelo ve la fractura, se reporta y se avisa la discordancia", async () => {
  const ai = fakeAI((model) => model.includes("kimi") ? lecturaRx(POS) : lecturaRx(NEG));
  const res = await worker.fetch(post(solicitudRx()), env(ai));
  const data = await res.clone().json();
  const obj = JSON.parse(await comoLaApp(res));
  assert.equal(obj.patron_y_trazo, POS);
  assert.equal(data.modelVersion, "@cf/moonshotai/kimi-k2.5");
  assert.ok(obj.limitaciones_o_no_valorable.some((x) => /discordantes/.test(x)));
});

test("Rx: si una lectura ve fractura pronto, no espera a la otra (que se quedó colgada)", async () => {
  const ai = fakeAI((model) => model.includes("kimi") ? new Promise(() => {}) : lecturaRx(POS));
  const t0 = Date.now();
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudRx()), env(ai))));
  assert.equal(obj.patron_y_trazo, POS);
  assert.ok(Date.now() - t0 < 1000, "respondió de inmediato");
});

test("Rx: si una lectura es negativa, sí espera la segunda opinión antes de responder", async () => {
  const ai = fakeAI(async (model) => {
    if (model.includes("kimi")) { await sleepMs(300); return lecturaRx(POS); }
    return lecturaRx(NEG);
  });
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudRx()), env(ai))));
  assert.equal(obj.patron_y_trazo, POS);
});

test("Rx: frases mixtas — se detecta la fractura aunque el texto diga «íntegra» o niegue otra cosa", async () => {
  const casos = [
    ["Fractura transversa de rótula; tibia íntegra y peroné sin alteraciones.", true],
    ["Sin trazo de fractura en tibia; fragmento óseo desplazado en polo inferior de rótula.", true],
    ["Trazo de fractura no evidente.", false],
    ["Sin evidencia de fractura.", false],
    ["No hay fractura ni luxación.", false],
    ["Discontinuidad cortical en polo superior de rótula.", true]
  ];
  for (const [patron, positivo] of casos) {
    const ai = fakeAI(() => lecturaRx(patron));
    const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudRx()), env(ai))));
    if (positivo) assert.equal(obj.patron_y_trazo, patron, "debió conservarse: " + patron);
    else assert.match(obj.patron_y_trazo, LOCK, "debió bloquearse: " + patron);
  }
});

test("Rx: una luxación descrita se conserva aunque no se identifique fractura", async () => {
  const ai = fakeAI(() => lecturaRx(NEG, { compromiso_articular: "Luxación lateral de rótula." }));
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudRx()), env(ai))));
  assert.equal(obj.compromiso_articular, "Luxación lateral de rótula.");
  assert.match(obj.patron_y_trazo, LOCK);
});

test("Rx: instrucciones de lectura sistemática, Kimi con razonamiento bajo y 2048 tokens", async () => {
  const ai = fakeAI(() => lecturaRx(NEG));
  await worker.fetch(post(solicitudRx()), env(ai));
  const kimi = ai.calls.find((c) => c.model.includes("kimi"));
  assert.ok(kimi);
  assert.equal(kimi.input.reasoning_effort, "low");
  assert.equal(kimi.input.max_completion_tokens, 2048);
  assert.match(kimi.input.messages[0].content, /LECTURA SISTEMÁTICA OBLIGATORIA/);
  assert.match(kimi.input.messages[0].content, /rótula/);
  assert.equal(kimi.input.messages[1].content[1].type, "image_url");
});

test("Rx: si las dos lecturas fallan, intenta Gemma y aplica el mismo candado", async () => {
  const ai = fakeAI((model) => model.includes("gemma") ? lecturaRx(NEG) : Promise.reject(new Error("5007: model error")));
  const res = await worker.fetch(post(solicitudRx()), env(ai));
  const obj = JSON.parse(await comoLaApp(res));
  assert.match(obj.patron_y_trazo, LOCK);
  assert.ok(ai.calls.some((c) => c.model.includes("gemma")));
});

test("Rx: cuota agotada en las dos lecturas → 429 con hora de renovación", async () => {
  const ai = fakeAI(() => Promise.reject(new Error("4006: you have used up your daily free allocation of 10,000 neurons")));
  const res = await worker.fetch(post(solicitudRx()), env(ai));
  assert.equal(res.status, 429);
  assert.match((await res.json()).error, /18:00/);
});

test("Laboratorio (no es Rx): sin doble lectura ni candado", async () => {
  const ai = fakeAI(() => ({ response: "{\"estudios\":[\"Hb 12\"]}" }));
  const body = {
    contents: [{ parts: [{ text: "Extrae." }, { inline_data: { mime_type: "image/png", data: PNG_1PX } }] }],
    generationConfig: { responseMimeType: "application/json", responseSchema: { type: "OBJECT", properties: { estudios: { type: "ARRAY", items: { type: "STRING" } } } } }
  };
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(body), env(ai))));
  assert.deepEqual(obj, { estudios: ["Hb 12"] });
  assert.equal(ai.calls.length, 1);
  assert.doesNotMatch(ai.calls[0].input.messages[0].content, /LECTURA SISTEMÁTICA/);
});

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

const ESQUEMA_AUDIO = {
  type: "OBJECT",
  properties: {
    transcripcion: { type: "STRING" },
    segmentos_inaudibles: { type: "ARRAY", items: { type: "STRING" } },
    alerta_pii_en_audio: { type: "BOOLEAN" }
  },
  required: ["transcripcion", "segmentos_inaudibles", "alerta_pii_en_audio"]
};

function solicitudAudio() {
  return {
    contents: [{ parts: [{ text: "Transcribe fielmente este dictado." }, { inline_data: { mime_type: "audio/mp4", data: "AAAAGGZ0eXBtcDQy" } }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: ESQUEMA_AUDIO },
    systemInstruction: { parts: [{ text: "REGLAS ESTRICTAS: Reconoce terminología: RAFI, RCFI, LCP, PFNA, DHS, NVD, SCA. Privacidad LFPDPPP: CURP." }] }
  };
}

test("dictado: Whisper en español con las abreviaturas de la app; devuelve la transcripción literal", async () => {
  const ai = fakeAI((model) => {
    if (model.includes("whisper")) return { text: " Masculino de 45 años, fractura Weber B, plan RAFI. " };
    throw new Error("no debería llamar a un modelo de texto");
  });
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudAudio()), env(ai))));
  assert.deepEqual(obj, { transcripcion: "Masculino de 45 años, fractura Weber B, plan RAFI.", segmentos_inaudibles: [], alerta_pii_en_audio: false });
  assert.equal(ai.calls.length, 1);
  const { model, input } = ai.calls[0];
  assert.equal(model, "@cf/openai/whisper-large-v3-turbo");
  assert.equal(input.language, "es");
  assert.equal(input.audio, "AAAAGGZ0eXBtcDQy", "se pasa el base64 sin decodificar");
  assert.match(input.initial_prompt, /RAFI/);
  assert.doesNotMatch(input.initial_prompt, /REGLAS|LFPDPPP|CURP/);
});

test("audio sin voz → transcripción vacía (la app muestra «No se detectó voz legible»)", async () => {
  const ai = fakeAI(() => ({ text: "" }));
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudAudio()), env(ai))));
  assert.equal(obj.transcripcion, "");
});

test("si Whisper turbo falla, usa Whisper de respaldo con bytes", async () => {
  const ai = fakeAI((model) => {
    if (model.includes("turbo")) throw new Error("5006: invalid audio");
    return { text: "Texto del respaldo" };
  });
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudAudio()), env(ai))));
  assert.equal(obj.transcripcion, "Texto del respaldo");
  assert.equal(ai.calls[1].model, "@cf/openai/whisper");
  assert.ok(Array.isArray(ai.calls[1].input.audio));
});

test("audio: si Whisper turbo se cuelga, el respaldo alcanza a transcribir a tiempo", async () => {
  const ai = fakeAI((model) => model.includes("turbo") ? new Promise(() => {}) : { text: "Respaldo a tiempo" });
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudAudio()), env(ai, { TIME_BUDGET_MS: "3000" }))));
  assert.equal(obj.transcripcion, "Respaldo a tiempo");
});

test("si ningún modelo de audio funciona → 502 sugiriendo el dictado del teléfono", async () => {
  const ai = fakeAI(() => { throw new Error("5006: invalid audio"); });
  const res = await worker.fetch(post(solicitudAudio()), env(ai));
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /dictado del teléfono/);
});

// ---------------------------------------------------------------------------
// Piezas internas
// ---------------------------------------------------------------------------

test("el esquema convertido conserva descripciones y requeridos (son las instrucciones de la app)", async () => {
  const ai = fakeAI(() => ({ response: "{\"secciones\":{}}" }));
  await worker.fetch(post(solicitudNota()), env(ai));
  const s = ai.calls[0].input.response_format.json_schema;
  assert.equal(s.properties.secciones.required.length, 2);
  assert.match(s.properties.secciones.properties.s_8_1_1.description, /NO REFERIDO/);
  assert.equal(s.properties.abreviaturas_expandidas.items.type, "string");
});

test("booleanos solo son true si el modelo lo dijo explícitamente", async () => {
  const esquema = { type: "OBJECT", properties: { alerta: { type: "BOOLEAN" }, otra: { type: "BOOLEAN" } }, required: ["alerta", "otra"] };
  const ai = fakeAI(() => ({ response: "{\"alerta\":\"quizá\",\"otra\":\"true\"}" }));
  const body = { contents: [{ parts: [{ text: "x" }] }], generationConfig: { responseMimeType: "application/json", responseSchema: esquema } };
  const obj = JSON.parse(await comoLaApp(await worker.fetch(post(body), env(ai))));
  assert.deepEqual(obj, { alerta: false, otra: true });
});

test("el puente no modifica nada si la app pide texto libre (sin JSON)", async () => {
  const ai = fakeAI(() => ({ response: "  Texto pulido.  " }));
  const body = { contents: [{ parts: [{ text: "pulir esto" }] }], generationConfig: { temperature: 0.2 } };
  assert.equal(await comoLaApp(await worker.fetch(post(body), env(ai))), "Texto pulido.");
  assert.equal(ai.calls[0].input.response_format, undefined);
});

// ---------------------------------------------------------------------------
// v30: Gemini primero (si está activado) y respaldo de Cloudflare
// ---------------------------------------------------------------------------

const GKEY = "clave-de-prueba-gemini-123";
const GURL = "https://generativelanguage.googleapis.com/v1beta/models/";

// Gemini simulado: reemplaza fetch global durante la prueba. handler(model, payload, n, req) → { status, body } | "colgar"
async function conGemini(handler, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    assert.ok(u.startsWith(GURL), "el puente solo debe llamar a Gemini: " + u);
    const model = decodeURIComponent(u.slice(GURL.length).split(":")[0]);
    const payload = JSON.parse(init.body);
    calls.push({ url: u, model, payload, headers: init.headers });
    const r = await handler(model, payload, calls.length, init);
    if (r === "colgar") {
      return new Promise((_, reject) => {
        const s = init.signal;
        if (s) s.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
      });
    }
    if (r === "red") throw new TypeError("fetch failed");
    const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(body, { status: r.status || 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

function gOk(text, extra = {}) {
  return { status: 200, body: { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }], modelVersion: "gemini-4-hydrogen", usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40, totalTokenCount: 160 }, ...extra } };
}
function gErr(status, message, st) {
  return { status, body: { error: { code: status, message, status: st || "" } } };
}
function envG(ai, extra = {}) {
  return env(ai, { GEMINI_ACTIVO: "si", GEMINI_API_KEY: GKEY, ...extra });
}
const NOTA_OK = JSON.stringify({ secciones: { s_8_1_1: "Dolor en tobillo derecho.", s_8_1_2: "[NO REFERIDO]" }, abreviaturas_expandidas: [] });
const cfNota = () => fakeAI(() => ({ response: JSON.stringify({ secciones: { s_8_1_1: "Respaldo CF.", s_8_1_2: "[NO REFERIDO]" } }) }));

test("v30: con GEMINI_ACTIVO = \"no\" (o sin la variable) nunca llama a Google aunque exista la clave", async () => {
  await conGemini(() => { throw new Error("no debería llamar a Gemini"); }, async (calls) => {
    for (const extra of [{ GEMINI_API_KEY: GKEY }, { GEMINI_API_KEY: GKEY, GEMINI_ACTIVO: "no" }]) {
      const ai = cfNota();
      const res = await worker.fetch(post(solicitudNota()), env(ai, extra));
      const data = await res.clone().json();
      assert.equal(JSON.parse(await comoLaApp(res)).secciones.s_8_1_1, "Respaldo CF.");
      assert.equal(data.puente.proveedor, "cloudflare-workers-ai");
      assert.equal(data.puente.respaldo, false);
      assert.equal(ai.calls.length, 1);
    }
    assert.equal(calls.length, 0);
  });
});

test("v30: nota con Gemini → Hydrogen, sin temperature, razonamiento bajo, esquema y sistema intactos; Cloudflare no se usa", async () => {
  await conGemini(() => gOk(NOTA_OK), async (calls) => {
    const ai = cfNota();
    const res = await worker.fetch(post(solicitudNota()), envG(ai));
    const data = await res.clone().json();
    const obj = JSON.parse(await comoLaApp(res));
    assert.equal(obj.secciones.s_8_1_1, "Dolor en tobillo derecho.");
    assert.equal(data.candidates[0].content.parts.length, 1, "una sola parte (la app lee parts[0])");
    assert.equal(data.puente.proveedor, "google-gemini");
    assert.equal(data.puente.respaldo, false);
    assert.equal(data.usageMetadata.totalTokenCount, 160);
    assert.equal(ai.calls.length, 0);
    assert.equal(calls.length, 1);
    const c = calls[0];
    assert.equal(c.model, "gemini-4-hydrogen");
    assert.ok(c.url.endsWith(":generateContent"));
    assert.equal(c.headers["x-goog-api-key"], GKEY);
    assert.equal(c.payload.generationConfig.temperature, undefined);
    assert.deepEqual(c.payload.generationConfig.thinkingConfig, { thinkingLevel: "low" });
    assert.equal(c.payload.generationConfig.responseMimeType, "application/json");
    assert.deepEqual(c.payload.generationConfig.responseSchema, ESQUEMA_NOTA, "esquema en el formato de Gemini, sin convertir");
    assert.equal(c.payload.systemInstruction.parts[0].text, "Eres auditor NOM-004.");
    assert.equal(c.payload.model, undefined, "el modelo que manda la app se ignora");
    assert.deepEqual(c.payload.contents, solicitudNota().contents);
    assert.doesNotMatch(JSON.stringify(data), new RegExp(GKEY), "la clave nunca vuelve a la app");
  });
});

test("v30: si Gemini omite claves o la envoltura, se repara igual que con Cloudflare", async () => {
  await conGemini(() => gOk("```json\n{\"s_8_1_1\": \"Dolor.\"}\n```"), async () => {
    const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudNota()), envG(cfNota()))));
    assert.deepEqual(obj.secciones, { s_8_1_1: "Dolor.", s_8_1_2: "" });
  });
});

test("v30: partes de «pensamiento» o divididas → la app recibe solo el texto final en una parte", async () => {
  const body = { candidates: [{ content: { parts: [{ text: "razonando…", thought: true }, { text: "Nota " }, { text: "final." }] }, finishReason: "STOP" }] };
  await conGemini(() => ({ status: 200, body }), async () => {
    const res = await worker.fetch(post({ contents: [{ parts: [{ text: "Redacta." }] }] }), envG(cfNota()));
    assert.equal(await comoLaApp(res), "Nota final.");
  });
});

test("v30: Gemini 429 → responde Cloudflare en la misma solicitud y Gemini queda en pausa 60 s", async () => {
  await conGemini(() => gErr(429, "Resource has been exhausted (e.g. check quota).", "RESOURCE_EXHAUSTED"), async (calls) => {
    const e = envG(cfNota());
    const res = await worker.fetch(post(solicitudNota()), e);
    const data = await res.clone().json();
    assert.equal(JSON.parse(await comoLaApp(res)).secciones.s_8_1_1, "Respaldo CF.");
    assert.equal(data.puente.respaldo, true);
    assert.match(data.puente.motivo, /429/);
    const res2 = await worker.fetch(post(solicitudNota()), e);
    const d2 = await res2.clone().json();
    assert.equal(res2.status, 200);
    assert.match(d2.puente.motivo, /en pausa/);
    assert.equal(calls.length, 1, "durante la pausa no se vuelve a intentar Gemini");
  });
});

test("v30: «limit: 0» o modelo solo de pago → respaldo y aviso claro de facturación", async () => {
  await conGemini(() => gErr(429, "Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: gemini-4-neon", "RESOURCE_EXHAUSTED"), async () => {
    const res = await worker.fetch(post(solicitudNota()), envG(cfNota(), { GEMINI_MODELO: "gemini-4-neon" }));
    const data = await res.clone().json();
    await comoLaApp(res);
    assert.match(data.puente.motivo, /Gemini 4 Neon requiere el plan de pago/);
  });
});

test("v30: si Gemini rechaza el ajuste de razonamiento, reintenta sin él (sin pasar al respaldo)", async () => {
  await conGemini((m, payload, n) => (n === 1 ? gErr(400, "Thinking level is not supported for this model.", "INVALID_ARGUMENT") : gOk(NOTA_OK)), async (calls) => {
    const ai = cfNota();
    const res = await worker.fetch(post(solicitudNota()), envG(ai));
    assert.equal(JSON.parse(await comoLaApp(res)).secciones.s_8_1_1, "Dolor en tobillo derecho.");
    assert.equal(calls.length, 2);
    assert.ok(calls[0].payload.generationConfig.thinkingConfig);
    assert.equal(calls[1].payload.generationConfig.thinkingConfig, undefined);
    assert.equal(ai.calls.length, 0);
  });
});

test("v30: Gemini 503 o sin red → respaldo, sin pausa (la siguiente nota vuelve a intentar Gemini)", async () => {
  let n = 0;
  await conGemini(() => (++n === 1 ? gErr(503, "The model is overloaded.", "UNAVAILABLE") : n === 2 ? "red" : gOk(NOTA_OK)), async (calls) => {
    const e = envG(cfNota());
    for (const motivo of [/saturado/, /contactar/]) {
      const d = await (await worker.fetch(post(solicitudNota()), e)).json();
      assert.equal(d.puente.respaldo, true);
      assert.match(d.puente.motivo, motivo);
    }
    const d3 = await (await worker.fetch(post(solicitudNota()), e)).json();
    assert.equal(d3.puente.proveedor, "google-gemini");
    assert.equal(calls.length, 3);
  });
});

test("v30: si Gemini se queda colgado, el respaldo alcanza a responder antes de que la app corte", async () => {
  await conGemini(() => "colgar", async () => {
    const t0 = Date.now();
    const res = await worker.fetch(post(solicitudNota()), envG(cfNota(), { GEMINI_TIMEOUT_MS: "1500", TIME_BUDGET_MS: "6000" }));
    const data = await res.clone().json();
    assert.equal(JSON.parse(await comoLaApp(res)).secciones.s_8_1_1, "Respaldo CF.");
    assert.match(data.puente.motivo, /tardó/);
    assert.ok(Date.now() - t0 < 3500, "no espera de más");
  });
});

test("v30: aunque se pida más tiempo para Gemini, siempre queda tiempo para el respaldo", async () => {
  // Tope = mín(GEMINI_TIMEOUT_MS, presupuesto − reserva); reserva = mín(12 s, 30 %). Con 40 s reales: Gemini corta a los 25 s.
  await conGemini(() => "colgar", async () => {
    const t0 = Date.now();
    const res = await worker.fetch(post(solicitudNota()), envG(cfNota(), { GEMINI_TIMEOUT_MS: "35000", TIME_BUDGET_MS: "5000" }));
    await comoLaApp(res);
    const ms = Date.now() - t0;
    assert.ok(ms >= 3300 && ms < 4600, "Gemini corta al 70 % (3.5 s) y el respaldo responde dentro de los 5 s: " + ms);
  });
});

test("v30: JSON inválido, respuesta cortada o bloqueada → respaldo (nunca texto a medias)", async () => {
  const casos = [
    [gOk("Aquí está la nota: secciones…"), /JSON/],
    [gOk("{\"secciones\": {\"s_8_1_1\": \"Dol", { candidates: [{ content: { parts: [{ text: "{\"secciones\": {\"s_8_1_1\": \"Dol" }] }, finishReason: "MAX_TOKENS" }] }), /incompleta/],
    [{ status: 200, body: { promptFeedback: { blockReason: "SAFETY" } } }, /bloqueó/],
    [{ status: 200, body: { candidates: [{ content: { parts: [] }, finishReason: "PROHIBITED_CONTENT" }] } }, /PROHIBITED_CONTENT/]
  ];
  for (const [resp, motivo] of casos) {
    await conGemini(() => resp, async () => {
      const res = await worker.fetch(post(solicitudNota()), envG(cfNota()));
      const data = await res.clone().json();
      assert.equal(JSON.parse(await comoLaApp(res)).secciones.s_8_1_1, "Respaldo CF.");
      assert.match(data.puente.motivo, motivo);
    });
  }
});

test("v30: clave inválida o modelo inexistente → respaldo y pausa larga (no insiste en cada nota)", async () => {
  for (const [resp, motivo] of [[gErr(400, "API key not valid. Please pass a valid API key.", "INVALID_ARGUMENT"), /clave de Gemini inválida/], [gErr(404, "models/gemini-9 is not found for API version v1beta", "NOT_FOUND"), /no disponible \(404\)/]]) {
    await conGemini(() => resp, async (calls) => {
      const e = envG(cfNota());
      const d = await (await worker.fetch(post(solicitudNota()), e)).json();
      assert.match(d.puente.motivo, motivo);
      await worker.fetch(post(solicitudNota()), e);
      assert.equal(calls.length, 1);
    });
  }
});

test("v30: Rx con Gemini → una lectura con razonamiento medio y el mismo candado si no ve fractura", async () => {
  const neg = JSON.parse(lecturaRx(NEG).response);
  await conGemini(() => gOk(JSON.stringify(neg)), async (calls) => {
    const ai = fakeAI(() => { throw new Error("no debería usar Cloudflare"); });
    const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudRx()), envG(ai))));
    assert.match(obj.patron_y_trazo, LOCK);
    assert.ok(obj.limitaciones_o_no_valorable.includes("La IA puede pasar por alto fracturas evidentes: un resultado negativo nunca descarta lesión."));
    assert.deepEqual(calls[0].payload.generationConfig.thinkingConfig, { thinkingLevel: "medium" });
    assert.equal(calls[0].payload.contents[0].parts[1].inline_data.mime_type, "image/jpeg", "la imagen va tal cual a Gemini");
    assert.equal(ai.calls.length, 0);
  });
  const pos = JSON.parse(lecturaRx(POS).response);
  await conGemini(() => gOk(JSON.stringify(pos)), async () => {
    const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudRx()), envG(fakeAI(() => ({}))))));
    assert.equal(obj.patron_y_trazo, POS);
    assert.ok(obj.limitaciones_o_no_valorable.some((l) => /proyección indicada/.test(l)));
  });
});

test("v30: Rx — si Gemini falla, vuelve la doble lectura gratuita con su candado", async () => {
  await conGemini(() => gErr(429, "quota", "RESOURCE_EXHAUSTED"), async () => {
    const ai = fakeAI((model) => (model.includes("kimi") ? lecturaRx(POS) : lecturaRx(NEG)));
    const res = await worker.fetch(post(solicitudRx()), envG(ai));
    const data = await res.clone().json();
    const obj = JSON.parse(await comoLaApp(res));
    assert.equal(obj.patron_y_trazo, POS);
    assert.equal(data.puente.respaldo, true);
    assert.equal(ai.calls.length, 2, "doble lectura");
  });
});

test("v30: dictado con Gemini → el audio va a Gemini (detecta datos personales dichos en voz alta); si falla, Whisper", async () => {
  const tr = JSON.stringify({ transcripcion: "Masculino de 45 años, plan RAFI.", segmentos_inaudibles: [], alerta_pii_en_audio: true });
  await conGemini(() => gOk(tr), async (calls) => {
    const ai = fakeAI(() => { throw new Error("no debería usar Whisper"); });
    const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudAudio()), envG(ai))));
    assert.equal(obj.alerta_pii_en_audio, true);
    assert.equal(calls[0].payload.contents[0].parts[1].inline_data.mime_type, "audio/mp4");
  });
  await conGemini(() => gErr(500, "Internal error", "INTERNAL"), async () => {
    const ai = fakeAI(() => ({ text: "Plan RAFI." }));
    const obj = JSON.parse(await comoLaApp(await worker.fetch(post(solicitudAudio()), envG(ai))));
    assert.equal(obj.transcripcion, "Plan RAFI.");
    assert.equal(ai.calls[0].model, "@cf/openai/whisper-large-v3-turbo");
  });
});

test("v30: Gemini en pausa y cuota de Cloudflare agotada → 429 con hora de renovación y el motivo de Gemini aparte", async () => {
  await conGemini(() => gErr(429, "quota", "RESOURCE_EXHAUSTED"), async () => {
    const ai = fakeAI(() => { throw new Error("4006: you have used up your daily free allocation of 10,000 neurons"); });
    const res = await worker.fetch(post(solicitudNota()), envG(ai));
    assert.equal(res.status, 429);
    const d = await res.json();
    assert.match(d.error, /18:00/);
    assert.match(d.gemini, /429/);
  });
});

test("v30: sin enlace AI pero con Gemini → funciona; si Gemini falla, explica que falta el respaldo", async () => {
  await conGemini(() => gOk(NOTA_OK), async () => {
    await comoLaApp(await worker.fetch(post(solicitudNota()), envG(undefined)));
  });
  await conGemini(() => gErr(503, "overloaded", "UNAVAILABLE"), async () => {
    const res = await worker.fetch(post(solicitudNota()), envG(undefined));
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /enlace de Workers AI/);
  });
});

test("v30: modelo configurable (GEMINI_MODELO, o GEMINI_MODELS del puente v3.0) y protegido contra valores raros", async () => {
  for (const [extra, esperado] of [[{ GEMINI_MODELO: "gemini-4-neon" }, "gemini-4-neon"], [{ GEMINI_MODELS: "gemini-3.8-flash,gemini-2.5-flash" }, "gemini-3.8-flash"], [{ GEMINI_MODELO: "../../otro?x=1" }, "gemini-4-hydrogen"]]) {
    await conGemini(() => gOk(NOTA_OK), async (calls) => {
      await comoLaApp(await worker.fetch(post(solicitudNota()), envG(cfNota(), extra)));
      assert.equal(calls[0].model, esperado);
    });
  }
});

test("v30: el token sigue siendo obligatorio con Gemini activo (sin token no se llama a Google)", async () => {
  await conGemini(() => { throw new Error("no debería llamar a Gemini"); }, async (calls) => {
    const res = await worker.fetch(post(solicitudNota(), { "X-TyO-Token": "otro-token-incorrecto-123" }), envG(cfNota()));
    assert.equal(res.status, 401);
    const res2 = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP } }), envG(cfNota()));
    assert.equal(res2.status, 401);
    assert.equal(calls.length, 0);
  });
});

test("v30: archivos raros se rechazan antes de llamar a Gemini (no gastan cuota)", async () => {
  await conGemini(() => { throw new Error("no debería llamar a Gemini"); }, async (calls) => {
    const body = { contents: [{ parts: [{ inline_data: { mime_type: "image/heic", data: PNG_1PX } }] }] };
    const res = await worker.fetch(post(body), envG(cfNota()));
    assert.equal(res.status, 415);
    assert.equal(calls.length, 0);
  });
});

const get = (e) => worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP, "X-TyO-Token": TOKEN } }), e);

test("v30: «Probar conexión» con Gemini apagado lo dice y no llama a Google", async () => {
  await conGemini(() => { throw new Error("no debería llamar a Gemini"); }, async () => {
    const d = await (await get(env(fakeAI(() => ({})), { GEMINI_API_KEY: GKEY }))).json();
    assert.equal(d.version, "36");
    assert.match(d.provider, /Gemini apagado/);
    assert.equal(d.gemini.activo, false);
    assert.equal(d.models.texto[0], "@cf/google/gemma-4-26b-a4b-it");
  });
});

test("v30: «Probar conexión» con Gemini activo hace una pregunta mínima y muestra si responde", async () => {
  await conGemini(() => gOk("OK"), async (calls) => {
    const d = await (await get(envG(fakeAI(() => ({}))))).json();
    assert.match(d.provider, /^Gemini 4 Hydrogen ✓ con respaldo Cloudflare Workers AI$/);
    assert.equal(d.gemini.responde, true);
    assert.deepEqual(d.models.texto.slice(0, 2), ["gemini-4-hydrogen", "@cf/google/gemma-4-26b-a4b-it"]);
    assert.equal(d.models.radiografia[0], "gemini-4-hydrogen");
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(calls[0].payload), /OK/);
    assert.doesNotMatch(JSON.stringify(d), new RegExp(GKEY));
  });
  await conGemini(() => gErr(429, "Quota exceeded, limit: 0", "RESOURCE_EXHAUSTED"), async () => {
    const d = await (await get(envG(fakeAI(() => ({}))))).json();
    assert.equal(d.keyConfigured, true, "el respaldo sigue disponible");
    assert.match(d.provider, /Cloudflare Workers AI \(plan gratuito; Gemini 4 Hydrogen no responde: .*plan de pago/);
  });
  await conGemini(() => { throw new Error("no debería llamar a Gemini"); }, async () => {
    const d = await (await get(env(fakeAI(() => ({})), { GEMINI_ACTIVO: "si" }))).json();
    assert.match(d.provider, /falta el secreto GEMINI_API_KEY/);
  });
});

test("v30: si «Probar conexión» confirma que Gemini volvió, se quita la pausa", async () => {
  let fail = true;
  await conGemini(() => (fail ? gErr(400, "API key not valid.", "INVALID_ARGUMENT") : n2()), async (calls) => {
    const e = envG(cfNota());
    await worker.fetch(post(solicitudNota()), e); // falla y pausa
    fail = false;
    const d = await (await get(e)).json();
    assert.equal(d.gemini.responde, true);
    const r = await (await worker.fetch(post(solicitudNota()), e)).json();
    assert.equal(r.puente.proveedor, "google-gemini");
    assert.equal(calls.length, 3);
  });
  function n2() { return gOk(NOTA_OK); }
});

test("v30: una respuesta de Gemini con forma inesperada nunca rompe la nota: pasa al respaldo", async () => {
  await conGemini(() => ({ status: 200, body: { candidates: "esto no es una lista" } }), async () => {
    const res = await worker.fetch(post(solicitudNota()), envG(cfNota()));
    const d = await res.clone().json();
    assert.equal(JSON.parse(await comoLaApp(res)).secciones.s_8_1_1, "Respaldo CF.");
    assert.equal(d.puente.respaldo, true);
  });
  await conGemini(() => ({ status: 200, body: "<html>proxy</html>" }), async () => {
    const res = await worker.fetch(post(solicitudNota()), envG(cfNota()));
    assert.match((await res.clone().json()).puente.motivo, /ilegible/);
    await comoLaApp(res);
  });
});

// ---------------------------------------------------------------------------
// v31: calendario del rol (/rol.ics) para el Calendario del iPhone
// ---------------------------------------------------------------------------

const enc = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
const cal = (d, extra = {}, init = {}) => worker.fetch(new Request(URL_PUENTE + "rol.ics?d=" + d, init), { CAL_HOY: "2026-12-01", ...extra });
const ROL = { v: 1, a: ["n", 60], g: [["Guardia A-D", 4, "20261201", "0700", "0700"]], x: [], c: [] };

function eventos(ics) {
  const un = ics.replace(/\r\n /g, "");
  return un.split("BEGIN:VEVENT").slice(1).map((b) => {
    const get = (k) => { const m = b.match(new RegExp("\\r\\n" + k + "[;:]([^\\r]*)")); return m ? m[1] : ""; };
    return { uid: get("UID"), start: get("DTSTART"), end: get("DTEND"), summary: get("SUMMARY"), alarms: (b.match(/TRIGGER:[^\r]*/g) || []).map((t) => t.slice(8)), raw: b };
  });
}

// Copia literal de la app v64 (rolDia y auxiliares) para comparar los dos cálculos.
function rolYmd(y, m, d) { return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10); }
function rolParts(ymd) { const a = String(ymd).split("-").map(Number); return { y: a[0], m: a[1] - 1, d: a[2] }; }
function rolDayNum(ymd) { const p = rolParts(ymd); return Math.round(Date.UTC(p.y, p.m, p.d) / 86400000); }
function rolAddDays(ymd, n) { const p = rolParts(ymd); return rolYmd(p.y, p.m, p.d + n); }
function rolMin(hm) { const a = String(hm).split(":").map(Number); return a[0] * 60 + a[1]; }
function rolIsYmd(s) { return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && rolYmd(rolParts(s).y, rolParts(s).m, rolParts(s).d) === s; }
function rolEnRotacion(g, ymd) {
  if (!g || !rolIsYmd(g.inicio) || ymd < g.inicio) return false;
  return (rolDayNum(ymd) - rolDayNum(g.inicio)) % g.n === 0;
}
function rolVacacion(d, ymd) { return d.vacaciones.find((v) => ymd >= v.desde && ymd <= v.hasta) || null; }
function rolDia(d, ymd) {
  const vac = rolVacacion(d, ymd);
  const out = { fecha: ymd, vac, guardias: [], quitadas: [], notas: [] };
  d.guardias.forEach((g) => {
    const c = d.cambios.find((x) => x.fecha === ymd && x.gid === g.id);
    const rot = rolEnRotacion(g, ymd);
    if (c && c.tipo === "agregar" && !rot) { out.guardias.push({ g, origen: "agregada" }); return; }
    if (!rot) return;
    if (c && c.tipo === "quitar") out.quitadas.push({ g, por: "cambio" });
    else if (vac) out.quitadas.push({ g, por: "vacaciones" });
    else out.guardias.push({ g, origen: "rol" });
  });
  out.guardias.sort((a, b) => rolMin(a.g.ent) - rolMin(b.g.ent));
  return out;
}
const comp = (ymd) => ymd.replace(/-/g, "");
const hhmm = (hm) => hm.replace(":", "");

test("v31: /rol.ics funciona SIN token (el Calendario no lo puede mandar) y responde un calendario", async () => {
  const res = await cal(enc(ROL));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type"), /^text\/calendar; charset=utf-8/);
  assert.match(res.headers.get("Content-Disposition"), /^inline/);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  const ics = await res.text();
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"));
  assert.ok(ics.endsWith("END:VCALENDAR\r\n"));
  assert.match(ics, /X-WR-CALNAME:Guardias TyO/);
  assert.match(ics, /BEGIN:VTIMEZONE\r\nTZID:America\/Mexico_City/);
  assert.ok(Number(res.headers.get("X-TyO-Eventos")) > 100);
});

test("v31: el resto del puente sigue pidiendo token; /rol.ics no acepta POST", async () => {
  const r1 = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP } }), env(fakeAI(() => ({}))));
  assert.equal(r1.status, 401);
  const r2 = await worker.fetch(new Request(URL_PUENTE + "rol.ics?d=" + enc(ROL), { method: "POST", body: "{}" }), env(fakeAI(() => ({}))));
  assert.equal(r2.status, 405);
  const r3 = await worker.fetch(new Request(URL_PUENTE + "otra.ics?d=" + enc(ROL)), env(fakeAI(() => ({}))));
  assert.equal(r3.status, 401, "solo /rol.ics es público");
});

test("v31: guardia A-D de 24 h → cada 4 días, termina al día siguiente, con aviso la noche anterior y 1 h antes", async () => {
  const ev = eventos(await (await cal(enc(ROL))).text());
  const dic = ev.filter((e) => /:202612/.test(e.start)).map((e) => e.start.split(":")[1]);
  assert.deepEqual(dic.slice(0, 4), ["20261201T070000", "20261205T070000", "20261209T070000", "20261213T070000"]);
  const e1 = ev.find((e) => e.start.endsWith("20261201T070000"));
  assert.equal(e1.start, "TZID=America/Mexico_City:20261201T070000");
  assert.equal(e1.end, "TZID=America/Mexico_City:20261202T070000");
  assert.equal(e1.summary, "Guardia A-D");
  assert.deepEqual(e1.alarms, ["-PT660M", "-PT60M"], "20:00 del día anterior = 11 h antes de las 7:00");
  assert.match(e1.raw, /DESCRIPTION:De 7:00 a 7:00 del día siguiente\./);
});

test("v31: nocturna (19:00 → 7:00) y vespertina (14:00 → 21:00); sin alertas no hay VALARM", async () => {
  const r = { v: 1, a: [], g: [["Nocturna", 2, "20261201", "1900", "0700"], ["Vespertina", 3, "20261202", "1400", "2100"]], x: [], c: [] };
  const ev = eventos(await (await cal(enc(r))).text());
  const n = ev.find((e) => e.summary === "Nocturna");
  assert.equal(n.end.split(":")[1], comp(rolAddDays(n.start.split(":")[1].slice(0, 4) + "-" + n.start.split(":")[1].slice(4, 6) + "-" + n.start.split(":")[1].slice(6, 8), 1)) + "T070000");
  const v = ev.find((e) => e.summary === "Vespertina");
  assert.equal(v.start.split(":")[1].slice(0, 8), v.end.split(":")[1].slice(0, 8), "termina el mismo día");
  assert.ok(ev.every((e) => e.alarms.length === 0));
  assert.doesNotMatch(await (await cal(enc(r))).text(), /VALARM/);
});

test("v31: cambios y vacaciones igual que la app: «quitar» y vacaciones suspenden; «cubro» gana a todo", async () => {
  const r = { v: 1, a: [120], g: [["Guardia A-D", 4, "20261201", "0700", "0700"]], x: [["20261208", "20261215"]], c: [["20261205", 0, 0], ["20261206", 0, 1], ["20261210", 0, 1]] };
  const ev = eventos(await (await cal(enc(r))).text());
  const dias = ev.filter((e) => e.summary !== "Vacaciones").map((e) => e.start.split(":")[1].slice(0, 8)).filter((x) => x < "20261220");
  assert.deepEqual(dias, ["20261201", "20261206", "20261210", "20261217"], "5: quitada · 6 y 10: cubre (10 aunque esté de vacaciones) · 9 y 13: vacaciones");
  const cub = ev.find((e) => e.start.includes("20261206"));
  assert.equal(cub.summary, "Guardia A-D (cambio)");
  assert.deepEqual(cub.alarms, ["-PT120M"]);
  const vac = ev.find((e) => e.summary === "Vacaciones");
  assert.equal(vac.start, "VALUE=DATE:20261208");
  assert.equal(vac.end, "VALUE=DATE:20261216", "DTEND exclusivo: incluye el 15");
  assert.match(vac.raw, /TRANSP:TRANSPARENT/);
});

test("v31: dos guardias el mismo día → dos eventos con UID distinto y estables entre consultas", async () => {
  const r = { v: 1, a: [], g: [["Mañana", 1, "20261201", "0700", "1500"], ["Noche", 1, "20261201", "1900", "0700"]], x: [], c: [] };
  const a = eventos(await (await cal(enc(r))).text());
  const b = eventos(await (await cal(enc(r), { CAL_HOY: "2026-12-02" })).text());
  const d1 = a.filter((e) => e.start.includes("20261203"));
  assert.equal(d1.length, 2);
  assert.notEqual(d1[0].uid, d1[1].uid);
  const same = b.filter((e) => e.start.includes("20261203")).map((e) => e.uid);
  assert.deepEqual(same, d1.map((e) => e.uid), "el mismo evento conserva su UID al día siguiente");
});

test("v31: nombres con acentos, comas o punto y coma se escapan; líneas ≤ 75 bytes con CRLF; máximo 60 caracteres", async () => {
  const nombre = "Traumatología; urgencias, piso y quirófano — sábados ñ"; // 54 caracteres
  const ics = await (await cal(enc({ v: 1, a: ["n"], g: [[nombre, 7, "20261201", "0800", "2000"], ["X".repeat(80), 7, "20261202", "0800", "2000"]], x: [], c: [] }))).text();
  const lines = ics.split("\r\n");
  assert.ok(lines.every((l) => Buffer.byteLength(l, "utf8") <= 75), "ninguna línea pasa de 75 bytes");
  assert.ok(lines.some((l) => l.startsWith(" ")), "hubo líneas dobladas");
  assert.ok(!/[^\r]\n/.test(ics), "solo CRLF");
  const ev = eventos(ics);
  const esc = ["Traumatología", "; urgencias", ", piso y quirófano — sábados ñ"].join(String.fromCharCode(92)); // con \; y \,
  assert.equal(ev[0].summary, esc);
  assert.ok(ev[0].raw.includes("DESCRIPTION:Mañana: " + esc + " a las 8:00"));
  assert.equal(ev[1].summary, "X".repeat(60));
});

test("v31: ventana de un mes atrás a ~13 meses adelante; un rol que empieza en el futuro arranca ese día", async () => {
  const ev = eventos(await (await cal(enc({ v: 1, a: [], g: [["Diaria", 1, "20250101", "0700", "1500"]], x: [], c: [] }))).text());
  const fechas = ev.map((e) => e.start.split(":")[1].slice(0, 8));
  assert.equal(fechas[0], comp(rolAddDays("2026-12-01", -31)));
  assert.equal(fechas[fechas.length - 1], comp(rolAddDays("2026-12-01", 400)));
  assert.equal(fechas.length, 432);
  const fut = eventos(await (await cal(enc({ v: 1, a: [], g: [["Futura", 3, "20270115", "0700", "1500"]], x: [], c: [] }))).text());
  assert.equal(fut[0].start.split(":")[1].slice(0, 8), "20270115");
});

test("v31: enlaces dañados o manipulados → 400 con texto claro (nunca 500)", async () => {
  const malos = [
    "", "no-es-base64!!", "A".repeat(7000), enc({ v: 2, g: ROL.g }), enc({ v: 1, g: [] }), enc({ v: 1, g: [["X", 8, "20261201", "0700", "0700"]] }),
    enc({ v: 1, g: [["X", 4, "20260230", "0700", "0700"]] }), enc({ v: 1, g: [["X", 4, "20261201", "2460", "0700"]] }),
    enc({ v: 1, g: ROL.g, c: [["20261205", 3, 0]] }), enc({ v: 1, g: ROL.g, a: [5000] }), enc({ v: 1, g: ROL.g, x: [["20261210", "20261201"]] }),
    enc({ v: 1, g: [["X", 4.5, "20261201", "0700", "0700"]] }), Buffer.from("{rota", "utf8").toString("base64url"), enc([1, 2, 3]),
    Buffer.from([0xff, 0xfe, 0x00]).toString("base64url")
  ];
  for (const d of malos) {
    const res = await cal(d);
    assert.equal(res.status, 400, "debió rechazar: " + d.slice(0, 40));
    assert.match(res.headers.get("Content-Type"), /^text\/plain/);
    assert.match(await res.text(), /Vuelve a suscribirte/);
  }
});

test("v31: HEAD responde encabezados sin cuerpo; un origen ajeno también puede leer el calendario", async () => {
  const h = await cal(enc(ROL), {}, { method: "HEAD" });
  assert.equal(h.status, 200);
  assert.equal(await h.text(), "");
  const o = await cal(enc(ROL), { ALLOWED_ORIGINS: APP }, { headers: { Origin: "https://otra.app" } });
  assert.equal(o.status, 200);
  assert.equal(o.headers.get("Access-Control-Allow-Origin"), "*");
});

test("v31: el calendario nunca usa la IA ni llama a Google", async () => {
  await conGemini(() => { throw new Error("no debería llamar a Gemini"); }, async (calls) => {
    const ai = fakeAI(() => { throw new Error("no debería usar la IA"); });
    const res = await worker.fetch(new Request(URL_PUENTE + "rol.ics?d=" + enc(ROL)), envG(ai, { CAL_HOY: "2026-12-01" }));
    assert.equal(res.status, 200);
    assert.equal(ai.calls.length, 0);
    assert.equal(calls.length, 0);
  });
});

test("v31: «Probar conexión» avisa que el puente ya tiene calendario", async () => {
  const d = await (await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: APP, "X-TyO-Token": TOKEN } }), env(fakeAI(() => ({}))))).json();
  assert.equal(d.calendario, true);
  assert.equal(d.version, "36");
});

test("v31: 300 roles al azar → el calendario coincide día por día con el cálculo de la app (rolDia)", async () => {
  let seed = 20261130;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const hoy = "2026-12-01";
  const hms = ["07:00", "08:00", "14:00", "19:00", "21:30", "00:00"];
  for (let k = 0; k < 300; k++) {
    const ng = 1 + rnd(3);
    const guardias = [];
    for (let i = 0; i < ng; i++) {
      const ent = hms[rnd(hms.length)];
      guardias.push({ id: "g" + i, nombre: "G" + i, n: 1 + rnd(7), inicio: rolAddDays(hoy, rnd(120) - 60), ent, sal: rnd(3) ? hms[rnd(hms.length)] : ent });
    }
    const vacaciones = [];
    for (let i = 0; i < rnd(4); i++) { const a = rolAddDays(hoy, rnd(300) - 40); vacaciones.push({ desde: a, hasta: rolAddDays(a, rnd(15)) }); }
    const cambios = [];
    for (let i = 0; i < rnd(12); i++) {
      const c = { fecha: rolAddDays(hoy, rnd(200) - 30), gid: "g" + rnd(ng), tipo: rnd(2) ? "agregar" : "quitar" };
      if (!cambios.some((x) => x.fecha === c.fecha && x.gid === c.gid)) cambios.push(c);
    }
    const d = { guardias, vacaciones, cambios, notas: [] };
    const payload = {
      v: 1, a: [],
      g: guardias.map((g) => [g.nombre, g.n, comp(g.inicio), hhmm(g.ent), hhmm(g.sal)]),
      x: vacaciones.map((v) => [comp(v.desde), comp(v.hasta)]),
      c: cambios.map((c) => [comp(c.fecha), Number(c.gid.slice(1)), c.tipo === "agregar" ? 1 : 0])
    };
    const esperado = [];
    for (let f = rolAddDays(hoy, -31); f <= rolAddDays(hoy, 400); f = rolAddDays(f, 1)) {
      rolDia(d, f).guardias.forEach((it) => esperado.push(it.g.nombre + "@" + comp(f) + "T" + hhmm(it.g.ent) + "00" + (it.origen === "agregada" ? "+" : "")));
    }
    const res = await cal(enc(payload));
    const got = eventos(await res.text()).filter((e) => e.summary !== "Vacaciones").map((e) => e.summary.replace(" (cambio)", "") + "@" + e.start.split(":")[1] + (/\(cambio\)$/.test(e.summary) ? "+" : ""));
    assert.deepEqual(got, esperado, "rol #" + k);
  }
});

test("v31: rol diario con 3 avisos se genera rápido y con tamaño razonable", async () => {
  const r = { v: 1, a: ["n", 60, 180], g: [["Diaria", 1, "20261101", "0700", "1500"], ["Noche", 1, "20261101", "1900", "0700"]], x: [], c: [] };
  const t0 = performance.now();
  const ics = await (await cal(enc(r))).text();
  const ms = performance.now() - t0;
  assert.ok(ms < 400, "tardó " + ms.toFixed(0) + " ms");
  assert.ok(ics.length < 900_000, ics.length + " bytes");
});

// ---------------------------------------------------------------------------
// v32 · Multipack Resident Assist (un solo puente para todas las apps)
// ---------------------------------------------------------------------------

const RA = "https://residentassist.app";
const envRA = (ai, extra = {}) => env(ai, { ALLOWED_ORIGINS: APP + "," + RA, ...extra });
const sysDe = (input) => (input.messages || []).filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

test("v32: TyO (sin especialidad) recibe exactamente lo mismo que en el v31", async () => {
  const ai = fakeAI(() => ({ response: JSON.stringify({ secciones: { s_8_1_1: "Dolor", s_8_1_2: "[NO REFERIDO]" } }) }));
  const res = await worker.fetch(post(solicitudNota()), env(ai));
  const data = await res.clone().json();
  assert.deepEqual(Object.keys(data).sort(), ["candidates", "modelVersion", "puente"].sort().concat(data.usageMetadata ? ["usageMetadata"] : []).sort());
  assert.equal(data.ok, undefined);
  assert.equal(data.text, undefined);
  const sys = sysDe(ai.calls[0].input);
  assert.match(sys, /Eres auditor NOM-004/);
  assert.doesNotMatch(sys, /Especialidad:/);
  JSON.parse(await comoLaApp(res));
});

test("v32: una especialidad desconocida tampoco agrega nada", async () => {
  const ai = fakeAI(() => ({ response: "ok" }));
  const res = await worker.fetch(post({ specialty: "nefrologia", contents: [{ parts: [{ text: "Hola" }] }] }), env(ai));
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.ok, undefined);
  assert.doesNotMatch(sysDe(ai.calls[0].input), /Especialidad:/);
});

test("v32: MG/Cx/GyO/MI/Pedi (prompt + systemInstruction en texto) reciben ok, text y candidates", async () => {
  for (const [enviada, esperada, palabra] of [["mg", "medicina_general", "Medicina General"], ["cirugia", "cirugia_general", "Cirugía General"], ["gine", "ginecologia", "NOM-007"], ["mi", "medicina_interna", "Medicina Interna"], ["pediatria", "pediatria", "Pediatría"]]) {
    const ai = fakeAI(() => ({ response: "Nota pulida." }));
    const req = new Request(URL_PUENTE, {
      method: "POST",
      headers: { Origin: RA, "Content-Type": "application/json", "X-TyO-Token": TOKEN },
      body: JSON.stringify({ specialty: enviada, task: "texto", prompt: "Px con DM2 y HAS", systemInstruction: "Mejora únicamente la redacción. PROHIBIDO inventar." })
    });
    const res = await worker.fetch(req, envRA(ai));
    assert.equal(res.status, 200, enviada + ": " + (await res.clone().text()));
    const d = await res.json();
    assert.equal(d.ok, true, enviada);
    assert.equal(d.text, "Nota pulida.", enviada);
    assert.equal(d.specialty, esperada, enviada);
    assert.equal(d.candidates[0].content.parts[0].text, "Nota pulida.", enviada);
    const sys = sysDe(ai.calls[0].input);
    assert.ok(sys.includes(palabra), enviada + ": falta el prompt de la especialidad");
    assert.match(sys, /PROHIBIDO inventar/, enviada + ": se perdió la instrucción de la app");
    const user = JSON.stringify(ai.calls[0].input.messages);
    assert.match(user, /Px con DM2 y HAS/, enviada + ": se perdió el texto");
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), RA);
  }
});

test("v32: Psiq usa X-RA-Token y X-RA-Specialty (sin specialty en el cuerpo)", async () => {
  const ai = fakeAI(() => ({ response: "Examen mental estructurado." }));
  const req = new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN, "X-RA-Specialty": "psiquiatria" },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Paciente orientado" }] }] })
  });
  const res = await worker.fetch(req, envRA(ai));
  const d = await res.json();
  assert.equal(res.status, 200);
  assert.equal(d.specialty, "psiquiatria");
  assert.match(sysDe(ai.calls[0].input), /NOM-025/);
});

test("v32: token por Authorization: Bearer; token equivocado sigue rechazado", async () => {
  const ai = fakeAI(() => ({ response: "ok" }));
  const ok = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: RA, Authorization: "Bearer " + TOKEN } }), envRA(ai));
  assert.equal(ok.status, 200);
  const malo = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: RA, "X-RA-Token": "otro-token-de-prueba-000" } }), envRA(ai));
  assert.equal(malo.status, 401);
  const sin = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: RA } }), envRA(ai));
  assert.equal(sin.status, 401);
});

test("v32: CORS permite los encabezados de Resident Assist y salud lista especialidades", async () => {
  const pre = await worker.fetch(new Request(URL_PUENTE, { method: "OPTIONS", headers: { Origin: RA, "Access-Control-Request-Headers": "x-ra-token, x-ra-specialty" } }), envRA(fakeAI(() => ({}))));
  assert.equal(pre.status, 204);
  const h = pre.headers.get("Access-Control-Allow-Headers");
  for (const x of ["X-TyO-Token", "X-RA-Token", "X-RA-Specialty", "Authorization"]) assert.ok(h.includes(x), x);
  const res = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: RA, "X-TyO-Token": TOKEN } }), envRA(fakeAI(() => ({}))));
  const d = await res.json();
  assert.equal(d.ok, true);
  assert.equal(d.version, "36");
  assert.equal(d.service, "tyo-assist-proxy");
  for (const s of ["traumatologia", "medicina_general", "cirugia_general", "ginecologia", "medicina_interna", "pediatria", "urgencias", "anestesiologia", "psiquiatria"]) assert.ok(d.specialties.includes(s), s);
  assert.deepEqual(d.supportedSpecialties, d.specialties);
});

test("v32: residentassist.app no autorizado si no está en ALLOWED_ORIGINS", async () => {
  const res = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: RA, "X-TyO-Token": TOKEN } }), env(fakeAI(() => ({}))));
  assert.equal(res.status, 403);
});

test("v32: imagen de una app multipack (inlineData) llega al modelo de visión", async () => {
  const ai = fakeAI((model) => ({ response: JSON.stringify({ hallazgos: "sin datos" }) }));
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const req = new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-TyO-Token": TOKEN },
    body: JSON.stringify({ specialty: "mi", task: "imagen", contents: [{ role: "user", parts: [{ text: "Extrae labs" }, { inlineData: { mimeType: "image/png", data: png } }] }] })
  });
  const res = await worker.fetch(req, envRA(ai));
  const d = await res.json();
  assert.equal(res.status, 200, JSON.stringify(d));
  assert.equal(d.ok, true);
  assert.ok(JSON.stringify(ai.calls[0].input).includes("image/png"));
});

// ---------------------------------------------------------------------------
// v33 · Geriatría y lo que mandan Urg y Geri
// ---------------------------------------------------------------------------

test("v33: Urg (action polish + note, sin prompt) llega con su texto y su indicación", async () => {
  const ai = fakeAI(() => ({ response: "Nota de urgencias pulida." }));
  const req = new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN, Authorization: "Bearer " + TOKEN, "X-RA-Specialty": "urgencias" },
    body: JSON.stringify({ specialty: "urgencias", model: "gemini-2.5-flash", action: "polish", noteType: "Nota inicial de urgencias", note: "Masculino de 45 años con dolor torácico" })
  });
  const res = await worker.fetch(req, envRA(ai));
  const d = await res.json();
  assert.equal(res.status, 200, JSON.stringify(d));
  assert.equal(d.text, "Nota de urgencias pulida.");
  assert.equal(d.specialty, "urgencias");
  const user = JSON.stringify(ai.calls[0].input.messages);
  assert.match(user, /dolor torácico/);
  assert.match(user, /Nota inicial de urgencias/);
  assert.match(sysDe(ai.calls[0].input), /NOM-027/);
  assert.match(sysDe(ai.calls[0].input), /Tarea: pule la redacción/);
});

test("v33: Urg visión (context + imageBase64 + mimeType)", async () => {
  const ai = fakeAI(() => ({ response: JSON.stringify({ hallazgos: "ritmo sinusal" }) }));
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const req = new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "urgencias", action: "vision", modality: "ecg", context: "ECG de 12 derivaciones", imageBase64: png, mimeType: "image/png" })
  });
  const res = await worker.fetch(req, envRA(ai));
  assert.equal(res.status, 200, await res.clone().text());
  const inp = JSON.stringify(ai.calls[0].input);
  assert.ok(inp.includes("image/png"));
  assert.ok(inp.includes("ECG de 12 derivaciones"));
  assert.match(sysDe(ai.calls[0].input), /Tarea: describe la imagen/);
});

test("v33: Geri (geriatria, prompt, imageMimeType) recibe su prompt de especialidad", async () => {
  const ai = fakeAI(() => ({ response: "Nota geriátrica." }));
  const req = new Request(URL_PUENTE + "api/ai", {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN, "X-TyO-Token": TOKEN, "X-RA-Specialty": "geriatria" },
    body: JSON.stringify({ specialty: "geriatria", task: "polish_note", prompt: "Pule esta nota: Barthel 60/100" })
  });
  const res = await worker.fetch(req, envRA(ai));
  const d = await res.json();
  assert.equal(res.status, 200, JSON.stringify(d));
  assert.equal(d.specialty, "geriatria");
  assert.equal(d.text, "Nota geriátrica.");
  assert.match(sysDe(ai.calls[0].input), /Geriatría/);
  assert.match(sysDe(ai.calls[0].input), /Beers/);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const ai2 = fakeAI(() => ({ response: "ok" }));
  const r2 = await worker.fetch(new Request(URL_PUENTE, { method: "POST", headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN }, body: JSON.stringify({ specialty: "geri", task: "vision", prompt: "Analiza", imageBase64: png, imageMimeType: "image/png" }) }), envRA(ai2));
  assert.equal(r2.status, 200, await r2.clone().text());
  assert.ok(JSON.stringify(ai2.calls[0].input).includes("image/png"));
});

test("v33: salud lista 15 especialidades (incluye geriatría) y v36 transcribirWhisper", async () => {
  const res = await worker.fetch(new Request(URL_PUENTE, { headers: { Origin: RA, "X-TyO-Token": TOKEN } }), envRA(fakeAI(() => ({}))));
  const d = await res.json();
  assert.equal(d.version, "36");
  assert.equal(d.transcribirWhisper, true);
  assert.equal(d.specialties.length, 15);
  for (const esp of ["geriatria", "otorrinolaringologia", "oftalmologia", "radiologia", "dermatologia", "medicina_critica"]) {
    assert.ok(d.specialties.includes(esp), "Falta especialidad en salud: " + esp);
  }
});

// v35 · Dermatología y Medicina Crítica
const NUEVAS_V35 = {
  dermatologia: ["derma", "dermatologia", "dermatología", "dermatologia_y_venereologia"],
  medicina_critica: ["uci", "uti", "critica", "terapia_intensiva", "terapia intensiva", "medicina_critica", "cuidados_intensivos", "medicina_intensiva", "medicina_del_enfermo_en_estado_critico"]
};
for (const [spec, alias] of Object.entries(NUEVAS_V35)) {
  for (const a of alias) {
    test("v35: alias «" + a + "» resuelve a " + spec + " (ok/text/specialty)", async () => {
      const ai = fakeAI(() => ({ response: "Nota " + spec }));
      const res = await worker.fetch(new Request(URL_PUENTE + "api/ai", {
        method: "POST",
        headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
        body: JSON.stringify({ specialty: a, prompt: "Pule esta nota" })
      }), envRA(ai));
      const d = await res.json();
      assert.equal(res.status, 200, JSON.stringify(d));
      assert.equal(d.ok, true);
      assert.equal(d.text, "Nota " + spec);
      assert.equal(d.specialty, spec);
      assert.match(sysDe(ai.calls[0].input), /POR PRECISAR/);
    });
  }
}

test("v35: derma pide referencia urgente y no da diagnóstico definitivo por foto", async () => {
  const ai = fakeAI(() => ({ response: "ok" }));
  await worker.fetch(new Request(URL_PUENTE + "api/ai", {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "derma", prompt: "Describe" })
  }), envRA(ai));
  const sys = sysDe(ai.calls[0].input);
  assert.match(sys, /Nunca des un diagnóstico definitivo por foto/);
  assert.match(sys, /referencia urgente/);
  assert.match(sys, /fascitis necrosante/);
});

test("v35: medicina crítica exige doble verificación, SSC 2021 y SDRA 2023", async () => {
  const ai = fakeAI(() => ({ response: "ok" }));
  await worker.fetch(new Request(URL_PUENTE + "api/ai", {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "uci", prompt: "Describe" })
  }), envRA(ai));
  const sys = sysDe(ai.calls[0].input);
  assert.match(sys, /doble verificación/);
  assert.match(sys, /Surviving Sepsis Campaign 2021/);
  assert.match(sys, /definición global 2023/);
});

// v34 · Otorrinolaringología, Oftalmología y Radiología
const NUEVAS_V34 = {
  otorrinolaringologia: ["orl", "otorrino", "otorrinolaringologia", "Otorrinolaringología"],
  oftalmologia: ["oftalmo", "oftalmologia", "oftalmologia_y_ciencias_visuales", "Oftalmología y Ciencias Visuales"],
  radiologia: ["radio", "radiologia", "imagenologia", "radiologia_e_imagen", "Radiología e Imagen"]
};
for (const [spec, alias] of Object.entries(NUEVAS_V34)) {
  for (const a of alias) {
    test("v34: alias «" + a + "» resuelve a " + spec + " (ok/text/specialty)", async () => {
      const ai = fakeAI(() => ({ response: "Nota " + spec }));
      const res = await worker.fetch(new Request(URL_PUENTE + "api/ai", {
        method: "POST",
        headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
        body: JSON.stringify({ specialty: a, prompt: "Pule esta nota" })
      }), envRA(ai));
      const d = await res.json();
      assert.equal(res.status, 200, JSON.stringify(d));
      assert.equal(d.ok, true);
      assert.equal(d.text, "Nota " + spec);
      assert.equal(d.specialty, spec);
      assert.match(sysDe(ai.calls[0].input), /POR PRECISAR/);
    });
  }
}

test("v34: radiología avisa que la lectura es orientativa y usa RADS solo si la imagen lo permite", async () => {
  const ai = fakeAI(() => ({ response: "ok" }));
  await worker.fetch(new Request(URL_PUENTE + "api/ai", {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "radio", prompt: "Describe" })
  }), envRA(ai));
  const sys = sysDe(ai.calls[0].input);
  assert.match(sys, /no sustituye el informe del radiólogo/);
  assert.match(sys, /RADS/);
});

test("v34: sin especialidad el puente no agrega prompt de especialidad (igual que v31)", async () => {
  const ai = fakeAI(() => ({ response: "Nota TyO" }));
  const res = await worker.fetch(new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hola" }] }] })
  }), envRA(ai));
  const d = await res.json();
  assert.equal(res.status, 200, JSON.stringify(d));
  assert.equal(d.specialty, undefined);
  assert.doesNotMatch(sysDe(ai.calls[0].input), /Especialidad: (Otorrino|Oftalmo|Radiolog|Dermatolog|Medicina Cr)/);
  assert.ok(d.candidates);
});

// v36 · task:"transcribir" solo Whisper (Escriba 1.1)
const AUDIO_B64_V36 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=";

test("v36: task:\"transcribir\" usa solo Whisper aunque GEMINI_ACTIVO=\"si\" y exista GEMINI_API_KEY (0 llamadas a Google)", async () => {
  const realFetch = globalThis.fetch;
  let googleCalls = 0;
  globalThis.fetch = async () => { googleCalls++; throw new Error("No debe llamar a Google Gemini"); };
  try {
    const ai = fakeAI((model) => ({ text: "Masculino con FC 82 y TA 120/80.", model }));
    const res = await worker.fetch(new Request(URL_PUENTE, {
      method: "POST",
      headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
      body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: AUDIO_B64_V36, mimeType: "audio/webm;codecs=opus", chunkIndex: 0, chunkTotal: 1 })
    }), envRA(ai, { GEMINI_ACTIVO: "si", GEMINI_API_KEY: "AIzaSyPruebaFalsaNoUsar12345" }));
    const d = await res.json();
    assert.equal(res.status, 200, JSON.stringify(d));
    assert.equal(googleCalls, 0);
    assert.equal(ai.calls.length, 1);
    assert.equal(ai.calls[0].model, "@cf/openai/whisper-large-v3-turbo");
    assert.equal(d.ok, true);
    assert.equal(d.task, "transcribir");
    assert.equal(d.specialty, "medicina_general");
    assert.equal(d.model, "@cf/openai/whisper-large-v3-turbo");
    assert.equal(d.provider, "cloudflare-workers-ai");
    assert.equal(d.text, "Masculino con FC 82 y TA 120/80.");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("v36: task:\"transcribir\" usa Whisper de respaldo si whisper-large-v3-turbo falla", async () => {
  const ai = fakeAI((model) => {
    if (model.includes("whisper-large-v3-turbo")) throw new Error("5006: invalid audio");
    return { text: "Audio transcrito en respaldo." };
  });
  const res = await worker.fetch(new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: AUDIO_B64_V36, mimeType: "audio/mp4" })
  }), envRA(ai));
  const d = await res.json();
  assert.equal(res.status, 200, JSON.stringify(d));
  assert.equal(d.model, "@cf/openai/whisper");
  assert.equal(d.text, "Audio transcrito en respaldo.");
});

test("v36: task:\"transcribir\" falla cerrado (503) sin enlace AI aunque Gemini esté activo", async () => {
  const realFetch = globalThis.fetch;
  let googleCalls = 0;
  globalThis.fetch = async () => { googleCalls++; return new Response("{}"); };
  try {
    const res = await worker.fetch(new Request(URL_PUENTE, {
      method: "POST",
      headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
      body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: AUDIO_B64_V36, mimeType: "audio/webm" })
    }), { APP_ACCESS_TOKEN: TOKEN, ALLOWED_ORIGINS: RA, GEMINI_ACTIVO: "si", GEMINI_API_KEY: "AIzaSyPruebaFalsaNoUsar12345" });
    const d = await res.json();
    assert.equal(res.status, 503);
    assert.equal(googleCalls, 0);
    assert.match(d.error, /Whisper|Workers AI/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("v36: task:\"transcribir\" rechaza MODEL_AUDIO no-Whisper (p. ej. gemini) con 503", async () => {
  const ai = fakeAI(() => ({ text: "nunca" }));
  const res = await worker.fetch(new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: AUDIO_B64_V36, mimeType: "audio/webm" })
  }), envRA(ai, { MODEL_AUDIO: "gemini-2.5-flash", MODEL_AUDIO_BACKUP: "gemini-4-hydrogen" }));
  assert.equal(res.status, 503);
  assert.equal(ai.calls.length, 0);
});

test("v36: task:\"transcribir\" rechaza audioBase64 vacío/dañado (400) y mimeType no audio (415)", async () => {
  const ai = fakeAI(() => ({ text: "nunca" }));
  const rEmpty = await worker.fetch(new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: "   ", mimeType: "audio/webm" })
  }), envRA(ai));
  assert.equal(rEmpty.status, 400);

  const rBadB64 = await worker.fetch(new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: "@@@no_es_base64@@@", mimeType: "audio/webm" })
  }), envRA(ai));
  assert.equal(rBadB64.status, 400);

  const rMime = await worker.fetch(new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: AUDIO_B64_V36, mimeType: "application/pdf" })
  }), envRA(ai));
  assert.equal(rMime.status, 415);
  assert.equal(ai.calls.length, 0);
});

test("v36: task:\"transcribir\" no registra audioBase64 ni texto transcrito en console.log", async () => {
  const origLog = console.log;
  const logs = [];
  console.log = (...args) => logs.push(args.map(String).join(" "));
  try {
    const ai = fakeAI(() => ({ text: "TRANSCRIPCION_SECRETA_PACIENTE" }));
    const res = await worker.fetch(new Request(URL_PUENTE, {
      method: "POST",
      headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
      body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: AUDIO_B64_V36, mimeType: "audio/webm" })
    }), envRA(ai));
    assert.equal(res.status, 200);
    const joined = logs.join("\n");
    assert.equal(joined.includes(AUDIO_B64_V36), false);
    assert.equal(joined.includes("TRANSCRIPCION_SECRETA_PACIENTE"), false);
  } finally {
    console.log = origLog;
  }
});

test("v36: task:\"transcribir\" acepta data URI y preserva chunkIndex/chunkTotal con specialty resuelta", async () => {
  const ai = fakeAI(() => ({ text: "Segmento 2 listo." }));
  const res = await worker.fetch(new Request(URL_PUENTE, {
    method: "POST",
    headers: { Origin: RA, "Content-Type": "application/json", "X-RA-Token": TOKEN },
    body: JSON.stringify({ specialty: "mg", task: "transcribir", audioBase64: "data:audio/mp4;base64," + AUDIO_B64_V36, mimeType: "audio/webm", chunkIndex: 1, chunkTotal: 3 })
  }), envRA(ai));
  const d = await res.json();
  assert.equal(res.status, 200, JSON.stringify(d));
  assert.equal(d.chunkIndex, 1);
  assert.equal(d.chunkTotal, 3);
  assert.equal(d.specialty, "medicina_general");
  assert.equal(ai.calls[0].input.audio, AUDIO_B64_V36);
});
