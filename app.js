'use strict';
/* Grabador móvil. Todo se guarda primero en el teléfono; subir a Drive es un paso aparte que se puede reintentar.
   El procesamiento (Whisper, Claude, Notion) sigue siendo el de la app de Windows: aquí solo se graba, sube y consulta. */

const TROZO = 2 * 1024 * 1024;           // múltiplo de 256 KiB, como exige Drive
const $ = id => document.getElementById(id);
const ETAPAS = { importada: 'Recibida en Drive', transcrita: 'Transcrita', apuntes: 'Apuntes listos', notion: 'Guardada en Notion' };
const ajustes = {
  get url() { return localStorage.getItem('url') || ''; },
  get clave() { return localStorage.getItem('clave') || ''; },
  get calidad() { return Number(localStorage.getItem('calidad') || 64000); },
  get auto() { return localStorage.getItem('auto') !== 'no'; },
};

/* ---------- almacenamiento local (IndexedDB) ---------- */
let db;
function abrirDB() {
  return new Promise((ok, mal) => {
    const p = indexedDB.open('grabador', 1);
    p.onupgradeneeded = () => {
      p.result.createObjectStore('grab', { keyPath: 'id' });     // ficha de cada grabación
      p.result.createObjectStore('trozos');                      // [id, n] -> audio mientras se graba
      p.result.createObjectStore('audios');                      // id -> audio completo
    };
    p.onsuccess = () => ok(p.result);
    p.onerror = () => mal(p.error);
  });
}
function tx(almacen, modo, fn) {
  return new Promise((ok, mal) => {
    const t = db.transaction(almacen, modo);
    const r = fn(t.objectStore(almacen));
    t.oncomplete = () => ok(r && r.result);
    t.onerror = t.onabort = () => mal(t.error);
  });
}
const leer = (a, k) => tx(a, 'readonly', s => s.get(k));
const escribir = (a, v, k) => tx(a, 'readwrite', s => s.put(v, k));
const quitar = (a, k) => tx(a, 'readwrite', s => s.delete(k));
const fichas = () => tx('grab', 'readonly', s => s.getAll());
const rango = id => IDBKeyRange.bound([id, 0], [id, Infinity]);

/* ---------- utilidades ---------- */
const hms = s => [s / 3600, s % 3600 / 60, s % 60].map(x => String(Math.floor(x)).padStart(2, '0')).join(':');
const corto = s => (s >= 3600 ? hms(s) : hms(s).slice(3));
const mb = b => (b / 1048576).toFixed(1).replace('.', ',') + ' MB';
const limpiar = n => n.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
const dos = x => String(x).padStart(2, '0');
const sello = d => `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())} ${dos(d.getHours())}.${dos(d.getMinutes())}`;
const extension = mime => (/mp4|m4a|aac/.test(mime) ? 'm4a' : /mpeg|mp3/.test(mime) ? 'mp3' : /wav/.test(mime) ? 'wav' : 'webm');
function mostrar(id, texto) { const e = $(id); e.textContent = texto || ''; e.hidden = !texto; }

async function huellas(buffer) {
  const sha = await crypto.subtle.digest('SHA-256', buffer);
  return { md5: md5(buffer), sha256: Array.from(new Uint8Array(sha), x => x.toString(16).padStart(2, '0')).join('') };
}

/* ---------- grabación ---------- */
let g = null;   // grabación en curso

function formato() {
  return ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'].find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}

async function iniciar() {
  mostrar('aviso'); mostrar('ok');
  const mime = formato();
  if (!mime || !navigator.mediaDevices) { mostrar('aviso', 'Este navegador no puede grabar en M4A. Abre la app en el iPhone (iOS actualizado) o usa Notas de Voz.'); return; }
  $('boton').disabled = true;
  let flujo, contexto, analizador;
  try {
    contexto = new (window.AudioContext || window.webkitAudioContext)();   // debe crearse dentro del toque
    flujo = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
    analizador = contexto.createAnalyser();
    analizador.fftSize = 1024;
    contexto.createMediaStreamSource(flujo).connect(analizador);
    if (contexto.state !== 'running') contexto.resume().catch(() => {});
  } catch (e) {
    if (contexto) contexto.close();
    $('boton').disabled = false;
    mostrar('aviso', 'No se pudo usar el micrófono. Revisa el permiso en Ajustes del iPhone.\n(' + e.name + ')');
    return;
  }
  const inicio = new Date();
  const id = 'g' + inicio.getTime();
  const rec = new MediaRecorder(flujo, { mimeType: mime, audioBitsPerSecond: ajustes.calidad });
  g = { id, rec, flujo, contexto, analizador, n: 0, acumulado: 0, desde: Date.now(), ultimoTrozo: Date.now(), ultimoSonido: Date.now(), cola: Promise.resolve(), fallo: '' };
  const ficha = { id, nombre: limpiar($('nombre').value) || 'Reunión', inicio: inicio.toISOString(), duracion_s: 0, mime: 'audio/mp4', estado: 'grabando' };
  g.ficha = ficha;
  try { await escribir('grab', ficha); } catch (e) { mostrar('aviso', 'El teléfono no permite guardar (¿sin espacio o navegación privada?).'); liberar(); g = null; pintarGrabar(); return; }
  const actual = g;
  rec.ondataavailable = ev => {
    if (!ev.data.size) return;
    actual.ultimoTrozo = Date.now();
    const n = actual.n++;
    const segundos = duracion(actual);
    actual.cola = actual.cola.then(async () => {
      await escribir('trozos', await ev.data.arrayBuffer(), [id, n]);
      ficha.duracion_s = segundos;
      await escribir('grab', ficha);
    }).catch(() => { actual.fallo = 'No se pudo guardar una parte del audio (¿sin espacio?). Detén la grabación.'; });
  };
  rec.onstop = () => finalizar(actual);
  rec.onerror = () => interrumpir('El grabador del teléfono falló.', true);
  const pista = flujo.getAudioTracks()[0];
  pista.onended = () => interrumpir('El iPhone cortó el micrófono.', true);
  pista.onmute = () => interrumpir('El iPhone silenció el micrófono (¿llamada o pantalla bloqueada?).');
  rec.start(2000);      // cada 2 s queda una parte escrita: si la app se cierra, no se pierde todo
  despierta(true);
  $('boton').disabled = false;
  pintarGrabar();
}

const duracion = x => (x.acumulado + (x.desde ? Date.now() - x.desde : 0)) / 1000;

function pausar() {
  if (!g || g.rec.state !== 'recording') return;
  g.rec.requestData(); g.rec.pause();
  g.acumulado += Date.now() - g.desde; g.desde = 0;
  pintarGrabar();
}

function continuar() {
  if (!g || g.rec.state !== 'paused') return;
  const pista = g.flujo.getAudioTracks()[0];
  if (pista.readyState !== 'live' || pista.muted) { interrumpir('El micrófono ya no está disponible.', true); return; }
  mostrar('aviso');
  if (g.contexto.state !== 'running') g.contexto.resume().catch(() => {});
  g.rec.resume();
  g.desde = g.ultimoTrozo = g.ultimoSonido = Date.now();
  despierta(true);
  pintarGrabar();
}

/* Cualquier corte deja la grabación en pausa (o cerrada si ya no se puede seguir) y lo dice claramente. */
function interrumpir(motivo, definitivo) {
  if (!g) return;
  g.ficha.interrumpida = true;
  if (definitivo) { mostrar('aviso', motivo + '\nSe guardó lo grabado hasta aquí. Inicia una grabación nueva para seguir.'); detener(); return; }
  if (g.rec.state !== 'recording') return;
  pausar();
  mostrar('aviso', motivo + '\nLa grabación quedó EN PAUSA. Toca «Continuar».');
  if (navigator.vibrate) navigator.vibrate(300);
}

function detener() {
  if (!g || g.rec.state === 'inactive') return;
  if (g.desde) { g.acumulado += Date.now() - g.desde; g.desde = 0; }
  $('boton').disabled = true;
  $('estado').textContent = 'Guardando…';
  g.rec.stop();
}

function liberar() {
  g.flujo.getTracks().forEach(t => { t.onended = t.onmute = null; t.stop(); });
  g.contexto.close().catch(() => {});
  despierta(false);
  $('telon').hidden = true;
}

async function finalizar(x) {
  liberar();
  await x.cola;
  g = null;
  try {
    const f = await cerrarGrabacion(x.ficha, duracion(x));
    mostrar('ok', `Audio guardado en el teléfono ✓ ${corto(f.duracion_s)} · ${mb(f.bytes)}`);
    if (x.fallo) mostrar('aviso', x.fallo);
    $('nombre').value = '';
    if (ajustes.auto) subir(f.id);
  } catch (e) {
    mostrar('aviso', 'No se pudo cerrar la grabación: ' + e.message + '\nAl reabrir la app se intentará recuperar.');
  }
  pintarGrabar();
}

/* Une las partes, verifica releyendo lo escrito y recién entonces borra las partes sueltas. */
async function cerrarGrabacion(ficha, segundos) {
  const partes = await tx('trozos', 'readonly', s => s.getAll(rango(ficha.id)));
  const buffer = await new Blob(partes).arrayBuffer();
  if (!buffer.byteLength) throw new Error('no llegó audio del micrófono.');
  await escribir('audios', buffer, ficha.id);
  const vuelta = await leer('audios', ficha.id);
  if (!vuelta || vuelta.byteLength !== buffer.byteLength) throw new Error('la copia guardada no coincide.');
  Object.assign(ficha, await huellas(buffer), { bytes: buffer.byteLength, duracion_s: segundos, estado: 'local' });
  await escribir('grab', ficha);
  await quitar('trozos', rango(ficha.id));
  return ficha;
}

async function recuperar() {
  for (const f of await fichas()) {
    if (f.estado !== 'grabando' || (g && g.id === f.id)) continue;
    try {
      f.interrumpida = true;
      await cerrarGrabacion(f, f.duracion_s);
      mostrar('aviso', 'Se recuperó una grabación que quedó a medias. Revísala en el Historial.');
    } catch (e) {
      const partes = await tx('trozos', 'readonly', s => s.count(rango(f.id)));
      if (!partes) await quitar('grab', f.id);      // nunca llegó audio: no hay nada que conservar
    }
  }
}

let candado = null;
async function despierta(si) {
  try {
    if (si && !candado && navigator.wakeLock) {
      candado = await navigator.wakeLock.request('screen');
      candado.addEventListener('release', () => { candado = null; });
    } else if (!si && candado && !g && !subiendo.size) { await candado.release(); }
  } catch (e) { candado = null; }
}

function pintarGrabar() {
  const activo = !!g, pausado = activo && g.rec.state === 'paused';
  $('boton').textContent = activo ? 'Detener' : 'Iniciar';
  $('boton').classList.toggle('grabando', activo);
  $('boton').disabled = false;
  $('pausa').hidden = $('oscurecer').hidden = !activo;
  $('pausa').textContent = pausado ? 'Continuar' : 'Pausar';
  $('estado').textContent = !activo ? 'Listo para grabar' : pausado ? 'En pausa' : '● Grabando';
  $('estado').style.color = !activo ? '' : pausado ? 'var(--ambar)' : 'var(--rojo)';
  $('nombre').disabled = activo;
  if (!activo) { $('nivel').style.width = '0'; $('tiempo').textContent = '00:00:00'; }
}

const muestras = new Float32Array(1024);
setInterval(() => {
  if (!g) return;
  const t = hms(duracion(g));
  $('tiempo').textContent = t; $('telon-tiempo').textContent = t;
  if (g.rec.state !== 'recording') { $('nivel').style.width = '0'; return; }
  g.analizador.getFloatTimeDomainData(muestras);
  let suma = 0;
  for (const m of muestras) suma += m * m;
  const nivel = Math.sqrt(suma / muestras.length);
  $('nivel').style.width = Math.min(100, Math.sqrt(nivel) * 180) + '%';
  if (nivel > 0.003 || g.contexto.state !== 'running') g.ultimoSonido = Date.now();
  let alerta = g.fallo;
  if (Date.now() - g.ultimoTrozo > 8000) alerta = 'No está llegando audio. Detén y vuelve a iniciar.';
  else if (Date.now() - g.ultimoSonido > 15000) alerta = 'No se oye nada en el micrófono desde hace 15 s.';
  if (alerta) { mostrar('aviso', alerta); g.alertando = true; $('telon').hidden = true; }
  else if (g.alertando) { mostrar('aviso'); g.alertando = false; }
}, 200);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { interrumpir('Saliste de la app o se bloqueó la pantalla.'); return; }
  if (!db) return;                     // la app todavía está abriendo
  if (g) { despierta(true); return; }
  reintentar();
  if (!trasFinalizar() && ajustes.url && navigator.onLine) consultarEstados().then(refrescar, () => {});   // al volver de Notas de Voz
});

/* ---------- Drive (a través del Apps Script) ---------- */
async function pedir(accion, datos) {
  if (!ajustes.url || !ajustes.clave) throw new Error('Falta configurar la conexión en Ajustes.');
  // text/plain evita la consulta previa del navegador, que Apps Script no responde.
  const r = await fetch(ajustes.url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(Object.assign({ accion, clave: ajustes.clave }, datos)) });
  if (!r.ok) throw new Error('El script respondió ' + r.status);
  const j = await r.json();
  if (j.estado === 'error') throw new Error(j.mensaje);
  return j;
}

function base64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return btoa(s);
}

const subiendo = new Map();   // id -> porcentaje
const errores = new Map();

async function subir(id) {
  if (subiendo.has(id)) return;
  subiendo.set(id, 0); errores.delete(id); refrescar();
  try {
    const f = await leer('grab', id);
    const buffer = await leer('audios', id);
    await despierta(true);
    const nombre = `${sello(new Date(f.inicio))} ${f.nombre}`;
    const r = await pedir('subir_movil', { md5: f.md5, nombre, extension: extension(f.mime), bytes: f.bytes });
    if (r.estado === 'subir') {
      if (!r.url) throw new Error('El script no está actualizado (falta publicar la nueva versión).');
      for (let inicio = 0; inicio < buffer.byteLength; inicio += TROZO) {
        const parte = new Uint8Array(buffer, inicio, Math.min(TROZO, buffer.byteLength - inicio));
        const cuerpo = { sesion: r.url, inicio, total: buffer.byteLength, datos: base64(parte) };
        for (let intento = 1; ; intento++) {
          try { await pedir('trozo', cuerpo); break; }
          catch (e) { if (intento >= 3) throw e; await new Promise(s => setTimeout(s, 2000 * intento)); }
        }
        subiendo.set(id, Math.round(100 * (inicio + parte.length) / buffer.byteLength)); refrescar();
      }
    }
    const c = r.estado === 'en_inbox' ? r : await pedir('confirmar', { md5: f.md5 });
    if (c.estado !== 'en_inbox') throw new Error(c.mensaje || 'Drive no confirmó la subida.');
    const actual = await leer('grab', id);
    actual.estado = 'subida'; actual.nombreDrive = c.nombre;
    await escribir('grab', actual);
  } catch (e) {
    errores.set(id, e.message === 'Load failed' || e.message === 'Failed to fetch' ? 'Sin conexión. El audio sigue en el teléfono.' : e.message);
  }
  subiendo.delete(id);
  despierta(false);
  refrescar();
}

async function reintentar() {
  if (!ajustes.auto || !navigator.onLine || !ajustes.url) return;
  for (const f of await fichas()) if (f.estado === 'local') await subir(f.id);
}

/* Lo que está en Drive pero no en este teléfono (p. ej. enviado desde Notas de Voz). Se muestra tal como lo informa Drive. */
function remotos() {
  try { return JSON.parse(localStorage.getItem('remotos') || '[]'); } catch (e) { return []; }
}
const enlaceDrive = u => (/^https:\/\/(drive|docs)\.google\.com\//.test(u || '') ? u : '');

const info = s => ({ inicio: s.inicio || '', duracion_s: s.duracion_s || 0, proyecto: s.proyecto || '', temas: s.temas || [],
  participantes: s.participantes || '', transcripcion: s.transcripcion || '', nube: !!s.nube, minutas: s.minutas || [],
  apuntesMs: s.apuntes_ms || 0, temasMinutas: s.temas_minutas || [], temasEn: s.temas_minutas_modificado || '', minutasProceso: s.minutas_proceso || null });

/* ---------- minuta en PDF ---------- */
let minuta = null;
const fichaAbierta = async () => (abierta[0] === 'r' ? remotos().find(x => x.id === abierta) : leer('grab', abierta));

function datosMinuta(f) {
  const i = f.info || info({}), d = new Date(f.inicio);
  const local = `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}T${dos(d.getHours())}:${dos(d.getMinutes())}`;
  return Object.assign({}, i, { nombre: titulo(f), inicio: i.inicio || local, duracion_s: i.duracion_s || f.duracion_s || 0, apuntes: f.apuntes || '' });
}

/* La nube y Windows publican la minuta sin encabezado: aquí se arma con el nombre y la fecha actuales de la reunión. */
function conEncabezado(m) {
  if (/^# /.test(m.texto)) return m.texto;
  const d = new Date(minuta.inicio), area = m.area ? ' · Área: ' + m.area.split(' · ').slice(1).join(' · ') : '';
  return [`# ${m.titulo}`, m.proyecto ? `Proyecto: ${m.proyecto}${area}` : null,
    `Reunión: ${minuta.nombre} · ${dos(d.getDate())}-${dos(d.getMonth() + 1)}-${d.getFullYear()} ${dos(d.getHours())}:${dos(d.getMinutes())}`, '', m.texto]
    .filter(x => x !== null).join('\n');
}

async function abrirMinuta(tipo, tema) {
  minuta = datosMinuta(await fichaAbierta());
  const s = $('m-tipo');
  s.textContent = '';
  if (tema) { Object.assign(minuta, { tema: Object.assign({}, tema, { texto: conEncabezado(tema) }), nombre: tema.titulo }); s.append(new Option('Minuta temática', 'tema')); }
  else if (minuta.apuntes) s.append(new Option('PDF reunión completa', 'completa'), new Option('PDF ejecutivo', 'breve'));
  if (!tema && minuta.transcripcion) s.append(new Option('Minuta bruta (sin Claude)', 'transcripcion'));
  if (!tema && minuta.apuntes) s.value = tipo;
  editando = false;
  seccionesMinuta();
  ver('minuta');
}

function seccionesMinuta() {
  const caja = $('m-secciones');
  caja.textContent = '';
  if (minuta.tema) { lineas = lineasDe(minuta.tema.texto); pintarMinuta(); return; }
  for (const titulo of Minuta.disponibles(minuta, $('m-tipo').value)) {
    const l = document.createElement('label'), c = document.createElement('input');
    l.className = 'interruptor'; c.type = 'checkbox'; c.value = titulo; c.checked = true; c.onchange = componerMinuta;
    l.append(c, ' ' + titulo.replace(/\u200b+$/, '')); caja.append(l);
  }
  componerMinuta();
}

function componerMinuta() {
  const incluir = Array.from($('m-secciones').querySelectorAll('input:checked'), c => c.value);
  lineas = lineasDe(Minuta.componer(minuta, $('m-tipo').value, incluir));
  pintarMinuta();
}

function pintarMinuta() {
  $('m-ver').textContent = editando ? 'Listo' : 'Editar';
  pintarDocumento($('m-doc'), lineas, editando);
}

/* ---------- documento legible: sin símbolos de formato a la vista ---------- */
let lineas = [], editando = false;

function lineasDe(texto) {
  return String(texto).split(/\r?\n/).map(x => x.trim()).filter(x => x && !/^-{3,}$/.test(x) && !/^\|[\s:|-]+\|$/.test(x)).map(x => {
    const limpia = v => Minuta.limpio(v).replace(/`/g, '');
    if (x.startsWith('|')) return { pre: '|', celdas: x.replace(/^\||\|$/g, '').split('|').map(c => limpia(c.trim())) };
    const m = x.match(/^(#{1,6} |- (?:\[[ xX]?\] )?|> )?(.*)$/);
    const pre = !m[1] ? '' : m[1][0] === '-' ? '- ' : m[1].length > 3 && m[1][0] === '#' ? '### ' : m[1];
    return { pre, texto: limpia(m[2]) };
  });
}

const textoDe = ls => ls.map(l => (l.pre === '|' ? '| ' + l.celdas.map(c => c.replace(/\|/g, '/')).join(' | ') + ' |' : l.pre + l.texto)).join('\n') + '\n';

function pintarDocumento(caja, ls, editable) {
  caja.textContent = '';
  let lista = null, tabla = null;
  const nodo = (etiqueta, padre, texto, alEscribir) => {
    const e = padre.appendChild(document.createElement(etiqueta));
    if (texto === undefined) return e;
    const t = e.appendChild(document.createElement('span'));
    t.textContent = texto;
    if (editable) { t.contentEditable = 'true'; t.oninput = () => alEscribir(t.textContent.replace(/\s+/g, ' ')); }
    return e;
  };
  const quitar = (e, desde, cuantas) => {
    if (!editable) return;
    const b = document.createElement('button');
    b.className = 'quitar'; b.textContent = '✕'; b.setAttribute('aria-label', 'Quitar');
    b.onclick = () => { ls.splice(desde, cuantas); pintarDocumento(caja, ls, editable); };
    e.prepend(b);
  };
  ls.forEach((l, i) => {
    if (l.pre !== '- ') lista = null;
    if (l.pre !== '|') tabla = null;
    if (l.pre === '|') {
      const encabezado = !tabla;
      tabla = tabla || nodo('table', caja);
      const fila = nodo('tr', tabla);
      l.celdas.forEach((c, n) => nodo(encabezado ? 'th' : 'td', fila, c, v => { l.celdas[n] = v; }));
      if (!encabezado) quitar(fila.lastChild, i, 1);
      return;
    }
    if (l.pre === '- ') lista = lista || nodo('ul', caja);
    const etiqueta = { '# ': 'h3', '## ': 'h4', '### ': 'h5', '- ': 'li' }[l.pre] || 'p';
    const e = nodo(etiqueta, l.pre === '- ' ? lista : caja, l.texto, v => { l.texto = v; });
    if (l.pre === '# ') return;
    let fin = i + 1;                       // quitar un título quita toda su sección
    if (l.pre === '## ') while (fin < ls.length && ls[fin].pre !== '## ') fin++;
    quitar(e, i, fin - i);
  });
}

const archivoPdf = () => new File([Minuta.pdf(textoDe(lineas), $('m-tipo').value, minuta.nombre)], Minuta.nombreArchivo(minuta, $('m-tipo').value), { type: 'application/pdf' });

function bajar(archivo) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(archivo); a.download = archivo.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function compartirMinuta() {
  // Sin esperas antes de compartir: iOS solo abre la hoja de compartir como respuesta directa al toque.
  const archivo = archivoPdf();
  try {
    if (navigator.canShare && navigator.canShare({ files: [archivo] })) { await navigator.share({ files: [archivo] }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  bajar(archivo);
  alert('Este navegador no comparte archivos directamente. El PDF se descargó: adjúntalo en WhatsApp o en tu correo.');
}

/* El título y la hora que encabezan los apuntes son copias: se muestran siempre los datos actuales de la reunión. */
function alDia(texto, nombre, inicio) {
  const l = String(texto || '').split('\n');
  if (!nombre || !l[0].startsWith('# ')) return texto || '';
  l[0] = '# ' + nombre;
  const d = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2})/.exec(inicio || '');
  if (d && /^\*(\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4}) \d{2}:\d{2}\*\r?$/.test(l[1] || '')) l[1] = `*${d[3]}-${d[2]}-${d[1]} ${d[4]}*`;
  return l.join('\n');
}

/* Un nombre escrito en este teléfono que Drive aún no tiene se envía una vez; si allá ya hay uno distinto, se descarta. */
async function enviarNombresPendientes(lista) {
  const todos = nombres();
  for (const f of lista) {
    const p = todos[f.id];
    if (p === undefined || !f.comun) continue;
    const texto = typeof p === 'string' ? p : p.n;
    const sinCambiosAlla = typeof p === 'string' ? !!f.archivo && comparable(f.nombre) === comparable(f.archivo) : p.de === f.nombre;
    if (sinCambiosAlla && texto !== f.nombre) {
      try { if ((await pedir('renombrar', { id: f.comun, nombre: texto })).estado !== 'ok') continue; }
      catch (e) { continue; }                       // sin conexión: se reintenta en la próxima consulta
      f.nombre = texto;
    }
    delete todos[f.id];
  }
  localStorage.setItem('nombres', JSON.stringify(todos));
}

async function consultarEstados() {
  const r = await pedir('estados', {});
  const mapa = r.reuniones || {};
  localStorage.setItem('minutasNube', r.minutas_nube ? 'si' : '');   // el botón aparece cuando el script nuevo está instalado
  localStorage.setItem('edicionNube', r.edicion_nube ? 'si' : '');
  const locales = await fichas();
  llegados = r.archivos || [];
  const porArchivo = {};
  Object.keys(mapa).forEach(k => { if (mapa[k].archivo) porArchivo[mapa[k].archivo] = k; });
  const vistas = new Set(locales.map(f => f.sha256));
  const ficha = (id, s, extra, k) => Object.assign({ id, remoto: true, nombre: s.nombre || '', inicio: s.inicio || '', estado: 'subida',
    etapa: s.etapa, apuntes: s.apuntes || '', enlace: s.enlace || '', drive: enlaceDrive(s.drive), aparato: s.aparato || 'iphone',
    respaldada: s.respaldada !== false, clave: s.nube ? k : '', comun: k || '', proceso: s.proceso, desde: s.proceso_desde, fallo: s.fallo, aprox: !!s.inicio_aprox, duracion_s: s.duracion_s || 0, info: info(s) }, extra);
  const fuera = (r.archivos || []).filter(x => !locales.some(f => f.md5 === x.md5)).map(x => {
    const clave = porArchivo[x.nombre], s = mapa[clave] || {};
    if (clave) vistas.add(clave);
    return ficha('r' + x.md5, s, { nombre: s.nombre || x.nombre.replace(/\.\w+$/, ''), inicio: s.inicio || x.fecha, subida: x.fecha, archivo: x.nombre,
      aprox: !s.inicio || !!s.inicio_aprox, respaldada: true, drive: enlaceDrive(x.enlace) }, clave);
  });
  Object.keys(mapa).filter(k => !vistas.has(k) && mapa[k].aparato).forEach(k => fuera.push(ficha('r' + k, mapa[k], {}, k)));
  await enviarNombresPendientes(fuera);
  fuera.forEach(f => { f.apuntes = alDia(f.apuntes, f.comun && titulo(f), f.inicio); });
  try { localStorage.setItem('remotos', JSON.stringify(fuera)); }
  catch (e) {          // sin espacio: se guarda todo menos las transcripciones
    fuera.forEach(f => { f.info.transcripcion = ''; });
    localStorage.setItem('remotos', JSON.stringify(fuera));
  }
  for (const f of locales) {
    const s = mapa[f.sha256];
    if (!s) continue;
    if (f.renombrada && s.nombre && f.nombreAntes === s.nombre) {
      try { if ((await pedir('renombrar', { id: f.sha256, nombre: f.nombre })).estado === 'ok') s.nombre = f.nombre; } catch (e) { continue; }
    }
    if (s.nombre) f.renombrada = false;
    Object.assign(f, { comun: f.sha256, clave: s.nube ? f.sha256 : '', proceso: s.proceso, desde: s.proceso_desde, fallo: s.fallo, proyectoNotion: s.proyecto || '', info: info(s), etapa: s.etapa, apuntes: s.apuntes || '', enlace: s.enlace || '', nombre: s.nombre || f.nombre, estado: 'subida' });
    f.apuntes = alDia(f.apuntes, f.nombre, s.inicio);
    await escribir('grab', f);
  }
  conciliar();
  pintarPendientes();
}

/* ---------- historial y detalle ---------- */
const PROCESO = { transcribir: 'Transcribiendo', analizar: 'Analizando', notion: 'Guardando en Notion', temas: 'Identificando temas', minutas: 'Redactando minutas' };
const FALLO = { transcribir: 'la transcripción', analizar: 'el análisis', notion: 'el guardado en Notion', temas: 'la propuesta de temas', minutas: 'las minutas por temática' };
const enMarcha = f => (f.proceso && Date.now() / 1000 - (f.desde || 0) < 21600 ? PROCESO[f.proceso] : '');

function estado(f) {
  if (subiendo.has(f.id)) return [`Subiendo ${subiendo.get(f.id)} %`, 'marcha'];
  if (f.fallo) return ['Acción requerida', 'falla'];
  if (enMarcha(f)) return [enMarcha(f), 'marcha'];
  if (errores.has(f.id)) return ['Error al subir', 'falla'];
  if (f.aparato === 'windows' && f.respaldada === false && (!f.etapa || f.etapa === 'importada')) return ['En el computador', 'espera'];
  if (f.etapa) return [ETAPAS[f.etapa] || f.etapa, f.etapa === 'apuntes' || f.etapa === 'notion' ? 'ok' : 'marcha'];
  if (f.estado === 'subida') return ['Recibida en Drive', 'ok'];
  return f.estado === 'grabando' ? ['Grabando', 'falla'] : ['Pendiente de envío', 'espera'];
}
const textoEstado = f => estado(f)[0];

const marcas = () => { try { return JSON.parse(localStorage.getItem('pruebas') || '{}'); } catch (e) { return {}; } };
const esPrueba = f => { const m = marcas()[f.id]; return m === undefined ? /\b(prueba|test|ficticio)/i.test(f.nombre + ' ' + titulo(f)) : m; };

function titulo(f) {
  const propio = f.comun ? null : nombres()[f.id];     // con la reunión ya registrada manda el nombre compartido
  if (typeof propio === 'string') return propio;
  if (propio && propio.de === f.nombre) return propio.n;      // si en el computador se renombró, manda el nombre nuevo
  const limpio = f.nombre.replace(/^\d{4}-\d{2}-\d{2}([ _T]+\d{2}[.:h-]?\d{2})?[ _-]*/, '').trim();
  const generico = !limpio || /^(reuni[oó]n|grabaci[oó]n|audio|nueva grabaci[oó]n)( \d+)?$/i.test(limpio);
  const tema = f.info && f.info.temas && f.info.temas[0];
  return generico && tema ? tema : limpio || 'Reunión sin nombre';
}

function fechaDe(f, largo) {
  const d = new Date(f.inicio);
  return isNaN(d) ? 'Sin fecha' : d.toLocaleString('es-CL', { dateStyle: largo ? 'long' : 'medium', timeStyle: 'short' });
}

const proyecto = f => (f.info && f.info.proyecto) || f.proyectoNotion || '';
const sinAcentos = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const copias = new Map();   // id que se muestra -> cuántas fichas iguales hay

function sinRepetidas(todas) {
  const peso = f => ['importada', 'transcrita', 'apuntes', 'notion'].indexOf(f.etapa) * 4 + (f.apuntes ? 2 : 0) + (f.remoto ? 0 : 1);
  const grupos = new Map();
  for (const f of todas) {
    const clave = `${comparable(titulo(f))}|${String(f.inicio).slice(0, 16)}|${Math.round(f.duracion_s || 0)}`;
    grupos.set(clave, (grupos.get(clave) || []).concat(f));
  }
  copias.clear();
  return Array.from(grupos.values(), g => { const mejor = g.reduce((a, b) => (peso(b) > peso(a) ? b : a)); copias.set(mejor.id, g.length); return mejor; });
}

async function pintarLista() {
  const todas = sinRepetidas((await fichas()).filter(f => f.estado !== 'grabando').concat(remotos())).sort((a, b) => String(b.inicio).localeCompare(String(a.inicio)));
  const buscado = sinAcentos($('buscar').value).split(/\s+/).filter(Boolean);
  const filtro = $('filtro').value;
  const cumple = f => !filtro || (filtro === 'pendientes' ? estado(f)[0] === 'Pendiente de envío' : filtro === 'apuntes' ? !!f.apuntes
    : filtro === 'notion' ? f.etapa === 'notion' : filtro === 'error' ? estado(f)[1] === 'falla' : (f.aparato || 'iphone') === filtro);
  const lista = todas.filter(f => {
    if (!cumple(f)) return false;
    if ($('sin-pruebas').checked && esPrueba(f)) return false;
    const d = new Date(f.inicio), corta = isNaN(d) ? '' : `${dos(d.getDate())}-${dos(d.getMonth() + 1)}-${d.getFullYear()}`;
    const donde = sinAcentos([titulo(f), f.nombre, proyecto(f), fechaDe(f, true), corta].join(' '));
    return buscado.every(p => donde.includes(p));
  });
  const ul = $('lista');
  ul.textContent = '';
  const esperando = !filtro || filtro === 'pendientes' || filtro === 'iphone' ? pendientes().filter(p => buscado.every(x => sinAcentos(p.nombre).includes(x)) && !($('sin-pruebas').checked && /\b(prueba|test|ficticio)/i.test(p.nombre))) : [];
  for (const p of esperando) {
    const li = ul.appendChild(document.createElement('li')), b = li.appendChild(document.createElement('button'));
    b.appendChild(document.createElement('strong')).textContent = p.nombre;
    const c = b.appendChild(document.createElement('span'));
    c.className = 'chip espera'; c.textContent = p.finalizada ? 'Pendiente de envío' : 'Inicio solicitado';
    b.onclick = () => ver('grabar');
  }
  if (!lista.length && !esperando.length) { const li = document.createElement('li'); li.className = 'suave'; li.textContent = todas.length ? 'Ninguna reunión coincide.' : 'Aún no hay grabaciones.'; ul.append(li); }
  for (const f of lista) {
    const li = document.createElement('li'), b = document.createElement('button');
    const n = document.createElement('strong'), d = document.createElement('span');
    n.textContent = titulo(f);
    d.className = 'suave';
    d.textContent = [fechaDe(f), f.duracion_s ? Minuta.duracion(f.duracion_s) : '', f.aparato === 'windows' ? 'Windows' : 'iPhone'].filter(Boolean).join(' · ');
    b.append(n, d, document.createElement('br'));
    const chip = (texto, clase) => { const c = document.createElement('span'); c.className = 'chip ' + (clase || ''); c.textContent = texto; b.append(c); };
    chip(...estado(f));
    if (proyecto(f)) chip(proyecto(f), 'proyecto');
    if (esPrueba(f)) chip('Prueba', 'prueba');
    if (sospechoso(f)) chip('Revisa el audio', 'falla');
    if (copias.get(f.id) > 1) chip(`${copias.get(f.id)} copias`);
    b.onclick = () => abrir(f.id);
    li.append(b); ul.append(li);
  }
}

/* Solo se marca como hecho lo que Drive o el computador confirmaron. */
function pintarPasos(f) {
  const n = ['importada', 'transcrita', 'apuntes', 'notion'].indexOf(f.etapa);
  const pasos = [['Respaldo en Drive', f.remoto ? f.respaldada !== false : f.estado === 'subida'], ['Transcripción', n >= 1], ['Apuntes', n >= 2], ['Guardado en Notion', n >= 3]];
  $('d-pasos').textContent = '';
  for (const [nombre, hecho] of pasos) {
    const li = document.createElement('li');
    li.className = hecho ? 'hecho' : '';
    li.textContent = nombre + (hecho ? ' ✓' : ' · pendiente');
    $('d-pasos').append(li);
  }
}

let abierta = null, urlAudio = '';

async function abrir(id) {
  abierta = id;
  if (id[0] === 'r') { $('audio').removeAttribute('src'); ver('detalle'); await pintarDetalle(); return; }
  const f = await leer('grab', id), buffer = await leer('audios', id);
  if (urlAudio) URL.revokeObjectURL(urlAudio);
  urlAudio = URL.createObjectURL(new Blob([buffer], { type: f.mime }));
  $('audio').src = urlAudio;
  $('posicion').max = Math.max(1, Math.round(f.duracion_s)); $('posicion').value = 0;
  pintarPosicion();
  ver('detalle');
  await pintarDetalle();
}

async function pintarDetalle() {
  const f = abierta[0] === 'r' ? remotos().find(x => x.id === abierta) : await leer('grab', abierta);
  if (!f) return;
  $('d-audio').hidden = !!f.remoto;
  $('compartir').hidden = $('borrar').hidden = !!f.remoto;
  $('d-minuta').hidden = !(f.apuntes || (f.info && f.info.transcripcion));
  pintarTematicas(f);
  pintarEdicion(f);
  $('d-drive').hidden = !f.drive;
  if (f.drive) $('d-drive').href = f.drive;
  $('d-nombre').textContent = titulo(f);
  const datos = [];
  const esSubida = f.remoto && f.subida && Math.abs(new Date(f.inicio) - new Date(f.subida)) < 5000;   // la nube aún publica la hora de subida
  if (esSubida) datos.push('Hora de grabación: no disponible (se corrige en Windows)');
  const real = f.remoto ? f.inicio && !esSubida && !(f.aprox && f.subida) : true;
  if (real) datos.push(`Grabada: ${fechaDe(f, true)}${f.aprox ? ' (aprox.)' : ''}`);
  if (f.subida) datos.push('Subida a Drive: ' + fechaDe({ inicio: f.subida }, true));
  if (f.duracion_s) datos.push('Duración: ' + Minuta.duracion(f.duracion_s));
  datos.push(f.aparato === 'windows' ? 'Grabada en el computador' : f.remoto ? 'Enviada desde el iPhone' : mb(f.bytes));
  if (proyecto(f)) datos.push('Proyecto: ' + proyecto(f));
  if (f.interrumpida) datos.push('Tuvo una interrupción');
  if (sospechoso(f)) datos.push(`Revisa el audio: dura ${Minuta.duracion(f.duracion_s)} y entre «Iniciar» y «Finalizar» pasaron ${Minuta.duracion(esperados()[f.id])}. Si es otra grabación, envía la correcta desde Notas de Voz.`);
  if (copias.get(f.id) > 1) datos.push(`Hay ${copias.get(f.id)} copias con el mismo nombre, hora y duración. Ninguna se borró.`);
  $('d-datos').style.whiteSpace = 'pre-line';
  $('d-datos').textContent = datos.join('\n');
  pintarPasos(f);
  mostrar('d-estado', subiendo.has(f.id) || errores.has(f.id) || enMarcha(f) ? textoEstado(f) : '');
  $('d-prueba').textContent = esPrueba(f) ? 'No es una prueba' : 'Marcar como prueba';
  $('subir').hidden = !!f.remoto || f.estado === 'subida';
  $('subir').disabled = subiendo.has(f.id);
  mostrar('d-msg', f.fallo ? `Falló ${FALLO[f.fallo]}. Ábrela en el computador y reinténtalo; el audio se conserva.` : errores.get(f.id));
  $('d-apuntes').hidden = !f.apuntes;
  const dicho = (f.info && f.info.transcripcion) || '';
  $('d-trans').hidden = !dicho;
  $('d-pdf-bruta').hidden = !dicho;
  $('d-trans-texto').textContent = dicho;
  pintarDocumento($('d-texto'), lineasDe(f.apuntes || ''), false);
  const enlace = /^https:\/\/([\w-]+\.)*notion\.(so|com|site)\//.test(f.enlace || '') ? f.enlace : '';
  $('d-enlace').hidden = !enlace;
  if (enlace) $('d-enlace').href = enlace;
  pintarNotion(f);
}

/* ---------- minutas por temática: se piden aquí y se redactan en la nube ---------- */
const nubeHaceMinutas = () => localStorage.getItem('minutasNube') === 'si';
let temasPintados = '', editorDe = '';

function pintarTematicas(f) {
  const i = f.info || info({}), lista = (i.minutas || []).filter(m => !m.descartada), p = i.minutasProceso || {};
  const enCurso = p.estado === 'en_cola' || p.estado === 'procesando';
  const puede = nubeHaceMinutas() && !!(f.comun || f.sha256) && !!(f.apuntes || i.transcripcion);
  $('d-temas').hidden = !(lista.length || puede);
  const escribiendo = $('d-temas-lista').querySelector('textarea') && $('d-temas-lista').dataset.de === f.id;   // no borra lo que estás escribiendo
  if (!escribiendo) { $('d-temas-lista').textContent = ''; lista.forEach(m => $('d-temas-lista').append(tarjetaMinuta(f, m))); }
  $('d-temas-lista').dataset.de = f.id;
  const temas = puede ? i.temasMinutas || [] : [];
  const hay = temas.length || (temasPintados === f.id + i.temasEn && $('d-temas-elegir').children.length);   // incluye los agregados a mano
  $('d-temas-pedir').hidden = !puede || enCurso;
  $('d-temas-pedir').textContent = temas.length ? 'Volver a proponer temas' : 'Generar minutas por temática';
  $('d-temas-generar').hidden = !puede || !hay || enCurso;
  $('d-temas-elegir').hidden = !hay || enCurso;
  $('d-temas-agregar').hidden = !puede || enCurso;
  const firma = f.id + i.temasEn;
  if (firma !== temasPintados) { temasPintados = firma; pintarTemas(temas); mostrar('d-temas-msg', ''); }   // no pisa lo que estás marcando
  if (enCurso) mostrar('d-temas-msg', (p.fase === 'temas' ? 'Buscando temas' : 'Redactando minutas') + ' en la nube. Puede tardar unos minutos; puedes cerrar la app.');
  else if (p.estado === 'error') mostrar('d-temas-msg', p.mensaje || 'No se pudo en la nube. Puedes generarlas desde el computador.');
}

function boton(texto, alTocar, clase) {
  const b = document.createElement('button');
  b.className = clase || 'boton'; b.textContent = texto; b.onclick = alTocar;
  return b;
}

const URL_NOTION = /^https:\/\/([\w-]+\.)*notion\.(so|com|site)\//;
const puedeEditar = () => localStorage.getItem('edicionNube') === 'si';
const claveDe = f => f.comun || f.sha256;

function tarjetaMinuta(f, m) {
  const caja = document.createElement('div'), nombre = document.createElement('p'), fila = document.createElement('div');
  caja.className = 'tema'; fila.className = 'fila'; nombre.textContent = m.titulo;
  fila.append(boton('PDF y compartir', () => abrirMinuta('tema', m), 'boton primario'));
  if (puedeEditar()) {
    const enNotion = !!m.notion_url, alDia = enNotion && (m.notion_en || '') >= (m.modificado || '');
    fila.append(boton('Editar', () => editarMinuta(caja, f, m)));
    if (!alDia) fila.append(boton(enNotion ? 'Actualizar en Notion' : 'Guardar en Notion', () => minutaANotion(f, m)));
    fila.append(boton('Descartar', () => {
      if (confirm(`¿Descartar la minuta «${m.titulo}»? Deja de mostrarse; en Notion no se borra nada.`)) guardarMinuta(f, Object.assign({}, m, { descartada: true }));
    }, 'boton enlace'));
  }
  if (URL_NOTION.test(m.notion_url || m.enlace || '')) {
    const a = document.createElement('a');
    a.className = 'boton enlace'; a.href = m.notion_url || m.enlace; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'Abrir en Notion';
    fila.append(a);
  }
  caja.append(nombre, fila);
  return caja;
}

function editarMinuta(caja, f, m) {
  const titulo = document.createElement('input'), texto = document.createElement('textarea');
  titulo.type = 'text'; titulo.value = m.titulo; texto.value = m.texto; texto.rows = 16;
  caja.textContent = '';
  caja.dataset.editando = '1';
  caja.append(titulo, texto, boton('Guardar cambios', () => guardarMinuta(f, Object.assign({}, m, { titulo: titulo.value.trim() || m.titulo, texto: texto.value })), 'boton primario'),
    boton('Cancelar', () => { $('d-temas-lista').textContent = ''; pintarDetalle(); }));
}

async function conAviso(mensaje, accion, datos) {
  mostrar('d-temas-msg', mensaje);
  try {
    await pedir(accion, datos);
    await consultarEstados();
    await pintarDetalle();
    mostrar('d-temas-msg', 'Listo.');
  } catch (e) { mostrar('d-temas-msg', 'No se pudo: ' + e.message); }
}

const guardarMinuta = (f, m) => ($('d-temas-lista').dataset.de = '', conAviso('Guardando…', 'minuta_editar',
  { id: claveDe(f), minuta: { id: m.id, titulo: m.titulo, proyecto: m.proyecto || '', area: m.area || '', texto: m.texto, descartada: !!m.descartada } }));

function minutaANotion(f, m) {
  if (!confirm(`¿${m.notion_url ? 'Actualizar' : 'Guardar'} «${m.titulo}» en Notion › Historial de reuniones?\n\nProyecto: ${m.proyecto || 'sin proyecto'}` +
    (m.notion_url ? '\nSe actualiza esa misma página. Lo que escribiste a mano en Notion se conserva.' : ''))) return;
  conAviso('Guardando en Notion…', 'minuta_notion', { id: claveDe(f), minuta_id: m.id });
}

/* Corregir los apuntes aquí: llegan a Windows y, si ya están en Notion, se actualiza la misma página. */
function pintarEdicion(f) {
  const puede = puedeEditar() && !!claveDe(f) && !!f.apuntes;
  $('d-editar').hidden = !puede;
  $('d-renotion').hidden = !(puede && f.enlace);
  if (editorDe === f.id) { $('d-editar').hidden = true; return; }     // editor abierto: no se toca
  $('d-editor').hidden = true;
}

function abrirEditor() {
  fichaAbierta().then(f => { $('d-editor-texto').value = f.apuntes || ''; $('d-editor').hidden = false; $('d-editar').hidden = true; editorDe = abierta; });
}

async function guardarApuntes() {
  const f = await fichaAbierta(), texto = $('d-editor-texto').value;
  if (!texto.trim()) return;
  $('d-editor-guardar').disabled = true;
  mostrar('d-edicion-msg', 'Guardando…');
  try {
    await pedir('apuntes_editar', { id: claveDe(f), apuntes: texto });
    editorDe = '';
    await consultarEstados(); await pintarDetalle();
    mostrar('d-edicion-msg', 'Apuntes guardados.' + (f.enlace ? ' Toca «Actualizar en Notion» para llevarlos a la página.' : ''));
  } catch (e) { mostrar('d-edicion-msg', 'No se guardó: ' + e.message); }
  $('d-editor-guardar').disabled = false;
}

async function actualizarNotion() {
  const f = await fichaAbierta();
  if (!confirm(`¿Actualizar en Notion la página de «${titulo(f)}»? Se llevan estos apuntes a esa misma página. Lo que escribiste a mano en Notion se conserva.`)) return;
  $('d-renotion').disabled = true;
  mostrar('d-edicion-msg', 'Actualizando Notion…');
  try { await pedir('notion', { id: claveDe(f), actualizar: true, nombre: titulo(f) }); mostrar('d-edicion-msg', 'Notion actualizado.'); }
  catch (e) { mostrar('d-edicion-msg', 'No se actualizó: ' + e.message); }
  $('d-renotion').disabled = false;
}

function agregarTema() {
  const previos = [...$('d-temas-elegir').children].map(x => x.leer());
  pintarTemas([...previos, { titulo: 'Tema nuevo', de_que_trata: '', proyecto: '', area: '', informal: false, incluir: true }]);
}

function pintarTemas(temas) {
  const caja = $('d-temas-elegir'), proyectos = lista_('proyectosNotion'), areas = lista_('areasNotion');
  caja.textContent = '';
  temas.forEach(t => {
    const bloque = document.createElement('div'), marca = document.createElement('label'), c = document.createElement('input'),
      titulo = document.createElement('input'), s = document.createElement('select'), nota = document.createElement('input');
    bloque.className = 'tema';
    c.type = 'checkbox'; c.checked = t.incluir !== false; marca.className = 'interruptor';
    marca.append(c, ' Incluir' + (t.informal ? ' (conversación informal)' : ''));
    titulo.type = 'text'; titulo.value = t.titulo;
    const actual = t.area || t.proyecto || '';
    const opciones = [...new Set([...proyectos, ...areas, actual].filter(Boolean))].sort();
    s.append(new Option('Sin proyecto', ''), ...opciones.map(x => new Option(x, x)));
    s.value = actual;
    nota.type = 'text'; nota.value = t.de_que_trata || ''; nota.placeholder = 'De qué trata (guía para redactar)';
    bloque.append(marca, titulo, nota, s, boton('Dividir', () => {
      const todos = [...caja.children].map(x => x.leer()), i = [...caja.children].indexOf(bloque), u = todos[i];
      todos.splice(i, 1, Object.assign({}, u, { titulo: u.titulo + ' (1)' }), Object.assign({}, u, { titulo: u.titulo + ' (2)' }));
      pintarTemas(todos);
    }, 'boton enlace'));
    bloque.leer = () => {
      const partes = s.value.split(' · ');
      return { titulo: titulo.value.trim() || t.titulo, de_que_trata: nota.value.trim(), proyecto: partes[0], area: partes.length > 1 ? s.value : '',
        informal: !!t.informal, incluir: c.checked };
    };
    caja.append(bloque);
  });
}

async function pedirMinutas(fase) {
  const f = await fichaAbierta();
  if (!f) return;
  const temas = fase === 'generar' ? [...$('d-temas-elegir').children].map(x => x.leer()) : undefined;
  if (temas && !temas.some(t => t.incluir)) { mostrar('d-temas-msg', 'Marca al menos un tema.'); return; }
  $('d-temas-pedir').disabled = $('d-temas-generar').disabled = true;
  mostrar('d-temas-msg', 'Enviando a la nube…');
  try {
    await pedir('minutas', { id: f.comun || f.sha256, fase, temas });
    if (!lista_('proyectosNotion').length) {
      const r = await pedir('notion_proyectos', {}).catch(() => null);
      if (r) { localStorage.setItem('proyectosNotion', JSON.stringify(r.proyectos || [])); localStorage.setItem('areasNotion', JSON.stringify(r.areas || [])); }
    }
    mostrar('d-temas-msg', 'Pedido recibido. El resultado aparecerá aquí; puede tardar unos minutos.');
    await consultarEstados().catch(() => {});
  } catch (e) { mostrar('d-temas-msg', 'No se pudo pedir: ' + e.message); }
  $('d-temas-pedir').disabled = $('d-temas-generar').disabled = false;
}

/* ---------- guardar en Notion (solo al tocar el botón) ---------- */
let guardando = false;

async function pintarNotion(f) {
  $('d-notion').hidden = !(f.clave && f.etapa === 'apuntes');
  if ($('d-notion').hidden || guardando) return;
  const s = $('d-proyecto');
  const lineas = (f.apuntes || '').split('\n').filter(x => x.trim()).length;
  mostrar('d-version', `Se guardarán los apuntes completos de esta reunión (${lineas} líneas). La transcripción y el audio no van a Notion.`);
  if (s.dataset.de !== f.id) { $('d-previa').hidden = true; $('d-guardar').textContent = 'Ver vista previa'; }
  $('d-previa').textContent = `${titulo(f)}\n\n${f.apuntes || ''}`.replace(/^#+ /gm, '').replace(/\*\*/g, '');
  if (s.dataset.de !== f.id) mostrar('d-notion-msg', '');
  const llenar = lista => {
    const elegido = s.dataset.de === f.id && s.options.length ? s.value : proyecto(f) || '';
    s.textContent = '';
    s.append(new Option('Sin proyecto', ''), ...lista.map(x => new Option(x, x)));
    s.value = lista.includes(elegido) ? elegido : '';
    s.dataset.de = f.id;
  };
  llenar(lista_('proyectosNotion'));
  pintarAreas();
  if (s.dataset.pedido) return;
  s.dataset.pedido = 'si';
  try {
    const r = await pedir('notion_proyectos', {});
    localStorage.setItem('proyectosNotion', JSON.stringify(r.proyectos || []));
    localStorage.setItem('areasNotion', JSON.stringify(r.areas || []));
    pintarAreas();
    if (abierta === f.id && !guardando) llenar(r.proyectos || []);
  } catch (e) { s.dataset.pedido = ''; if (abierta === f.id) mostrar('d-notion-msg', e.message); }
}

/* Áreas («Proyecto · Área») tal como existen en Notion. Si no hay, no se muestra nada. */
function pintarAreas() {
  const caja = $('d-areas'), elegido = $('d-proyecto').value;
  const marcadas = new Set([...caja.querySelectorAll('input:checked')].map(x => x.value));
  const areas = lista_('areasNotion').filter(x => elegido && x.startsWith(elegido + ' · '));
  caja.textContent = '';
  caja.hidden = !areas.length;
  areas.forEach(x => {
    const l = document.createElement('label'), c = document.createElement('input');
    c.type = 'checkbox'; c.value = x; c.checked = marcadas.has(x);
    l.append(c, ' ' + x.slice(elegido.length + 3));
    caja.append(l);
  });
}

async function guardarNotion() {
  const id = abierta, f = await fichaAbierta(), destino = $('d-proyecto').value;
  if (guardando || !f || !f.clave) return;
  if ($('d-previa').hidden) { $('d-previa').hidden = false; $('d-guardar').textContent = 'Confirmar y guardar'; return; }
  const areas = [...$('d-areas').querySelectorAll('input:checked')].map(x => x.value);
  if (!confirm(`¿Guardar «${titulo(f)}» en Notion › Proyectos personales › Historial de reuniones?\n\nProyecto: ${destino || 'sin proyecto'}` +
    (areas.length ? `\nÁreas: ${areas.join(', ')}` : ''))) return;
  guardando = true;
  $('d-guardar').disabled = true;
  mostrar('d-notion-msg', 'Guardando en Notion…');
  let aviso = '';
  try { await pedir('notion', { id: f.clave, proyecto: destino, areas, nombre: titulo(f) }); }
  catch (e) { aviso = 'No se guardó: ' + e.message; }
  guardando = false;
  $('d-guardar').disabled = false;
  if (!aviso) await consultarEstados().catch(() => {});
  if (abierta !== id) return;
  await pintarDetalle();
  mostrar('d-notion-msg', aviso);
}

function pintarPosicion() {
  $('d-pos').textContent = `${corto($('audio').currentTime || 0)} / ${corto(Number($('posicion').max))}`;
}

function saltar(segundos) {
  const a = $('audio');
  a.currentTime = Math.max(0, Math.min(Number($('posicion').max), segundos));
}

async function renombrarAbierta() {
  if (abierta[0] === 'r') {
    const remota = await fichaAbierta();
    const n = limpiar(prompt('Nombre de la reunión', titulo(remota)) || '').slice(0, 100);
    if (!n) return;
    const id = abierta, todos = nombres();
    todos[id] = { n, de: remota.nombre };
    localStorage.setItem('nombres', JSON.stringify(todos));
    await pintarDetalle();
    let compartido = false;
    let aviso = '';
    if (remota.comun) {
      try { const r = await pedir('renombrar', { id: remota.comun, nombre: n }); compartido = r.estado === 'ok'; aviso = r.aviso || ''; } catch (e) { /* sin conexión */ }
    }
    if (compartido) { delete todos[id]; localStorage.setItem('nombres', JSON.stringify(todos)); await consultarEstados().catch(() => {}); await pintarDetalle(); }
    alert(aviso || (compartido ? 'Nombre cambiado en todos tus dispositivos.' : 'Nombre cambiado solo en este dispositivo. Vuelve a intentarlo con conexión.'));
    return;
  }
  const f = await leer('grab', abierta);
  const nuevo = limpiar(prompt('Nuevo nombre', f.nombre) || '');
  if (!nuevo) return;
  if (!f.renombrada) f.nombreAntes = f.nombre;
  f.nombre = nuevo.slice(0, 100);
  f.renombrada = true;
  if (f.comun) {
    try { if ((await pedir('renombrar', { id: f.comun, nombre: f.nombre })).estado === 'ok') f.renombrada = false; }
    catch (e) { alert('Nombre cambiado solo en este dispositivo. Vuelve a intentarlo con conexión.'); }
  }
  await escribir('grab', f);
  pintarDetalle();
}

async function compartir() {
  const f = await leer('grab', abierta), buffer = await leer('audios', abierta);
  const archivo = new File([buffer], `${sello(new Date(f.inicio))} ${f.nombre}.${extension(f.mime)}`, { type: f.mime });
  try {
    if (navigator.canShare && navigator.canShare({ files: [archivo] })) { await navigator.share({ files: [archivo] }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(archivo); a.download = archivo.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function borrar() {
  const f = await leer('grab', abierta);
  if (subiendo.has(f.id)) return;
  const aviso = f.estado === 'subida' ? 'Se borrará la copia del teléfono. La de Drive no se toca.' : 'ESTE AUDIO NO SE HA SUBIDO A DRIVE. Si lo borras se pierde para siempre.';
  if (!confirm(`¿Borrar «${f.nombre}»?\n\n${aviso}`)) return;
  await quitar('audios', f.id); await quitar('grab', f.id);
  $('audio').removeAttribute('src');
  abierta = null;
  ver('historial');
}

async function importar(archivo) {
  if (!archivo) return;
  const ext = (archivo.name.split('.').pop() || '').toLowerCase();
  if (!['m4a', 'mp3', 'wav'].includes(ext)) { mostrar('msg-historial', 'Formato no admitido. Usa M4A, MP3 o WAV.'); return; }
  mostrar('msg-historial', 'Importando…');
  try {
    const buffer = await archivo.arrayBuffer();
    if (!buffer.byteLength) throw new Error('el archivo está vacío.');
    const h = await huellas(buffer);
    if ((await fichas()).some(f => f.sha256 === h.sha256)) { mostrar('msg-historial', 'Ese audio ya estaba en el historial.'); return; }
    const mime = { m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' }[ext];
    const dur = await new Promise(ok => {
      const a = new Audio(), u = URL.createObjectURL(new Blob([buffer], { type: mime }));
      const fin = v => { URL.revokeObjectURL(u); ok(Number.isFinite(v) ? v : 0); };
      a.onloadedmetadata = () => fin(a.duration); a.onerror = () => fin(0); setTimeout(() => fin(0), 8000);
      a.src = u;
    });
    const id = 'i' + Date.now();
    await escribir('audios', buffer, id);
    await escribir('grab', Object.assign({ id, nombre: limpiar(archivo.name.replace(/\.[^.]+$/, '')).slice(0, 100) || 'Audio importado',
      inicio: new Date(archivo.lastModified || Date.now()).toISOString(), duracion_s: dur, mime, bytes: buffer.byteLength, estado: 'local' }, h));
    mostrar('msg-historial', 'Importado y guardado en el teléfono ✓');
    pintarLista();
    if (ajustes.auto && ajustes.url) subir(id);
  } catch (e) { mostrar('msg-historial', 'No se pudo importar: ' + e.message); }
}

/* ---------- navegación y ajustes ---------- */
let vista = 'grabar';
function ver(v) {
  vista = v;
  if (v !== 'detalle') $('audio').pause();
  if (!g) mostrar('ok');              // la confirmación de guardado no sigue de pantalla en pantalla
  document.querySelectorAll('.vista').forEach(s => { s.hidden = s.id !== 'v-' + v; });
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('activa', b.dataset.v === (v === 'detalle' || v === 'minuta' ? 'historial' : v)));
  scrollTo(0, 0);
  if (v === 'historial') pintarLista();
  if (v === 'ajustes') diagnostico();
}
function refrescar() { if (vista === 'grabar') pintarPendientes(); else if (vista === 'historial') pintarLista(); else if (vista === 'detalle') pintarDetalle(); }

async function diagnostico() {
  const lista = await fichas();
  const pendientes = lista.filter(f => f.estado === 'local').length;
  let espacio = '';
  if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); espacio = `\nAudio guardado en el teléfono: ${mb(lista.reduce((s, f) => s + (f.bytes || 0), 0))} (libre para la app: ${mb((e.quota || 0) - (e.usage || 0))})`; }
  $('diagnostico').style.whiteSpace = 'pre-line';
  $('diagnostico').textContent = `Internet: ${navigator.onLine ? 'conectado' : 'sin conexión'}\nConexión con Drive: ${ajustes.url ? 'configurada' : 'sin configurar'}\nGrabaciones por subir: ${pendientes}\nPantalla encendida al grabar: ${navigator.wakeLock ? 'disponible' : 'no disponible (desactiva el bloqueo automático)'}${espacio}`;
}

async function probar() {
  const url = $('url').value.trim();
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) { $('conexion').textContent = 'La dirección debe empezar con https://script.google.com/macros/s/ y terminar en /exec.'; return; }
  localStorage.setItem('url', url); localStorage.setItem('clave', $('clave').value.trim());
  $('conexion').textContent = 'Probando…';
  await conectar();
}

async function conectar() {
  try {
    await pedir('estados', {}); $('conexion').textContent = 'Conectado ✓'; $('sin-conexion').hidden = true; reintentar();
    await recordarConexion();
    if (!esIOS) ver('historial');
    await abrirEnlazada();
  }
  catch (e) { $('conexion').textContent = 'No conecta: ' + e.message; }
  diagnostico();
}

/* «Entrar con Google»: Google entrega un comprobante de identidad, el script lo verifica y recién entonces
   devuelve la clave. El comprobante solo se envía a la dirección fija de config.js. No se usa en el iPhone. */
function prepararGoogle() {
  const c = window.GOOGLE || {};
  if (esIOS || !c.cliente || !c.script) return;
  $('g-caja').hidden = false;
  $('manual').open = false;
  if (ajustes.url && ajustes.clave) return;
  const iniciarBoton = () => {
    google.accounts.id.initialize({ client_id: c.cliente, callback: r => entrarConGoogle(r.credential), auto_select: true });
    google.accounts.id.renderButton($('g-boton'), { theme: 'filled_blue', size: 'large', text: 'signin_with', locale: 'es' });
    google.accounts.id.prompt();
  };
  if (window.google && google.accounts) return iniciarBoton();
  const s = document.createElement('script');
  s.src = 'https://accounts.google.com/gsi/client';
  s.onload = iniciarBoton;
  s.onerror = () => { $('conexion').textContent = 'No se pudo cargar Google. Usa la conexión manual.'; $('manual').open = true; };
  document.head.append(s);
}

async function entrarConGoogle(idToken) {
  const url = window.GOOGLE.script;
  $('conexion').textContent = 'Verificando tu cuenta…';
  try {
    const r = await fetch(url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ accion: 'entrar', idToken }) });
    const j = await r.json();
    if (j.estado !== 'ok' || !j.clave) throw new Error(j.mensaje || 'Sin respuesta del script.');
    localStorage.setItem('url', url); localStorage.setItem('clave', j.clave);
    $('url').value = url; $('clave').value = j.clave;
  } catch (e) { $('conexion').textContent = 'No se pudo entrar: ' + e.message; $('manual').open = true; return; }
  await conectar();
}

/* La conexión se puede guardar en el administrador de contraseñas del navegador (cifrado, ligado a tu cuenta).
   Nunca viaja en la dirección de la página ni está en el código. */
async function recordarConexion() {
  if (!window.PasswordCredential) return;
  try { await navigator.credentials.store(new PasswordCredential({ id: ajustes.url, password: ajustes.clave, name: 'Grabador de reuniones' })); } catch (e) { /* el usuario puede no querer guardarla */ }
}

async function recuperarConexion() {
  if ((ajustes.url && ajustes.clave) || !window.PasswordCredential) return;
  try {
    const c = await navigator.credentials.get({ password: true, mediation: 'optional' });
    if (!c || !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(c.id)) return;
    localStorage.setItem('url', c.id); localStorage.setItem('clave', c.password);
    $('url').value = c.id; $('clave').value = c.password; $('sin-conexion').hidden = true;
  } catch (e) { /* sin credencial guardada */ }
}

async function olvidarConexion() {
  if (!confirm('¿Quitar la conexión y el historial descargado de este navegador? Tus reuniones siguen en Drive.')) return;
  ['url', 'clave', 'remotos', 'proyectosNotion', 'areasNotion'].forEach(k => localStorage.removeItem(k));
  if (window.google && google.accounts) google.accounts.id.disableAutoSelect();
  if (navigator.credentials && navigator.credentials.preventSilentAccess) await navigator.credentials.preventSilentAccess().catch(() => {});
  location.replace(location.pathname);
}

/* «#reunion=<identificador>»: lo usa la app de Windows para abrir la misma reunión aquí. */
async function abrirEnlazada() {
  const m = /^#reunion=([0-9a-f]{64}|win:[\w.%-]+)$/.exec(location.hash);
  if (!m || !ajustes.url || !ajustes.clave) return;
  const clave = decodeURIComponent(m[1]);
  try { await consultarEstados(); } catch (e) { /* sin conexión: se busca en lo ya descargado */ }
  const f = (await fichas()).find(x => x.sha256 === clave) || remotos().find(x => x.comun === clave);
  history.replaceState(null, '', location.pathname);
  if (f) await abrir(f.id);
  else { ver('historial'); mostrar('msg-historial', 'Esa reunión todavía no aparece aquí. Abre la app de Windows y toca «Actualizar» en unos minutos.'); }
}

async function actualizar() {
  mostrar('msg-historial', 'Actualizando…');
  try { await consultarEstados(); mostrar('msg-historial', 'Actualizado desde Drive. Si falta una reunión, aún no ha llegado.'); }
  catch (e) { mostrar('msg-historial', 'No se pudo actualizar: ' + e.message); }
  pintarLista();
  reintentar();
}

/* ---------- reuniones pendientes: lo que pediste desde aquí y Drive todavía no confirma ---------- */
const lista_ = clave => { try { return JSON.parse(localStorage.getItem(clave) || '[]'); } catch (e) { return []; } };
const pendientes = () => lista_('pendientes');
const guardarPendientes = p => { localStorage.setItem('pendientes', JSON.stringify(p)); pintarPendientes(); refrescar(); };
const nombres = () => { try { return JSON.parse(localStorage.getItem('nombres') || '{}'); } catch (e) { return {}; } };
let llegados = [];             // audios que Drive informó en la última consulta

function nuevoPendiente() {
  const d = new Date();
  return { id: 'p' + d.getTime(), nombre: limpiar($('reunion').value).slice(0, 100) || `Reunión ${dos(d.getDate())}-${dos(d.getMonth() + 1)} ${dos(d.getHours())}.${dos(d.getMinutes())}`, pedida: d.toISOString() };
}

function pedirInicio() {
  const p = pendientes(), ultimo = p[0];
  if (!ultimo || ultimo.finalizada || Date.now() - new Date(ultimo.pedida) > 60000) p.unshift(Object.assign(nuevoPendiente(), { desdeApp: true }));   // un doble toque no duplica
  $('reunion').value = '';
  guardarPendientes(p);
}

function pedirEnvio() {
  const p = pendientes();
  let actual = p.find(x => !x.finalizada);
  if (!actual) { actual = nuevoPendiente(); p.unshift(actual); }
  actual.finalizada = new Date().toISOString();
  copiar(actual.nombre);
  $('reunion').value = '';
  localStorage.setItem('finalizada', Date.now());
  guardarPendientes(p);
}

function copiar(texto) {
  if (navigator.clipboard) navigator.clipboard.writeText(texto).catch(() => {});
}

const comparable = s => sinAcentos(s).replace(/\.\w{2,4}$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const libres = p => {
  const usados = new Set(lista_('enlazados'));
  return llegados.filter(x => !usados.has(x.md5) && new Date(x.fecha) >= new Date(p.pedida) - 120000);
};

function enlazar(p, archivo, ponerNombre) {
  const segundos = (new Date(p.finalizada) - new Date(p.pedida)) / 1000;
  if (p.desdeApp && segundos > 0 && segundos < 21600) {
    const e = esperados(); e['r' + archivo.md5] = Math.round(segundos);
    localStorage.setItem('esperados', JSON.stringify(e));
  }
  localStorage.setItem('enlazados', JSON.stringify(lista_('enlazados').concat(archivo.md5).slice(-200)));
  if (ponerNombre) { const n = nombres(); n['r' + archivo.md5] = p.nombre; localStorage.setItem('nombres', JSON.stringify(n)); }
  guardarPendientes(pendientes().filter(x => x.id !== p.id));
}

/* Aviso, no certeza: un audio más largo que la reunión, o mucho más corto, puede ser otra grabación. */
const esperados = () => { try { return JSON.parse(localStorage.getItem('esperados') || '{}'); } catch (e) { return {}; } };
function sospechoso(f) {
  const s = esperados()[f.id], d = f.duracion_s;
  return !!s && !!d && (d > s + 90 || d < s * 0.5 - 60);
}

/* Solo se da por recibido sin preguntar si el archivo de Drive lleva el nombre de la reunión. */
function conciliar() {
  for (const p of pendientes()) {
    const igual = libres(p).find(x => comparable(x.nombre).includes(comparable(p.nombre)));
    if (igual) enlazar(p, igual, false);
  }
}

function pintarPendientes() {
  const ul = $('pendientes');
  ul.textContent = '';
  for (const p of pendientes()) {
    const li = ul.appendChild(document.createElement('li'));
    li.className = 'tarjeta pendiente';
    const nodo = (etiqueta, texto, padre = li) => { const e = padre.appendChild(document.createElement(etiqueta)); e.textContent = texto; return e; };
    nodo('strong', p.nombre);
    nodo('span', p.finalizada ? 'Pendiente de envío' : 'Inicio solicitado').className = 'chip espera';
    nodo('p', p.finalizada
      ? 'En Notas de Voz: ··· › Compartir › Enviar Reunión. El nombre ya viene escrito: toca OK y vuelve aquí.'
      : `Pediste iniciar a las ${new Date(p.pedida).toLocaleTimeString('es-CL', { timeStyle: 'short' }).replace(/\.$/, '')}. Comprueba en Notas de Voz que esté grabando.`);
    for (const x of libres(p).slice(0, 2)) {
      nodo('p', `Llegó a Drive «${x.nombre}». ¿Es esta reunión?`);
      const si = nodo('button', 'Sí, es esta'); si.className = 'boton primario';
      si.onclick = () => enlazar(p, x, true);
    }
    const fila = li.appendChild(document.createElement('div'));
    fila.className = 'fila';
    const boton = (texto, accion, clase) => { const b = nodo('button', texto, fila); b.className = 'boton ' + (clase || ''); b.onclick = accion; };
    boton('Copiar nombre', () => copiar(p.nombre));
    boton('Cambiar', () => {
      const n = limpiar(prompt('Nombre de la reunión', p.nombre) || '');
      if (n) guardarPendientes(pendientes().map(x => (x.id === p.id ? Object.assign(x, { nombre: n.slice(0, 100) }) : x)));
    });
    boton('Quitar', () => {
      if (confirm(`¿Quitar el pendiente «${p.nombre}»?\n\nSolo se borra este recordatorio. El audio de Notas de Voz no se toca.`)) guardarPendientes(pendientes().filter(x => x.id !== p.id));
    }, 'peligro');
  }
}

/* Al volver de «Finalizar y enviar» se muestran los pasos y se pregunta a Drive: la app no da nada por enviado. */
function trasFinalizar() {
  const cuando = Number(localStorage.getItem('finalizada') || 0);
  if (!cuando) return false;
  localStorage.removeItem('finalizada');
  if (Date.now() - cuando > 3600000) return false;
  ver('grabar');
  if (ajustes.url && navigator.onLine) consultarEstados().then(refrescar, () => {});
  return true;
}

const esIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

async function arrancar() {
  document.querySelectorAll('.solo-iphone').forEach(e => { e.hidden = !esIOS; });
  $('no-iphone').hidden = esIOS;
  db = await abrirDB();
  document.querySelectorAll('nav button').forEach(b => { b.onclick = () => ver(b.dataset.v); });
  $('boton').onclick = () => (g ? detener() : iniciar());
  $('iniciar-reunion').onclick = pedirInicio;
  $('finalizar-reunion').onclick = pedirEnvio;
  $('filtro').onchange = pintarLista;
  pintarPendientes();
  $('pausa').onclick = () => (g && g.rec.state === 'paused' ? continuar() : pausar());
  $('oscurecer').onclick = () => { $('telon').hidden = false; };
  let toque = 0;
  $('telon').onclick = () => { if (Date.now() - toque < 600) $('telon').hidden = true; toque = Date.now(); };
  $('importar').onchange = e => { importar(e.target.files[0]); e.target.value = ''; };
  $('actualizar').onclick = actualizar;
  $('volver').onclick = () => ver('historial');
  $('d-pdf-completo').onclick = () => abrirMinuta('completa');
  $('d-pdf-ejecutivo').onclick = () => abrirMinuta('breve');
  $('d-pdf-bruta').onclick = () => abrirMinuta('transcripcion');
  $('m-ver').onclick = () => { editando = !editando; pintarMinuta(); };
  $('buscar').oninput = pintarLista;
  $('sin-pruebas').checked = localStorage.getItem('sinPruebas') === 'si';
  $('sin-pruebas').onchange = e => { localStorage.setItem('sinPruebas', e.target.checked ? 'si' : 'no'); pintarLista(); };
  $('d-prueba').onclick = async () => {
    const f = await fichaAbierta(), m = marcas();
    m[f.id] = !esPrueba(f);
    localStorage.setItem('pruebas', JSON.stringify(m));
    pintarDetalle();
  };
  // Mientras se mira el historial, se vuelve a preguntar a Drive cada minuto.
  setInterval(() => {
    if ((vista === 'historial' || vista === 'detalle') && document.visibilityState === 'visible' && ajustes.url && navigator.onLine) consultarEstados().then(refrescar, () => {});
  }, 60000);
  $('m-volver').onclick = () => ver('detalle');
  $('m-tipo').onchange = seccionesMinuta;
  $('m-compartir').onclick = compartirMinuta;
  $('m-descargar').onclick = () => bajar(archivoPdf());
  $('d-temas-pedir').onclick = () => pedirMinutas('temas');
  $('d-temas-generar').onclick = () => pedirMinutas('generar');
  $('d-temas-agregar').onclick = () => { agregarTema(); $('d-temas-elegir').hidden = $('d-temas-generar').hidden = false; };
  $('d-editar').onclick = abrirEditor;
  $('d-editor-guardar').onclick = guardarApuntes;
  $('d-editor-cancelar').onclick = () => { editorDe = ''; pintarDetalle(); };
  $('d-renotion').onclick = actualizarNotion;
  const a = $('audio');
  $('play').onclick = () => (a.paused ? a.play().catch(() => mostrar('d-msg', 'No se pudo reproducir este audio.')) : a.pause());
  a.onplay = () => { $('play').textContent = 'Pausar'; };
  a.onpause = () => { $('play').textContent = 'Reproducir'; };
  a.ontimeupdate = () => { $('posicion').value = a.currentTime; pintarPosicion(); };
  $('posicion').oninput = () => { saltar(Number($('posicion').value)); };
  $('atras').onclick = () => saltar(a.currentTime - 10);
  $('adelante').onclick = () => saltar(a.currentTime + 10);
  $('subir').onclick = () => subir(abierta);
  $('d-guardar').onclick = guardarNotion;
  $('d-proyecto').onchange = pintarAreas;
  $('renombrar').onclick = renombrarAbierta;
  $('compartir').onclick = compartir;
  $('borrar').onclick = borrar;
  $('url').value = ajustes.url; $('clave').value = ajustes.clave;
  $('calidad').value = ajustes.calidad; $('auto').checked = ajustes.auto;
  $('calidad').onchange = e => localStorage.setItem('calidad', e.target.value);
  $('auto').onchange = e => { localStorage.setItem('auto', e.target.checked ? 'si' : 'no'); reintentar(); };
  $('f-conexion').onsubmit = e => { e.preventDefault(); probar(); };
  $('olvidar').onclick = olvidarConexion;
  addEventListener('hashchange', abrirEnlazada);
  addEventListener('online', reintentar);
  addEventListener('beforeunload', e => { if (g) e.preventDefault(); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if (navigator.serviceWorker) navigator.serviceWorker.register('sw.js').catch(() => {});
  await recuperar();
  reintentar();
  $('sin-conexion').hidden = !!(ajustes.url && ajustes.clave);
  trasFinalizar();
  await recuperarConexion();
  prepararGoogle();
  if (!esIOS) pantallaDelComputador();
  await abrirEnlazada();
  if (ajustes.url && ajustes.clave && navigator.onLine) consultarEstados().then(refrescar, () => {});
}

/* En un computador no se graba: se entra al Historial. Sin conexión, se pide una vez y la reunión elegida queda esperando. */
function pantallaDelComputador() {
  if (ajustes.url && ajustes.clave) { ver('historial'); return; }
  ver('ajustes');
  $('conexion').textContent = location.hash.startsWith('#reunion=')
    ? 'Falta conectar este navegador (una sola vez). Al conectar se abrirá la reunión que elegiste.'
    : 'Falta conectar este navegador (una sola vez).';
}
arrancar().catch(e => mostrar('aviso', 'La app no pudo iniciar: ' + e.message));
