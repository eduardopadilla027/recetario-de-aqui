/* Recetarios de Aquí · Servidor MCP por HTTP (función de Vercel, https://recetariodeaqui.com/mcp, v4.62). ARQUITECTURA.md §7.18.
 *
 * El mismo servidor que tools/mcp-servidor.js (stdio), pero en la web, para conectarlo por URL (conector remoto de
 * claude.ai o Claude Desktop, o `claude mcp add --transport http`). Usa responder() de tools/mcp-recetario.js: las
 * mismas 6 herramientas de SÓLO LECTURA. No pide cuenta ni toca Firebase ni datos de usuarios.
 *
 * Transporte "Streamable HTTP" de MCP, sin estado (no hay Mcp-Session-Id ni flujo SSE):
 *   POST  un mensaje JSON-RPC (o un lote) → 200 con la respuesta en JSON; si eran sólo notificaciones → 202 sin cuerpo.
 *   GET   → 405 (no hay mensajes del servidor por su cuenta).   OPTIONS → CORS.   DELETE → 405 (no hay sesión que cerrar).
 * Las recetas (js/) se cargan una vez por instancia; vercel.json las incluye en la función (functions.includeFiles).
 * Probarlo:
 *   curl -s https://recetariodeaqui.com/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
 *     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' */

const mcp = require("../tools/mcp-recetario.js");

const MAX_BYTES = 64 * 1024;
let VERSION = null;

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
}
const fallo = (res, http, code, message) => res.status(http).json({ jsonrpc: "2.0", id: null, error: { code, message } });

async function leerCuerpo(req) {
  if (req.body !== undefined && req.body !== null && typeof req.body !== "string" && !Buffer.isBuffer(req.body)) return req.body;
  let texto = typeof req.body === "string" ? req.body : Buffer.isBuffer(req.body) ? req.body.toString("utf8") : null;
  if (texto === null) {
    const partes = [];
    let n = 0;
    for await (const p of req) { n += p.length; if (n > MAX_BYTES) throw new RangeError("grande"); partes.push(p); }
    texto = Buffer.concat(partes).toString("utf8");
  }
  if (texto.length > MAX_BYTES) throw new RangeError("grande");
  return JSON.parse(texto);
}

module.exports = async (req, res) => {
  cors(res);
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return fallo(res, 405, -32000, "Use POST: este servidor MCP no abre flujos SSE ni sesiones.");
  }

  let mensaje;
  try {
    mensaje = await leerCuerpo(req);
  } catch (e) {
    return e instanceof RangeError ? fallo(res, 413, -32600, "Mensaje demasiado grande") : fallo(res, 400, -32700, "JSON no válido");
  }

  try {
    if (!VERSION) { mcp.app(); VERSION = mcp.version(); }
  } catch (e) {
    console.error("[mcp] No se pudieron cargar las recetas:", e);
    return fallo(res, 500, -32603, "No se pudieron cargar las recetas");
  }

  const lote = Array.isArray(mensaje) ? mensaje : [mensaje];
  if (!lote.length) return fallo(res, 400, -32600, "Lote vacío");
  const respuestas = lote.map((m) => mcp.responder(m, VERSION)).filter((r) => r !== null);
  if (!respuestas.length) return res.status(202).end(); // sólo notificaciones (por ejemplo notifications/initialized)
  return res.status(200).json(Array.isArray(mensaje) ? respuestas : respuestas[0]);
};
