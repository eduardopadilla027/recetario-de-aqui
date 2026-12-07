/* Recetarios de Aquí · Servidor MCP local (stdio), para Claude Code o Claude Desktop (v4.61). ARQUITECTURA.md §7.18.
 *
 * Lee las recetas de esta carpeta (js/) y ofrece 6 herramientas de SÓLO LECTURA (tools/mcp-recetario.js):
 * buscar_recetas, ver_receta, que_cocino_con, categorias, de_temporada y glosario. Sin paquetes: sólo Node.
 * Lo arranca el asistente; no hay que abrirlo a mano. Un mensaje JSON-RPC por línea en stdin y la respuesta
 * por línea en stdout (también acepta un lote: una lista de mensajes).
 *
 * Claude Code (una vez, desde cualquier carpeta):
 *   claude mcp add --scope user recetario -- node C:\Users\EDUARDOP\Desktop\cocine-a-gusto\tools\mcp-servidor.js
 * Claude Desktop (claude_desktop_config.json):
 *   "mcpServers": { "recetario": { "command": "node",
 *     "args": ["C:\\Users\\EDUARDOP\\Desktop\\cocine-a-gusto\\tools\\mcp-servidor.js"] } }
 * Probarlo a mano:
 *   echo {"jsonrpc":"2.0","id":1,"method":"tools/list"} | node tools/mcp-servidor.js */

const readline = require("readline");
const mcp = require("./mcp-recetario.js");

const VERSION = mcp.version();
const escribir = (r) => process.stdout.write(JSON.stringify(r) + "\n");

try {
  mcp.app(); // carga las recetas al arrancar para que la primera pregunta sea rápida
} catch (e) {
  process.stderr.write(`[mcp] No se pudieron cargar las recetas: ${e.stack}\n`);
  process.exit(1);
}

const entrada = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
entrada.on("line", (linea) => {
  linea = linea.trim();
  if (!linea) return;
  let mensaje;
  try {
    mensaje = JSON.parse(linea);
  } catch {
    escribir({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON no válido" } });
    return;
  }
  const lote = Array.isArray(mensaje) ? mensaje : [mensaje];
  if (!lote.length) { escribir({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Lote vacío" } }); return; }
  const respuestas = lote.map((m) => mcp.responder(m, VERSION)).filter((r) => r !== null);
  if (!respuestas.length) return; // sólo notificaciones
  if (Array.isArray(mensaje)) escribir(respuestas);
  else respuestas.forEach(escribir);
});
entrada.on("close", () => process.exit(0));
