// ── Para la gestoría: resumen de un periodo (normalmente un trimestre) ──
// IVA repercutido (facturas emitidas) y soportado (gastos) por tipo, retenciones practicadas (alquiler → 115, profesionales → 111),
// y los dos libros (emitidas y recibidas). El IVA se declara por empresa (NIF): por defecto, todas las actividades juntas.
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const FACX = require('./_facturacion');
const GX = require('./_gastos');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const esFecha = f => /^\d{4}-\d{2}-\d{2}$/.test(String(f || ''));
async function datos(o) {
  const D = await GX.db(); if (!esFecha(o.desde) || !esFecha(o.hasta)) throw new Error('Elige el periodo');
  const p = [o.desde, o.hasta], wa = o.actividad ? (p.push(o.actividad), ' and actividad=$3') : '';
  const F = (await D.query(`select id, codigo, fecha::text fecha, tipo, cliente, base::float base, cuota::float cuota, total::float total, impuestos, actividad, prueba from fac_facturas where estado='emitida' and fecha between $1 and $2${wa} order by fecha, emitida`, p)).rows;
  const G = (await D.query(`select id, fecha::text fecha, proveedor, numero, categoria, concepto, impuestos, base::float base, cuota::float cuota, irpf::float irpf, irpf_tipo::float irpf_tipo, total::float total, archivo, actividad, cuenta, comun, isp, isp_cuota::float isp_cuota, moneda, importe_moneda::float importe_moneda from fac_gastos where fecha between $1 and $2${wa ? ' and (actividad=$3 or comun)' : ''} order by fecha, creado`, p)).rows;
  // Prorrata: lo facturado con IVA entre todo lo facturado en el año (toda la empresa), redondeado al entero de arriba
  const C = await FACX.config(), reg = await GX.ivaReg(), anio = o.desde.slice(0, 4);
  const Y = (await D.query(`select coalesce(sum((x->>'base')::numeric) filter (where (x->>'tipo')::numeric > 0),0)::float suj, coalesce(sum((x->>'base')::numeric),0)::float tot from fac_facturas f, jsonb_array_elements(f.impuestos) x where f.estado='emitida' and extract(year from f.fecha)=$1`, [+anio])).rows[0];
  const pctAuto = Y.tot > 0 ? Math.min(100, Math.ceil(Y.suj / Y.tot * 100 - 1e-9)) : 0, pct = reg.pct != null ? reg.pct : pctAuto;
  const conIva = a => { const A = FACX.actDe(C, a || 'principal'); const t = A.id === 'principal' ? (C.iva.def || {}).tipo : (A.iva || C.iva.def || {}).tipo; return Number(t) > 0; };
  G.forEach(g => { const sop = r2(g.cuota + (g.isp_cuota || 0)), f = reg.modo === 'general' ? pct / 100 : g.comun ? pct / 100 : conIva(g.actividad) ? 1 : 0; g.deducible = r2(sop * f); g.no_deducible = r2(sop - g.deducible); });
  const porTipo = (L) => { const M = {}; L.forEach(x => (x.impuestos || []).forEach(i => { const k = i.tipo ? String(i.tipo) : 'exenta'; const m = M[k] = M[k] || { tipo: i.tipo || 0, base: 0, cuota: 0 }; m.base = r2(m.base + Number(i.base || 0)); m.cuota = r2(m.cuota + Number(i.cuota || 0)); })); return Object.values(M).sort((a, b) => b.tipo - a.tipo); };
  const rep = porTipo(F), sop = porTipo(G);
  const isp = { ue: { base: 0, cuota: 0 }, fuera: { base: 0, cuota: 0 } }; G.filter(g => g.isp === 'ue' || g.isp === 'fuera').forEach(g => { isp[g.isp].base = r2(isp[g.isp].base + g.base); isp[g.isp].cuota = r2(isp[g.isp].cuota + g.isp_cuota); });
  const ret = { alquiler: { base: 0, irpf: 0 }, profesionales: { base: 0, irpf: 0 } };
  G.filter(g => g.irpf).forEach(g => { const k = g.categoria === 'Alquiler' ? 'alquiler' : 'profesionales'; ret[k].base = r2(ret[k].base + g.base); ret[k].irpf = r2(ret[k].irpf + g.irpf); });
  const sum = (L, k) => r2(L.reduce((t, x) => t + (Number(x[k]) || 0), 0));
  const R = { emitidas: { n: F.length, base: sum(F, 'base'), cuota: sum(F, 'cuota'), total: sum(F, 'total') }, recibidas: { n: G.length, base: sum(G, 'base'), cuota: sum(G, 'cuota'), irpf: sum(G, 'irpf'), total: sum(G, 'total') } };
  R.isp = r2(isp.ue.cuota + isp.fuera.cuota); R.recibidas.soportado = r2(R.recibidas.cuota + R.isp); R.recibidas.deducible = sum(G, 'deducible'); R.recibidas.no_deducible = sum(G, 'no_deducible');
  R.devengado = r2(R.emitidas.cuota + R.isp); R.resultado = r2(R.devengado - R.recibidas.deducible);
  const falta = G.filter(g => !g.archivo && !GX.SIN_DOC.has(g.categoria)).length, pruebas = F.filter(f => f.prueba).length;
  const banco = (await D.query(`select count(*)::int n from fac_movimientos where estado='pendiente' and fecha between $1 and $2`, [o.desde, o.hasta])).rows[0].n;
  return { desde: o.desde, hasta: o.hasta, actividad: o.actividad || '', facturas: F, gastos: G, iva: { repercutido: rep, soportado: sop, isp, regimen: { modo: reg.modo, pct, pctAuto, fijo: reg.pct != null } }, retenciones: ret, resumen: R, avisos: { falta, pruebas, banco } };
}

const eur = n => (Number(n) || 0).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const fFmt = f => String(f || '').slice(0, 10).split('-').reverse().join('/');
const hex = h => { const m = String(h || '#c2552e').match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i) || [0, 'c2', '55', '2e']; return rgb(parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255); };
let _F = null; const fuentes = () => _F || (_F = { reg: Buffer.from(require('./_fuente_regular'), 'base64'), med: Buffer.from(require('./_fuentes').medium, 'base64'), bold: Buffer.from(require('./_fuentes').bold, 'base64') });

async function pdf(X, o) {
  o = o || {}; const doc = await PDFDocument.create(); doc.registerFontkit(fontkit);
  const B = fuentes(), fR = await doc.embedFont(B.reg, { subset: true }), fM = await doc.embedFont(B.med, { subset: true }), fB = await doc.embedFont(B.bold, { subset: true });
  const W = 595.28, H = 841.89, M = 42, AC = hex(o.color), NEG = rgb(0.1, 0.1, 0.1), GR = rgb(0.48, 0.43, 0.4), LN = rgb(0.92, 0.89, 0.86), CR = rgb(0.98, 0.965, 0.95);
  let pg, y;
  const nueva = () => { pg = doc.addPage([W, H]); y = H - M; pg.drawText(`${o.empresa || ''}${o.nif ? ' · ' + o.nif : ''}`, { x: M, y: 22, size: 7.5, font: fR, color: GR }); pg.drawText(`Página ${doc.getPageCount()}`, { x: W - M - fR.widthOfTextAtSize(`Página ${doc.getPageCount()}`, 7.5), y: 22, size: 7.5, font: fR, color: GR }); };
  const corta = (t, f, s, w) => { t = String(t || ''); if (f.widthOfTextAtSize(t, s) <= w) return t; while (t.length > 1 && f.widthOfTextAtSize(t + '…', s) > w) t = t.slice(0, -1); return t + '…'; };
  const txt = (t, x, f, s, c, al, w) => { t = w ? corta(t, f, s, w) : String(t); const tw = f.widthOfTextAtSize(t, s); pg.drawText(t, { x: al === 'r' ? x - tw : x, y, size: s, font: f, color: c || NEG }); };
  const sitio = h => { if (y - h < 40) nueva(); };
  nueva();
  // Cabecera
  txt('Resumen para la gestoría', M, fM, 20); y -= 20;
  txt(`${o.periodo || ''} · del ${fFmt(X.desde)} al ${fFmt(X.hasta)}${o.actNom ? ' · ' + o.actNom : ''}`, M, fR, 10, GR); y -= 14;
  txt(`${o.empresa || ''}${o.nif ? ' · NIF ' + o.nif : ''}`, M, fR, 10, GR); y -= 26;
  // Tarjetas
  const R = X.resumen, cw = (W - 2 * M - 20) / 3;
  const Rg = X.iva.regimen;
  [['IVA devengado', eur(R.devengado), `${R.emitidas.n} facturas${R.isp ? ' · ' + eur(R.isp) + ' de proveedores de fuera' : ''}`], ['IVA deducible', eur(R.recibidas.deducible), `de ${eur(R.recibidas.soportado)} soportado · ${Rg.modo === 'general' ? 'prorrata ' + Rg.pct + ' %' : 'sectores dif.'}`], [R.resultado >= 0 ? 'A ingresar (aprox.)' : 'A compensar (aprox.)', eur(Math.abs(R.resultado)), 'Devengado − deducible']].forEach(([a, b, c], i) => {
    const x = M + i * (cw + 10); pg.drawRectangle({ x, y: y - 62, width: cw, height: 66, color: i === 2 ? CR : rgb(1, 1, 1), borderColor: LN, borderWidth: 0.8 });
    pg.drawText(a.toUpperCase(), { x: x + 12, y: y - 14, size: 7, font: fB, color: GR }); pg.drawText(b, { x: x + 12, y: y - 36, size: 15, font: fM, color: i === 2 ? AC : NEG }); pg.drawText(corta(c, fR, 7.5, cw - 24), { x: x + 12, y: y - 52, size: 7.5, font: fR, color: GR }); });
  y -= 86;
  // IVA por tipo
  const tabla = (tit, cols, filas, tot) => { sitio(60); txt(tit, M, fM, 12); y -= 16;
    const fila = (vals, f, c, fondo) => { sitio(16); if (fondo) pg.drawRectangle({ x: M - 4, y: y - 4, width: W - 2 * M + 8, height: 15, color: fondo }); let x = M; cols.forEach((col, i) => { const v = vals[i] == null ? '' : vals[i]; if (col.r) txt(v, x + col.w, f, 7.8, c, 'r'); else txt(v, x, f, 7.8, c, null, col.w - 6); x += col.w; }); y -= 15; };
    fila(cols.map(c => c.t), fB, GR, CR); filas.forEach(v => { fila(v, fR, NEG); pg.drawLine({ start: { x: M, y: y + 11 }, end: { x: W - M, y: y + 11 }, thickness: 0.4, color: LN }); });
    if (tot) fila(tot, fM, NEG); y -= 12; };
  const civa = [{ t: 'Tipo', w: 140 }, { t: 'Base', w: 120, r: 1 }, { t: 'Cuota', w: 120, r: 1 }];
  tabla('IVA repercutido (facturas emitidas)', civa, X.iva.repercutido.map(i => [i.tipo ? i.tipo + ' %' : 'Exenta / sin IVA', eur(i.base), eur(i.cuota)]), ['Total', eur(R.emitidas.base), eur(R.emitidas.cuota)]);
  const Ip = X.iva.isp; if (Ip.ue.base || Ip.fuera.base) tabla('Inversión del sujeto pasivo (proveedores de fuera de España, 21 %)', civa, [Ip.ue.base ? ['Servicios de la UE', eur(Ip.ue.base), eur(Ip.ue.cuota)] : null, Ip.fuera.base ? ['De fuera de la UE', eur(Ip.fuera.base), eur(Ip.fuera.cuota)] : null].filter(Boolean), ['Total', eur(Ip.ue.base + Ip.fuera.base), eur(R.isp)]);
  tabla('IVA soportado (gastos)', civa, X.iva.soportado.map(i => [i.tipo ? i.tipo + ' %' : 'Sin IVA', eur(i.base), eur(i.cuota)]).concat(R.isp ? [['Sujeto pasivo (arriba)', '', eur(R.isp)]] : []), ['Total soportado', eur(R.recibidas.base), eur(R.recibidas.soportado)]);
  tabla(`IVA deducible · ${Rg.modo === 'general' ? 'prorrata general al ' + Rg.pct + ' %' : 'sectores diferenciados (lo común al ' + Rg.pct + ' %)'}`, [{ t: 'Qué', w: 240 }, { t: '', w: 120, r: 1 }, { t: 'Cuota', w: 120, r: 1 }], [['Se puede deducir', '', eur(R.recibidas.deducible)], ['No se puede deducir (es más gasto)', '', eur(R.recibidas.no_deducible)]]);
  const Rt = X.retenciones; if (Rt.alquiler.irpf || Rt.profesionales.irpf) tabla('Retenciones practicadas', [{ t: 'Qué', w: 240 }, { t: 'Base', w: 120, r: 1 }, { t: 'Retención', w: 120, r: 1 }], [Rt.alquiler.irpf ? ['Alquiler del local (modelo 115)', eur(Rt.alquiler.base), eur(Rt.alquiler.irpf)] : null, Rt.profesionales.irpf ? ['Profesionales (modelo 111)', eur(Rt.profesionales.base), eur(Rt.profesionales.irpf)] : null].filter(Boolean));
  const av = []; if (X.avisos.falta) av.push(`Hay ${X.avisos.falta} gasto${X.avisos.falta > 1 ? 's' : ''} sin la factura subida.`); if (X.avisos.banco) av.push(`Quedan ${X.avisos.banco} movimiento${X.avisos.banco > 1 ? 's' : ''} del banco por revisar en este periodo.`); if (X.avisos.pruebas) av.push(`${X.avisos.pruebas} facturas son la copia de prueba de los tickets de Holded (las que valen son las de Holded).`);
  if (av.length) { sitio(20 + av.length * 13); av.forEach(a => { txt('· ' + a, M, fR, 8.5, AC); y -= 13; }); y -= 10; }
  // Libros
  y -= 6; tabla('Facturas emitidas', [{ t: 'Fecha', w: 52 }, { t: 'Nº', w: 78 }, { t: 'Cliente', w: 170 }, { t: 'NIF', w: 70 }, { t: 'Base', w: 48, r: 1 }, { t: 'IVA', w: 42, r: 1 }, { t: 'Total', w: 51, r: 1 }],
    X.facturas.map(f => [fFmt(f.fecha), f.codigo, (f.cliente || {}).nombre || '', (f.cliente || {}).nif || '', eur(f.base).replace(' €', ''), eur(f.cuota).replace(' €', ''), eur(f.total).replace(' €', '')]), ['', '', `${X.facturas.length} facturas`, '', eur(R.emitidas.base).replace(' €', ''), eur(R.emitidas.cuota).replace(' €', ''), eur(R.emitidas.total).replace(' €', '')]);
  tabla('Facturas recibidas (gastos)', [{ t: 'Fecha', w: 52 }, { t: 'Proveedor', w: 140 }, { t: 'NIF', w: 66 }, { t: 'Nº', w: 70 }, { t: 'Base', w: 46, r: 1 }, { t: 'IVA', w: 40, r: 1 }, { t: 'Ret.', w: 36, r: 1 }, { t: 'Total', w: 61, r: 1 }],
    X.gastos.map(g => [fFmt(g.fecha), g.proveedor.nombre + (g.isp ? ' (ISP)' : '') + (g.comun ? ' · común' : ''), g.proveedor.nif || '', g.numero || (g.archivo ? '' : 'sin factura'), eur(g.base).replace(' €', ''), eur(g.cuota).replace(' €', ''), g.irpf ? eur(g.irpf).replace(' €', '') : '', eur(g.total).replace(' €', '')]), ['', `${X.gastos.length} gastos`, '', '', eur(R.recibidas.base).replace(' €', ''), eur(R.recibidas.cuota).replace(' €', ''), R.recibidas.irpf ? eur(R.recibidas.irpf).replace(' €', '') : '', eur(R.recibidas.total).replace(' €', '')]);
  sitio(30); txt('Importes en euros. El resultado del IVA es orientativo: lo calcula y lo presenta la gestoría.', M, fR, 7.5, GR);
  return Buffer.from(await doc.save());
}
// ── El año: resultados por mes y actividad, modelo 347 y retenciones del año ──
// o: el año (número) o { desde, hasta } (el periodo que se elija; los meses que toque)
async function anual(o) { const rango = typeof o === 'object' && o && esFecha(o.desde) && esFecha(o.hasta), anio = rango ? +o.desde.slice(0, 4) : +o;
  const desde = rango ? o.desde : `${anio}-01-01`, hasta = rango ? o.hasta : `${anio}-12-31`, X = await datos({ desde, hasta }), C = await FACX.config();
  const acts = C.actividades.map(a => a.id), M = [], idx = {};
  // Desde el primer mes con datos (si el periodo empieza antes), y como mucho 60 meses
  const primero = [...X.facturas, ...X.gastos].reduce((m, x) => x.fecha < m ? x.fecha : m, hasta), ini = primero > desde ? primero : desde;
  const tope = new Date(hasta.slice(0, 7) + '-01T00:00:00Z'); tope.setUTCMonth(tope.getUTCMonth() - 59); const ini2 = ini.slice(0, 7) < tope.toISOString().slice(0, 7) ? tope.toISOString().slice(0, 7) : ini.slice(0, 7);
  for (let d = new Date(ini2 + '-01T00:00:00Z'); d.toISOString().slice(0, 7) <= hasta.slice(0, 7) && M.length < 60; d.setUTCMonth(d.getUTCMonth() + 1)) { const k = d.toISOString().slice(0, 7); idx[k] = M.length; M.push({ mes: k, ingresos: {}, gastos: {} }); }
  const mesDe = f => M[idx[f.slice(0, 7)]] || { ingresos: {}, gastos: {} };
  X.facturas.forEach(f => { const m = mesDe(f.fecha), k = f.actividad || 'principal'; m.ingresos[k] = r2((m.ingresos[k] || 0) + f.base); });
  // Gasto real: base + el IVA que no se deduce − (nada de la retención: se paga a Hacienda igual)
  X.gastos.forEach(g => { const m = mesDe(g.fecha), k = g.comun ? 'comun' : (g.actividad || 'principal'); m.gastos[k] = r2((m.gastos[k] || 0) + g.base + g.no_deducible); });
  // 347: más de 3.005,06 € al año con el mismo NIF español (sin lo que lleva retención ni lo de proveedores de fuera)
  const T = {}; const suma = (tipo, nif, nombre, f, imp) => { nif = String(nif || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); if (!nif) return; const k = tipo + nif, t = T[k] = T[k] || { tipo, nif, nombre, total: 0, tri: [0, 0, 0, 0] }; const q = Math.ceil(+f.slice(5, 7) / 3) - 1; t.total = r2(t.total + imp); t.tri[q] = r2(t.tri[q] + imp); };
  X.facturas.forEach(f => suma('cliente', (f.cliente || {}).nif, (f.cliente || {}).nombre, f.fecha, f.total));
  X.gastos.filter(g => !g.isp && !g.irpf && !GX.SIN_DOC.has(g.categoria)).forEach(g => suma('proveedor', g.proveedor.nif, g.proveedor.nombre, g.fecha, g.total + g.irpf));
  const m347 = Object.values(T).filter(t => Math.abs(t.total) > 3005.06).sort((a, b) => b.total - a.total);
  // Retenciones del año por perceptor (190 profesionales, 180 alquiler)
  const R = {}; X.gastos.filter(g => g.irpf).forEach(g => { const k = (g.categoria === 'Alquiler' ? '180' : '190') + (g.proveedor.nif || g.proveedor.nombre); const x = R[k] = R[k] || { modelo: g.categoria === 'Alquiler' ? '180' : '190', nif: g.proveedor.nif, nombre: g.proveedor.nombre, base: 0, irpf: 0 }; x.base = r2(x.base + g.base); x.irpf = r2(x.irpf + g.irpf); });
  return { anio, desde, hasta, actividades: acts, meses: M, m347, retenciones: Object.values(R), resumen: X.resumen, iva: X.iva, avisos: X.avisos };
}

// ── Informe de facturación (para un banco, un alquiler, un aval): lo facturado mes a mes en un periodo, en PDF ──
// Solo ingresos (base sin IVA de las facturas y tickets emitidos), sin gastos: es lo que piden para ver la actividad
async function informeFacturacion(o) { const desde = o.desde, hasta = o.hasta; if (!esFecha(desde) || !esFecha(hasta)) throw new Error('Elige el periodo');
  const A = await anual({ desde, hasta }), C = await FACX.config();
  const meses = A.meses.map(m => ({ mes: m.mes, v: r2(Object.values(m.ingresos).reduce((t, x) => t + x, 0)) }));
  const total = r2(meses.reduce((t, m) => t + m.v, 0)), conDatos = meses.filter(m => m.v > 0), media = conDatos.length ? r2(total / conDatos.length) : 0;
  const doc = await PDFDocument.create(); doc.registerFontkit(fontkit);
  const B = fuentes(), fR = await doc.embedFont(B.reg, { subset: true }), fM = await doc.embedFont(B.med, { subset: true }), fB = await doc.embedFont(B.bold, { subset: true });
  const W = 595.28, H = 841.89, M = 50, AC = hex(o.color), NEG = rgb(0.1, 0.1, 0.1), GR = rgb(0.48, 0.43, 0.4), LN = rgb(0.9, 0.87, 0.84), CR = rgb(0.98, 0.965, 0.95);
  const pg = doc.addPage([W, H]); let y = H - M;
  const txt = (t, x, f, s, c, al) => { t = String(t); const tw = f.widthOfTextAtSize(t, s); pg.drawText(t, { x: al === 'r' ? x - tw : al === 'c' ? x - tw / 2 : x, y, size: s, font: f, color: c || NEG }); };
  const E = C.emisor || {}, MES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  txt(E.razon || '', M, fB, 11); txt(o.marca || '', W - M, fM, 11, AC, 'r'); y -= 14;
  txt(`NIF ${E.nif || ''}${E.direccion ? ' · ' + [E.direccion, E.cp, E.ciudad].filter(Boolean).join(', ') : ''}`, M, fR, 8.5, GR); y -= 12;
  pg.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.8, color: NEG }); y -= 40;
  txt('Informe de facturación', M, fM, 22); y -= 20;
  txt(`Del ${fFmt(desde)} al ${fFmt(hasta)}`, M, fR, 10.5, GR); y -= 34;
  // Tarjetas
  const cw = (W - 2 * M - 20) / 3;
  [['FACTURADO EN EL PERIODO', eur(total)], ['MEDIA MENSUAL', eur(media)], ['MESES CON ACTIVIDAD', String(conDatos.length)]].forEach(([a, b], i) => { const x = M + i * (cw + 10);
    pg.drawRectangle({ x, y: y - 58, width: cw, height: 62, color: i === 0 ? CR : rgb(1, 1, 1), borderColor: LN, borderWidth: 0.8 });
    pg.drawText(a, { x: x + 12, y: y - 14, size: 6.8, font: fB, color: GR }); pg.drawText(b, { x: x + 12, y: y - 40, size: 16, font: fM, color: i === 0 ? AC : NEG }); });
  y -= 92;
  // Gráfico de barras
  const gh = 120, gw = W - 2 * M, mx = Math.max(1, ...meses.map(m => m.v)), bw = gw / Math.max(meses.length, 1);
  pg.drawLine({ start: { x: M, y: y - gh }, end: { x: W - M, y: y - gh }, thickness: 0.6, color: LN });
  meses.forEach((m, i) => { const h = m.v / mx * (gh - 14), x = M + i * bw + bw * 0.22, w = bw * 0.56;
    if (h > 0) pg.drawRectangle({ x, y: y - gh, width: w, height: h, color: AC });
    const ms = MES[+m.mes.slice(5, 7) - 1].slice(0, 3); const tw = fR.widthOfTextAtSize(ms, 7.5); pg.drawText(ms, { x: x + w / 2 - tw / 2, y: y - gh - 12, size: 7.5, font: fR, color: GR }); });
  y -= gh + 40;
  // Tabla
  txt('Mes a mes', M, fM, 12); y -= 18;
  pg.drawRectangle({ x: M - 4, y: y - 5, width: gw + 8, height: 17, color: CR }); txt('MES', M, fB, 7.5, GR); txt('FACTURADO (SIN IVA)', W - M, fB, 7.5, GR, 'r'); y -= 18;
  meses.forEach(m => { txt(`${MES[+m.mes.slice(5, 7) - 1]} ${m.mes.slice(0, 4)}`, M, fR, 10); txt(eur(m.v), W - M, fR, 10, NEG, 'r'); y -= 5; pg.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.4, color: LN }); y -= 13; });
  y -= 2; txt('Total', M, fB, 10.5); txt(eur(total), W - M, fB, 10.5, NEG, 'r'); y -= 30;
  const nota = `Importes sin IVA de las facturas y tickets emitidos por ${E.razon || 'la empresa'} en el periodo, según sus registros de facturación. Informe generado el ${fFmt(FACX.isoMad ? FACX.isoMad() : new Date().toISOString())}.`;
  const pal = nota.split(' '); let l = ''; pal.forEach(w => { if (fR.widthOfTextAtSize(l + ' ' + w, 8.5) > gw) { txt(l.trim(), M, fR, 8.5, GR); y -= 12; l = ''; } l += ' ' + w; }); if (l.trim()) txt(l.trim(), M, fR, 8.5, GR);
  return Buffer.from(await doc.save()); }

module.exports = { datos, pdf, anual, informeFacturacion };
