// ── Gastos (facturas recibidas) y banco (extractos y conciliación) ──
// Gastos: cada factura de proveedor con su IVA soportado, su retención, la cuenta que lo paga y el archivo (foto o PDF).
// La IA lee la factura y rellena los datos; se revisan y se guardan.
// Banco: se importa el extracto de cada cuenta (Norma 43, Excel o CSV; se lee en el navegador y llegan los movimientos ya limpios).
// Cada movimiento se concilia con un gasto, una o varias facturas (p. ej. la liquidación del TPV) o se marca como «no hace falta».
const crypto = require('crypto');
const PG = require('./_pg');
const FACX = require('./_facturacion');

const SQL = `
create table if not exists fac_gastos (id text primary key, actividad text not null default 'principal', fecha date not null, proveedor jsonb not null default '{}'::jsonb, numero text, categoria text, concepto text, impuestos jsonb not null default '[]'::jsonb, base numeric(12,2) not null default 0, cuota numeric(12,2) not null default 0, irpf_tipo numeric(5,2) not null default 0, irpf numeric(12,2) not null default 0, total numeric(12,2) not null default 0, cuenta text, pago jsonb not null default '{}'::jsonb, archivo jsonb, a_nombre jsonb, nota text, por text, creado timestamptz not null default now(), modificado timestamptz not null default now());
create index if not exists fac_gastos_fecha on fac_gastos (actividad, fecha);
alter table fac_gastos add column if not exists comun boolean not null default false;
alter table fac_gastos add column if not exists isp text not null default '';
alter table fac_gastos add column if not exists isp_cuota numeric(12,2) not null default 0;
alter table fac_gastos add column if not exists moneda text not null default 'EUR';
alter table fac_gastos add column if not exists importe_moneda numeric(12,2);
alter table fac_gastos add column if not exists moneda_ok boolean not null default false;
alter table fac_gastos add column if not exists cada int not null default 0;
create table if not exists fac_movimientos (id text primary key, cuenta text not null, fecha date not null, fvalor date, concepto text not null default '', importe numeric(12,2) not null, saldo numeric(12,2), huella text not null unique, estado text not null default 'pendiente', enlaces jsonb not null default '[]'::jsonb, nota text, importado timestamptz not null default now(), conciliado timestamptz);
create index if not exists fac_movimientos_cuenta on fac_movimientos (cuenta, fecha)
;
alter table fac_movimientos add column if not exists aviso text;
alter table fac_movimientos add column if not exists pedida date
`;
const ini = { p: null };
async function db() { const D = await FACX.db(); if (!ini.p) ini.p = (async () => { for (const s of SQL.split(/;\s*\n/).map(x => x.trim()).filter(Boolean)) await D.query(s); })().catch(e => { ini.p = null; throw e; }); await ini.p; return D; }
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const isoMad = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(d || new Date());
const esFecha = f => /^\d{4}-\d{2}-\d{2}$/.test(String(f || ''));
const nuevoId = p => p + crypto.randomBytes(8).toString('hex');
const txt = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);

// Categorías (las que no llevan factura no salen como «falta la factura»)
const CATEGORIAS = ['Alquiler', 'Suministros', 'Material', 'Software', 'Marketing', 'Asesoría', 'Seguros', 'Colaboradores', 'Nóminas', 'Seguridad Social', 'Impuestos', 'Comisiones bancarias', 'Formación', 'Mantenimiento', 'Equipamiento', 'Otros'];
const SIN_DOC = new Set(['Nóminas', 'Seguridad Social', 'Impuestos', 'Comisiones bancarias']);

// ── Cuentas del banco (las elige dirección: «SL», «Nora 1»…) ──
async function cuentas() { const D = await db(); const r = (await D.query(`select v from fac_config where k='cuentas'`)).rows[0]; return Array.isArray(r && r.v) ? r.v : []; }
async function guardarCuentas(L) { const D = await db();
  const v = (Array.isArray(L) ? L : []).slice(0, 30).map(c => ({ id: /^[a-z0-9]{3,20}$/.test(c.id || '') ? c.id : 'cta' + crypto.randomBytes(4).toString('hex'), nombre: txt(c.nombre, 60), iban: txt(c.iban, 40).toUpperCase().replace(/\s+/g, ' '), actividad: txt(c.actividad, 40) || 'principal' })).filter(c => c.nombre);
  await D.query(`insert into fac_config(k,v) values('cuentas',$1::jsonb) on conflict (k) do update set v=excluded.v, modificado=now()`, [JSON.stringify(v)]); return v; }

// ── Cómo se desgrava el IVA de los gastos (lo dice la gestoría) ──
// general: todo el IVA soportado se deduce al % de prorrata · sectores: lo de la actividad con IVA al 100 %, lo de la exenta nada y lo común a prorrata
// pct: el provisional del año (el definitivo del año anterior); vacío = se calcula con las facturas del año
async function ivaReg() { const D = await db(); const v = ((await D.query(`select v from fac_config where k='iva_reg'`)).rows[0] || {}).v || {}; return { modo: v.modo === 'general' ? 'general' : 'sectores', pct: v.pct == null || v.pct === '' ? null : Math.max(0, Math.min(100, Number(v.pct) || 0)) }; }
async function guardarIvaReg(o) { const D = await db(); const v = { modo: o.modo === 'general' ? 'general' : 'sectores', pct: o.pct == null || o.pct === '' ? null : Math.max(0, Math.min(100, Math.round(Number(o.pct) || 0))) };
  await D.query(`insert into fac_config(k,v) values('iva_reg',$1::jsonb) on conflict (k) do update set v=excluded.v, modificado=now()`, [JSON.stringify(v)]); return v; }
// ── Gastos ──
// isp: proveedor de fuera de España ('ue' o 'fuera'): la factura viene sin IVA y la empresa se lo repercute y soporta a sí misma (21 %)
function calcGasto(g) {
  if (g.isp === 'ue' || g.isp === 'fuera') { const base = r2((Array.isArray(g.impuestos) ? g.impuestos : []).reduce((t, x) => t + r2(x.base) + r2(x.cuota), 0));
    const irpf_tipo = Math.max(0, Math.min(50, Number(g.irpf_tipo) || 0)), irpf = r2(base * irpf_tipo / 100);
    return { impuestos: base ? [{ tipo: 0, base, cuota: 0 }] : [], base, cuota: 0, irpf_tipo, irpf, total: r2(base - irpf), isp: g.isp, isp_cuota: r2(base * 0.21) }; }
  // Cada línea puede llevar su retención (alquiler con IRPF + suplidos sin él): «irpf» es el % de esa línea
  const porLinea = (Array.isArray(g.impuestos) ? g.impuestos : []).some(x => x && x.irpf != null && x.irpf !== '');
  const imp = (Array.isArray(g.impuestos) ? g.impuestos : []).map(x => { const base = r2(x.base), tipo = Math.max(0, Math.min(100, Number(x.tipo) || 0)), o = { tipo, base, cuota: x.cuota != null && x.cuota !== '' ? r2(x.cuota) : r2(base * tipo / 100) }; if (porLinea) o.irpf = Math.max(0, Math.min(50, Number(x.irpf) || 0)); return o; }).filter(x => x.base || x.cuota);
  const base = r2(imp.reduce((t, x) => t + x.base, 0)), cuota = r2(imp.reduce((t, x) => t + x.cuota, 0));
  let irpf_tipo = Math.max(0, Math.min(50, Number(g.irpf_tipo) || 0)), irpf = g.irpf != null && g.irpf !== '' ? r2(g.irpf) : r2(base * irpf_tipo / 100);
  if (porLinea) { irpf = r2(imp.reduce((t, x) => t + r2(x.base * x.irpf / 100), 0)); const T = [...new Set(imp.filter(x => x.base).map(x => x.irpf))]; irpf_tipo = T.length ? Math.max(...T) : 0; } // con varios, el principal (el que se propone la próxima vez)
  return { impuestos: imp, base, cuota, irpf_tipo, irpf, total: r2(base + cuota - irpf), isp: '', isp_cuota: 0 };
}
const provLimpio = p => { p = p || {}; return { nombre: txt(p.nombre, 160), nif: txt(p.nif, 30).toUpperCase().replace(/[^A-Z0-9]/g, ''), direccion: txt(p.direccion, 300) }; };
async function guardarGasto(o) {
  // Importes que llegan en su moneda (no se pudo sacar el cambio en el navegador): se pasan aquí a euros
  if (o.en_moneda && o.moneda && o.moneda !== 'EUR') { const cb = await cambio(o.moneda, o.fecha); if (cb) o = { ...o, impuestos: (o.impuestos || []).map(x => ({ ...x, base: r2(Number(x.base) * cb.tasa), cuota: r2(Number(x.cuota) * cb.tasa) })) }; }
  const D = await db(), c = calcGasto(o), prov = provLimpio(o.proveedor);
  if (!prov.nombre) throw new Error('Pon el proveedor');
  if (!c.total && !c.base) throw new Error('Pon el importe');
  const fecha = esFecha(o.fecha) ? o.fecha : isoMad(), cat = CATEGORIAS.includes(o.categoria) ? o.categoria : 'Otros';
  const pago = o.pago && o.pago.estado === 'pendiente' ? { estado: 'pendiente', vence: esFecha(o.pago.vence) ? o.pago.vence : null } : { estado: 'pagado', fecha: esFecha((o.pago || {}).fecha) ? o.pago.fecha : fecha, mov: (o.pago || {}).mov || null };
  const archivo = o.archivo && o.archivo.url ? { url: txt(o.archivo.url, 300), nombre: txt(o.archivo.nombre, 160), tipo: txt(o.archivo.tipo, 80) } : null;
  const aNombre = o.a_nombre && (o.a_nombre.nombre || o.a_nombre.nif) ? { nombre: txt(o.a_nombre.nombre, 160), nif: txt(o.a_nombre.nif, 30).toUpperCase() } : null;
  const mon = /^[A-Z]{3}$/.test(o.moneda || '') ? o.moneda : 'EUR', imon = mon !== 'EUR' && isFinite(Number(o.importe_moneda)) && Number(o.importe_moneda) ? r2(o.importe_moneda) : null;
  const vals = [txt(o.actividad, 40) || 'principal', fecha, prov, txt(o.numero, 60) || null, cat, txt(o.concepto, 300) || null, JSON.stringify(c.impuestos), c.base, c.cuota, c.irpf_tipo, c.irpf, c.total, txt(o.cuenta, 30) || null, pago, archivo, aNombre, txt(o.nota, 1000) || null,
    !!o.comun, c.isp, c.isp_cuota, mon, imon, [0, 1, 2, 3, 6, 12].includes(+o.cada) ? +o.cada : 0];
  if (o.id) { const ya = (await D.query(`select pago from fac_gastos where id=$1`, [o.id])).rows[0]; if (!ya) throw new Error('No encuentro ese gasto');
    if ((ya.pago || {}).mov && pago.estado === 'pagado') pago.mov = ya.pago.mov; // la conciliación se mantiene
    vals[13] = pago;
    await D.query(`update fac_gastos set actividad=$2, fecha=$3, proveedor=$4, numero=$5, categoria=$6, concepto=$7, impuestos=$8, base=$9, cuota=$10, irpf_tipo=$11, irpf=$12, total=$13, cuenta=$14, pago=$15, archivo=coalesce($16, archivo), a_nombre=$17, nota=$18, comun=$19, isp=$20, isp_cuota=$21, moneda=$22, importe_moneda=$23, cada=$24, modificado=now() where id=$1`, [o.id, ...vals]);
    return { id: o.id }; }
  const id = nuevoId('gas');
  await D.query(`insert into fac_gastos(id,actividad,fecha,proveedor,numero,categoria,concepto,impuestos,base,cuota,irpf_tipo,irpf,total,cuenta,pago,archivo,a_nombre,nota,comun,isp,isp_cuota,moneda,importe_moneda,cada,por) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`, [id, ...vals, txt(o.por, 60) || null]);
  return { id };
}
const gastoFila = g => { ['base', 'cuota', 'irpf', 'irpf_tipo', 'total', 'isp_cuota'].forEach(k => { g[k] = Number(g[k]); }); g.falta = !g.archivo && !SIN_DOC.has(g.categoria); return g; };
async function gastos(f) { const D = await db(); const p = [f.actividad || 'principal'], w = ["($1='todo' or actividad=$1 or comun)"]; // 'todo' = toda la empresa
  if (esFecha(f.desde)) { p.push(f.desde); w.push(`fecha>=$${p.length}`); } if (esFecha(f.hasta)) { p.push(f.hasta); w.push(`fecha<=$${p.length}`); }
  if (f.categoria) { p.push(f.categoria); w.push(`categoria=$${p.length}`); }
  if (f.q) { p.push('%' + String(f.q).toLowerCase() + '%'); w.push(`(lower(proveedor->>'nombre') like $${p.length} or lower(coalesce(numero,'')) like $${p.length} or lower(coalesce(concepto,'')) like $${p.length} or lower(coalesce(proveedor->>'nif','')) like $${p.length})`); }
  let L = (await D.query(`select *, fecha::text fecha from fac_gastos where ${w.join(' and ')} order by fac_gastos.fecha desc, creado desc limit 2000`, p)).rows.map(gastoFila);
  if (f.prov) L = L.filter(g => g.proveedor.nombre === f.prov);
  if (f.filtro === 'falta') L = L.filter(g => g.falta); else if (f.filtro === 'pendiente') L = L.filter(g => (g.pago || {}).estado === 'pendiente');
  return L; }
async function gasto(id) { const D = await db(); const g = (await D.query(`select *, fecha::text fecha from fac_gastos where id=$1`, [id])).rows[0]; return g ? gastoFila(g) : null; }
async function borrarGasto(id) { const D = await db();
  await D.tx(async q => { const g = (await q.query(`delete from fac_gastos where id=$1 returning pago`, [id])).rows[0]; const mov = g && (g.pago || {}).mov;
    if (mov) await q.query(`update fac_movimientos set estado='pendiente', enlaces='[]'::jsonb, conciliado=null where id=$1`, [mov]); }); }
// Proveedores ya usados (para autocompletar): el último gasto de cada uno manda (categoría, cuenta, IVA)
async function proveedores(actividad, q) { const D = await db(), t = '%' + String(q || '').trim().toLowerCase() + '%';
  return (await D.query(`select distinct on (lower(proveedor->>'nombre')) proveedor, categoria, cuenta, concepto, irpf_tipo::float irpf_tipo, (select coalesce(max((x->>'tipo')::numeric),0) from jsonb_array_elements(impuestos) x)::float iva, actividad, comun, isp, moneda, cada from fac_gastos where (actividad=$1 or comun) and (lower(proveedor->>'nombre') like $2 or lower(coalesce(proveedor->>'nif','')) like $2) order by lower(proveedor->>'nombre'), fecha desc limit 12`, [actividad || 'principal', t])).rows; }
// Repetidos: con nº de factura, mismo proveedor + mismo nº. Sin nº (tickets), mismo proveedor + mismo total + misma fecha.
// «exacto» = mismo proveedor, nº (o sin nº), total y fecha: es la misma factura → no se deja guardar
async function duplicado(o) { const D = await db(); const P = provLimpio(o.proveedor), num = txt(o.numero, 60);
  if (!P.nif && !P.nombre) return null;
  let tot = Number(o.total); if (!(tot > 0)) { try { tot = calcGasto(o).total; } catch (e) { tot = 0; } }
  const fecha = esFecha(o.fecha) ? o.fecha : null;
  const prov = `(($1<>'' and proveedor->>'nif'=$1) or lower(proveedor->>'nombre')=lower($2))`;
  let r;
  if (num) r = (await D.query(`select id, fecha::text fecha, total::float total, actividad, comun from fac_gastos where lower(coalesce(numero,''))=lower($3) and ${prov} and id<>coalesce($4,'') order by (abs(total-$5::numeric)<0.011) desc limit 1`, [P.nif, P.nombre, num, o.id || '', tot || 0])).rows[0];
  else if (tot > 0 && fecha) r = (await D.query(`select id, fecha::text fecha, total::float total, actividad, comun from fac_gastos where coalesce(numero,'')='' and ${prov} and abs(total-$3::numeric)<0.011 and fecha=$4::date and id<>coalesce($5,'') limit 1`, [P.nif, P.nombre, tot, fecha, o.id || ''])).rows[0];
  if (!r) return null;
  r.exacto = tot > 0 && Math.abs(r.total - tot) < 0.011 && (!fecha || r.fecha === fecha);
  return r; }

// Gastos que se repiten y aún no han llegado: el último de cada proveedor con «se repite» y fecha + periodo ya pasada (con 7 días de margen)
async function esperados(actividad, hoy) { const D = await db(); hoy = hoy || isoMad();
  const L = (await D.query(`select distinct on (lower(proveedor->>'nombre')) id, fecha::text fecha, proveedor, categoria, concepto, total::float total, cada, cuenta, actividad, comun, isp, moneda, irpf_tipo::float irpf_tipo, (select coalesce(max((x->>'tipo')::numeric),0) from jsonb_array_elements(impuestos) x)::float iva from fac_gastos where (actividad=$1 or comun) order by lower(proveedor->>'nombre'), fecha desc`, [actividad || 'principal'])).rows;
  return L.filter(g => g.cada > 0).map(g => { const [a, m, d] = g.fecha.split('-').map(Number), t = new Date(Date.UTC(a, m - 1 + g.cada, Math.min(d, 28))); return Object.assign(g, { toca: t.toISOString().slice(0, 10) }); })
    .filter(g => { const lim = new Date(Date.parse(g.toca) + 7 * 864e5).toISOString().slice(0, 10); return lim <= hoy; }).sort((a, b) => a.toca.localeCompare(b.toca)); }
// Proveedores: resumen por proveedor (del año) y cambiar el nombre o el NIF en todos sus gastos
async function listaProveedores(actividad, desde, hasta) { const D = await db();
  return (await D.query(`select proveedor->>'nombre' nombre, max(proveedor->>'nif') nif, count(*)::int n, sum(total)::float total, max(fecha)::text ultima, (array_agg(categoria order by fecha desc))[1] categoria, bool_or(cada>0) repite, bool_or(isp<>'') extranjero
    from fac_gastos where ($1='todo' or actividad=$1 or comun) and fecha between $2 and $3 group by proveedor->>'nombre' order by sum(total) desc`, [actividad || 'principal', esFecha(desde) ? desde : '2000-01-01', esFecha(hasta) ? hasta : '2099-12-31'])).rows; }
async function cambiarProveedor(de, a) { const D = await db(), P = provLimpio(a); if (!P.nombre) throw new Error('Pon el nombre');
  const r = await D.query(`update fac_gastos set proveedor = proveedor || $2::jsonb where proveedor->>'nombre'=$1`, [String(de || ''), JSON.stringify({ nombre: P.nombre, nif: P.nif })]); return r.rowCount; }
async function noRepite(id) { const D = await db(); await D.query(`update fac_gastos set cada=0 where id=$1`, [id]); }
// Guarda el archivo de la factura en el almacén (como los adjuntos de las fichas)
async function subirArchivo(b64, nombre, tipo) { const D = await db(); const buf = Buffer.from(String(b64 || ''), 'base64');
  if (!buf.length || buf.length > 4.2e6) throw new Error('El archivo es demasiado grande (máx. 4 MB)');
  if (!/^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/.test(tipo || '')) throw new Error('Sube una foto o un PDF');
  let a; await D.tx(async c => { a = await PG.guardarArchivo(c, buf, txt(nombre, 120) || 'factura', tipo); });
  return { url: a.url, nombre: a.filename, tipo: a.type }; }

// La IA lee la factura (foto o PDF) y devuelve los datos para rellenar el gasto
async function leerFactura(b64, tipo, emisor) {
  const K = process.env.ANTHROPIC_API_KEY; if (!K) throw new Error('Falta la clave de la IA');
  const doc = tipo === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } } : { type: 'image', source: { type: 'base64', media_type: /png|webp/.test(tipo) ? tipo : 'image/jpeg', data: b64 } };
  const pide = `Es una factura (o ticket) que ha recibido una empresa española${emisor && emisor.razon ? ` («${emisor.razon}», NIF ${emisor.nif})` : ''}. Saca los datos y responde SOLO con este JSON, sin texto alrededor:
{"proveedor":{"nombre":"quien emite la factura","nif":"","direccion":""},"a_nombre":{"nombre":"a quién va la factura","nif":""},"numero":"nº de factura","fecha":"AAAA-MM-DD","concepto":"qué es, en pocas palabras y en castellano","categoria":"una de: ${CATEGORIAS.join(', ')}","impuestos":[{"tipo":21,"base":0,"cuota":0}],"irpf_tipo":0,"irpf":0,"total":0,"moneda":"EUR","pais":"código ISO de 2 letras del país del proveedor (ES, IE, US…)","vence":"AAAA-MM-DD o vacío"}
"moneda" es la moneda en que están los importes de la factura: si llevan $ o pone USD es "USD", con £ "GBP", con CHF "CHF"; "EUR" solo si están en euros (que el proveedor sea de fuera no cambia la moneda: mira el símbolo de los importes). Los importes, tal cual salen en la factura, en su moneda.
Una entrada en "impuestos" por cada tipo de IVA (0 si no lleva IVA o es exenta: tipo 0, base = importe). Importes con punto decimal. Si algo no aparece, déjalo vacío o 0.`;
  let ult;
  for (const model of ['claude-sonnet-4-5', 'claude-haiku-4-5-20251001']) {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': K, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 1200, messages: [{ role: 'user', content: [doc, { type: 'text', text: pide }] }] }) }).then(x => x.json()).catch(e => ({ error: { message: e.message } }));
    if (r.error) { ult = r.error.message; continue; }
    const t = ((r.content || []).find(x => x.type === 'text') || {}).text || '', m = t.match(/\{[\s\S]*\}/);
    if (!m) { ult = 'No se entiende la respuesta'; continue; }
    try { const j = JSON.parse(m[0]); if (!CATEGORIAS.includes(j.categoria)) j.categoria = 'Otros'; if (!esFecha(j.fecha)) j.fecha = ''; return j; } catch (e) { ult = 'No se entiende la respuesta'; }
  }
  throw new Error('No he podido leer la factura' + (ult ? ' (' + String(ult).slice(0, 80) + ')' : ''));
}

// Nóminas: el PDF del gestor con todas las del mes → una lista (quién, mes, líquido que se le paga)
async function leerNominas(b64) {
  const K = process.env.ANTHROPIC_API_KEY; if (!K) throw new Error('Falta la clave de la IA');
  const pide = `Es un PDF con una o varias nóminas de una empresa española. Saca cada nómina y responde SOLO con este JSON, sin texto alrededor:
{"nominas":[{"nombre":"nombre y apellidos del trabajador","mes":"AAAA-MM (periodo de la nómina)","liquido":0,"bruto":0}]}
"liquido" = líquido a percibir (lo que se le transfiere). Importes con punto decimal. Una entrada por nómina, sin repetir.`;
  let ult;
  for (const model of ['claude-sonnet-4-5', 'claude-haiku-4-5-20251001']) {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': K, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 3000, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } }, { type: 'text', text: pide }] }] }) }).then(x => x.json()).catch(e => ({ error: { message: e.message } }));
    if (r.error) { ult = r.error.message; continue; }
    const t = ((r.content || []).find(x => x.type === 'text') || {}).text || '', m = t.match(/\{[\s\S]*\}/);
    if (!m) { ult = 'No se entiende la respuesta'; continue; }
    try { const L = (JSON.parse(m[0]).nominas || []).map(x => ({ nombre: txt(x.nombre, 80), mes: /^\d{4}-\d{2}$/.test(x.mes || '') ? x.mes : '', liquido: Math.round((+x.liquido || 0) * 100) / 100, bruto: Math.round((+x.bruto || 0) * 100) / 100 })).filter(x => x.nombre && x.liquido > 0); if (L.length) return L; ult = 'No encuentro nóminas'; } catch (e) { ult = 'No se entiende la respuesta'; }
  }
  throw new Error('No he podido leer las nóminas' + (ult ? ' (' + String(ult).slice(0, 80) + ')' : ''));
}
// Cada nómina con su transferencia del banco sin conciliar: mismo importe, desde el mes de la nómina hasta unos dos meses y medio después
async function casarNominas(L) { const D = await db(), usados = new Set();
  for (const n of L) { n.mov = null; if (!n.mes) continue;
    const desde = n.mes + '-01', hasta = new Date(Date.parse(desde) + 76 * 864e5).toISOString().slice(0, 10);
    const R = (await D.query(`select id, cuenta, fecha::text fecha, concepto, importe::float importe from fac_movimientos where estado='pendiente' and importe<0 and abs(abs(importe)-$1)<0.015 and fecha>=$2 and fecha<=$3 order by fecha`, [n.liquido, desde, hasta])).rows.filter(m => !usados.has(m.id));
    // Si hay varias del mismo importe, la que lleva su nombre en el concepto
    const pal = normCon(n.nombre).split(' ').filter(w => w.length > 2);
    const m = R.find(x => pal.some(w => normCon(x.concepto).includes(w))) || R[0];
    if (m) { usados.add(m.id); n.mov = m; } }
  return L; }

// ── Banco: movimientos ──
const normCon = s => String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
async function importar(cuenta, movs) {
  const D = await db(); if (!(await cuentas()).some(c => c.id === cuenta)) throw new Error('Elige la cuenta');
  const L = (Array.isArray(movs) ? movs : []).slice(0, 5000).map(m => ({ fecha: m.fecha, fvalor: esFecha(m.fvalor) ? m.fvalor : null, concepto: txt(m.concepto, 400), importe: r2(m.importe), saldo: m.saldo == null || m.saldo === '' || !isFinite(Number(m.saldo)) ? null : r2(m.saldo) })).filter(m => esFecha(m.fecha) && m.importe);
  const vistos = {}; let nuevos = 0;
  // El mismo movimiento puede llegar con otro texto (Excel, PDF, Holded…): si en esa cuenta ya hay uno del mismo día y el mismo importe
  // (y el mismo saldo, si los dos lo traen), es ese. Cada uno de los que ya estaban solo «tapa» a uno de los nuevos (dos pagos iguales el mismo día siguen siendo dos)
  const fs = [...new Set(L.flatMap(m => [-1, 0, 1].map(k => new Date(Date.parse(m.fecha) + k * 864e5).toISOString().slice(0, 10))))];
  const prev = fs.length ? (await D.query(`select id, fecha::text fecha, importe, saldo from fac_movimientos where cuenta=$1 and fecha = any($2::date[])`, [cuenta, fs])).rows.map(movFila) : [];
  const usados = new Set();
  const yaHay = m => { const ig = p => !usados.has(p.id) && Math.abs(p.importe - m.importe) < 0.005, x = prev.find(p => ig(p) && p.fecha === m.fecha && (p.saldo == null || m.saldo == null || Math.abs(p.saldo - m.saldo) < 0.005)) || prev.find(p => ig(p) && (p.saldo == null) !== (m.saldo == null) && Math.abs(Date.parse(p.fecha) - Date.parse(m.fecha)) === 864e5); if (x) usados.add(x.id); return x || null; };
  let corregidos = 0;
  await D.tx(async q => { for (const m of L) {
    const x = yaHay(m);
    // El que ya estaba venía sin saldo (Holded: fecha a veces un día antes y otro texto) → se queda con lo del banco, sin tocar su conciliación
    if (x) { if (x.saldo == null && m.saldo != null) { await q.query(`update fac_movimientos set fecha=$2, fvalor=coalesce($3, fvalor), concepto=$4, saldo=$5 where id=$1`, [x.id, m.fecha, m.fvalor, m.concepto, m.saldo]); corregidos++; } continue; }
    const k = [cuenta, m.fecha, m.importe.toFixed(2), normCon(m.concepto), m.saldo == null ? '' : m.saldo.toFixed(2)].join('|'); vistos[k] = (vistos[k] || 0) + 1; // dos movimientos iguales el mismo día cuentan como dos
    const huella = crypto.createHash('sha256').update(k + '|' + vistos[k]).digest('hex').slice(0, 40);
    const r = await q.query(`insert into fac_movimientos(id,cuenta,fecha,fvalor,concepto,importe,saldo,huella) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict (huella) do nothing returning id`, [nuevoId('mov'), cuenta, m.fecha, m.fvalor, m.concepto, m.importe, m.saldo, huella]);
    if (r.rows.length) nuevos++; } });
  // Cuándo se subió el último extracto de esta cuenta (aunque no traiga nada nuevo): así se ve que está al día aunque el último cobro sea de antes
  if (L.length) { const v = ((await D.query(`select v from fac_config where k='banco_subido'`)).rows[0] || {}).v || {}; v[cuenta] = { el: new Date().toISOString(), hasta: L.reduce((a, m) => m.fecha > a ? m.fecha : a, '') };
    await D.query(`insert into fac_config(k,v) values('banco_subido',$1::jsonb) on conflict (k) do update set v=excluded.v, modificado=now()`, [JSON.stringify(v)]).catch(() => {}); }
  return { leidos: L.length, nuevos, repetidos: L.length - nuevos, corregidos };
}
const movFila = m => { m.importe = Number(m.importe); if (m.saldo != null) m.saldo = Number(m.saldo); return m; };
async function movimientos(f) { const D = await db(); const p = [], w = [];
  if (f.cuenta && f.cuenta !== '*') { p.push(f.cuenta); w.push(`cuenta=$${p.length}`); } // '*' = todas las cuentas
  if (esFecha(f.desde)) { p.push(f.desde); w.push(`fecha>=$${p.length}`); } if (esFecha(f.hasta)) { p.push(f.hasta); w.push(`fecha<=$${p.length}`); }
  if (f.estado) { p.push(f.estado); w.push(`estado=$${p.length}`); }
  if (f.q) { const t = String(f.q).toLowerCase().trim(); p.push('%' + t + '%', '%' + t.replace(',', '.') + '%', '%' + t.replace(/[^a-z0-9]/g, '') + '%'); const k = p.length; w.push(`(lower(concepto) like $${k - 2} or abs(importe)::text like $${k - 1} or lower(regexp_replace(concepto, '[^A-Za-z0-9]', '', 'g')) like $${k})`); }
  return (await D.query(`select *, fecha::text fecha, fvalor::text fvalor from fac_movimientos ${w.length ? 'where ' + w.join(' and ') : ''} order by fac_movimientos.fecha desc, importado desc, id limit 3000`, p)).rows.map(movFila); }
async function resumenBanco() { const D = await db();
  const sub = ((await D.query(`select v from fac_config where k='banco_subido'`)).rows[0] || {}).v || {};
  return (await D.query(`select cuenta, count(*) filter (where estado='pendiente')::int pendientes, count(*)::int total, max(fecha)::text hasta, max(importado) importado, (array_agg(saldo order by fecha desc, importado desc) filter (where saldo is not null))[1]::float saldo from fac_movimientos group by cuenta`)).rows
    .map(r => Object.assign(r, { subido: (sub[r.cuenta] && sub[r.cuenta].el) || (r.importado ? new Date(r.importado).toISOString() : null), importado: undefined })); }

// Sugerencias para un movimiento: con qué gasto o facturas casa
const dias = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 864e5);
const palabras = s => normCon(s).split(' ').filter(w => w.length > 3 && !/^(S ?L|SLU|SOCIEDAD|LIMITADA|ESPANA|IBERIA|SERVICIOS|GRUPO|RECIBO|COMPRA|TARJETA|TRANSFERENCIA|ADEUDO|PAGO|COMPANY|LIMITED|CORP|GMBH)$/.test(w));
const ES_TPV = /\b(TPV|LIQUIDACION|LIQ|DATAFONO|ABONO TARJETAS|REMESA TARJ|COMERCIO|VENTAS? TARJ)/;
const ES_TARJ = s => /tarjeta|tpv|dat[aá]fono|bizum/i.test(String(s || ''));
async function sugerencias(id) {
  const D = await db(); const m = (await D.query(`select *, fecha::text fecha from fac_movimientos where id=$1`, [id])).rows[0]; if (!m) throw new Error('No encuentro ese movimiento');
  movFila(m); const cta = (await cuentas()).find(c => c.id === m.cuenta) || {}, con = normCon(m.concepto), imp = Math.abs(m.importe), S = [];
  if (m.importe < 0) {
    const G = (await D.query(`select *, fecha::text fecha from fac_gastos where abs(total - $1) < 0.011 and fecha between ($2::date - 75) and ($2::date + 15) and coalesce(pago->>'mov','')='' order by abs(fac_gastos.fecha - $2::date) limit 10`, [imp, m.fecha])).rows.map(gastoFila);
    G.forEach(g => { const pal = palabras(g.proveedor.nombre); const nombre = pal.some(w => con.includes(w)); S.push({ tipo: 'gasto', ids: [g.id], seguro: nombre || G.length === 1 && Math.abs(dias(m.fecha, g.fecha)) <= 5, txt: `${g.proveedor.nombre} · ${g.numero || g.concepto || g.categoria}`, fecha: g.fecha, total: g.total }); });
    // Plantilla: el mismo concepto ya se concilió antes con un gasto → mismo proveedor y categoría
    const prev = (await D.query(`select m.concepto, g.proveedor, g.categoria, g.actividad, (select coalesce(max((x->>'tipo')::numeric),0) from jsonb_array_elements(g.impuestos) x)::float iva, g.irpf_tipo::float irpf_tipo, g.concepto gcon from fac_movimientos m join fac_gastos g on g.pago->>'mov' = m.id where m.estado='conciliado' and m.importe<0 order by m.fecha desc limit 400`)).rows;
    // Clave del concepto sin las palabras del banco («ADEUDO A SU CARGO», «COMPRA TARJETA»…), que no dicen quién cobra:
    // si no, cualquier adeudo se parecía a otro (Assessors 37 salía «como otras veces: Google»)
    const VAC = new Set('ADEUDO A SU CARGO DE DEL LA EL EN POR CON RECIBO RECIBOS PAGO COMPRA TARJETA TRANSFERENCIA TRANSF N NUM REF DOMICILIACION DOMICILIADO CARGOS SEPA CORE B2B BIZUM ENVIADA RECIBIDA ASESORIA GESTORIA O CONSULTOR SL S L SA SLU SAU'.split(' '));
    const claveDe = c => normCon(c).replace(/\d+/g, ' ').split(' ').filter((w, i, A) => w && !VAC.has(w) && A.indexOf(w) === i).slice(0, 2).join(' ');
    const clave = claveDe(m.concepto);
    const pl = clave.replace(/ /g, '').length >= 4 && prev.find(p => claveDe(p.concepto) === clave);
    var plantilla = pl ? { proveedor: pl.proveedor, categoria: pl.categoria, iva: pl.iva, irpf_tipo: pl.irpf_tipo, concepto: pl.gcon, actividad: pl.actividad } : null;
  } else {
    const act = cta.actividad || null;
    const F = (await D.query(`select id, codigo, fecha::text fecha, total::float total, cliente, pagos, actividad from fac_facturas where estado='emitida' and tipo<>'rectificativa' and abs(total - $1) < 0.011 and fecha between ($2::date - 90) and ($2::date + 5) and coalesce(pagos->>'mov','')='' order by abs(fecha - $2::date) limit 10`, [imp, m.fecha])).rows;
    F.forEach(f => { const cod = normCon(f.codigo), nom = palabras((f.cliente || {}).nombre); const fuerte = (cod && con.includes(cod)) || nom.filter(w => con.includes(w)).length >= 2;
      S.push({ tipo: 'facturas', ids: [f.id], seguro: fuerte, txt: `Factura ${f.codigo} · ${(f.cliente || {}).nombre || ''}`, fecha: f.fecha, total: f.total }); });
    // Liquidación del TPV: los cobros con tarjeta de uno o varios días seguidos antes del abono (menos la comisión)
    if (ES_TPV.test(con) || !F.length) {
      const T = (await D.query(`select id, codigo, fecha::text fecha, total::float total, pagos from fac_facturas where estado='emitida' and tipo<>'rectificativa' and fecha between ($1::date - 6) and $1::date and coalesce(pagos->>'mov','')='' ${act ? 'and actividad=$2' : ''} order by fecha`, act ? [m.fecha, act] : [m.fecha])).rows.filter(f => ES_TARJ((f.pagos || {}).modo));
      const porDia = {}; T.forEach(f => { (porDia[f.fecha] = porDia[f.fecha] || []).push(f); });
      const D0 = Object.keys(porDia).sort();
      for (let i = 0; i < D0.length; i++) for (let j = i; j < D0.length && j < i + 4; j++) {
        const fs = D0.slice(i, j + 1).flatMap(d => porDia[d]), suma = r2(fs.reduce((t, f) => t + f.total, 0)), com = r2(suma - imp);
        if (com >= -0.01 && com <= Math.max(0.5, suma * 0.035)) S.push({ tipo: 'tpv', ids: fs.map(f => f.id), seguro: ES_TPV.test(con), comision: Math.max(0, com), txt: `Cobros con tarjeta ${i === j ? 'del ' + fFmt(D0[i]) : 'del ' + fFmt(D0[i]) + ' al ' + fFmt(D0[j])} · ${fs.length} factura${fs.length > 1 ? 's' : ''}`, fecha: D0[j], total: suma });
      }
    }
  }
  // Movimientos que otras veces se marcaron «sin factura» (traspasos, nóminas…): mismo concepto → misma respuesta
  if (!S.length) { const clave = con.replace(/\d+/g, '').split(' ').filter(Boolean).slice(0, 4).join(' ');
    const ig = clave && (await D.query(`select concepto, nota from fac_movimientos where estado='ignorado' and cuenta=$1 and sign(importe)=sign($2::numeric) order by fecha desc limit 300`, [m.cuenta, m.importe])).rows.find(x => normCon(x.concepto).replace(/\d+/g, '').split(' ').filter(Boolean).slice(0, 4).join(' ') === clave);
    if (ig) S.push({ tipo: 'ignorar', ids: [], motivo: ig.nota || '', seguro: true, txt: 'Sin factura' + (ig.nota ? ': ' + ig.nota : '') + ' (como otras veces)', fecha: m.fecha, total: Math.abs(m.importe) }); }
  { const tp = S.filter(x => x.tipo === 'tpv'); if (tp.length > 1) tp.forEach(x => { x.seguro = false; }); }
  S.sort((a, b) => (b.seguro - a.seguro) || Math.abs(dias(m.fecha, a.fecha)) - Math.abs(dias(m.fecha, b.fecha)));
  return { mov: m, sugerencias: S.slice(0, 8), plantilla: plantilla || null };
}
const fFmt = f => `${+f.slice(8)}/${+f.slice(5, 7)}`;
// Varias a la vez (para la lista): solo la mejor, y si es segura
async function mejores(ids) { const out = {}; for (const id of ids.slice(0, 60)) { try { const s = await sugerencias(id); if (s.sugerencias[0]) out[id] = s.sugerencias[0]; else if (s.plantilla) out[id] = { tipo: 'plantilla', txt: 'Como otras veces: ' + s.plantilla.proveedor.nombre, plantilla: s.plantilla }; } catch (e) {} } return out; }

// Conciliar: el movimiento queda unido a lo que paga o cobra, y eso queda pagado
// Nota libre del movimiento y «factura pedida, la estamos esperando» (no cambia si está cuadrado o no)
async function notaMov(id, o) { const D = await db();
  const r = await D.query(`update fac_movimientos set aviso=$2, pedida=$3 where id=$1 returning id`, [String(id), txt(o.aviso, 400) || null, o.pedida ? (esFecha(o.pedida) ? o.pedida : isoMad()) : null]);
  if (!r.rows.length) throw new Error('No encuentro ese movimiento'); return { ok: true }; }
async function conciliar(id, o) {
  const D = await db(); const m = (await D.query(`select *, fecha::text fecha from fac_movimientos where id=$1`, [id])).rows[0]; if (!m) throw new Error('No encuentro ese movimiento'); movFila(m);
  if (m.estado === 'conciliado') await desconciliar(id);
  const cta = (await cuentas()).find(c => c.id === m.cuenta) || {};
  const enl = [];
  await D.tx(async q => {
    if (o.tipo === 'ignorar') { await q.query(`update fac_movimientos set estado='ignorado', enlaces='[]'::jsonb, nota=$2, conciliado=now() where id=$1`, [id, txt(o.motivo, 200) || null]); return; }
    if (o.tipo === 'gasto') { for (const gid of (o.ids || []).slice(0, 80)) { const r = await q.query(`update fac_gastos set pago=jsonb_build_object('estado','pagado','fecha',$2::text,'mov',$3::text), cuenta=coalesce(cuenta,$4) where id=$1 returning id`, [gid, m.fecha, id, m.cuenta]); if (r.rows.length) enl.push({ tipo: 'gasto', id: gid }); } }
    else if (o.tipo === 'facturas' || o.tipo === 'tpv') {
      // Cada factura se lleva lo que le falta por cobrar; si el dinero no llega para todas, la última queda cobrada en parte
      let queda = o.tipo === 'tpv' ? Infinity : Math.abs(m.importe); const imps = o.importes || {};
      for (const fid of (o.ids || []).slice(0, 300)) { const f = (await q.query(`select total::float total, pagos from fac_facturas where id=$1 and estado='emitida' for update`, [fid])).rows[0]; if (!f) continue;
        const P = f.pagos || {}, cob = P.estado === 'parcial' ? Number(P.cobrado) || 0 : 0, falta = r2(f.total - cob); if (falta <= 0.004 && P.mov) continue;
        let ap = imps[fid] != null ? r2(imps[fid]) : Math.min(falta, queda); if (o.tipo !== 'tpv' && ap <= 0) continue; if (o.tipo === 'tpv') ap = falta; queda = r2(queda - ap);
        const cobrado = r2(cob + ap), entera = cobrado >= f.total - 0.004, movs = (P.movs || []).concat([{ mov: id, importe: ap }]);
        const N = Object.assign({}, P, { estado: entera ? 'pagada' : 'parcial', cobrado, movs, mov: id, fecha_banco: m.fecha, modo: P.modo || (o.tipo === 'tpv' ? 'Tarjeta' : 'Transferencia') });
        await q.query(`update fac_facturas set pagos=$2 where id=$1`, [fid, JSON.stringify(N)]);
        enl.push({ tipo: 'factura', id: fid, importe: ap, antes: { estado: P.estado || null, modo: P.modo || '', mov: P.mov || null, fecha_banco: P.fecha_banco || null } }); }
      // Comisión del TPV: se apunta como gasto (sin factura: la pone el banco en la liquidación)
      const com = r2(o.comision); if (o.tipo === 'tpv' && com > 0) { const gid = nuevoId('gas');
        await q.query(`insert into fac_gastos(id,actividad,fecha,proveedor,categoria,concepto,impuestos,base,total,cuenta,pago,por) values($1,$2,$3,$4,'Comisiones bancarias','Comisión del TPV',$5,$6,$6,$7,$8,'banco')`, [gid, cta.actividad || 'principal', m.fecha, { nombre: cta.nombre ? 'Banco (' + cta.nombre + ')' : 'Banco', nif: '', direccion: '' }, JSON.stringify([{ tipo: 0, base: com, cuota: 0 }]), com, m.cuenta, { estado: 'pagado', fecha: m.fecha, mov: id }]);
        enl.push({ tipo: 'gasto', id: gid, comision: com }); } }
    else throw new Error('No sé qué conciliar');
    if (!enl.length) throw new Error('Ya no está disponible (¿conciliado en otro movimiento?)');
    await q.query(`update fac_movimientos set estado='conciliado', enlaces=$2, nota=null, conciliado=now() where id=$1`, [id, JSON.stringify(enl)]);
  });
  return { ok: true, enlaces: enl };
}
async function desconciliar(id) { const D = await db();
  await D.tx(async q => { const m = (await q.query(`select enlaces from fac_movimientos where id=$1 for update`, [id])).rows[0]; if (!m) return;
    for (const e of m.enlaces || []) {
      if (e.tipo === 'gasto' && e.comision) await q.query(`delete from fac_gastos where id=$1`, [e.id]);
      else if (e.tipo === 'gasto') await q.query(`update fac_gastos set pago = pago - 'mov' where id=$1`, [e.id]);
      else if (e.tipo === 'factura') { const f = (await q.query(`select total::float total, pagos from fac_facturas where id=$1 for update`, [e.id])).rows[0]; if (!f) continue;
        const P = f.pagos || {}, movs = (P.movs || []).filter(x => x.mov !== id);
        if (!e.antes) { await q.query(`update fac_facturas set pagos = pagos - 'mov' - 'fecha_banco' - 'movs' - 'cobrado' where id=$1`, [e.id]); continue; } // conciliaciones antiguas
        let N; if (movs.length) { const cobrado = r2(movs.reduce((t, x) => t + x.importe, 0)); N = Object.assign({}, P, { movs, cobrado, mov: movs[movs.length - 1].mov, estado: cobrado >= f.total - 0.004 ? 'pagada' : 'parcial' }); }
        else { N = Object.assign({}, P); delete N.movs; delete N.cobrado; delete N.mov; delete N.fecha_banco; N.estado = e.antes.estado || 'pagada'; N.modo = e.antes.modo || ''; if (N.estado === 'pendiente') N.fecha = null; }
        await q.query(`update fac_facturas set pagos=$2 where id=$1`, [e.id, JSON.stringify(N)]); } }
    await q.query(`update fac_movimientos set estado='pendiente', enlaces='[]'::jsonb, nota=null, conciliado=null where id=$1`, [id]); }); }
// Lo que hay unido a un movimiento (para enseñarlo)
async function detalleEnlaces(m) { const D = await db(), out = [];
  for (const e of m.enlaces || []) {
    if (e.tipo === 'gasto') { const g = (await D.query(`select id, fecha::text fecha, proveedor, numero, concepto, total::float total from fac_gastos where id=$1`, [e.id])).rows[0]; if (g) out.push({ tipo: 'gasto', id: g.id, txt: `${g.proveedor.nombre} · ${g.numero || g.concepto || ''}`, total: g.total, fecha: g.fecha }); }
    else { const f = (await D.query(`select id, codigo, fecha::text fecha, total::float total, cliente from fac_facturas where id=$1`, [e.id])).rows[0]; if (f) out.push({ tipo: 'factura', id: f.id, txt: `Factura ${f.codigo} · ${(f.cliente || {}).nombre || ''}`, total: f.total, fecha: f.fecha }); } }
  return out; }
// Buscar a mano (gastos o facturas sin conciliar)
async function buscar(tipo, q, importe, tarjeta, fecha) { const D = await db(), t = '%' + String(q || '').trim().toLowerCase() + '%', imp = Math.abs(Number(importe) || 0);
  // Cargo de la tarjeta: los gastos sin unir al banco de las semanas antes del cargo (se pagaron con la tarjeta y el banco los cobra todos juntos)
  if (tipo === 'gasto' && tarjeta && esFecha(fecha)) return (await D.query(`select id, fecha::text fecha, proveedor, numero, concepto, total::float total from fac_gastos where coalesce(pago->>'mov','')='' and coalesce(pago->>'estado','pagado')<>'pendiente' and total > 0 and fecha between ($1::date - 50) and $1::date order by fecha desc limit 80`, [fecha])).rows.map(g => ({ id: g.id, txt: `${g.proveedor.nombre} · ${g.numero || g.concepto || ''}`, fecha: g.fecha, total: g.total }));
  if (tipo === 'gasto') {
    const libres = (await D.query(`select id, fecha::text fecha, proveedor, numero, concepto, total::float total from fac_gastos where coalesce(pago->>'mov','')='' and ($1='%%' or lower(proveedor->>'nombre') like $1 or lower(coalesce(numero,'')) like $1 or total::text like $1) order by abs(total-$2), fecha desc limit 20`, [t, imp])).rows.map(g => ({ id: g.id, txt: `${g.proveedor.nombre} · ${g.numero || g.concepto || ''}`, fecha: g.fecha, total: g.total }));
    // Los que ya están unidos a otro pago del banco también salen (marcados), para ver dónde están: si no, «no hay nada» confunde
    const ya = t === '%%' ? [] : (await D.query(`select g.id, g.fecha::text fecha, g.proveedor, g.numero, g.concepto, g.total::float total, m.id mid, m.cuenta mcta, m.fecha::text mfecha, m.concepto mcon, m.importe::float mimp from fac_gastos g join fac_movimientos m on m.id = g.pago->>'mov' where (lower(g.proveedor->>'nombre') like $1 or lower(coalesce(g.numero,'')) like $1 or g.total::text like $1) order by abs(g.total-$2), g.fecha desc limit 5`, [t, imp])).rows.map(g => ({ id: g.id, txt: `${g.proveedor.nombre} · ${g.numero || g.concepto || ''}`, fecha: g.fecha, total: g.total, ya: { id: g.mid, cuenta: g.mcta, fecha: g.mfecha, concepto: g.mcon, importe: g.mimp } }));
    return libres.concat(ya); }
  return (await D.query(`select id, codigo, fecha::text fecha, (total - case when pagos->>'estado'='parcial' then coalesce((pagos->>'cobrado')::numeric,0) else 0 end)::float total, cliente, pagos->>'estado' estado from fac_facturas where estado='emitida' and tipo<>'rectificativa' and (coalesce(pagos->>'mov','')='' or pagos->>'estado'='parcial') and ($1='%%' or lower(codigo) like $1 or lower(cliente->>'nombre') like $1 or total::text like $1) order by abs(total-$2), fecha desc limit 20`, [t, imp])).rows.map(f => ({ id: f.id, parcial: f.estado === 'parcial', txt: `Factura ${f.codigo} · ${(f.cliente || {}).nombre || ''}${f.estado === 'parcial' ? ' (lo que falta)' : ''}`, fecha: f.fecha, total: f.total })); }
// Repetidos: el mismo pago subido dos veces desde sitios distintos (Holded, Excel, PDF) con otro texto.
// Lo de una misma subida es real (dos pagos iguales el mismo día); entre subidas distintas, una copia.
// Por cada día + importe se quedan tantos como trae la subida que más trae, prefiriendo los ya conciliados. Solo se quitan copias sin conciliar.
async function repetidos(cuenta, quitar) { const D = await db();
  // Candidatos: mismo importe y, como mucho, un día de diferencia con otro de otra subida (Holded daba las fechas un día antes)
  const R = (await D.query(`select a.id, a.fecha::text fecha, a.importe::float importe, a.concepto, a.estado, a.importado, a.saldo from fac_movimientos a where a.cuenta=$1 and exists (select 1 from fac_movimientos b where b.cuenta=$1 and b.id<>a.id and b.importe=a.importe and abs(b.fecha-a.fecha)<=1 and b.importado<>a.importado) order by a.fecha`, [cuenta])).rows.map(r => Object.assign(r, { sub: new Date(r.importado).toISOString(), sinSaldo: r.saldo == null }));
  const fuera = [], fueraIds = new Set();
  // 1) Mismo día: se quedan tantos como trae la subida que más trae (prefiriendo los conciliados)
  const G = {}; R.forEach(r => { (G[r.fecha + '|' + r.importe] = G[r.fecha + '|' + r.importe] || []).push(r); });
  for (const L of Object.values(G)) { if (new Set(L.map(r => r.sub)).size < 2) continue; const ps = {}; L.forEach(r => { ps[r.sub] = (ps[r.sub] || 0) + 1; });
    // Dos pagos del mismo día e importe son distintos si traen saldos distintos o nombres que no tienen nada en común (p. ej. dos nóminas iguales a dos personas)
    const COM = /^(TRANSFERENCIAS?|NOMINAS?|PAGO|ADEUDO|CARGO|RECIBO|CUOTA|SEPA|ORDENANTE|BENEFICIARIO|CONCEPTO|BIZUM|ENVIADO|RECIBIDO|COMPRA|TARJETA|FACTURA)$/;
    const pal = r => new Set(String(r.concepto || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^A-Z]+/).filter(w => w.length >= 4 && !COM.test(w)));
    const mismo = (a, b) => { if (a.saldo != null && b.saldo != null && Math.abs(a.saldo - b.saldo) > 0.005) return false; const A = pal(a), B = pal(b); if (!A.size || !B.size) return true; for (const w of A) if (B.has(w)) return true; return false; };
    const grupos = []; L.forEach(r => { const g = grupos.find(g => g.every(x => mismo(x, r))); g ? g.push(r) : grupos.push([r]); });
    const quedan = Math.max(...Object.values(ps), L.filter(r => r.estado !== 'pendiente').length, grupos.length);
    L.slice().sort((a, b) => (a.estado === 'pendiente') - (b.estado === 'pendiente') || (a.sinSaldo - b.sinSaldo)).slice(quedan).filter(r => r.estado === 'pendiente').forEach(r => { fuera.push(r); fueraIds.add(r.id); }); }
  // 2) Un día de diferencia: solo si uno viene sin saldo (Holded) y el otro con saldo (el archivo del banco), uno por uno
  const quedan = R.filter(r => !fueraIds.has(r.id)), usados = new Set();
  for (const h of quedan.filter(r => r.sinSaldo)) { if (usados.has(h.id)) continue;
    const dia = d => Date.parse(d) / 864e5, b = quedan.find(x => !x.sinSaldo && !usados.has(x.id) && x.sub !== h.sub && x.importe === h.importe && Math.abs(dia(x.fecha) - dia(h.fecha)) === 1);
    if (!b) continue; usados.add(h.id); usados.add(b.id);
    const q = h.estado === 'pendiente' ? h : b.estado === 'pendiente' ? b : null; if (q) { fuera.push(q); fueraIds.add(q.id); if (q === b) q.pasaA = h.id; } }
  if (quitar) for (const r of fuera) { if (r.pasaA) await D.query(`update fac_movimientos k set fecha=b.fecha, fvalor=b.fvalor, concepto=b.concepto, saldo=b.saldo from fac_movimientos b where k.id=$1 and b.id=$2`, [r.pasaA, r.id]);
    await D.query(`delete from fac_movimientos where id=$1 and cuenta=$2 and estado='pendiente'`, [r.id, cuenta]); }
  return fuera.map(r => ({ id: r.id, fecha: r.fecha, importe: r.importe, concepto: r.concepto })); }
async function borrarMovs(cuenta, ids) { const D = await db(); for (const id of ids || []) { await desconciliar(id); await D.query(`delete from fac_movimientos where id=$1 and cuenta=$2`, [id, cuenta]); } }


// ── Facturas sin la retención (IRPF) apuntada: se agrupan por proveedor y se propone cómo cuadrarlas ──
// Profesionales (fisios autónomos, gestor…) y alquileres retienen IRPF; si se subió solo lo pagado, la base y el IRPF salen mal.
const RET_OPC = [{ k: 'i0r7', iva: 0, irpf: 7 }, { k: 'i0r15', iva: 0, irpf: 15 }, { k: 'i21r15', iva: 21, irpf: 15 }, { k: 'i21r7', iva: 21, irpf: 7 }, { k: 'i21r19', iva: 21, irpf: 19 }];
const ES_EMPRESA = /\b(s\.?\s?l\.?u?|s\.?\s?a\.?u?|s\.?\s?l\.?l|s\.?c\.?p|s\.?\s?coop|c\.?\s?b|sociedad|ltd|inc|llc|gmbh|limited|b\.?v|asociaci[oó]n|fundaci[oó]n|ajuntament|ayuntamiento|banco|bbva|caixa|santander|sabadell|seguros?|mutua)\b|\.com\b/i;
const NO_RET = ['Nóminas', 'Seguridad Social', 'Impuestos', 'Comisiones bancarias', 'Software', 'Suministros', 'Seguros'];
const cuadra = (total, o) => { const base = r2(total / (1 + (o.iva - o.irpf) / 100)), cuota = r2(base * o.iva / 100); return { base, cuota, irpf: r2(base + cuota - total), total }; };
async function sinRetencion() { const D = await db();
  const L = (await D.query(`select id, fecha::text fecha, proveedor, numero, categoria, base::float base, cuota::float cuota, irpf_tipo::float irpf_tipo, irpf::float irpf, total::float total, isp from fac_gastos where total > 0 and coalesce(isp,'')='' and (moneda is null or moneda='EUR') order by fecha`)).rows;
  const G = {}; for (const g of L) { const n = String((g.proveedor || {}).nombre || '').trim(); if (!n) continue; const k = n.toLowerCase().replace(/\s+/g, ' '); (G[k] = G[k] || { nombre: n, nif: (g.proveedor || {}).nif || '', con: [], sin: [] })[g.irpf > 0 ? 'con' : 'sin'].push(g); }
  const out = [];
  for (const k in G) { const p = G[k]; if (!p.sin.length) continue;
    const cats = [...new Set(p.sin.map(g => g.categoria || 'Otros'))]; if (cats.every(c => NO_RET.includes(c))) continue;
    // Lo que ya lleva otras facturas suyas con retención
    let sug = '', por = '';
    if (p.con.length) { const c = p.con[p.con.length - 1], iva = c.base ? Math.round(c.cuota / c.base * 100) : 0, o = RET_OPC.find(x => x.iva === iva && x.irpf === Math.round(c.irpf_tipo)); if (o) { sug = o.k; por = 'otras'; } }
    else if (!/^(alquiler|colaboradores|asesor[ií]a)$/i.test(cats[0]) && ES_EMPRESA.test(p.nombre + ' ' + p.nif)) continue;
    else if (!/^[a-z]/i.test(p.nif || 'x') && ES_EMPRESA.test(p.nombre)) continue;
    // Si con algún tipo todas las bases salen redondas (400, 250…) y sin él no, ese es
    if (!sug) { const red = b => Math.abs(b / 5 - Math.round(b / 5)) < 0.001, nada = p.sin.filter(g => red(g.total)).length;
      let mej = null; for (const o of RET_OPC) { const n = p.sin.filter(g => red(cuadra(g.total, o).base)).length; if (n > nada && n === p.sin.length && (!mej || n > mej.n)) mej = { o, n }; }
      if (mej && p.sin.length >= 2) { sug = mej.o.k; por = 'redondo'; } }
    out.push({ nombre: p.nombre, nif: p.nif, categoria: cats.join(', '), sug, por, conRet: p.con.length, facturas: p.sin.map(g => ({ id: g.id, fecha: g.fecha, numero: g.numero || '', total: g.total, base: g.base })) }); }
  out.sort((a, b) => (b.sug ? 1 : 0) - (a.sug ? 1 : 0) || b.facturas.length - a.facturas.length);
  return { proveedores: out, opciones: RET_OPC }; }
async function ponerRetencion(lista) { const D = await db(); let n = 0;
  for (const x of (Array.isArray(lista) ? lista : []).slice(0, 2000)) { const o = RET_OPC.find(y => y.k === x.k); if (!o || !x.id) continue;
    const g = (await D.query(`select total::float total, irpf::float irpf, jsonb_array_length(impuestos) n from fac_gastos where id=$1`, [String(x.id)])).rows[0]; if (!g || g.irpf > 0 || !(g.total > 0) || g.n > 1) continue; // con varios tipos de IVA no se toca: se corrige a mano
    const c = cuadra(g.total, o);
    await D.query(`update fac_gastos set impuestos=$2, base=$3, cuota=$4, irpf_tipo=$5, irpf=$6, modificado=now() where id=$1`, [String(x.id), JSON.stringify([{ tipo: o.iva, base: c.base, cuota: c.cuota }]), c.base, c.cuota, o.irpf, c.irpf]); n++; }
  return n; }


// Desde un gasto: los movimientos del banco sin conciliar que pueden ser su pago (mismo importe, fechas cercanas, el proveedor en el concepto)
async function movsParaGasto(gid, q) { const D = await db();
  const g = (await D.query(`select id, fecha::text fecha, proveedor, total::float total, pago from fac_gastos where id=$1`, [String(gid)])).rows[0]; if (!g) throw new Error('No encuentro ese gasto');
  const P = [], w = [`importe < 0`];
  // Buscando a mano: también los ya conciliados (salen marcados), para saber dónde está un pago que ya se unió a otra cosa
  if (q && String(q).trim()) { const t = String(q).trim().toLowerCase().replace(',', '.'); P.push('%' + t + '%', '%' + t.replace(/[^a-z0-9]/g, '') + '%'); w.push(`(lower(concepto) like $1 or abs(importe)::text like $1 or lower(regexp_replace(concepto, '[^A-Za-z0-9]', '', 'g')) like $2)`); }
  else { w.push(`estado='pendiente'`); P.push(-Math.abs(g.total), g.fecha); w.push(`abs(importe - $1::numeric) <= greatest(1, abs($1::numeric) * 0.03) and fecha between ($2::date - 120) and ($2::date + 120)`); }
  const L = (await D.query(`select id, cuenta, fecha::text fecha, concepto, importe::float importe, estado from fac_movimientos where ${w.join(' and ')} order by fecha desc limit 60`, P)).rows;
  L.forEach(m => { m.conc = m.estado === 'conciliado'; delete m.estado; });
  const pw = palabras((g.proveedor || {}).nombre || '');
  // Además, los cargos con el nombre del proveedor aunque el importe no cuadre (la factura leída sin el envío o el IVA,
  // en otra moneda, pagada en dos veces…): «The Super Patch Company» encuentra «Superpatch»
  if (!(q && String(q).trim()) && pw.length) { const ya = new Set(L.map(m => m.id));
    const N = (await D.query(`select id, cuenta, fecha::text fecha, concepto, importe::float importe from fac_movimientos where estado='pendiente' and importe < 0 and fecha between ($1::date - 90) and ($1::date + 90) and upper(regexp_replace(concepto, '[^A-Za-z0-9]', '', 'g')) like any($2) order by fecha desc limit 40`,
      [g.fecha, pw.map(x => '%' + x.replace(/[^A-Z0-9]/g, '') + '%')])).rows;
    N.forEach(m => { if (!ya.has(m.id)) L.push(m); }); }
  L.forEach(m => { const c = normCon(m.concepto); m.exacto = Math.abs(Math.abs(m.importe) - Math.abs(g.total)) < 0.011; m.prov = pw.some(x => c.includes(x)); m.dias = Math.abs(dias(m.fecha, g.fecha));
    m.punt = (m.exacto ? 50 : 0) + (m.prov ? 40 : 0) - Math.min(m.dias, 120) / 3 - (m.conc ? 200 : 0); });
  L.sort((a, b) => b.punt - a.punt);
  const ctas = Object.fromEntries((await cuentas()).map(c => [c.id, c.nombre || c.alias || c.iban || '']));
  return { gasto: { id: g.id, fecha: g.fecha, total: g.total, proveedor: (g.proveedor || {}).nombre || '', mov: (g.pago || {}).mov || null }, movimientos: L.slice(0, 30).map(m => ({ ...m, cuentaNombre: ctas[m.cuenta] || '' })) }; }

// ── Otra moneda: el cambio oficial del BCE de ese día (o el último anterior) ──
const _cambio = {};
async function cambio(mo, fecha) { mo = String(mo || '').toUpperCase(); const hoy = new Date().toISOString().slice(0, 10), f = esFecha(fecha) && fecha <= hoy ? fecha : 'latest';
  if (!/^[A-Z]{3}$/.test(mo) || mo === 'EUR') return null; const k = mo + f; if (_cambio[k]) return _cambio[k];
  const pide = async u => { const r = await fetch(u, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'Mozilla/5.0 (FISIO365)', Accept: 'application/json,text/xml,*/*' } }); const t = await r.text(); if (!r.ok) throw new Error(r.status + ' ' + t.slice(0, 80)); return t; };
  const fuentes = [
    async () => { const d = JSON.parse(await pide(`https://api.frankfurter.dev/v1/${f}?base=${mo}&symbols=EUR`)); return d.rates && +d.rates.EUR > 0 ? { tasa: +d.rates.EUR, dia: d.date || f } : null; },
    async () => { const d = JSON.parse(await pide(`https://api.frankfurter.app/${f}?from=${mo}&to=EUR`)); return d.rates && +d.rates.EUR > 0 ? { tasa: +d.rates.EUR, dia: d.date || f } : null; },
    // Copia diaria en un CDN (jsDelivr): por fecha, y si ese día no está, la última
    async () => { const m = mo.toLowerCase(); for (const v of (f === 'latest' ? ['latest'] : [f, 'latest'])) { try { const d = JSON.parse(await pide(`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${v}/v1/currencies/${m}.json`)); const t = d[m] && +d[m].eur; if (t > 0) return { tasa: t, dia: d.date || f }; } catch (e) { if (v === 'latest') throw e; } } return null; },
    async () => { const x = await pide('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml'); const m = x.match(new RegExp(`currency=['"]${mo}['"]\\s+rate=['"]([\\d.]+)`)), dd = (x.match(/time=['"](\d{4}-\d{2}-\d{2})/) || [])[1]; return m && +m[1] > 0 ? { tasa: 1 / +m[1], dia: dd || f } : null; }];
  for (const fu of fuentes) { try { const c = await fu(); if (c) return (_cambio[k] = c); } catch (e) { console.log('[cambio]', mo, f, String(e.message || e).slice(0, 120)); } }
  return null; }
// Gastos que pueden estar en dólares (u otra moneda) aunque se guardaron en euros: los de proveedores de fuera
// y los de proveedores que otras veces han facturado en otra moneda. Los que ya se dijo que van en euros no salen.
async function monedaDudosa() { const D = await db();
  const otras = (await D.query(`select lower(proveedor->>'nombre') n, max(moneda) moneda from fac_gastos where moneda<>'EUR' group by 1`)).rows, M = new Map(otras.map(x => [x.n, x.moneda]));
  const L = (await D.query(`select id, fecha::text fecha, proveedor, numero, concepto, categoria, total::float total, isp, archivo, moneda, importe_moneda::float importe_moneda from fac_gastos where not moneda_ok and total > 0 and ((moneda='EUR' and (coalesce(isp,'') in ('ue','fuera') or lower(proveedor->>'nombre') = any($1))) or (moneda<>'EUR' and (importe_moneda is null or abs(total-importe_moneda) < 0.01))) order by fecha desc limit 300`, [[...M.keys()]])).rows;
  return L.map(g => ({ ...g, total: g.moneda !== 'EUR' && g.importe_moneda ? g.importe_moneda : g.total, sugerida: g.moneda !== 'EUR' ? g.moneda : M.get(String(g.proveedor.nombre || '').toLowerCase()) || (g.isp === 'fuera' ? 'USD' : 'EUR') })); }
// Pasa un gasto guardado en euros a su moneda de verdad: lo que estaba apuntado es el importe en esa moneda,
// y todo (bases, IVA, retención, total) se recalcula en euros con el cambio de la fecha de la factura
async function pasarMoneda(id, mo) { mo = String(mo || '').toUpperCase(); const D = await db();
  if (mo === 'EUR') { await D.query(`update fac_gastos set moneda_ok=true where id=$1`, [id]); return { ok: true }; }
  const g = await gasto(id); if (!g) throw new Error('No encontrado'); // Si ya pone otra moneda pero el total en euros nunca se pasó (es el mismo número), se toma ese importe
  const imp0 = g.moneda && g.moneda !== 'EUR' ? (Number(g.importe_moneda) || g.total) : g.total;
  const c = await cambio(mo, g.fecha); if (!c) throw new Error('No he podido sacar el cambio del ' + mo);
  const k = g.total ? imp0 * c.tasa / g.total : 0; if (!k) throw new Error('Sin importe');
  const imp = (g.impuestos || []).map(x => ({ ...x, base: r2(x.base * k), cuota: r2(x.cuota * k) }));
  await guardarGasto({ ...g, impuestos: imp, irpf: g.irpf ? r2(g.irpf * k) : '', moneda: mo, importe_moneda: imp0 });
  await D.query(`update fac_gastos set moneda_ok=true where id=$1`, [id]);
  return { ok: true, tasa: c.tasa, dia: c.dia, total: r2(imp0 * c.tasa) }; }

// ── Repasar con la IA: vuelve a leer la factura guardada de cada gasto y lo compara con lo apuntado ──
// (importe, moneda, fecha y número). No cambia nada: devuelve las diferencias para que se elija.
async function bytesArchivo(url) { const u = new URL(String(url || ''), 'https://x'); const A = await PG.archivo(u.searchParams.get('id'), u.searchParams.get('k')); if (!A) return null;
  if (A.datos) return { b64: Buffer.from(A.datos).toString('base64'), tipo: A.tipo };
  if (A.redirigir) { const r = await fetch(A.redirigir).catch(() => null); if (r && r.ok) return { b64: Buffer.from(await r.arrayBuffer()).toString('base64'), tipo: A.tipo }; }
  return null; }
async function repasarIds(desde, hasta, actividad) { const D = await db();
  return (await D.query(`select id from fac_gastos where archivo is not null and archivo->>'url' like '%action=archivo%' and total > 0 and ($3='todo' or actividad=$3 or comun) and fecha between $1 and $2 order by fecha`, [esFecha(desde) ? desde : '2000-01-01', esFecha(hasta) ? hasta : '2099-12-31', actividad || 'todo'])).rows.map(x => x.id); }
const numLimpio = x => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');
async function repasar(ids, emisor) { const out = [];
  for (const id of (Array.isArray(ids) ? ids : []).slice(0, 3)) { const g = await gasto(id); if (!g || !g.archivo) continue;
    const base = { id, proveedor: g.proveedor.nombre, fecha: g.fecha, numero: g.numero, total: g.total, moneda: g.moneda || 'EUR', importe_moneda: g.importe_moneda == null ? null : Number(g.importe_moneda), archivo: g.archivo.url };
    let f = null; try { f = await bytesArchivo(g.archivo.url); } catch (e) {}
    if (!f || !/pdf|image/.test(f.tipo || '')) { out.push({ ...base, error: 'No se puede abrir el archivo' }); continue; }
    let d; try { d = await leerFactura(f.b64, f.tipo, emisor); } catch (e) { out.push({ ...base, error: 'No se ha podido leer' }); continue; }
    const mo = /^[A-Z]{3}$/.test(String(d.moneda || '').toUpperCase()) ? String(d.moneda).toUpperCase() : 'EUR', tot = r2(d.total);
    const apuntado = base.moneda !== 'EUR' && base.importe_moneda ? base.importe_moneda : base.total, difs = [];
    if (mo !== base.moneda) difs.push('moneda');
    if (tot > 0 && Math.abs(tot - apuntado) > 0.02) difs.push('importe');
    if (esFecha(d.fecha) && d.fecha !== base.fecha) difs.push('fecha');
    if (d.numero && base.numero && numLimpio(d.numero) !== numLimpio(base.numero)) difs.push('numero');
    const conIva = (d.impuestos || []).filter(x => Number(x.tipo) > 0 && Number(x.cuota) > 0);
    if (g.isp && conIva.length) difs.push('iva');
    out.push({ ...base, leido: { moneda: mo, total: tot, fecha: esFecha(d.fecha) ? d.fecha : '', numero: String(d.numero || '').slice(0, 60), impuestos: difs.includes('iva') ? (d.impuestos || []).map(x => ({ tipo: Number(x.tipo) || 0, base: r2(x.base), cuota: r2(x.cuota) })) : null }, difs }); }
  return out; }
// Deja el gasto como dice la factura: importe y moneda (pasando a euros con el cambio del día), fecha y número.
// Bases, IVA y retención se reescalan en la misma proporción (lo que lleva cada línea no cambia).
async function aplicarLeido(id, l) { const g = await gasto(id); if (!g) throw new Error('No encontrado'); l = l || {};
  const fecha = esFecha(l.fecha) ? l.fecha : g.fecha, mo = /^[A-Z]{3}$/.test(String(l.moneda || '')) ? l.moneda : (g.moneda || 'EUR'), T = r2(l.total) > 0 ? r2(l.total) : (mo === (g.moneda || 'EUR') ? (mo === 'EUR' ? g.total : Number(g.importe_moneda) || 0) : 0);
  if (!(T > 0)) throw new Error('Falta el importe');
  let eur = T; if (mo !== 'EUR') { const c = await cambio(mo, fecha); if (!c) throw new Error('No he podido sacar el cambio del ' + mo); eur = r2(T * c.tasa); }
  const k = g.total ? eur / g.total : 0; if (!k) throw new Error('Este gasto no tiene importe para recalcular: ábrelo y corrígelo a mano');
  let imp = (g.impuestos || []).map(x => ({ ...x, base: r2(x.base * k), cuota: r2(x.cuota * k) })), isp = g.isp;
  if (Array.isArray(l.impuestos) && l.impuestos.some(x => x.tipo > 0)) { const s0 = l.impuestos.reduce((t, x) => t + r2(x.base) + r2(x.cuota), 0) || 1, f = eur / s0;
    imp = l.impuestos.map(x => ({ tipo: Number(x.tipo) || 0, base: r2(x.base * f), cuota: r2(x.cuota * f) })); isp = ''; }
  await guardarGasto({ ...g, isp, fecha, numero: l.numero ? String(l.numero).slice(0, 60) : g.numero, impuestos: imp, irpf: g.irpf ? r2(g.irpf * k) : '', moneda: mo, importe_moneda: mo === 'EUR' ? null : T });
  const D = await db(); await D.query(`update fac_gastos set moneda_ok=true where id=$1`, [id]); return { ok: true, total: eur }; }

module.exports = { repasarIds, repasar, aplicarLeido, cambio, monedaDudosa, pasarMoneda, movsParaGasto, sinRetencion, ponerRetencion, notaMov, repetidos, leerNominas, casarNominas, listaProveedores, cambiarProveedor, esperados, noRepite, ivaReg, guardarIvaReg, CATEGORIAS, SIN_DOC, db, cuentas, guardarCuentas, calcGasto, guardarGasto, gastos, gasto, borrarGasto, proveedores, duplicado, subirArchivo, leerFactura, importar, movimientos, resumenBanco, sugerencias, mejores, conciliar, desconciliar, detalleEnlaces, buscar, borrarMovs };
