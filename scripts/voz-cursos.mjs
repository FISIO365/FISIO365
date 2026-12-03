// Saca el texto de los cursos técnicos de School (fisio.html) para el asistente de llamadas.
// Uso: node scripts/voz-cursos.mjs  → escribe api/_voz_cursos.json (rehacerlo si cambian esos cursos)
import fs from 'node:fs'; import vm from 'node:vm';
const html = fs.readFileSync(new URL('../public/fisio.html', import.meta.url), 'utf8');
const CURSOS = [['MODS_BOMBA', 'Bomba diamagnética (CTU Mega20) · básico'], ['MODS_BOMBA_EXPERTO', 'Bomba diamagnética (CTU Mega20) · experto: radiofrecuencia/diatermia y protocolos'],
  ['MODS_ONDAS_BASICO', 'Ondas de choque · básico'], ['MODS_ONDAS', 'Ondas de choque · experto'], ['MODS_MEDKEY_BASICO', 'Medkey · básico'], ['MODS_MEDKEY', 'Medkey · experto'],
  ['MODS_SUELO_PELVICO_PROTOCOLO', 'Suelo pélvico']];
const trozo = nombre => { const i = html.search(new RegExp('const ' + nombre + '\\s*=')); if (i < 0) throw new Error('No encuentro ' + nombre);
  let j = html.indexOf('[', i), n = 0, k = j, q = null, esc = false;
  for (; k < html.length; k++) { const c = html[k]; if (esc) { esc = false; continue; } if (c === '\\') { esc = true; continue; }
    if (q) { if (c === q) q = null; continue; } if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '[') n++; else if (c === ']') { n--; if (!n) break; } }
  return html.slice(j, k + 1); };
const ctx = vm.createContext(new Proxy({}, { has: () => true, get: (t, p) => p === Symbol.unscopables ? undefined : (p in globalThis ? globalThis[p] : '') }));
const limpio = s => String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|div|h\d)>/gi, '\n').replace(/<li[^>]*>/gi, '• ').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
const out = [];
for (const [nombre, titulo] of CURSOS) {
  const M = vm.runInContext('(' + trozo(nombre) + ')', ctx); const partes = [`# ${titulo}`];
  M.forEach(m => { partes.push(`\n## ${limpio(m.t)}${m.sub ? ' — ' + limpio(m.sub) : ''}`);
    (m.cards || []).forEach(c => partes.push(`${c.ti ? limpio(c.ti) + ': ' : ''}${limpio(c.body)}`)); });
  out.push(partes.join('\n'));
}
// Glosario de School (términos técnicos)
const g = html.search(/const\s+GL\w*\s*=\s*\{/); if (g >= 0) { const a = html.indexOf('{', g); let n = 0, k = a, q = null, esc = false;
  for (; k < html.length; k++) { const c = html[k]; if (esc) { esc = false; continue; } if (c === '\\') { esc = true; continue; } if (q) { if (c === q) q = null; continue; } if (c === '"' || c === "'" || c === '`') { q = c; continue; } if (c === '{') n++; else if (c === '}') { n--; if (!n) break; } }
  try { const G = vm.runInContext('(' + html.slice(a, k + 1) + ')', ctx); out.push('# Glosario\n' + Object.values(G).filter(Array.isArray).map(([t, d]) => `${limpio(t)}: ${limpio(d)}`).join('\n')); } catch (e) { console.log('glosario:', e.message); } }
const texto = out.join('\n\n');
fs.writeFileSync(new URL('../api/_voz_cursos.json', import.meta.url), JSON.stringify({ texto }));
console.log('Cursos para el asistente:', texto.length, 'letras');
