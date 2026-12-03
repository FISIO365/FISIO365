/* FISIO365 · Comunidades (grupos y canales de pacientes)
   Uso: ComChat.montar(elemento, { rol:'paciente'|'equipo', api:(op,datos)=>Promise<json>, grupo:{id,tipo,nombre}, onLeido, aviso })
   Usa los estilos del chat (/chat-ui.js, clases .fc-*) y habla con /api/schedule (action=com o seg-com). */
(function () {
  const css = `
  .cm-b{max-width:80%}
  .cm-b .fc-autor{display:flex;gap:6px;align-items:center}
  .cm-eq{font-size:9.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:#fbeee7;color:#c2552e;border-radius:99px;padding:1px 7px}
  .fc-b.yo .cm-eq{background:rgba(255,255,255,.14);color:#efc7b4}
  .cm-reac{display:flex;flex-wrap:wrap;gap:4px;margin:-2px 0 4px}
  .cm-reac.yo{justify-content:flex-end}
  .cm-reac button{font:600 12px 'Poppins',sans-serif;border:1.5px solid rgba(26,26,26,.08);background:#fff;border-radius:99px;padding:2px 8px;cursor:pointer;color:#1a1a1a}
  .cm-reac button.mia{border-color:#c2552e;background:#fbeee7}
  .cm-pick{position:fixed;z-index:9999;display:flex;gap:2px;align-items:center;background:#fff;border-radius:99px;padding:5px 6px;box-shadow:0 10px 30px rgba(26,26,26,.18);border:1px solid rgba(26,26,26,.06)}
  .cm-pick button{border:none;background:none;font-size:22px;width:38px;height:38px;border-radius:50%;cursor:pointer}
  .cm-pick button:hover{background:#f5f2ee}
  .cm-pick .cm-del{font:600 12px 'Poppins',sans-serif;color:#c33;width:auto;padding:0 10px;border-radius:99px}
  .cm-borr{font-style:italic;opacity:.55}
  .cm-solo{text-align:center;font-size:12.5px;color:#8a857e;background:#fff;border-radius:16px;padding:11px 14px;margin:8px 4px calc(8px + env(safe-area-inset-bottom))}
  .cm-wrap{display:flex;flex-direction:column;min-height:0;height:100%}
  .cm-wrap .fc-hilo{flex:1}
  .cm-vid{display:block;margin:-4px -8px 6px;border-radius:14px;overflow:hidden;max-width:260px;background:#000}
  .cm-vid video{display:block;width:100%;max-height:300px}
  .cm-link{color:inherit;text-decoration:underline;word-break:break-all}
  `;
  if (!document.getElementById('cm-css')) { const s = document.createElement('style'); s.id = 'cm-css'; s.textContent = css; document.head.appendChild(s); }
  const esc = t => String(t == null ? '' : t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const enlaces = t => esc(t).replace(/(https?:\/\/[^\s<]+)/g, '<a class="cm-link" href="$1" target="_blank" rel="noopener">$1</a>');
  const hora = iso => { try { return new Date(iso).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };
  const dia = iso => { const d = new Date(iso), h = new Date(), ay = new Date(h); ay.setDate(h.getDate() - 1);
    if (d.toDateString() === h.toDateString()) return 'Hoy'; if (d.toDateString() === ay.toDateString()) return 'Ayer';
    return d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' }); };
  const T = s => (window.t ? window.t(s) : s); // traducción de la app del paciente (i18n.js), si está

  function montar(el, o) {
    const g = o.grupo, puede = o.rol === 'equipo' || g.tipo !== 'canal';
    el.innerHTML = `<div class="fc cm-wrap"><div class="fc-hilo"><div class="fc-vacio">${T('Cargando…')}</div></div>
      ${puede ? `<div class="fc-prev"><img alt="" hidden><div class="n"></div><button type="button" aria-label="Quitar">×</button></div>
      <div class="fc-esc"><button type="button" class="fc-btn fc-adj" aria-label="Adjuntar"><svg viewBox="0 0 24 24"><path d="M21 12.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l9-9a3.7 3.7 0 0 1 5.2 5.2l-9 9a1.8 1.8 0 0 1-2.6-2.6l8.3-8.3"/></svg></button>
      <textarea rows="1" placeholder="${o.rol === 'equipo' ? (g.tipo === 'canal' ? 'Publica en el canal…' : 'Escribe al grupo…') : T('Escribe al grupo…')}"></textarea>
      <button type="button" class="fc-btn fc-env" aria-label="Enviar" disabled><svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>
      <input type="file" accept="image/*,application/pdf,video/mp4,video/quicktime" hidden></div>` : `<div class="cm-solo">${T('Solo el equipo publica en este canal. Puedes reaccionar a los mensajes.')}</div>`}</div>`;
    const H = el.querySelector('.fc-hilo'); let msgs = [], vivo = true, archivo = null, firma = '';
    const pinta = (bajar) => {
      if (!msgs.length) { H.innerHTML = `<div class="fc-vacio"><b>${esc(g.nombre)}</b>${o.rol === 'equipo' ? 'Todavía no hay mensajes. Escribe el primero para dar la bienvenida.' : T('Todavía no hay mensajes.')}</div>`; return; }
      const abajo = bajar || H.scrollHeight - H.scrollTop - H.clientHeight < 80; let ult = '';
      H.innerHTML = msgs.map(m => {
        const d = dia(m.fecha), sep = d !== ult ? `<div class="fc-dia">${esc(d)}</div>` : ''; ult = d;
        const yo = m.mio, a = m.adj;
        const adj = !a ? '' : /^image/.test(a.tipo) ? `<a class="fc-img" href="${esc(a.url)}" target="_blank" rel="noopener"><img src="${esc(a.url)}" alt="" loading="lazy"></a>`
          : /^video/.test(a.tipo) ? `<div class="cm-vid"><video src="${esc(a.url)}" controls playsinline preload="metadata"></video></div>`
          : `<a class="fc-pdf" href="${esc(a.url)}" target="_blank" rel="noopener"><i>PDF</i><div><b>${esc(a.nombre)}</b><span>${T('Toca para abrir')}</span></div></a>`;
        const autor = yo ? '' : `<div class="fc-autor">${esc(m.nombre)}${m.de === 'equipo' ? `<span class="cm-eq">${T('Equipo')}</span>` : ''}</div>`;
        const R = Object.entries(m.reac || {}); const reac = R.length ? `<div class="cm-reac${yo ? ' yo' : ''}">${R.map(([e, x]) => `<button type="button" data-m="${m.id}" data-e="${e}" class="${x.mia ? 'mia' : ''}">${e} ${x.n}</button>`).join('')}</div>` : '';
        return `${sep}<div class="fc-b cm-b ${yo ? 'yo' : 'ellos'}" data-m="${m.id}">${autor}${m.borrado ? `<span class="cm-borr">${T('Mensaje borrado')}</span>` : adj + (m.texto ? enlaces(m.texto) : '')}<small class="fc-t">${hora(m.fecha)}</small></div>${reac}`;
      }).join('');
      if (abajo) H.scrollTop = H.scrollHeight;
      H.querySelectorAll('.cm-reac button').forEach(b => b.onclick = () => reaccion(b.dataset.m, b.dataset.e));
      H.querySelectorAll('.cm-b').forEach(b => { b.onclick = e => { if (e.target.closest('a,video')) return; picker(b); }; });
    };
    let reacs = ['❤️', '👏', '💪', '😂', '🙏'];
    const carga = async (bajar) => { try { const d = await o.api('hilo', { grupo: g.id }); if (!vivo || !d.ok) return; if (d.reacciones) reacs = d.reacciones;
      const f = JSON.stringify(d.mensajes.map(m => [m.id, m.borrado, m.reac])); if (f === firma && !bajar) return; firma = f; msgs = d.mensajes; pinta(bajar); if (o.onLeido) o.onLeido(); } catch (e) {} };
    const reaccion = async (id, e) => { const d = await o.api('reaccion', { grupo: g.id, msg: id, emoji: e }).catch(() => ({})); if (d.ok) carga(); };
    function picker(b) {
      document.querySelectorAll('.cm-pick').forEach(x => x.remove());
      const m = msgs.find(x => x.id === b.dataset.m); if (!m || m.borrado) return;
      const p = document.createElement('div'); p.className = 'cm-pick';
      p.innerHTML = reacs.map(e => `<button type="button" data-e="${e}">${e}</button>`).join('') + (m.mio || o.rol === 'equipo' ? `<button type="button" class="cm-del">${T('Borrar')}</button>` : '');
      document.body.appendChild(p); const r = b.getBoundingClientRect(), w = p.offsetWidth;
      p.style.top = Math.max(8, r.top - 52) + 'px'; p.style.left = Math.min(window.innerWidth - w - 8, Math.max(8, (m.mio ? r.right - w : r.left))) + 'px';
      p.querySelectorAll('[data-e]').forEach(x => x.onclick = () => { p.remove(); reaccion(m.id, x.dataset.e); });
      const del = p.querySelector('.cm-del'); if (del) del.onclick = async () => { p.remove(); const d = await o.api('borrar', { grupo: g.id, msg: m.id }).catch(() => ({})); if (d.ok) carga(); };
      setTimeout(() => document.addEventListener('pointerdown', function f(ev) { if (!p.contains(ev.target)) { p.remove(); document.removeEventListener('pointerdown', f); } }), 0);
    }
    if (puede) {
      const ta = el.querySelector('textarea'), env = el.querySelector('.fc-env'), inp = el.querySelector('input[type=file]'), prev = el.querySelector('.fc-prev');
      const listo = () => { env.disabled = !ta.value.trim() && !archivo; };
      ta.oninput = () => { ta.style.height = 'auto'; ta.style.height = Math.min(120, ta.scrollHeight) + 'px'; listo(); };
      el.querySelector('.fc-adj').onclick = () => inp.click();
      inp.onchange = () => { const f = inp.files[0]; inp.value = ''; if (!f) return;
        if (f.size > 3 * 1024 * 1024) { (o.aviso || console.warn)(T('El archivo es demasiado grande (máx. 3 MB). Para vídeos largos, pega el enlace')); return; }
        const rd = new FileReader(); rd.onload = () => { archivo = { base64: String(rd.result).split(',')[1], tipo: f.type || 'application/octet-stream', nombre: f.name };
          const im = prev.querySelector('img'); if (/^image/.test(f.type)) { im.src = rd.result; im.hidden = false; } else im.hidden = true;
          prev.querySelector('.n').innerHTML = `${esc(f.name)}<span>${Math.round(f.size / 1024)} KB</span>`; prev.classList.add('on'); listo(); }; rd.readAsDataURL(f); };
      prev.querySelector('button').onclick = () => { archivo = null; prev.classList.remove('on'); listo(); };
      const manda = async () => { const texto = ta.value.trim(); if (!texto && !archivo) return; env.disabled = true; H.classList.add('fc-enviando');
        const d = await o.api('enviar', { grupo: g.id, texto, archivo }).catch(() => ({ ok: false, error: T('Sin conexión') })); H.classList.remove('fc-enviando');
        if (!d.ok) { (o.aviso || console.warn)(d.error || T('No se ha podido enviar')); listo(); return; }
        ta.value = ''; ta.style.height = 'auto'; archivo = null; prev.classList.remove('on'); listo(); msgs.push(d.mensaje); pinta(true); if (o.onEnviado) o.onEnviado(d.mensaje); };
      env.onclick = manda;
      ta.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer:fine)').matches) { e.preventDefault(); manda(); } };
    }
    carga(true); const tm = setInterval(() => { if (document.visibilityState === 'visible') carga(); }, 8000);
    return { parar() { vivo = false; clearInterval(tm); document.querySelectorAll('.cm-pick').forEach(x => x.remove()); }, recargar: () => carga() };
  }
  window.ComChat = { montar };
})();
