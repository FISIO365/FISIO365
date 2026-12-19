// ── Otros ingresos (Estadísticas › Ingresos y gastos) ──
// Los ingresos salen de lo facturado. Aparte se suma lo que entra y no es un cobro a pacientes:
// 1) entradas del banco de la SL que no son datáfono, Stripe, efectivo, traspasos ni transferencias de pacientes
//    (devoluciones de un gasto, abonos de seguros, subvenciones…). Cada una se puede marcar «cuenta» o «no cuenta» y se recuerda.
// 2) ingresos apuntados a mano (lo que no pasa por el banco).
const crypto = require('crypto');
const FACX = require('./_facturacion');

const SQL = `
create table if not exists est_ingresos (id text primary key, fecha date not null, concepto text not null, importe numeric(12,2) not null, modo text not null default 'Otro', nota text not null default '', por text not null default '', creado timestamptz not null default now());
create table if not exists est_ingresos_mov (mid text primary key, cuenta boolean not null, por text not null default '', cambiado timestamptz not null default now());
create table if not exists est_extraord (clave text primary key, tipo text not null, fecha date not null, importe numeric(12,2) not null, concepto text not null default '', por text not null default '', creado timestamptz not null default now())
`;
const ini = { p: null };
async function db() { const D = await FACX.db(); if (!ini.p) ini.p = (async () => { for (const s of SQL.split(/;\s*\n/).map(x => x.trim()).filter(Boolean)) await D.query(s); })().catch(e => { ini.p = null; throw e; }); await ini.p; return D; }
const txt = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);

// ¿Es un cobro a pacientes (ya está en lo facturado) o dinero que solo cambia de cuenta?
const COBRO = /\b(tpv|dat[aá]fono|liquid|remesa|comercio|abono\s+tarj|stripe|bizum|efectivo|cajero|ingreso\s+en\s+(cuenta|ventanilla)|traspaso|vilfer|fourth\s*dynamic|cerrapoint|nora\s+jim)/i;
const DEVOL = /devoluci|devol\b|pr[eé]stamo|reembols|reintegr|retroces|anulaci|indemniz|subvenci|ayuda\b|abono\s+(de|por)\b/i;
const TRANSF = /transf|\btrf\b|\btr\.|orden de pago|recibid/i;
const EMPRESA = /\b(s\.?\s?l\.?u?|s\.?\s?a\.?u?|s\.?\s?l\.?l|s\.?c\.?p|s\.?\s?coop|c\.?\s?b|sociedad|ltd|inc|llc|gmbh|limited|b\.?v|asociaci[oó]n|fundaci[oó]n|ajuntament|ayuntamiento|generalitat|agencia|tesorer|hacienda|aeat|seguridad social|banco|bbva|caixa|santander|sabadell|seguros?|mutua|amazon|paypal)\b|\.com\b/i;
function cuentaSola(t, v) { const s = String(t || '');
  if (/\b(tpv|dat[aá]fono|remesa|liquid|stripe)/i.test(s)) return false; // datáfono y Stripe: cobros a pacientes, aunque digan «abono»
  if (DEVOL.test(s)) return true;          // una devolución siempre cuenta
  if (COBRO.test(s)) return false;         // datáfono, Stripe, efectivo, traspasos…
  if (TRANSF.test(s) && !EMPRESA.test(s) && !(Number(v) > 1500)) return false; // transferencia de una persona: un paciente (un pack no pasa de ~1.200 €)
  return true; }

async function marcas() { const D = await db(); const o = {}; (await D.query(`select mid, cuenta from est_ingresos_mov`)).rows.forEach(r => { o[r.mid] = r.cuenta; }); return o; }
async function marcar(mid, cuenta, por) { if (!txt(mid, 80)) throw new Error('Falta el movimiento'); const D = await db();
  await D.query(`insert into est_ingresos_mov(mid,cuenta,por) values($1,$2,$3) on conflict (mid) do update set cuenta=excluded.cuenta, por=excluded.por, cambiado=now()`, [txt(mid, 80), !!cuenta, txt(por, 60)]); return { ok: true }; }

async function manuales() { const D = await db(); return (await D.query(`select id, fecha::text f, concepto t, importe::float v, modo, nota, por from est_ingresos order by fecha desc`)).rows; }
async function guardar(o) { const v = Math.round(Number(String(o.importe || '').replace(',', '.')) * 100) / 100;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.fecha || '') || !(v > 0) || !txt(o.concepto)) throw new Error('Faltan datos');
  const D = await db(), id = /^ing[0-9a-f]{16}$/.test(o.id || '') ? o.id : null;
  if (id) await D.query(`update est_ingresos set fecha=$2, concepto=$3, importe=$4, modo=$5, nota=$6 where id=$1`, [id, o.fecha, txt(o.concepto), v, txt(o.modo, 40) || 'Otro', txt(o.nota, 2000)]);
  else await D.query(`insert into est_ingresos(id,fecha,concepto,importe,modo,nota,por) values($1,$2,$3,$4,$5,$6,$7)`, ['ing' + crypto.randomBytes(8).toString('hex'), o.fecha, txt(o.concepto), v, txt(o.modo, 40) || 'Otro', txt(o.nota, 2000), txt(o.por, 60)]);
  return { ok: true }; }
async function borrar(id) { if (!/^ing[0-9a-f]{16}$/.test(id || '')) throw new Error('No encuentro ese ingreso'); const D = await db(); await D.query(`delete from est_ingresos where id=$1`, [id]); return { ok: true }; }

// Junta las entradas del banco (listaE: mes → [{id,f,v,t}]) con las marcas y lo apuntado a mano
// → extra: total por mes de lo que cuenta · listaX: mes → movimientos (banco que cuenta y no cuenta, y a mano)
async function juntar(listaE) { const M = await marcas().catch(() => ({})), man = await manuales().catch(() => []);
  const extra = {}, listaX = {}, suma = (k, v) => { extra[k] = Math.round(((extra[k] || 0) + v) * 100) / 100; };
  // Si ya se apuntó a mano (mismo importe, ±7 días), la entrada del banco no se suma otra vez
  const yaMano = x => man.some(y => Math.abs(y.v - x.v) < 0.01 && Math.abs(new Date(y.f) - new Date(x.f)) <= 7 * 864e5);
  Object.entries(listaE || {}).forEach(([k, L]) => (L || []).forEach(x => { const auto = cuentaSola(x.t, x.v) && !yaMano(x), c = x.id && x.id in M ? M[x.id] : auto;
    (listaX[k] = listaX[k] || []).push({ id: x.id || '', f: x.f, v: x.v, t: x.t, banco: 1, cuenta: c, auto }); if (c) suma(k, x.v); }));
  man.forEach(x => { const k = x.f.slice(0, 7); (listaX[k] = listaX[k] || []).push(Object.assign({ mano: 1, cuenta: true }, x)); suma(k, x.v); });
  return { extra, listaX }; }

// Extraordinarios: ingresos o gastos que se marcan para poder ver la gráfica sin ellos (p. ej. una fianza o un pago puntual)
// clave: m:<movimiento del banco> · g:<gasto a mano> · i:<ingreso a mano> · t:<ticket de Holded> · p:<pack cobrado>
async function extraords() { const D = await db(); return (await D.query(`select clave, tipo, fecha::text f, importe::float v, concepto t from est_extraord order by fecha`)).rows; }
async function marcarExtra(o) { const clave = txt(o.clave, 120); if (!/^[mgitp]:.+/.test(clave)) throw new Error('Falta qué marcar'); const D = await db();
  if (!(o.on === true || o.on === 'true' || o.on === 1)) { await D.query(`delete from est_extraord where clave=$1`, [clave]); return { ok: true }; }
  const v = Math.round(Number(o.importe) * 100) / 100; if (!/^\d{4}-\d{2}-\d{2}$/.test(o.fecha || '') || !isFinite(v) || !v) throw new Error('Faltan datos');
  await D.query(`insert into est_extraord(clave,tipo,fecha,importe,concepto,por) values($1,$2,$3,$4,$5,$6) on conflict (clave) do update set tipo=excluded.tipo, fecha=excluded.fecha, importe=excluded.importe, concepto=excluded.concepto`, [clave, o.tipo === 'in' ? 'in' : 'ga', o.fecha, v, txt(o.concepto), txt(o.por, 60)]);
  return { ok: true }; }

module.exports = { extraords, marcarExtra, db, cuentaSola, marcar, guardar, borrar, juntar };
