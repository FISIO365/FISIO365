# FISIO365 · panel y app del paciente

- Vercel: el proyecto `clinica-demo` (demo de la marca blanca) usa este mismo repo pero **solo se publica si el mensaje del commit lleva `[demo]`** (para no pagar dos publicaciones por cada cambio).
- Panel del equipo: `public/fisio.html`. App del paciente: `public/index.html`. Backend: `api/` (Vercel, `vercel.json` con builds + routes: un archivo estático nuevo necesita las dos entradas).
- Datos: Airtable (base por clínica, ids traducidos en `api/_base.js`). Marca de cada clínica: `api/_marca.js` + `public/marca.js`. Montar otra clínica: `docs/NUEVA_CLINICA.md`.
- Permisos por ROL, nunca por nombre: dirección = el rango en la empresa, marca «DIRECCIÓN» de su ficha (aprueba vacaciones e incidencias, borra fichas, recibe los avisos de dirección); administración = el puesto (recepción: cobros, consentimientos, lista de espera, tarjetas regalo), Puesto «Administración» (Role admin). Nada de comprobar «Nora» o «Ramiro».
- Nada de ventanas del navegador (confirm, alert, prompt): usar `pregunta()` / `pideTexto()`. Los <select>, fechas y horas ya abren los nuestros solos.
- Tono: castellano cercano, nada comercial ni forzado. Estética: coral #c2552e, cremas, Poppins, iconos de línea fina, nada de controles nativos sin estilo.

## Norma: el curso «Cómo funciona la app» va siempre al día
Cada cambio que note el equipo (pantalla, botón, flujo, texto que ve el paciente) se hace **junto con**, en el mismo commit:
1. **El curso** — `MODS_APP_PACIENTE` en `public/fisio.html` (School › «Cómo funciona la app», id `appEquipo`). Actualiza la lección que toque o añade una. Si el cambio tiene un sitio claro en pantalla, pon `ver:{sec, el, txt}` en la tarjeta para el botón «Enséñamelo» (`sec` = sección de `showSection`, `el` = selector que exista con la sección abierta). Si un módulo nuevo cambia el total, sube `pasos` en `WIKI_RUTAS`.
2. **Novedades** — añade una línea arriba del todo en `NOVEDADES` (`{f:'AAAA-MM-DD', t:'…'}`; `dir:1` si solo interesa a dirección; `adm:1` si es para dirección y administración; `ver:{sec,pasos:[…]}` para que tenga «Enséñamelo», igual que en el curso). Una frase, en el idioma del equipo: qué hay nuevo y dónde está. Pon `aviso:1` SOLO si cambia cómo trabaja el equipo (algo nuevo que tienen que hacer o usar): solo esas avisan con punto y tarjeta, y salen una sola vez. Los retoques pequeños van sin `aviso` (solo quedan en el historial).
No hace falta para arreglos internos que nadie nota.

## Serie de formación (School)
- Desde el 2/11/2026, un módulo cada día laborable a las 8:30 (Madrid): primero los módulos del curso «Cómo funciona la app» (sin los de dirección) y luego «La app del paciente». Config en `SERIE` de `public/fisio.html`; los módulos de días futuros salen bloqueados (dirección lo ve todo).
- Tarea diaria: el mismo cron crea una comunicación (DE «School», MODO hacer, límite hoy, `DATOS.school={k,curso,i}`) para los fisios; al terminar el módulo, el panel llama a `seg-com-school` y se marca HECHO sola (no se puede marcar a mano). Dirección ve el seguimiento. Cada módulo hecho se guarda en /api/progreso como `wiki_<curso>_m<i>`.
- Aviso al móvil a las 8:30 (todos los fisios, también los de dirección; administración no): `api/cron.js?serie=1` (cron de lunes a viernes 7:30 UTC) con los títulos de `api/_serie.json`.
- Si se añaden, quitan o reordenan módulos: actualizar `SERIE.cursos` (número de módulos), `MODS_EQUIPO_TIT`/`MODS_CLIENTE_TIT` y `api/_serie.json`. Un módulo nuevo va al final de la serie para no mover los días ya anunciados.
- Capturas de la app del paciente para School: `public/img/school/` (datos de prueba). Si cambia una pantalla de la app del paciente, se rehace la captura con `node scripts/capturas-school.mjs [app-02-hoy …]` (sirve `public/` en local con datos inventados; si añades una pantalla, añade su captura al script).

## Idiomas de la app del paciente
- La app del paciente (`public/index.html` y sus .js) se escribe en castellano y `public/i18n.js` la traduce en pantalla a catalán e inglés.
- Cada texto nuevo que vea el paciente se añade al diccionario `D` de `public/i18n.js` con su traducción `[catalán, inglés]` (`{}` = trozo que cambia: nombre, número…). Si no está, sale en castellano.
- Lo que escribe la gente (chat, notas, ejercicios del fisio) no se traduce.

## Asistente de llamadas (ElevenLabs)
- Backend en `api/_voz.js`. Sabe los cursos técnicos de School por `api/_voz_cursos.json`: si cambian los cursos de bomba, ondas, Medkey o suelo pélvico, rehazlo con `node scripts/voz-cursos.mjs` (y en el panel sale «Hay cursos nuevos: dale a Actualizar»).
