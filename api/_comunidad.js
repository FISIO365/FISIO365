// ── COMUNIDADES: grupos de pacientes y canales de difusión dentro del chat (Postgres) ──
// · grupo: hablan entre ellos y con el equipo (como un grupo de WhatsApp). Los pacientes solo ven el NOMBRE DE PILA de los demás (nunca teléfono ni apellidos).
// · canal: solo publica el equipo (texto, fotos, PDF); los pacientes leen y reaccionan.
// Se entra por invitación del equipo (el paciente acepta) o, si la comunidad es «abierta», apuntándose desde la app.
// Equipo: action=seg-com (con la contraseña del panel). Paciente: action=com&patientId=… (desde la app).
const PG = require('./_pg');
const crypto = require('crypto');

const SQL = `create table if not exists com_grupos (id text primary key, tipo text not null default 'grupo', nombre text not null, descr text not null default '', color text not null default 'coral', abierto boolean not null default false, archivado boolean not null default false, creado_por text not null default '', creado timestamptz not null default now(), ultimo timestamptz not null default now());
create table if not exists com_miembros (grupo text not null, paciente text not null, nombre text not null default '', completo text not null default '', estado text not null default 'invitado', silencio boolean not null default false, leido timestamptz not null default now(), invitado_por text not null default '', alta timestamptz not null default now(), primary key (grupo, paciente));
create index if not exists com_miembros_pac on com_miembros (paciente, estado);
create table if not exists com_mensajes (id text primary key, grupo text not null, de_tipo text not null, de_id text not null default '', de_nombre text not null default '', texto text not null default '', adj jsonb, reac jsonb not null default '{}'::jsonb, borrado boolean not null default false, creado timestamptz not null default now());
create index if not exists com_mensajes_grupo on com_mensajes (grupo, creado)`;
const ini = global.__comIni || (global.__comIni = {});
async function db() {
  if (!ini.p) ini.p = (async () => { for (const s of SQL.split(/;\s*\n/).map(x => x.trim()).filter(Boolean)) await PG.db().query(s); })().catch(e => { ini.p = null; throw e; });
  await ini.p; return PG.db();
}
const nuevo = p => p + crypto.randomBytes(8).toString('hex');
const pila = n => { const w = String(n || '').trim().split(/\s+/)[0] || ''; return w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : 'Paciente'; };
const COLORES = ['coral', 'verde', 'azul', 'lila', 'arena'];
const REACC = ['❤️', '👏', '💪', '😂', '🙏'];
const TIPOS_OK = /^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf|video\/(mp4|quicktime))$/;
const recId = s => /^rec[A-Za-z0-9]{14}$/.test(String(s || ''));

const grupoF = r => ({ id: r.id, tipo: r.tipo, nombre: r.nombre, descr: r.descr, color: r.color, abierto: !!r.abierto, archivado: !!r.archivado, creado: r.creado, ultimo: r.ultimo });
// Un mensaje como lo ve quien mira: al paciente nunca le llega el id de otro paciente
const msgF = (m, yo) => ({ id: m.id, de: m.de_tipo, nombre: m.de_nombre, mio: !!yo && m.de_id === yo, texto: m.borrado ? '' : m.texto, adj: m.borrado ? null : m.adj || null, borrado: !!m.borrado, fecha: m.creado,
  reac: Object.fromEntries(Object.entries(m.reac || {}).map(([e, L]) => [e, { n: (L || []).length, mia: !!yo && (L || []).includes(yo) }]).filter(([, x]) => x.n)) });

async function resumenes(D, ids) { // último mensaje de cada grupo
  if (!ids.length) return {};
  const r = await D.query(`select g.id, (select row_to_json(m) from com_mensajes m where m.grupo = g.id order by m.creado desc limit 1) ult from com_grupos g where g.id = any($1)`, [ids]);
  const o = {}; r.rows.forEach(x => { o[x.id] = { ult: x.ult ? { texto: x.ult.borrado ? 'Mensaje borrado' : x.ult.texto || (x.ult.adj ? (/^image/.test(x.ult.adj.tipo || '') ? '📷 Foto' : /^video/.test(x.ult.adj.tipo || '') ? '🎬 Vídeo' : '📄 ' + (x.ult.adj.nombre || 'Archivo')) : ''), nombre: x.ult.de_nombre, de: x.ult.de_tipo, fecha: x.ult.creado } : null }; });
  return o;
}
async function sinLeer(D, grupo, desde, yo) { const r = await D.query("select count(*)::int n from com_mensajes where grupo = $1 and creado > $2 and de_id <> $3 and not borrado", [grupo, desde, yo]); return r.rows[0].n; }

async function guardarAdj(D, q) {
  const a = q.archivo; if (!a || !a.base64) return null;
  const tipo = String(a.tipo || ''); if (!TIPOS_OK.test(tipo)) throw new Error('Solo fotos, PDF o vídeos cortos');
  const buf = Buffer.from(String(a.base64), 'base64'); if (buf.length > 3 * 1024 * 1024) throw new Error('El archivo es demasiado grande (máx. 3 MB). Para vídeos largos, pega el enlace');
  const x = await PG.guardarArchivo(D, buf, String(a.nombre || 'archivo').slice(0, 140), tipo);
  return { url: x.url, nombre: x.filename || a.nombre || 'archivo', tipo, bytes: buf.length };
}
async function publicar(D, g, de, q, ctx) {
  const texto = String(q.texto || '').trim().slice(0, 4000), adj = await guardarAdj(D, q);
  if (!texto && !adj) return { ok: false, error: 'Mensaje vacío' };
  const id = nuevo('cm');
  await D.query('insert into com_mensajes (id, grupo, de_tipo, de_id, de_nombre, texto, adj) values ($1,$2,$3,$4,$5,$6,$7)', [id, g.id, de.tipo, de.id, de.nombre, texto, adj ? JSON.stringify(adj) : null]);
  await D.query('update com_grupos set ultimo = now() where id = $1', [g.id]);
  if (de.tipo === 'paciente') await D.query('update com_miembros set leido = now() where grupo = $1 and paciente = $2', [g.id, de.id]);
  // Aviso al móvil de los que están dentro (sin el que escribe ni los que lo tienen silenciado)
  try { const L = (await D.query("select paciente from com_miembros where grupo = $1 and estado = 'dentro' and not silencio and paciente <> $2", [g.id, de.id])).rows.map(x => x.paciente);
    const cuerpo = (g.tipo === 'canal' ? '' : de.nombre + ': ') + (texto || (adj ? (/^image/.test(adj.tipo) ? '📷 Foto' : /^video/.test(adj.tipo) ? '🎬 Vídeo' : '📄 ' + adj.nombre) : '')).slice(0, 140);
    const { avisar } = require('./_push');
    await Promise.all(L.slice(0, 300).map(p => avisar('paciente', p, { title: g.nombre, body: cuerpo, url: '/?s=mensajes&g=' + g.id, tag: 'com-' + g.id }).catch(() => {})));
  } catch (e) {}
  const m = (await D.query('select * from com_mensajes where id = $1', [id])).rows[0];
  return { ok: true, mensaje: msgF(m, de.tipo === 'paciente' ? de.id : '') };
}
async function hilo(D, grupo, yo, antes) {
  const r = antes ? await D.query('select * from com_mensajes where grupo = $1 and creado < $2 order by creado desc limit 80', [grupo, antes])
    : await D.query('select * from com_mensajes where grupo = $1 order by creado desc limit 80', [grupo]);
  return r.rows.reverse().map(m => msgF(m, yo));
}
async function reaccionar(D, msgId, grupo, yo, emoji) {
  if (!REACC.includes(emoji)) return { ok: false, error: 'Reacción no válida' };
  const m = (await D.query('select reac from com_mensajes where id = $1 and grupo = $2', [msgId, grupo])).rows[0]; if (!m) return { ok: false, error: 'No existe' };
  const R = m.reac || {}; const ya = (R[emoji] || []).includes(yo);
  Object.keys(R).forEach(e => { R[e] = (R[e] || []).filter(x => x !== yo); if (!R[e].length) delete R[e]; }); // una reacción por persona
  if (!ya) (R[emoji] = R[emoji] || []).push(yo);
  await D.query('update com_mensajes set reac = $1 where id = $2', [JSON.stringify(R), msgId]);
  return { ok: true };
}

// ── Equipo (panel) ──
async function equipo(q, ctx) {
  const D = await db(), op = String(q.op || 'lista'), quien = String(q.quien || '').trim().slice(0, 60) || 'Equipo';
  const yoEq = 'eq:' + quien.split(' ')[0].toLowerCase();
  const G = async id => { const r = await D.query('select * from com_grupos where id = $1', [String(id || '')]); return r.rows[0] || null; };
  if (op === 'lista') {
    const r = await D.query(`select g.*, (select count(*) from com_miembros m where m.grupo = g.id and m.estado = 'dentro')::int dentro, (select count(*) from com_miembros m where m.grupo = g.id and m.estado = 'invitado')::int invitados
      from com_grupos g where not g.archivado or $1 order by g.ultimo desc`, [!!q.archivados]);
    const S = await resumenes(D, r.rows.map(x => x.id));
    return { ok: true, grupos: r.rows.map(x => Object.assign(grupoF(x), { dentro: x.dentro, invitados: x.invitados, ult: (S[x.id] || {}).ult || null })), reacciones: REACC, colores: COLORES };
  }
  if (op === 'crear' || op === 'editar') {
    const nombre = String(q.nombre || '').trim().slice(0, 60); if (!nombre) return { ok: false, error: 'Ponle un nombre' };
    const tipo = q.tipo === 'canal' ? 'canal' : 'grupo', descr = String(q.descr || '').trim().slice(0, 400), color = COLORES.includes(q.color) ? q.color : 'coral', abierto = !!q.abierto;
    if (op === 'crear') { const id = nuevo('cg'); await D.query('insert into com_grupos (id, tipo, nombre, descr, color, abierto, creado_por) values ($1,$2,$3,$4,$5,$6,$7)', [id, tipo, nombre, descr, color, abierto, quien]); return { ok: true, grupo: grupoF(await G(id)) }; }
    const g = await G(q.id); if (!g) return { ok: false, error: 'No existe' };
    await D.query('update com_grupos set nombre = $2, descr = $3, color = $4, abierto = $5 where id = $1', [g.id, nombre, descr, color, abierto]);
    return { ok: true, grupo: grupoF(await G(g.id)) };
  }
  const g = await G(q.id || q.grupo); if (!g) return { ok: false, error: 'Esa comunidad ya no existe' };
  if (op === 'archivar') { await D.query('update com_grupos set archivado = $2 where id = $1', [g.id, !g.archivado]); return { ok: true, archivado: !g.archivado }; }
  if (op === 'miembros') {
    const r = await D.query("select * from com_miembros where grupo = $1 and estado <> 'salido' order by estado, completo", [g.id]);
    return { ok: true, miembros: r.rows.map(m => ({ id: m.paciente, nombre: m.completo || m.nombre, estado: m.estado, alta: m.alta })) };
  }
  if (op === 'invitar') { // pacientes: [{id, nombre}]
    const L = (Array.isArray(q.pacientes) ? q.pacientes : []).filter(p => p && recId(p.id)).slice(0, 300); if (!L.length) return { ok: false, error: 'Elige al menos un paciente' };
    let n = 0; const { avisar } = require('./_push');
    for (const p of L) {
      const ya = (await D.query('select estado from com_miembros where grupo = $1 and paciente = $2', [g.id, p.id])).rows[0];
      if (ya && ya.estado !== 'salido') continue;
      await D.query(`insert into com_miembros (grupo, paciente, nombre, completo, estado, invitado_por) values ($1,$2,$3,$4,'invitado',$5)
        on conflict (grupo, paciente) do update set estado = 'invitado', invitado_por = $5, alta = now()`, [g.id, p.id, pila(p.nombre), String(p.nombre || '').trim().slice(0, 120), quien]);
      n++; avisar('paciente', p.id, { title: 'Te invitan a una comunidad', body: `${g.nombre}${g.descr ? ' · ' + g.descr.slice(0, 90) : ''}`, url: '/?s=mensajes&g=' + g.id, tag: 'com-inv-' + g.id }).catch(() => {});
    }
    return { ok: true, invitados: n };
  }
  if (op === 'quitar') { if (!recId(q.paciente)) return { ok: false }; await D.query("update com_miembros set estado = 'salido' where grupo = $1 and paciente = $2", [g.id, q.paciente]); return { ok: true }; }
  if (op === 'hilo') return { ok: true, grupo: grupoF(g), mensajes: await hilo(D, g.id, yoEq, q.antes || null), reacciones: REACC };
  if (op === 'enviar') { try { return await publicar(D, g, { tipo: 'equipo', id: yoEq, nombre: quien.split(' ')[0] }, q, ctx); } catch (e) { return { ok: false, error: e.message }; } }
  if (op === 'borrar') { await D.query('update com_mensajes set borrado = true where id = $1 and grupo = $2', [String(q.msg || ''), g.id]); return { ok: true }; }
  if (op === 'reaccion') return reaccionar(D, String(q.msg || ''), g.id, yoEq, q.emoji);
  return { ok: false, error: 'Operación no válida' };
}

// ── Paciente (app) ──
async function paciente(q, ctx) {
  const pid = String(q.patientId || ''); if (!recId(pid)) return { ok: false, error: 'Falta paciente' };
  const op = String(q.op || 'mis');
  if (op === 'contar') return { ok: true, n: await sinLeerTotal(pid) };
  const D = await db();
  if (op === 'mis') {
    const r = await D.query(`select g.*, m.estado, m.leido, m.silencio from com_miembros m join com_grupos g on g.id = m.grupo where m.paciente = $1 and m.estado in ('dentro','invitado') and not g.archivado order by g.ultimo desc`, [pid]);
    const S = await resumenes(D, r.rows.map(x => x.id));
    const grupos = []; for (const x of r.rows) grupos.push(Object.assign(grupoF(x), { estado: x.estado, silencio: !!x.silencio, ult: x.estado === 'dentro' ? (S[x.id] || {}).ult || null : null, sinLeer: x.estado === 'dentro' ? await sinLeer(D, x.id, x.leido, pid) : 0 }));
    const ab = await D.query(`select g.*, (select count(*) from com_miembros m where m.grupo = g.id and m.estado = 'dentro')::int dentro from com_grupos g where g.abierto and not g.archivado and not exists (select 1 from com_miembros m where m.grupo = g.id and m.paciente = $1 and m.estado in ('dentro','invitado')) order by g.nombre`, [pid]);
    return { ok: true, grupos, abiertos: ab.rows.map(x => Object.assign(grupoF(x), { dentro: x.dentro })) };
  }
  const g = (await D.query('select * from com_grupos where id = $1 and not archivado', [String(q.grupo || '')])).rows[0]; if (!g) return { ok: false, error: 'Esta comunidad ya no existe' };
  const yo = (await D.query('select * from com_miembros where grupo = $1 and paciente = $2', [g.id, pid])).rows[0];
  if (op === 'unirse') { // aceptar una invitación, o apuntarse a una abierta
    if (!(yo && yo.estado === 'invitado') && !g.abierto) return { ok: false, error: 'Esta comunidad es solo por invitación' };
    let nombre = yo ? yo.completo : '';
    if (!nombre) { try { const p = await ctx.at(`${ctx.PACIENTES}/${pid}`); nombre = String(((p || {}).fields || {})['FULL NAME'] || '').trim(); } catch (e) {} }
    await D.query(`insert into com_miembros (grupo, paciente, nombre, completo, estado, leido) values ($1,$2,$3,$4,'dentro', now() - interval '30 days')
      on conflict (grupo, paciente) do update set estado = 'dentro', alta = now()`, [g.id, pid, pila(nombre), nombre.slice(0, 120)]);
    return { ok: true };
  }
  if (op === 'rechazar' || op === 'salir') { if (yo) await D.query("update com_miembros set estado = 'salido' where grupo = $1 and paciente = $2", [g.id, pid]); return { ok: true }; }
  if (op === 'info') { // lo que ve antes de entrar (y la lista de nombres de pila si ya está dentro)
    const n = (await D.query("select count(*)::int n from com_miembros where grupo = $1 and estado = 'dentro'", [g.id])).rows[0].n;
    const nombres = yo && yo.estado === 'dentro' && g.tipo === 'grupo' ? (await D.query("select nombre from com_miembros where grupo = $1 and estado = 'dentro' order by nombre", [g.id])).rows.map(x => x.nombre) : [];
    return { ok: true, grupo: Object.assign(grupoF(g), { dentro: n }), estado: yo ? yo.estado : '', nombres, silencio: !!(yo && yo.silencio) };
  }
  if (!yo || yo.estado !== 'dentro') return { ok: false, error: 'No estás en esta comunidad' };
  if (op === 'hilo') { const m = await hilo(D, g.id, pid, q.antes || null); if (!q.antes) await D.query('update com_miembros set leido = now() where grupo = $1 and paciente = $2', [g.id, pid]); return { ok: true, grupo: grupoF(g), mensajes: m, reacciones: REACC }; }
  if (op === 'enviar') { if (g.tipo === 'canal') return { ok: false, error: 'En este canal solo publica el equipo' }; try { return await publicar(D, g, { tipo: 'paciente', id: pid, nombre: yo.nombre }, q, ctx); } catch (e) { return { ok: false, error: e.message }; } }
  if (op === 'reaccion') return reaccionar(D, String(q.msg || ''), g.id, pid, q.emoji);
  if (op === 'borrar') { await D.query('update com_mensajes set borrado = true where id = $1 and grupo = $2 and de_id = $3', [String(q.msg || ''), g.id, pid]); return { ok: true }; }
  if (op === 'silencio') { await D.query('update com_miembros set silencio = $3 where grupo = $1 and paciente = $2', [g.id, pid, !!q.on]); return { ok: true }; }
  return { ok: false, error: 'Operación no válida' };
}
// Sin leer en total (para el puntito del Chat de la app)
async function sinLeerTotal(pid) { if (!recId(pid)) return 0; try { const D = await db(); const r = await D.query(`select count(*)::int n from com_mensajes c join com_miembros m on m.grupo = c.grupo and m.paciente = $1 and m.estado = 'dentro' join com_grupos g on g.id = c.grupo and not g.archivado where c.creado > m.leido and c.de_id <> $1 and not c.borrado`, [pid]);
  const i = await D.query(`select count(*)::int n from com_miembros m join com_grupos g on g.id = m.grupo and not g.archivado where m.paciente = $1 and m.estado = 'invitado'`, [pid]); return r.rows[0].n + i.rows[0].n; } catch (e) { return 0; } }

module.exports = { equipo, paciente, sinLeerTotal, REACC };
