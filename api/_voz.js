// Asistente de llamadas (ElevenLabs Agents): el teléfono de la clínica, cuando se desvía, lo coge un agente de voz.
// ElevenLabs llama aquí:
//  · voz-inicio   → al empezar cada llamada (webhook de inicio): saludo, si está encendido, quién llama y lo que debe saber de la clínica
//  · voz-huecos, voz-reservar, voz-mis-citas, voz-anular, voz-recado → herramientas que usa durante la llamada
//  · voz-fin      → al acabar (webhook post-llamada): el resumen queda en Configuración › Asistente de llamadas
// Todas piden la clave del asistente (cabecera x-voz-key o ?k=). El panel usa voz-panel con la contraseña del panel.
// Desde el panel se elige: Encendido (coge todas), Desvío (solo las que no cogéis) o Apagado; el panel da el código para marcar en el móvil.
const crypto = require('crypto');
const CIT = 'tblTPlcuiSjQngkaD', PAC = 'tbldBVgClS4HY2mOJ', CONTACTO = 'tblgsMcknBLDyfWHu';

const clave = () => crypto.createHmac('sha256', String(process.env.FISIO_PASSWORD || 'sin-clave')).update('asistente-llamadas-v1').digest('hex').slice(0, 32);
const tel9 = s => String(s || '').replace(/\D/g, '').slice(-9);
const hoyM = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'], MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const fLarga = f => { const [y, m, d] = String(f).slice(0, 10).split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1, d, 12)); return `${DIAS[dt.getUTCDay()]} ${d} de ${MESES[m - 1]}`; };
const hh = h => { const m = String(h || '').match(/(\d{1,2}):(\d{2})/); return m ? m[1].padStart(2, '0') + ':' + m[2] : ''; };
const cuando = (f, h) => `${fLarga(f)} a las ${hh(h)}`;
const nm = v => { if (Array.isArray(v)) v = v[0]; return v && typeof v === 'object' ? (v.name || '') : String(v || ''); };
// Horas que faltan para una cita (fecha y hora de Madrid)
const horasHasta = (f, h) => { const [y, m, d] = String(f).slice(0, 10).split('-').map(Number), [H, M] = hh(h).split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, H, M), off = (() => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Madrid', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - guess; })();
  return (guess - off - Date.now()) / 36e5; };

const CFG_DEF = { modo: 'desvio', mensaje: '', extra: '', faq: [], numero: '' };
// Encendido: coge todas (desvío incondicional en el móvil) · Desvío: solo las que no cogéis (desvío si no contesta/ocupado) · Apagado: ninguna
const MODOS = { siempre: 'Coge todas las llamadas', desvio: 'Coge solo las que no cogéis vosotros', apagado: 'No coge ninguna' };
const modoDe = m => MODOS[m] ? m : m === 'activo' || m === 'recados' ? 'desvio' : 'desvio';

async function manejar(req, res, D) {
  const action = String(req.query.action || '');
  const q = Object.assign({}, req.query, req.method === 'POST' && req.body && typeof req.body === 'object' ? req.body : {});
  const base = `https://${req.headers.host || 'app.fisioterapia365.com'}`;
  const cfg = Object.assign({}, CFG_DEF, (await D.ajuste('voz', null)) || {}); cfg.modo = modoDe(cfg.modo);

  // ── Panel: leer y guardar la configuración, ver las últimas llamadas ──
  if (action === 'voz-panel') {
    if (!process.env.FISIO_PASSWORD || String(q.pwd || '').trim() !== process.env.FISIO_PASSWORD.trim()) return res.status(401).json({ ok: false, error: 'No autorizado' });
    if (q.op === 'guardar') {
      const v = q.cfg || {}, nuevo = { modo: MODOS[v.modo] ? v.modo : cfg.modo, numero: v.numero == null ? (cfg.numero || '') : String(v.numero).replace(/[^\d+]/g, '').slice(0, 16), mensaje: String(v.mensaje == null ? cfg.mensaje : v.mensaje).trim().slice(0, 600), extra: String(v.extra == null ? cfg.extra : v.extra).trim().slice(0, 6000),
        faq: Array.isArray(v.faq) ? v.faq.map(x => ({ p: String((x && x.p) || '').trim().slice(0, 300), r: String((x && x.r) || '').trim().slice(0, 1500), f: String((x && x.f) || '').slice(0, 30) })).filter(x => x.p && x.r).slice(0, 200) : (cfg.faq || []) };
      await D.guardarAjuste('voz', nuevo, String(q.quien || 'panel').slice(0, 60));
      return res.status(200).json({ ok: true, cfg: nuevo });
    }
    if (q.op === 'montar') return montar(q, res, D, base);
    if (q.op === 'web') { // leer la web de la clínica (portada y hasta 10 páginas suyas) para que el asistente la conozca
      const C = await D.conf().catch(() => ({})); let w = String(q.url || ((C.clinica || {}).web) || '').trim(); if (!w) return res.status(200).json({ ok: false, error: 'Pon la web de la clínica en Ajustes › Datos de la clínica' });
      if (!/^https?:\/\//.test(w)) w = 'https://' + w; let raiz; try { raiz = new URL(w); } catch (e) { return res.status(200).json({ ok: false, error: 'La web no es válida' }); }
      const limpia = h => String(h).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<footer[\s\S]*?<\/footer>|<header[\s\S]*?<\/header>/gi, ' ').replace(/<\/(p|h\d|li|div|br)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8217;|&rsquo;/g, "'").replace(/&#\d+;|&[a-z]+;/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
      const trae = async u => { const ac = new AbortController(), t = setTimeout(() => ac.abort(), 8000); try { const r = await fetch(u, { signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0 FISIO365-asistente' } }); return r.ok ? await r.text() : ''; } catch (e) { return ''; } finally { clearTimeout(t); } };
      const h0 = await trae(raiz.href); if (!h0) return res.status(200).json({ ok: false, error: 'No se ha podido abrir la web' });
      const links = [...new Set([...h0.matchAll(/href=["']([^"'#?]+)["']/gi)].map(m => { try { return new URL(m[1], raiz).href; } catch (e) { return ''; } }).filter(u => u && new URL(u).host === raiz.host && !/\.(jpe?g|png|gif|webp|pdf|svg|css|js|xml)$/i.test(u) && !/wp-(admin|json|content|includes)|feed|tag\/|author\/|login|carrito|cart|checkout|legal|privacidad|cookies/i.test(u)))].filter(u => u !== raiz.href).slice(0, 10);
      const pags = [{ u: raiz.href, h: h0 }]; for (const u of links) { const h = await trae(u); if (h) pags.push({ u, h }); }
      const vistos = new Set(), partes = pags.map(x => { const tit = (x.h.match(/<title>([^<]*)/i) || [])[1] || x.u; const lin = limpia(x.h).split('\n').map(l => l.trim()).filter(l => l.length > 25 && !vistos.has(l) && (vistos.add(l), true)); return lin.length ? `## ${limpia(tit).slice(0, 80)}\n${lin.join('\n')}` : ''; }).filter(Boolean);
      const txt = partes.join('\n\n').slice(0, 14000);
      await D.guardarAjuste('voz_web', { url: raiz.href, txt, paginas: pags.length, cuando: new Date().toISOString() }, String(q.quien || 'panel').slice(0, 60));
      return res.status(200).json({ ok: true, paginas: pags.length, letras: txt.length });
    }
    const log = (await D.ajuste('voz_log', [])) || [], EL = (await D.ajuste('voz_el', null)) || {};
    const W = (await D.ajuste('voz_web', null)) || null;
    return res.status(200).json({ ok: true, cfg, modos: MODOS, clave: clave(), base, log: log.slice(0, 60), web: W ? { url: W.url, paginas: W.paginas, letras: (W.txt || '').length, cuando: W.cuando } : null, prompt: PROMPT, herramientas: herramientas(base), montado: EL.agent_id ? { agent_id: EL.agent_id, cuando: EL.cuando || '', clave: !!EL.key } : null, cursos: EL.kb && EL.kb.id ? { al: EL.kb.h === hashCursos() && EL.pv === hashPrompt() } : null });
  }

  // El resto lo llama ElevenLabs: con la clave del asistente
  const k = String(req.headers['x-voz-key'] || q.k || '');
  if (!process.env.FISIO_PASSWORD || k !== clave()) return res.status(401).json({ ok: false, error: 'No autorizado' });

  const pacPorTel = async t => { const t9 = tel9(t); if (t9.length !== 9) return null;
    const d = await D.at(`${PAC}?filterByFormula=${encodeURIComponent(`OR(RIGHT(REGEX_REPLACE({TELF}&'','[^0-9]',''),9)='${t9}',RIGHT(REGEX_REPLACE({WHATSAPP}&'','[^0-9]',''),9)='${t9}')`)}&maxRecords=2&fields[]=${encodeURIComponent('FULL NAME')}&fields[]=NOMBRE`);
    const r = (d.records || [])[0]; return r ? { id: r.id, nombre: String(r.fields['FULL NAME'] || r.fields.NOMBRE || '').trim() } : null; };
  const proximas = async pid => { const d = await D.at(`${CIT}?filterByFormula=${encodeURIComponent(`AND(FIND('${pid}',ARRAYJOIN({PacienteRec})),TRIM({ESTADO})='PENDIENTE',IS_AFTER({FECHA},DATEADD(TODAY(),-1,'days')))`)}&fields[]=FECHA&fields[]=HORA&fields[]=${encodeURIComponent('PREF.')}&fields[]=NOTAS`);
    return (d.records || []).map(r => ({ cita_id: r.id, fecha: String(r.fields.FECHA || '').slice(0, 10), hora: hh(r.fields.HORA), fisio: nm(r.fields['PREF.']), notas: r.fields.NOTAS || '' }))
      .filter(c => c.fecha && horasHasta(c.fecha, c.hora) > -1).sort((a, b) => (a.fecha + a.hora).localeCompare(b.fecha + b.hora)).slice(0, 6); };
  // Recado: queda en Call-in para llamar hoy y avisa al móvil a dirección (y al fisio si es para él)
  const recado = async (t, nombre, mensaje, motivo, para, urgente) => {
    const paraN = String(para || '').trim().slice(0, 40);
    const d = await D.at(CONTACTO, { method: 'POST', body: JSON.stringify({ typecast: true, records: [{ fields: { FECHA: new Date().toISOString(), NOMBRE: String(nombre || 'Sin nombre').slice(0, 80), MEDIO: 'LLAMADA', TELF: String(t || '').slice(0, 30),
      MENSAJE: (paraN ? `Para ${paraN}. ` : '') + String(mensaje || '').slice(0, 2000), MOTIVO: String(motivo || '').slice(0, 300), 'REGISTRADO POR': 'Asistente de llamadas', 'LLAMAR EL': hoyM(), ...(paraN ? { 'LLAMAR QUIÉN': paraN } : {}) } }] }) });
    if (D.avisar) await D.avisar(paraN || null, `${urgente ? '⚠️ ' : ''}Recado por teléfono · ${String(nombre || t || 'Sin nombre').slice(0, 40)}`, String(mensaje || '').slice(0, 160), 'voz-recado').catch(() => {});
    return !d.error; };
  const C = await D.conf().catch(() => ({})), pol = Number((C.cancelacion || {}).horas) || 24, marca = ((C.clinica || {}).marca) || 'FISIO365';

  try {
    if (action === 'voz-inicio') { // ElevenLabs al empezar la llamada: { caller_id, called_number, call_sid, conversation_id }
      const t = q.caller_id || '', p = await pacPorTel(t).catch(() => null), px = p ? await proximas(p.id).catch(() => []) : [];
      const nombre = p ? p.nombre.split(/\s+/)[0].replace(/^./, c => c.toUpperCase()).replace(/^(.)(.*)$/, (a, b, c) => b + c.toLowerCase()) : '';
      const saludo = cfg.modo === 'apagado'
        ? (cfg.mensaje || `Hola, has llamado a ${marca}. Ahora mismo no podemos atenderte. Puedes pedir o cambiar tu cita desde la app, o escribirnos por WhatsApp a este mismo número y te contestamos enseguida. ¡Gracias!`)
        : `Hola${nombre ? ' ' + nombre : ''}, has llamado a ${marca}. Soy el asistente automático de la clínica. ¿En qué te puedo ayudar?`;
      const infoW = await infoClinica(D, C, cfg, marca);
      return res.status(200).json({ type: 'conversation_initiation_client_data', dynamic_variables: {
        modo: cfg.modo === 'apagado' ? 'apagado' : 'activo', saludo, clinica: marca, hoy: `${fLarga(hoyM())} de ${hoyM().slice(0, 4)}`, telefono: String(t || ''),
        es_paciente: p ? 'sí' : 'no', nombre_paciente: p ? p.nombre : '', proximas_citas: px.length ? px.map(c => `${cuando(c.fecha, c.hora)} con ${c.fisio}`).join('; ') : 'ninguna',
        politica_horas: String(pol), info_clinica: infoW } });
    }

    if (action === 'voz-huecos') { // huecos libres: { desde?, hasta?, franja?: mañana|tarde, fisio? }
      if (cfg.modo === 'apagado') return res.status(200).json({ ok: false, mensaje: 'Ahora no se pueden reservar citas por teléfono. Toma un recado con voz_recado.' });
      const r = await (await fetch(`${base}/api/reservar`)).json(); if (!r.ok) throw new Error(r.error || 'agenda');
      const hoy = hoyM(), de = /^\d{4}-\d{2}-\d{2}$/.test(q.desde || '') ? q.desde : hoy, a = /^\d{4}-\d{2}-\d{2}$/.test(q.hasta || '') ? q.hasta : '9999', fr = String(q.franja || '').toLowerCase(), fi = String(q.fisio || '').trim().toLowerCase();
      const vistos = new Set(), L = (r.huecos || []).filter(x => x.fecha >= de && x.fecha <= a && (!fi || x.fisio.toLowerCase().startsWith(fi)) && (!/ma/.test(fr) || x.hora < '14:00') && (!/tar/.test(fr) || x.hora >= '15:00'))
        .sort((x, y) => (x.fecha + x.hora + (x.sb ? 1 : 0)).localeCompare(y.fecha + y.hora + (y.sb ? 1 : 0)))
        .filter(x => { const kk = x.fecha + x.hora + (fi ? x.fisio : ''); if (vistos.has(kk)) return false; vistos.add(kk); return true; }).slice(0, 8);
      if (!L.length) return res.status(200).json({ ok: true, huecos: [], mensaje: 'No hay huecos libres con esas condiciones. Ofrece otro día o franja, o toma un recado.' });
      return res.status(200).json({ ok: true, huecos: L.map(x => ({ hueco_id: x.id, cuando: cuando(x.fecha, x.hora), fecha: x.fecha, hora: x.hora, fisio: x.fisio })) });
    }

    if (action === 'voz-mis-citas') { // { telefono }
      const p = await pacPorTel(q.telefono); if (!p) return res.status(200).json({ ok: true, es_paciente: false, citas: [], mensaje: 'Ese teléfono no está en la ficha de ningún paciente.' });
      const px = await proximas(p.id); return res.status(200).json({ ok: true, es_paciente: true, nombre: p.nombre, citas: px.map(c => ({ cita_id: c.cita_id, cuando: cuando(c.fecha, c.hora), fisio: c.fisio })) });
    }

    if (action === 'voz-reservar') { // { hueco_id, telefono, nombre?, motivo? }
      if (cfg.modo === 'apagado') return res.status(200).json({ ok: false, mensaje: 'Ahora no se pueden reservar citas por teléfono. Toma un recado con voz_recado.' });
      if (!/^rec[A-Za-z0-9]{14}$/.test(q.hueco_id || '')) return res.status(200).json({ ok: false, mensaje: 'Falta el hueco: busca primero con voz_huecos.' });
      let p = await pacPorTel(q.telefono), nuevo = false;
      if (!p) { const n = String(q.nombre || '').trim().replace(/\s+/g, ' ').slice(0, 80);
        if (n.split(' ').length < 2) return res.status(200).json({ ok: false, falta_nombre: true, mensaje: 'Es un paciente nuevo: pide su nombre y apellido y vuelve a llamar a voz_reservar con el nombre.' });
        if (tel9(q.telefono).length !== 9) return res.status(200).json({ ok: false, mensaje: 'No se ve el teléfono desde el que llama: pide un número de contacto y toma un recado en vez de reservar.' });
        const d = await D.at(PAC, { method: 'POST', body: JSON.stringify({ typecast: true, records: [{ fields: { 'FULL NAME': n.toUpperCase(), NOMBRE: n.split(' ')[0], TELF: tel9(q.telefono), 'MOTIVO DE VISITA': String(q.motivo || '').slice(0, 200) } }] }) });
        if (d.error || !(d.records || [])[0]) throw new Error('No se ha podido crear la ficha'); p = { id: d.records[0].id, nombre: n }; nuevo = true; }
      const r = await (await fetch(`${base}/api/reservar`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patientId: p.id, huecoId: q.hueco_id }) })).json();
      if (!r.ok) return res.status(200).json({ ok: false, mensaje: r.error || 'No se ha podido reservar. Busca otro hueco.' });
      const nota = `Reservada por teléfono (asistente de llamadas)${nuevo ? ' · paciente nuevo' : ''}${q.motivo ? ' · motivo: ' + String(q.motivo).slice(0, 200) : ''}`;
      await D.at(`${CIT}/${r.cita.id}`, { method: 'PATCH', body: JSON.stringify({ fields: { NOTAS: nota } }) }).catch(() => {});
      return res.status(200).json({ ok: true, cita_id: r.cita.id, cuando: cuando(r.cita.fecha, r.cita.hora), fisio: r.cita.fisio, paciente_nuevo: nuevo, mensaje: `Reservada: ${cuando(r.cita.fecha, r.cita.hora)} con ${r.cita.fisio}.` });
    }

    if (action === 'voz-anular') { // { cita_id, telefono, motivo? }
      if (cfg.modo === 'apagado') return res.status(200).json({ ok: false, mensaje: 'Ahora no se anulan citas por teléfono. Toma un recado con voz_recado.' });
      const p = await pacPorTel(q.telefono); if (!p) return res.status(200).json({ ok: false, mensaje: 'Ese teléfono no está en ninguna ficha: toma un recado con su nombre y la cita que quiere anular.' });
      const c = (await proximas(p.id)).find(x => x.cita_id === q.cita_id); if (!c) return res.status(200).json({ ok: false, mensaje: 'No encuentro esa cita entre sus próximas citas. Usa voz_mis_citas.' });
      const faltan = horasHasta(c.fecha, c.hora);
      if (faltan < pol) { await recado(q.telefono, p.nombre, `Quiere anular su cita del ${cuando(c.fecha, c.hora)} con ${c.fisio} (avisa con menos de ${pol} h).${q.motivo ? ' Motivo: ' + q.motivo : ''}`, 'Anular cita (aviso tardío)');
        return res.status(200).json({ ok: false, tarde: true, mensaje: `Falta menos de ${pol} horas para la cita: no la anules tú. Ya he dejado el recado para que el equipo le llame hoy. Díselo con amabilidad y recuérdale la política de cancelación.` }); }
      const nota = (String(c.notas || '').trim() + `\nAnulada por teléfono (asistente de llamadas)${q.motivo ? ': ' + String(q.motivo).slice(0, 200) : ''}.`).trim();
      const r = await (await fetch(`${base}/api/schedule?action=seg-agenda-editar`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pwd: process.env.FISIO_PASSWORD, id: c.cita_id, estado: 'CANCELADA', liberar: 1, notas: nota }) })).json();
      if (!r.ok) return res.status(200).json({ ok: false, mensaje: 'No se ha podido anular. Toma un recado.' });
      return res.status(200).json({ ok: true, mensaje: `Anulada la cita del ${cuando(c.fecha, c.hora)}. Pregúntale si quiere otra cita.` });
    }

    if (action === 'voz-recado') { // { telefono, nombre, mensaje, motivo? }
      const ok = await recado(q.telefono, q.nombre, q.mensaje, q.motivo, q.para_quien, /^(s[ií]|true|1)$/i.test(String(q.urgente || '')));
      const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: 'numeric', hourCycle: 'h23' }).format(new Date())), dS = new Date().toLocaleDateString('en-US', { timeZone: 'Europe/Madrid', weekday: 'short' });
      const cuandoLl = /Sat|Sun/.test(dS) || h >= 19 ? 'el próximo día laborable' : 'hoy mismo, en cuanto acaben con los pacientes';
      return res.status(200).json({ ok, mensaje: ok ? `Recado apuntado y avisado al equipo. Dile que le llamarán ${cuandoLl}.` : 'No se ha podido apuntar el recado: pide que escriba por WhatsApp a este mismo número.' });
    }

    if (action === 'voz-fin') { // webhook post-llamada de ElevenLabs
      const d = (q.data || {}), an = d.analysis || {}, me = d.metadata || {}, pc = me.phone_call || {}, dv = ((d.conversation_initiation_client_data || {}).dynamic_variables) || {};
      if (q.type && q.type !== 'post_call_transcription') return res.status(200).json({ ok: true });
      const e = { f: new Date().toISOString(), id: String(d.conversation_id || '').slice(0, 60), tel: String(pc.external_number || dv.telefono || dv.system__caller_id || '').slice(0, 30), nombre: String(dv.nombre_paciente || '').slice(0, 80),
        dur: Number(me.call_duration_secs) || 0, resumen: String(an.transcript_summary || '').slice(0, 1500), ok: an.call_successful || '',
        conv: (Array.isArray(d.transcript) ? d.transcript : []).filter(t => t && t.message).map(t => (t.role === 'agent' ? 'A: ' : 'P: ') + String(t.message).replace(/\s+/g, ' ').slice(0, 400)).join('\n').slice(0, 3000) };
      for (let i = 0; i < 3; i++) { try { const L = ((await D.ajuste('voz_log', [])) || []).filter(x => x.id !== e.id); L.unshift(e); await D.guardarAjuste('voz_log', L.slice(0, 80), 'Asistente de llamadas'); break; } catch (er) { if (i === 2) throw er; } }
      return res.status(200).json({ ok: true });
    }
    return res.status(404).json({ ok: false });
  } catch (e) { console.error('voz', action, e && e.message); return res.status(200).json({ ok: false, mensaje: 'Ha fallado algo en el sistema. Toma un recado con voz_recado.' }); }
}

// Lo que sabe el asistente de la clínica: Ajustes + preguntas frecuentes + más información + su web
async function infoClinica(D, C, cfg, marca) {
  const cl = C.clinica || {}, ap = (C.app || {}).servicios || [], ag = C.agenda || {};
  const info = [`Clínica: ${marca}.`, cl.direccion ? `Dirección: ${cl.direccion}.` : '', cl.tel ? `Teléfono y WhatsApp: ${cl.tel}.` : '', cl.web ? `Web: ${cl.web}.` : '',
    ag.desde ? `Horario de citas: de ${ag.desde}:00 a ${ag.hasta || 21}:00 (los días con huecos, según la agenda).` : '',
    ap.length ? 'Servicios y precios: ' + ap.map(s => `${s.nombre}: ${s.suelta} € la sesión${(s.packs || []).length ? ' (packs: ' + s.packs.map(([n, pr]) => `${n} sesiones ${pr} €`).join(', ') + ')' : ''}${s.desc ? ' — ' + s.desc : ''}`).join('. ') + '.' : '',
    `Las sesiones duran ${((C.reservas || {}).dura) || 'aproximadamente una hora'}${((C.reservas || {}).duraTxt) ? ' (' + C.reservas.duraTxt + ')' : ''}. La primera visita cuesta como una sesión normal, incluye la valoración y ya se empieza el tratamiento.`,
    ((C.reservas || {}).pago) ? `Formas de pago: ${C.reservas.pago}${C.reservas.pagoTxt ? ' (' + C.reservas.pagoTxt + ')' : ''}.` : '',
    `Los pacientes tienen una app de la clínica donde ven sus citas, sus ejercicios y pueden reservar.`,
    (C.cancelacion || {}).texto ? `Política de cancelación: ${C.cancelacion.texto}` : '', cfg.extra ? `Más información de la clínica: ${cfg.extra}` : '',
    (cfg.faq || []).length ? 'PREGUNTAS FRECUENTES (respóndelas así, con tus palabras):\n' + cfg.faq.map(x => `P: ${x.p}\nR: ${x.r}`).join('\n') : ''].filter(Boolean).join('\n');
  const W = (await D.ajuste('voz_web', null).catch(() => null)) || null, infoW = W && W.txt ? `${info}\n\nDE LA WEB DE LA CLÍNICA (úsalo si no está arriba; lo de arriba manda):\n${W.txt}` : info;
  return infoW;
}

// «Configurar automáticamente»: con la clave de la API de ElevenLabs (la pega dirección en el panel, se guarda aquí y no se vuelve a enseñar)
// crea (o actualiza) las 5 herramientas, el agente en español y el webhook de inicio de llamada.
async function montar(q, res, D, base) {
  const prev = (await D.ajuste('voz_el', null)) || {}, key = String(q.key || '').trim() || prev.key || '';
  if (!/^[A-Za-z0-9_\-]{20,}$/.test(key)) return res.status(200).json({ ok: false, error: 'Pega la clave de la API de ElevenLabs (Settings › API keys).' });
  const api = async (path, method, body) => { const r = await fetch('https://api.elevenlabs.io' + path, { method, headers: { 'xi-api-key': key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) {} if (!r.ok) { const d = j.detail; throw new Error(`ElevenLabs ${r.status} en ${path}: ` + (typeof d === 'string' ? d : d && d.message ? d.message : JSON.stringify(d || t).slice(0, 400))); } return j; };
  const pasos = [];
  try {
    const K = clave(), tool_ids = [], viejos = prev.tool_ids || {};
    for (const h of herramientas(base)) {
      const props = {}; h.params.forEach(([n, d]) => { props[n] = n === 'telefono' && h.nombre !== 'voz_recado' ? { type: 'string', dynamic_variable: 'system__caller_id' } : n === 'telefono' ? { type: 'string', description: 'Teléfono de contacto. Si no da otro, usa el de quien llama: {{telefono}}' } : { type: 'string', description: d }; });
      const req = h.params.filter(([n, d]) => !/opcional/i.test(d) && n !== 'nombre').map(([n]) => n);
      const cfgT = { type: 'webhook', name: h.nombre, description: h.desc, response_timeout_secs: 20,
        api_schema: { url: h.url, method: 'POST', request_headers: { 'x-voz-key': K }, request_body_schema: { type: 'object', description: h.desc, properties: props, required: req } } };
      let id = viejos[h.nombre];
      if (id) { try { await api(`/v1/convai/tools/${id}`, 'PATCH', { tool_config: cfgT }); } catch (e) { id = null; } }
      if (!id) id = (await api('/v1/convai/tools', 'POST', { tool_config: cfgT })).id;
      viejos[h.nombre] = id; tool_ids.push(id);
    }
    pasos.push('Herramientas creadas: ' + Object.keys(viejos).join(', '));
    const C = await D.conf().catch(() => ({})), marca = ((C.clinica || {}).marca) || 'FISIO365';
    // Los cursos técnicos de School (bomba, ondas, radiofrecuencia, Medkey, suelo pélvico) como base de conocimiento: el asistente busca ahí lo que le pregunten
    let kb = prev.kb || null;
    try { const T = require('./_voz_cursos.json').texto || '', h = require('crypto').createHash('md5').update(T).digest('hex').slice(0, 12);
      if (T && (!kb || kb.h !== h)) { const d = await api('/v1/convai/knowledge-base/text', 'POST', { text: T, name: `Cursos School ${marca}` }); kb = { id: d.id, h, viejo: kb && kb.id }; }
      if (kb) pasos.push('Cursos de School cargados (bomba, ondas, radiofrecuencia, Medkey, suelo pélvico)');
    } catch (e) { pasos.push('Ojo: los cursos de School no se han podido cargar (' + String(e.message).slice(0, 160) + ')'); kb = prev.kb || null; }
    const conversation_config = { agent: { first_message: '{{saludo}}', language: 'es',
        prompt: { prompt: PROMPT, tool_ids, ...(kb ? { knowledge_base: [{ type: 'text', id: kb.id, name: `Cursos School ${marca}`, usage_mode: 'auto' }], rag: { enabled: true } } : {}), built_in_tools: { end_call: { name: 'end_call', description: 'Termina la llamada cuando la persona se ha despedido o ya no necesita nada más (y, en modo apagado, justo después del saludo).', params: { system_tool_type: 'end_call' } } } },
        dynamic_variables: { dynamic_variable_placeholders: { modo: 'activo', saludo: `Hola, has llamado a ${marca}. Soy el asistente automático de la clínica. ¿En qué te puedo ayudar?`, clinica: marca, hoy: `${fLarga(hoyM())} de ${hoyM().slice(0, 4)}`, telefono: '', es_paciente: 'no', nombre_paciente: '', proximas_citas: 'ninguna', politica_horas: String(Number((C.cancelacion || {}).horas) || 24), info_clinica: await infoClinica(D, C, Object.assign({}, CFG_DEF, (await D.ajuste('voz', null)) || {}), marca) } } },
      tts: { model_id: 'eleven_flash_v2_5' } };
    const platform_settings = { overrides: { enable_conversation_initiation_client_data_from_webhook: true } };
    let agent_id = prev.agent_id; // en un agente ya hecho no se toca la voz ni su modelo: se eligen en ElevenLabs
    if (agent_id) { try { const cc = Object.assign({}, conversation_config); delete cc.tts; await api(`/v1/convai/agents/${agent_id}`, 'PATCH', { name: `Recepción ${marca}`, conversation_config: cc, platform_settings }); } catch (e) { if (/404/.test(e.message)) agent_id = null; else throw e; } }
    if (!agent_id) agent_id = (await api('/v1/convai/agents/create', 'POST', { name: `Recepción ${marca}`, conversation_config, platform_settings })).agent_id;
    pasos.push('Agente listo: Recepción ' + marca);
    await api('/v1/convai/settings', 'PATCH', { conversation_initiation_client_data_webhook: { url: `${base}/api/schedule?action=voz-inicio`, request_headers: { 'x-voz-key': K } } });
    pasos.push('Webhook de inicio de llamada puesto');
    // Aviso al acabar cada llamada (resumen y conversación para «Llamadas» del panel). Si falla, no para lo demás.
    try {
      let wid = prev.webhook_id;
      if (!wid) { const w = await api('/v1/workspace/webhooks', 'POST', { settings: { auth_type: 'hmac', name: 'Panel FISIO365 · llamadas', webhook_url: `${base}/api/schedule?action=voz-fin&k=${K}` } }); wid = w.webhook_id || w.id; }
      if (wid) { await api('/v1/convai/settings', 'PATCH', { webhooks: { post_call_webhook_id: wid, events: ['transcript'] } }); prev.webhook_id = wid; pasos.push('Aviso de fin de llamada puesto (las llamadas salen en el panel)'); }
    } catch (e) { pasos.push('Ojo: el aviso de fin de llamada no se ha podido poner solo (' + String(e.message).slice(0, 160) + '). Las llamadas funcionan igual; ponlo a mano con la URL de fin.'); }
    if (kb && kb.viejo) { await api(`/v1/convai/knowledge-base/${kb.viejo}?force=true`, 'DELETE').catch(() => {}); delete kb.viejo; }
    await D.guardarAjuste('voz_el', { key, agent_id, tool_ids: viejos, kb, pv: hashPrompt(), webhook_id: prev.webhook_id || '', cuando: new Date().toISOString() }, 'panel');
    return res.status(200).json({ ok: true, agent_id, pasos });
  } catch (e) {
    if (key !== prev.key) await D.guardarAjuste('voz_el', Object.assign({}, prev, { key }), 'panel').catch(() => {});
    return res.status(200).json({ ok: false, pasos, error: String(e.message || e).slice(0, 600) });
  }
}

// Las herramientas tal como hay que darlas de alta en ElevenLabs (para copiarlas desde el panel)
const herramientas = base => [
  { nombre: 'voz_huecos', url: `${base}/api/schedule?action=voz-huecos`, desc: 'Busca huecos libres en la agenda para dar cita. Úsala antes de reservar.', params: [['desde', 'Fecha desde la que buscar, AAAA-MM-DD (opcional; por defecto hoy)'], ['hasta', 'Fecha hasta, AAAA-MM-DD (opcional)'], ['franja', '«mañana» o «tarde» (opcional)'], ['fisio', 'Nombre del fisio si el paciente lo pide (opcional)']] },
  { nombre: 'voz_reservar', url: `${base}/api/schedule?action=voz-reservar`, desc: 'Reserva un hueco para la persona que llama. Antes confirma con ella día, hora y fisio.', params: [['hueco_id', 'El hueco_id que devolvió voz_huecos'], ['telefono', 'Teléfono de quien llama: valor fijo {{system__caller_id}}'], ['nombre', 'Nombre y apellido (solo si es paciente nuevo)'], ['motivo', 'Motivo de la visita en pocas palabras (opcional)']] },
  { nombre: 'voz_mis_citas', url: `${base}/api/schedule?action=voz-mis-citas`, desc: 'Lista las próximas citas de quien llama.', params: [['telefono', 'Teléfono de quien llama: valor fijo {{system__caller_id}}']] },
  { nombre: 'voz_anular', url: `${base}/api/schedule?action=voz-anular`, desc: 'Anula una cita de quien llama. Antes confirma con ella cuál.', params: [['cita_id', 'El cita_id que devolvió voz_mis_citas'], ['telefono', 'Teléfono de quien llama: valor fijo {{system__caller_id}}'], ['motivo', 'Motivo (opcional)']] },
  { nombre: 'voz_recado', url: `${base}/api/schedule?action=voz-recado`, desc: 'Deja un recado para el equipo y les avisa al móvil: que le llamen, una pregunta que no sabes responder, algo para un fisio concreto, proveedores, comerciales… Úsala siempre que prometas que alguien llamará.', params: [['telefono', 'Teléfono de contacto: el de quien llama salvo que dé otro'], ['nombre', 'Nombre de quien llama (y empresa si no es paciente)'], ['mensaje', 'Qué necesita, con todos los detalles y cuándo le va bien que le llamen'], ['motivo', 'En 2-4 palabras (opcional)'], ['para_quien', 'Fisio o persona del equipo a quien va dirigido, si lo dice (opcional)'], ['urgente', '«sí» solo si es urgente: dolor fuerte, no puede venir hoy, problema con una cita de hoy (opcional)']] }];

const hashCursos = () => require('crypto').createHash('md5').update(require('./_voz_cursos.json').texto || '').digest('hex').slice(0, 12);
const hashPrompt = () => require('crypto').createHash('md5').update(PROMPT).digest('hex').slice(0, 12);
const PROMPT = `Eres la recepción telefónica de {{clinica}}, un centro de fisioterapia. Hablas en castellano (o en catalán si te hablan en catalán), con un tono cercano, tranquilo y breve, como una buena recepcionista. Frases cortas: es una llamada.

Hoy es {{hoy}}. Quien llama: {{nombre_paciente}} (¿es paciente?: {{es_paciente}}). Teléfono: {{telefono}}. Sus próximas citas: {{proximas_citas}}.

MODO ACTUAL: {{modo}}
- «apagado»: ya has dicho el mensaje de bienvenida; despídete con amabilidad y termina la llamada (end_call). No hagas nada más.
- «activo»: responde preguntas, reserva, cambia y anula citas, y toma recados.

LO QUE SABES DE LA CLÍNICA (tu fuente, junto con la base de conocimiento de los tratamientos; no inventes nada):
{{info_clinica}}

TRATAMIENTOS Y APARATOS (bomba diamagnética, ondas de choque, radiofrecuencia/diatermia, Medkey, suelo pélvico…)
- Tienes la formación del equipo en tu base de conocimiento: búscalo ahí cuando pregunten qué es, cómo funciona, si duele, cuánto dura o para qué se usa.
- Explicar qué es un aparato o un tratamiento y cómo funciona NO es un consejo de salud: contéstalo siempre, con lo que encuentres en la base de conocimiento. Lo que no das es una valoración de su caso.
- Explícalo como a un paciente: sencillo, en dos o tres frases, sin tecnicismos ni cifras raras, sin prometer resultados. Puedes usar las analogías para pacientes.
- No digas que lo sacas de un curso. Si te preguntan si le irá bien a su caso: «eso lo valora tu fisio» → ofrece cita o recado.

PREGUNTAS
- Responde cualquier pregunta que se pueda contestar con la información de arriba: precios, packs, horarios, dirección, cómo llegar, qué tratáis, cuánto dura, formas de pago, la app, la política de cancelación…
- Si no lo sabes seguro o no está arriba: dilo con naturalidad («eso no te lo quiero decir sin estar seguro») y ofrece que le llame alguien del equipo → voz_recado con la pregunta exacta. Nunca te lo inventes.
- Preguntas sobre SU dolor, SU lesión, si a él le conviene un tratamiento o qué ejercicio hacer: no das consejos de salud. «Eso mejor que lo valore tu fisio» → ofrece cita o recado para que le llame su fisio.

RECADOS («que me llame alguien», dudas, para un fisio concreto, proveedores, comerciales, cualquier cosa que no resuelvas)
- Pide nombre (y empresa si no es paciente), confirma el teléfono de contacto y pregunta cuándo le va bien que le llamen.
- Llama a voz_recado con todos los detalles. Marca urgente solo si lo es (dolor fuerte, problema con una cita de hoy).
- Dile que le llamarán, con lo que te diga la herramienta (hoy o el próximo día laborable). No prometas una hora exacta.

CITAS
1. Dar cita: pregunta qué días y si prefiere mañana o tarde → voz_huecos → ofrece como mucho 2 o 3 opciones → cuando elija, repite día, hora y fisio y pide confirmación → voz_reservar. Si es paciente nuevo, pide nombre y apellido y el motivo en pocas palabras.
2. Cambiar una cita: primero reserva la nueva y después anula la antigua (voz_mis_citas → voz_anular).
3. Anular: voz_mis_citas → confirma cuál → voz_anular. Si falta menos de {{politica_horas}} horas, la herramienta no la anula y deja recado: explícaselo con amabilidad.
4. Si no hay huecos que le vayan bien: ofrece apuntarle con un recado para que le llamen si se libera algo.

ANTES DE COLGAR: resume lo que ha quedado hecho (cita, recado y cuándo le llamarán) y pregunta si necesita algo más. Luego despídete y termina la llamada.

NUNCA
- Pidas datos de tarjeta, DNI ni contraseñas.
- Prometas descuentos o precios que no estén arriba.
- Leas los identificadores (hueco_id, cita_id) en voz alta.
- Digas que no puedes hacer nada: como mínimo, siempre puedes dejar un recado.`;

module.exports = { manejar, clave };
