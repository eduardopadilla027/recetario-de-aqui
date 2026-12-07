/* Recetarios de Aquí · Herramientas del servidor MCP (v4.61). ARQUITECTURA.md §7.18.
 *
 * MCP (Model Context Protocol) deja que un asistente como Claude use el recetario: buscar recetas, ver una
 * completa (con porciones, nutrición y alérgenos), ver qué cocinar con lo que hay en la nevera, lo que está
 * de temporada en la isla y el glosario. Todo es de SÓLO LECTURA: ninguna herramienta cambia recetas ni datos
 * de usuarios (no toca Firebase).
 *
 * No duplica la lógica de la app: carga los mismos scripts de js/ en Node (vm), como tools/prerender.js, y usa
 * smartSearch (search.js), advOk y "lo que tengo" (filters.js), estimateNutrition (nutrition.js), getAdvisories
 * (advisories.js), getSubstitutes, getPairings, GLOSSARY, PR_PRODUCE, las épocas de plans.js y las familias.
 * Así el asistente ve lo mismo que la persona en la app.
 *
 * El protocolo (JSON-RPC 2.0) está hecho a mano, sin paquetes: initialize, ping, tools/list y tools/call.
 * Lo usan tools/mcp-servidor.js (stdio, para Claude Code o Claude Desktop) y api/mcp.js (HTTP en Vercel,
 * https://recetariodeaqui.com/mcp, v4.62): `responder()` no sabe de stdio ni de HTTP. Es el único archivo de tools/
 * que se publica (.vercelignore). */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const SITE = "https://recetariodeaqui.com";
const NOMBRE = "recetarios-de-aqui";
const PROTOCOLOS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_RESULTADOS = 50;

/* ── Cargar la app como lo hace el navegador (scripts clásicos que comparten el ámbito global) ── */
const ARCHIVOS = ["recipes", "recipes-extra", "recipes-2", "recipes-3", "recipes-4", "recipes-5", "nutrition-usda", "nutrition",
  "advisories", "substitutes", "search", "families", "pairings", "app", "glossary", "plans", "seasonal", "filters"];
let X = null;
function app() {
  if (X) return X;
  const nada = () => {};
  const ctx = {
    console: { log: nada, info: nada, warn: nada, error: nada }, // stdout es sólo para los mensajes MCP
    setTimeout, clearTimeout,
    localStorage: { getItem: () => null, setItem: nada, removeItem: nada },
    document: { addEventListener: nada, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], documentElement: {}, createElement: () => ({}) },
    window: { matchMedia: () => ({ matches: false }), addEventListener: nada }, history: {}, location: { hash: "" }, navigator: {}
  };
  vm.createContext(ctx);
  for (const f of ARCHIVOS) vm.runInContext(fs.readFileSync(path.join(ROOT, "js", `${f}.js`), "utf8"), ctx, { filename: `js/${f}.js` });
  vm.runInContext(`globalThis.__x = { recipes, translations, categoryOrder, RECIPE_ALIASES, RECIPE_FAMILIES, WAIT_T, ADVICE_TEXT, SUBS_TEXT,
    PAIR_TEXT, GLOSSARY, PR_PRODUCE, SEASON_KEYS, FREE_KEYS, smartSearch, isQuick, estimateNutrition, getAdvisories, allergenLabel,
    getSubstitutes, getPairings, recipeFamily, recipeLevel, seasonsOf, autoSeason, produceRecipes, parseLead, formatQty,
    haveCount, haveMissing, advOk, advSort, ADV_DEFAULT, nutriNorm, FT,
    ponerIdioma: (l) => { currentLang = l; }, ponerFiltros: (a) => { adv = Object.assign(ADV_DEFAULT(), a); } };`, ctx);
  X = ctx.__x;
  X.porId = new Map(X.recipes.map((r) => [r.id, r]));
  return X;
}

/* ── Datos que entiende cada filtro (las mismas claves que la app) ── */
const ALERGENOS = { gluten: "gluten", trigo: "gluten", leche: "milk", lacteos: "milk", huevo: "egg", pescado: "fish",
  crustaceos: "crustacean", camaron: "crustacean", mariscos: "crustacean", moluscos: "mollusc", mani: "peanut", cacahuate: "peanut",
  nueces: "treenut", "frutos secos": "treenut", soya: "soy", soja: "soy", ajonjoli: "sesame", sesamo: "sesame" };
const DIFICULTAD = { facil: "easy", media: "medium", intermedia: "medium", elaborada: "hard", dificil: "hard" };
const DIETA = { vegetariana: "veg", vegana: "vegan" };
const EPOCAS = { navidad: "Navidad (pasteles, pernil, coquito…)", cuaresma: "Cuaresma y Semana Santa (bacalao, pescado, granos)",
  verano: "Verano (playa, frituras, frío)", gracias: "Acción de Gracias (pavo, calabaza)", lluvia: "Días de lluvia (sopas, asopaos, calientes)" };
const nivel = (r, lang) => app().FT[lang].levelTag[app().recipeLevel(r)].toLowerCase(); // fácil, intermedia, elaborada (filters.js)

class ErrorDeUso extends Error {} // un dato que mandó el asistente no sirve (se le explica en el resultado)

const normal = (s) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
const idiomaDe = (args) => (normal(args.idioma) === "en" ? "en" : "es");
function limite(args, defecto, tope) {
  const n = parseInt(args.limite, 10);
  return Number.isFinite(n) ? Math.max(1, Math.min(n, tope)) : defecto;
}
const enlace = (r) => `${SITE}/receta/${r.id}`;
function minutos(min, lang) {
  if (min >= 2 * 1440) { const d = Math.round(min / 1440); return lang === "es" ? `${d} días` : `${d} days`; }
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
}
function tiempo(r, lang) {
  const x = app();
  const t = { activo_min: r.active, total_min: r.total, texto: minutos(r.total, lang) };
  if (r.total > r.active) {
    t.espera = x.WAIT_T[lang][r.wait] || r.wait || null;
    t.texto = lang === "es" ? `${minutos(r.active, "es")} de preparación · ${minutos(r.total, "es")} en total (${t.espera})`
      : `${minutos(r.active, "en")} prep · ${minutos(r.total, "en")} total (${t.espera})`;
  }
  return t;
}
function categoria(texto) {
  const x = app();
  const q = normal(texto);
  const cat = x.categoryOrder.find((k) => k === q || normal(x.translations.es.categories[k]) === q || normal(x.translations.en.categories[k]) === q)
    || x.categoryOrder.find((k) => normal(x.translations.es.categories[k]).includes(q) || normal(x.translations.en.categories[k]).includes(q));
  if (!cat) throw new ErrorDeUso(`'${texto}' no es una categoría. Use la herramienta 'categorias' para ver las ${x.categoryOrder.length}.`);
  return cat;
}
function receta(texto) {
  const x = app();
  const id = normal(texto).replace(/\s+/g, "-");
  const r = x.porId.get(x.RECIPE_ALIASES[id] || id) || x.porId.get(String(texto).trim());
  if (r) return r;
  // No es un id: se busca por nombre con el buscador de la app y se toma la mejor.
  const s = x.smartSearch(String(texto), { isQuick: x.isQuick, lang: "es" });
  const mejor = s && [...s.scores].sort((a, b) => b[1] - a[1])[0];
  if (!mejor) throw new ErrorDeUso(`No encontré la receta '${texto}'. Use 'buscar_recetas' para ver los ids.`);
  return x.porId.get(mejor[0]);
}
function calorias(r) {
  const e = app().estimateNutrition(r);
  return e.counted ? Math.round(e.per.kcal) : null;
}
function ficha(r, lang) {
  const x = app();
  return { id: r.id, nombre: r.name[lang], categoria: x.translations[lang].categories[r.category], tiempo: tiempo(r, lang).texto,
    total_min: r.total, porciones: r.servings, dificultad: nivel(r, lang), calorias_por_porcion: calorias(r), enlace: enlace(r) };
}
/* Lee los filtros comunes y los pone en el panel de filtros de la app (filters.js → adv). */
function filtros(args, extra = {}) {
  const f = { ...extra };
  if (args.max_minutos != null) { const m = Number(args.max_minutos); if (!(m > 0)) throw new ErrorDeUso("'max_minutos' debe ser un número mayor que 0."); f.time = m; }
  if (args.max_calorias != null) { const k = Number(args.max_calorias); if (!(k > 0)) throw new ErrorDeUso("'max_calorias' debe ser un número mayor que 0."); f.kcal = k; }
  if (args.dificultad) {
    f.level = DIFICULTAD[normal(args.dificultad)];
    if (!f.level) throw new ErrorDeUso("'dificultad' puede ser: facil, intermedia o elaborada.");
  }
  if (args.dieta) {
    f.diet = DIETA[normal(args.dieta)];
    if (!f.diet) throw new ErrorDeUso("'dieta' puede ser: vegetariana o vegana.");
  }
  if (args.epoca) {
    f.season = normal(args.epoca);
    if (!EPOCAS[f.season]) throw new ErrorDeUso(`'epoca' puede ser: ${Object.keys(EPOCAS).join(", ")}.`);
  }
  if (args.sin_alergenos != null) {
    const lista = Array.isArray(args.sin_alergenos) ? args.sin_alergenos : [args.sin_alergenos];
    f.free = lista.map((a) => {
      const k = ALERGENOS[normal(a)] || (app().FREE_KEYS.includes(normal(a)) ? normal(a) : null);
      if (!k) throw new ErrorDeUso(`'${a}' no es un alérgeno que la app revise. Opciones: ${Object.keys(ALERGENOS).join(", ")}.`);
      return k;
    });
  }
  app().ponerFiltros(f);
  return f;
}

/* ── Definición de las herramientas ── */
const IDIOMA = { type: "string", enum: ["es", "en"], default: "es", description: "Idioma de la respuesta: es (español de Puerto Rico) o en (inglés)" };
const FILTROS = {
  categoria: { type: "string", description: "Clave o nombre de la categoría, por ejemplo 'arroces', 'Postres' (opcional; ver 'categorias')" },
  max_minutos: { type: "integer", minimum: 1, description: "Tiempo total máximo, con esperas de nevera, adobo o reposo (opcional)" },
  max_calorias: { type: "integer", minimum: 1, description: "Calorías máximas por porción (opcional)" },
  dificultad: { type: "string", enum: ["facil", "intermedia", "elaborada"], description: "Opcional" },
  dieta: { type: "string", enum: ["vegetariana", "vegana"], description: "Opcional" },
  sin_alergenos: { type: "array", items: { type: "string" }, description: "Alérgenos a evitar: gluten, leche, huevo, pescado, crustaceos, moluscos, mani, nueces, soya, ajonjoli" },
  epoca: { type: "string", enum: Object.keys(EPOCAS), description: "Época del año en que se acostumbra (opcional)" }
};
const SOLO_LECTURA = { readOnlyHint: true, openWorldHint: false };
const HERRAMIENTAS = [
  {
    name: "buscar_recetas",
    title: "Buscar recetas",
    description: "Busca en las 1,428 recetas de cocina puertorriqueña de Recetarios de Aquí con el mismo buscador de la app: "
      + "por nombre, ingrediente o idea ('postre sin huevo', 'algo para Navidad', 'arroz con polo'), en español o inglés, "
      + "con sinónimos y errores de escritura. Se puede combinar con los filtros de la app (tiempo, calorías, dificultad, "
      + "dieta, alérgenos, época, categoría). Sin texto, lista las recetas que cumplen los filtros.",
    inputSchema: { type: "object", properties: {
      texto: { type: "string", description: "Lo que se busca (opcional si se usan filtros)" }, ...FILTROS, idioma: IDIOMA,
      limite: { type: "integer", minimum: 1, maximum: MAX_RESULTADOS, default: 10 } } },
    annotations: SOLO_LECTURA
  },
  {
    name: "ver_receta",
    title: "Ver una receta completa",
    description: "Una receta completa: ingredientes (ajustados a las porciones pedidas), pasos, tiempos, dificultad, "
      + "estimación nutricional por porción (con datos del USDA), alérgenos con sus sustitutos, alertas y manejo seguro, "
      + "con qué combina (salsas), palabras del glosario boricua y el enlace a su página.",
    inputSchema: { type: "object", properties: {
      id: { type: "string", description: "El id de la receta (por ejemplo 'arroz-con-gandules') o su nombre" },
      porciones: { type: "integer", minimum: 1, maximum: 200, description: "Para cuántas personas (opcional; si no, las de la receta)" },
      idioma: IDIOMA }, required: ["id"] },
    annotations: SOLO_LECTURA
  },
  {
    name: "que_cocino_con",
    title: "¿Qué tengo en la nevera?",
    description: "Recetas que se pueden hacer con los ingredientes que la persona tiene (como '¿Qué tengo en la nevera?' de la "
      + "app). Por defecto busca recetas que usen todos; con 'cualquiera' basta uno. Dice qué le falta a cada receta "
      + "(sin contar sal, pimienta, aceite, agua ni lo opcional). Acepta los mismos filtros que 'buscar_recetas'.",
    inputSchema: { type: "object", properties: {
      ingredientes: { type: "array", minItems: 1, maxItems: 8, items: { type: "string" }, description: "Por ejemplo ['pollo', 'papa', 'cilantro']" },
      cualquiera: { type: "boolean", default: false, description: "true: basta con que use uno de los ingredientes" },
      ...FILTROS, idioma: IDIOMA, limite: { type: "integer", minimum: 1, maximum: MAX_RESULTADOS, default: 10 } }, required: ["ingredientes"] },
    annotations: SOLO_LECTURA
  },
  {
    name: "categorias",
    title: "Categorías del recetario",
    description: "Las 24 categorías del recetario con su clave, nombre y cuántas recetas tiene cada una, y sus familias "
      + "(por ejemplo, en Postres: flanes, tembleques…). Con 'categoria' da sólo esa, con las recetas de cada familia.",
    inputSchema: { type: "object", properties: { categoria: FILTROS.categoria, idioma: IDIOMA } },
    annotations: SOLO_LECTURA
  },
  {
    name: "de_temporada",
    title: "De temporada en la isla",
    description: "Frutas, viandas y vegetales de temporada en Puerto Rico en un mes (calendario aproximado de cosecha), "
      + "cuántas recetas usa cada uno, y la época del año (Navidad, Cuaresma, verano…) con recetas que se acostumbran.",
    inputSchema: { type: "object", properties: {
      mes: { type: "integer", minimum: 1, maximum: 12, description: "1 = enero … 12 = diciembre (opcional; si no, el mes de hoy)" },
      idioma: IDIOMA, limite: { type: "integer", minimum: 1, maximum: 30, default: 8, description: "Recetas de la época que se muestran" } } },
    annotations: SOLO_LECTURA
  },
  {
    name: "glosario",
    title: "Glosario de la cocina boricua",
    description: "Qué quieren decir las palabras de la cocina puertorriqueña que usan las recetas (sofrito, recao, caldero, "
      + "pilón, queso de papa, viandas…) y con qué se sustituyen fuera de Puerto Rico. Sin 'palabra', da el glosario completo.",
    inputSchema: { type: "object", properties: { palabra: { type: "string", description: "Opcional, por ejemplo 'recao'" }, idioma: IDIOMA } },
    annotations: SOLO_LECTURA
  }
];

/* ── Herramientas ── */
function hBuscarRecetas(args) {
  const x = app(), lang = idiomaDe(args);
  const texto = String(args.texto ?? "").trim().slice(0, 100);
  const cat = args.categoria ? categoria(args.categoria) : null;
  const f = filtros(args);
  const usados = Object.keys(f).length > 0;
  if (!texto && !cat && !usados) throw new ErrorDeUso("Indique 'texto' o al menos un filtro (categoria, max_minutos, dieta…).");
  let s = null;
  if (texto) {
    s = x.smartSearch(texto, { isQuick: x.isQuick, lang });
    if (!s) return { busqueda: texto, total: 0, recetas: [], nota: "Esa búsqueda sólo tiene palabras que no dicen qué buscar; pruebe con un ingrediente o un plato." };
  }
  let lista = x.recipes.filter((r) => (!cat || r.category === cat) && (!s || s.scores.has(r.id)) && x.advOk(r));
  lista = s ? lista.sort((a, b) => s.scores.get(b.id) - s.scores.get(a.id)) : lista.sort((a, b) => a.name[lang].localeCompare(b.name[lang], lang));
  return {
    busqueda: texto || null,
    entendido: s ? { busca: s.terms.map((t) => t.text), sin: s.excludes.map((e) => e.text), ideas: s.ideas.map((i) => i.label[lang]),
      corregido: s.corrections.length ? s.corrections.map((c) => `${c.from} → ${c.to}`) : null,
      parcial: s.partial ? "Ninguna receta tiene todas las palabras: salen las que tienen alguna." : null } : null,
    total: lista.length,
    recetas: lista.slice(0, limite(args, 10, MAX_RESULTADOS)).map((r) => ficha(r, lang))
  };
}

function hVerReceta(args) {
  const x = app(), lang = idiomaDe(args);
  const r = receta(args.id ?? "");
  let porciones = r.servings;
  if (args.porciones != null) {
    porciones = parseInt(args.porciones, 10);
    if (!(porciones >= 1 && porciones <= 200)) throw new ErrorDeUso("'porciones' debe ser un número entero de 1 a 200.");
  }
  const factor = porciones / r.servings;
  const escalar = (linea) => {
    const lead = x.parseLead(linea);
    if (!lead || factor === 1) return linea;
    return x.formatQty(lead.value * factor) + (lead.to ? `-${x.formatQty(lead.to * factor)}` : "") + linea.slice(lead.length);
  };
  const e = x.estimateNutrition(r);
  const a = x.getAdvisories(r);
  const at = x.ADVICE_TEXT[lang];
  x.ponerIdioma(lang);
  const glosario = x.GLOSSARY.filter((g) => g.rx.test(normal([r.name[lang], ...r.ingredients[lang], ...r.steps[lang]].join(" "))))
    .map((g) => ({ palabra: g[lang][0], que_es: g[lang][1] }));
  x.ponerIdioma("es");
  const fams = x.RECIPE_FAMILIES[r.category];
  const redondo = (v, d = 0) => Math.round(v * 10 ** d) / 10 ** d;
  return {
    id: r.id, nombre: r.name[lang], categoria: x.translations[lang].categories[r.category],
    familia: fams ? fams[x.recipeFamily(r)][1][lang] : null,
    tiempo: tiempo(r, lang), dificultad: nivel(r, lang),
    porciones, porciones_de_la_receta: r.servings,
    nota_porciones: factor !== 1 ? "Las cantidades del principio de cada línea se ajustaron; revise a gusto sal, especias y tiempos de cocción." : null,
    ingredientes: r.ingredients[lang].map(escalar),
    pasos: r.steps[lang],
    nutricion_por_porcion: e.counted ? {
      calorias: Math.round(e.per.kcal), proteina_g: redondo(e.per.p, 1), carbohidratos_g: redondo(e.per.c, 1), azucares_g: redondo(e.per.s, 1),
      fibra_g: redondo(e.per.fib, 1), grasa_g: redondo(e.per.fat, 1), grasa_saturada_g: redondo(e.per.sat, 1), sodio_mg: Math.round(e.per.na),
      colesterol_mg: Math.round(e.per.chol), alcohol_g: e.alcohol ? redondo(e.alcohol, 1) : undefined,
      ingredientes_contados: `${e.counted} de ${e.measurable}`,
      nota: "Estimación a partir de los ingredientes (valores del USDA FoodData Central), no un análisis de laboratorio."
    } : null,
    alergenos: a.allergens.map((al) => ({ alergeno: x.allergenLabel(al, lang), en_ingredientes: al.items.map((i) => r.ingredients[lang][i]),
      sustitutos: x.getSubstitutes(r, al).map((t) => (typeof t === "string" ? t : t[lang])) })),
    alertas: a.alerts.map((al) => { const v = at.alerts[al.key]; return { nivel: al.level, texto: typeof v === "function" ? v(...al.args) : v }; }),
    manejo_seguro: a.tips.map((k) => at.tips[k]),
    combina_con: x.getPairings(r).map((p) => (typeof p.label === "string" ? p.label : p.label[lang])),
    glosario,
    aviso: at.note,
    enlace: enlace(r)
  };
}

function hQueCocinoCon(args) {
  const x = app(), lang = idiomaDe(args);
  const tengo = (Array.isArray(args.ingredientes) ? args.ingredientes : [args.ingredientes])
    .map((i) => String(i ?? "").trim().slice(0, 40)).filter(Boolean);
  if (!tengo.length) throw new ErrorDeUso("Falta 'ingredientes': una lista como ['pollo', 'papa', 'cilantro'].");
  if (tengo.length > 8) throw new ErrorDeUso("Máximo 8 ingredientes (igual que en la app).");
  const cat = args.categoria ? categoria(args.categoria) : null;
  filtros(args, { have: tengo.map((i) => x.nutriNorm(i)), haveAny: Boolean(args.cualquiera) });
  x.ponerIdioma(lang);
  const lista = x.advSort(x.recipes.filter((r) => (!cat || r.category === cat) && x.advOk(r)));
  const salida = lista.slice(0, limite(args, 10, MAX_RESULTADOS)).map((r) => {
    const falta = x.haveMissing(r);
    return { ...ficha(r, lang), usa: x.haveCount(r).hit, le_falta: falta };
  });
  x.ponerIdioma("es");
  return { tengo, modo: args.cualquiera ? "usa al menos uno" : "usa todos", total: lista.length, recetas: salida,
    nota: lista.length ? null : "Ninguna receta usa todo eso junto: pruebe con 'cualquiera': true o con menos ingredientes." };
}

function hCategorias(args) {
  const x = app(), lang = idiomaDe(args);
  const cuenta = (cat) => x.recipes.filter((r) => r.category === cat).length;
  const familias = (cat, conRecetas) => (x.RECIPE_FAMILIES[cat] || []).map((f, i) => {
    const rs = x.recipes.filter((r) => r.category === cat && x.recipeFamily(r) === i);
    const o = { familia: f[1][lang], recetas: rs.length };
    if (conRecetas) o.lista = rs.map((r) => ({ id: r.id, nombre: r.name[lang] })).sort((a, b) => a.nombre.localeCompare(b.nombre, lang));
    return o;
  });
  if (args.categoria) {
    const cat = categoria(args.categoria);
    return { clave: cat, nombre: x.translations[lang].categories[cat], recetas: cuenta(cat), familias: familias(cat, true) };
  }
  return { total_recetas: x.recipes.length, categorias: x.categoryOrder.map((cat) => ({
    clave: cat, nombre: x.translations[lang].categories[cat], recetas: cuenta(cat), familias: familias(cat, false).map((f) => `${f.familia} (${f.recetas})`) })) };
}

function hDeTemporada(args) {
  const x = app(), lang = idiomaDe(args);
  const hoy = new Date();
  let mes = hoy.getMonth() + 1;
  if (args.mes != null) {
    mes = parseInt(args.mes, 10);
    if (!(mes >= 1 && mes <= 12)) throw new ErrorDeUso("'mes' va de 1 (enero) a 12 (diciembre).");
  }
  const nombreMes = new Date(2026, mes - 1, 1).toLocaleDateString(lang === "es" ? "es-PR" : "en-US", { month: "long" });
  const item = (p) => ({ nombre: p[lang], recetas: x.produceRecipes(p) });
  // La época de los planes (plans.js, autoSeason) para el día 15 de ese mes (o hoy, si es este mes).
  const fecha = args.mes != null && mes !== hoy.getMonth() + 1 ? new Date(hoy.getFullYear(), mes - 1, 15) : hoy;
  const epoca = x.autoSeason(fecha);
  const recetasEpoca = epoca === "todo" ? [] : x.recipes.filter((r) => x.seasonsOf(r).includes(epoca));
  return {
    mes: nombreMes,
    de_temporada: x.PR_PRODUCE.filter((p) => p.m !== "all" && p.m.includes(mes)).map(item),
    todo_el_ano: x.PR_PRODUCE.filter((p) => p.m === "all").map(item),
    nota: "Calendario aproximado de la cosecha típica en la isla; cambia con el año, la lluvia y la zona.",
    epoca: epoca === "todo" ? null : { clave: epoca, nombre: EPOCAS[epoca], total_recetas: recetasEpoca.length,
      ejemplos: recetasEpoca.slice().sort((a, b) => (a.id < b.id ? -1 : 1)).filter((_, i, l) => i % Math.max(1, Math.floor(l.length / limite(args, 8, 30))) === 0)
        .slice(0, limite(args, 8, 30)).map((r) => ficha(r, lang)) }
  };
}

function hGlosario(args) {
  const x = app(), lang = idiomaDe(args);
  const q = normal(args.palabra);
  const todas = x.GLOSSARY.map((g) => ({ clave: g.key, palabra: g[lang][0], que_es: g[lang][1] }));
  if (!q) return { total: todas.length, palabras: todas };
  const hallado = x.GLOSSARY.filter((g) => g.rx.test(q) || normal(g.es[0]).includes(q) || normal(g.en[0]).includes(q) || g.key.includes(q.replace(/\s+/g, "-")))
    .map((g) => ({ clave: g.key, palabra: g[lang][0], que_es: g[lang][1] }));
  if (!hallado.length) return { palabra: args.palabra, total: 0, palabras: [], nota: `'${args.palabra}' no está en el glosario. Tiene: ${todas.map((t) => t.palabra).join(", ")}.` };
  return { palabra: args.palabra, total: hallado.length, palabras: hallado };
}

const FUNCIONES = { buscar_recetas: hBuscarRecetas, ver_receta: hVerReceta, que_cocino_con: hQueCocinoCon,
  categorias: hCategorias, de_temporada: hDeTemporada, glosario: hGlosario };

/* ── Protocolo (JSON-RPC 2.0) ── */
/** Procesa un mensaje MCP y devuelve la respuesta, o null si era una notificación. */
function responder(mensaje, version) {
  if (!mensaje || typeof mensaje !== "object" || Array.isArray(mensaje) || mensaje.jsonrpc !== "2.0" || typeof mensaje.method !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Mensaje JSON-RPC no válido" } };
  }
  const { method: metodo, id } = mensaje;
  if (id === undefined || id === null) return null; // notificación (por ejemplo notifications/initialized): no lleva respuesta
  const params = mensaje.params || {};
  const ok = (result) => ({ jsonrpc: "2.0", id, result });

  if (metodo === "initialize") {
    const pedido = params.protocolVersion;
    return ok({
      protocolVersion: PROTOCOLOS.includes(pedido) ? pedido : PROTOCOLOS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: NOMBRE, title: "Recetarios de Aquí · Cocina Boricua", version },
      instructions: "Recetario de cocina tradicional puertorriqueña (recetariodeaqui.com), bilingüe. Sólo lectura. Las recetas son "
        + "versiones propias de la app. Para cocinar, use 'buscar_recetas' o 'que_cocino_con' y luego 'ver_receta' con el id. "
        + "La nutrición es una estimación y los alérgenos se deducen de los ingredientes: recomiende revisar etiquetas. "
        + "Responda en el idioma de la persona (idioma 'en' si habla inglés) y dé el enlace de la receta."
    });
  }
  if (metodo === "ping") return ok({});
  if (metodo === "tools/list") return ok({ tools: HERRAMIENTAS });
  if (metodo === "tools/call") {
    const nombre = params.name;
    const fn = FUNCIONES[nombre];
    if (!fn) return { jsonrpc: "2.0", id, error: { code: -32602, message: `Herramienta desconocida: ${nombre}` } };
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      const datos = fn(args);
      return ok({ content: [{ type: "text", text: JSON.stringify(datos, null, 1) }], structuredContent: datos, isError: false });
    } catch (e) {
      const texto = e instanceof ErrorDeUso ? e.message : `Error interno en '${nombre}': ${e.message}`;
      if (!(e instanceof ErrorDeUso)) process.stderr.write(`[mcp] ${nombre}: ${e.stack}\n`);
      return ok({ content: [{ type: "text", text: texto }], isError: true });
    } finally {
      if (X) { X.ponerFiltros({}); X.ponerIdioma("es"); } // la próxima llamada empieza limpia
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Método no disponible: ${metodo}` } };
}

/** La versión de la app (APP_VERSION de js/app.js), para serverInfo. */
function version() {
  const m = fs.readFileSync(path.join(ROOT, "js", "app.js"), "utf8").match(/const APP_VERSION = "([^"]+)"/);
  return m ? m[1] : "0";
}

module.exports = { HERRAMIENTAS, FUNCIONES, responder, version, app };
