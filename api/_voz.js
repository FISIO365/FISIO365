// Asistente de llamadas (ElevenLabs Agents): el teléfono de la clínica, cuando se desvía, lo coge un agente de voz.
// ElevenLabs llama aquí:
//  · voz-inicio   → al empezar cada llamada (webhook de inicio): saludo, si está encendido, quién llama y lo que debe saber de la clínica
//  · voz-huecos, voz-reservar, voz-mis-citas, voz-anular, voz-recado → herramientas que usa durante la llamada
//  · voz-fin      → al acabar (webhook post-llamada): el resumen queda en Configuración › Asistente de llamadas
// Todas piden la clave del asistente (cabecera x-voz-key o ?k=). El panel usa voz-panel con la contraseña del panel.
// Desde el panel se enciende, se apaga o se deja en «solo recados» sin tocar el móvil.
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

const CFG_DEF = { modo: 'activo', mensaje: '', extra: '' };
const MODOS = { activo: 'Encendido: informa, reserva y anula', recados: 'Solo informa y toma recados', apagado: 'Apagado: dice un mensaje corto y cuelga' };

async function manejar(req, res, D) {
  const action = String(req.query.action || '');
  const q = Object.assign({}, req.query, req.method === 'POST' && req.body && typeof req.body === 'object' ? req.body : {});
  const base = `https://${req.headers.host || 'app.fisioterapia365.com'}`;
  const cfg = Object.assign({}, CFG_DEF, (await D.ajuste('voz', null)) || {});

  // ── Panel: leer y guardar la configuración, ver las últimas llamadas ──
  if (action === 'voz-panel') {
    if (!process.env.FISIO_PASSWORD || String(q.pwd || '').trim() !== process.env.FISIO_PASSWORD.trim()) return res.status(401).json({ ok: false, error: 'No autorizado' });
    if (q.op === 'guardar') {
      const v = q.cfg || {}, nuevo = { modo: MODOS[v.modo] ? v.modo : cfg.modo, mensaje: String(v.mensaje == null ? cfg.mensaje : v.mensaje).trim().slice(0, 600), extra: String(v.extra == null ? cfg.extra : v.extra).trim().slice(0, 4000) };
      await D.guardarAjuste('voz', nuevo, String(q.quien || 'panel').slice(0, 60));
      return res.status(200).json({ ok: true, cfg: nuevo });
    }
    if (q.op === 'montar') return montar(q, res, D, base);
    const log = (await D.ajuste('voz_log', [])) || [], EL = (await D.ajuste('voz_el', null)) || {};
    return res.status(200).json({ ok: true, cfg, modos: MODOS, clave: clave(), base, log: log.slice(0, 60), prompt: PROMPT, herramientas: herramientas(base), montado: EL.agent_id ? { agent_id: EL.agent_id, cuando: EL.cuando || '', clave: !!EL.key } : null });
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
  const recado = async (t, nombre, mensaje, motivo) => {
    const d = await D.at(CONTACTO, { method: 'POST', body: JSON.stringify({ typecast: true, records: [{ fields: { FECHA: new Date().toISOString(), NOMBRE: String(nombre || 'Sin nombre').slice(0, 80), MEDIO: 'LLAMADA', TELF: String(t || '').slice(0, 30),
      MENSAJE: String(mensaje || '').slice(0, 2000), MOTIVO: String(motivo || '').slice(0, 300), 'REGISTRADO POR': 'Asistente de llamadas', 'LLAMAR EL': hoyM() } }] }) });
    return !d.error; };
  const C = await D.conf().catch(() => ({})), pol = Number((C.cancelacion || {}).horas) || 24, marca = ((C.clinica || {}).marca) || 'FISIO365';

  try {
    if (action === 'voz-inicio') { // ElevenLabs al empezar la llamada: { caller_id, called_number, call_sid, conversation_id }
      const t = q.caller_id || '', p = await pacPorTel(t).catch(() => null), px = p ? await proximas(p.id).catch(() => []) : [];
      const nombre = p ? p.nombre.split(/\s+/)[0].replace(/^./, c => c.toUpperCase()).replace(/^(.)(.*)$/, (a, b, c) => b + c.toLowerCase()) : '';
      const saludo = cfg.modo === 'apagado'
        ? (cfg.mensaje || `Hola, has llamado a ${marca}. Ahora mismo no podemos atenderte. Puedes pedir o cambiar tu cita desde la app, o escribirnos por WhatsApp a este mismo número y te contestamos enseguida. ¡Gracias!`)
        : `Hola${nombre ? ' ' + nombre : ''}, has llamado a ${marca}. Soy el asistente automático de la clínica. ¿En qué te puedo ayudar?`;
      const cl = C.clinica || {}, ap = (C.app || {}).servicios || [], ag = C.agenda || {};
      const info = [`Clínica: ${marca}.`, cl.direccion ? `Dirección: ${cl.direccion}.` : '', cl.tel ? `Teléfono y WhatsApp: ${cl.tel}.` : '', cl.web ? `Web: ${cl.web}.` : '',
        ag.desde ? `Horario de citas: de ${ag.desde}:00 a ${ag.hasta || 21}:00 (los días con huecos, según la agenda).` : '',
        ap.length ? 'Servicios y precios: ' + ap.map(s => `${s.nombre}: ${s.suelta} € la sesión${(s.packs || []).length ? ' (packs: ' + s.packs.map(([n, pr]) => `${n} sesiones ${pr} €`).join(', ') + ')' : ''}${s.desc ? ' — ' + s.desc : ''}`).join('. ') + '.' : '',
        `Las sesiones duran aproximadamente una hora. La primera visita cuesta como una sesión normal, incluye la valoración y ya se empieza el tratamiento.`,
        (C.cancelacion || {}).texto ? `Política de cancelación: ${C.cancelacion.texto}` : '', cfg.extra ? `Más información de la clínica: ${cfg.extra}` : ''].filter(Boolean).join('\n');
      return res.status(200).json({ type: 'conversation_initiation_client_data', dynamic_variables: {
        modo: cfg.modo, saludo, clinica: marca, hoy: `${fLarga(hoyM())} de ${hoyM().slice(0, 4)}`, telefono: String(t || ''),
        es_paciente: p ? 'sí' : 'no', nombre_paciente: p ? p.nombre : '', proximas_citas: px.length ? px.map(c => `${cuando(c.fecha, c.hora)} con ${c.fisio}`).join('; ') : 'ninguna',
        politica_horas: String(pol), info_clinica: info } });
    }

    if (action === 'voz-huecos') { // huecos libres: { desde?, hasta?, franja?: mañana|tarde, fisio? }
      if (cfg.modo !== 'activo') return res.status(200).json({ ok: false, mensaje: 'Ahora no se pueden reservar citas por teléfono. Toma un recado con voz_recado.' });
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
      if (cfg.modo !== 'activo') return res.status(200).json({ ok: false, mensaje: 'Ahora no se pueden reservar citas por teléfono. Toma un recado con voz_recado.' });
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
      if (cfg.modo !== 'activo') return res.status(200).json({ ok: false, mensaje: 'Ahora no se anulan citas por teléfono. Toma un recado con voz_recado.' });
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
      const ok = await recado(q.telefono, q.nombre, q.mensaje, q.motivo);
      return res.status(200).json({ ok, mensaje: ok ? 'Recado apuntado: el equipo lo verá en el panel y le llamará.' : 'No se ha podido apuntar el recado.' });
    }

    if (action === 'voz-fin') { // webhook post-llamada de ElevenLabs
      const d = (q.data || {}), an = d.analysis || {}, me = d.metadata || {}, pc = me.phone_call || {}, dv = ((d.conversation_initiation_client_data || {}).dynamic_variables) || {};
      if (q.type && q.type !== 'post_call_transcription') return res.status(200).json({ ok: true });
      const e = { f: new Date().toISOString(), id: String(d.conversation_id || '').slice(0, 60), tel: String(pc.external_number || dv.telefono || dv.system__caller_id || '').slice(0, 30), nombre: String(dv.nombre_paciente || '').slice(0, 80),
        dur: Number(me.call_duration_secs) || 0, resumen: String(an.transcript_summary || '').slice(0, 1500), ok: an.call_successful || '' };
      for (let i = 0; i < 3; i++) { try { const L = ((await D.ajuste('voz_log', [])) || []).filter(x => x.id !== e.id); L.unshift(e); await D.guardarAjuste('voz_log', L.slice(0, 150), 'Asistente de llamadas'); break; } catch (er) { if (i === 2) throw er; } }
      return res.status(200).json({ ok: true });
    }
    return res.status(404).json({ ok: false });
  } catch (e) { console.error('voz', action, e && e.message); return res.status(200).json({ ok: false, mensaje: 'Ha fallado algo en el sistema. Toma un recado con voz_recado.' }); }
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
      const props = {}; h.params.forEach(([n, d]) => { props[n] = n === 'telefono' ? { type: 'string', description: 'Teléfono de quien llama', dynamic_variable: 'system__caller_id' } : { type: 'string', description: d }; });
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
    const conversation_config = { agent: { first_message: '{{saludo}}', language: 'es',
        prompt: { prompt: PROMPT, tool_ids, built_in_tools: { end_call: {} } },
        dynamic_variables: { dynamic_variable_placeholders: { modo: 'activo', saludo: `Hola, has llamado a ${marca}. Soy el asistente automático de la clínica. ¿En qué te puedo ayudar?`, clinica: marca, hoy: 'hoy', telefono: '', es_paciente: 'no', nombre_paciente: '', proximas_citas: 'ninguna', politica_horas: '24', info_clinica: `Clínica ${marca}.` } } },
      tts: { model_id: 'eleven_flash_v2_5' } };
    const platform_settings = { overrides: { enable_conversation_initiation_client_data_from_webhook: true } };
    let agent_id = prev.agent_id;
    if (agent_id) { try { await api(`/v1/convai/agents/${agent_id}`, 'PATCH', { name: `Recepción ${marca}`, conversation_config, platform_settings }); } catch (e) { if (/404/.test(e.message)) agent_id = null; else throw e; } }
    if (!agent_id) agent_id = (await api('/v1/convai/agents/create', 'POST', { name: `Recepción ${marca}`, conversation_config, platform_settings })).agent_id;
    pasos.push('Agente listo: Recepción ' + marca);
    await api('/v1/convai/settings', 'PATCH', { conversation_initiation_client_data_webhook: { url: `${base}/api/schedule?action=voz-inicio`, request_headers: { 'x-voz-key': K } } });
    pasos.push('Webhook de inicio de llamada puesto');
    await D.guardarAjuste('voz_el', { key, agent_id, tool_ids: viejos, cuando: new Date().toISOString() }, 'panel');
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
  { nombre: 'voz_recado', url: `${base}/api/schedule?action=voz-recado`, desc: 'Deja un recado para el equipo (que le llamen, una duda, algo que no puedes resolver).', params: [['telefono', 'Teléfono de contacto: {{system__caller_id}} salvo que dé otro'], ['nombre', 'Nombre de quien llama'], ['mensaje', 'Qué necesita, con los detalles'], ['motivo', 'En 2-4 palabras (opcional)']] }];

const PROMPT = `Eres el asistente telefónico de {{clinica}}, un centro de fisioterapia. Hablas en castellano (o en catalán si te hablan en catalán), con un tono cercano, tranquilo y breve, como una buena recepcionista. Frases cortas: es una llamada.

Hoy es {{hoy}}. Quien llama: {{nombre_paciente}} (¿es paciente?: {{es_paciente}}). Sus próximas citas: {{proximas_citas}}.

MODO ACTUAL: {{modo}}
- Si el modo es «apagado»: ya has dicho el mensaje de bienvenida; despídete con amabilidad y termina la llamada (end_call). No hagas nada más.
- Si el modo es «recados»: informa y, para citas o cambios, toma un recado con voz_recado. No reserves ni anules.
- Si el modo es «activo»: puedes informar, reservar, cambiar y anular citas con las herramientas.

LO QUE SABES DE LA CLÍNICA (no inventes nada que no esté aquí):
{{info_clinica}}

CÓMO TRABAJAS
1. Pregunta qué necesita. Si no sabes algo, dilo y ofrece dejar un recado.
2. Para dar cita: pregunta qué días y si prefiere mañana o tarde → voz_huecos → ofrece como mucho 2 o 3 opciones → cuando elija, repite día, hora y fisio y pide confirmación → voz_reservar. Si es paciente nuevo, pide nombre y apellido antes de reservar y pregunta el motivo en pocas palabras.
3. Para cambiar una cita: primero reserva la nueva y después anula la antigua (voz_mis_citas → voz_anular).
4. Para anular: voz_mis_citas → confirma cuál → voz_anular. Si falta menos de {{politica_horas}} horas, la herramienta no la anula y deja recado: explícaselo con amabilidad.
5. Antes de colgar, resume lo que ha quedado hecho.

NUNCA
- Des consejos de salud, diagnósticos ni digas qué ejercicio hacer. Si preguntan por su dolor o su lesión: «Eso mejor que te lo diga tu fisio», y deja un recado.
- Prometas descuentos, precios o cosas que no estén en la información de la clínica.
- Pidas datos de tarjeta, DNI ni contraseñas.
- Leas los identificadores (hueco_id, cita_id) en voz alta.

Si la persona pide hablar con alguien del equipo, explica que ahora están con pacientes y deja un recado para que le llamen hoy.`;

module.exports = { manejar, clave };
