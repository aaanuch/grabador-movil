'use strict';
/* Grabador móvil. Todo se guarda primero en el teléfono; subir a Drive es un paso aparte que se puede reintentar.
   El procesamiento (Whisper, Claude, Notion) sigue siendo el de la app de Windows: aquí solo se graba, sube y consulta. */

const TROZO = 2 * 1024 * 1024;           // múltiplo de 256 KiB, como exige Drive
const $ = id => document.getElementById(id);
const ETAPAS = { importada: 'Recibida en el computador', transcrita: 'Transcrita', apuntes: 'Apuntes listos', notion: 'Guardada en Notion' };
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
  participantes: s.participantes || '', transcripcion: s.transcripcion || '' });

/* ---------- minuta en PDF ---------- */
let minuta = null;
const fichaAbierta = async () => (abierta[0] === 'r' ? remotos().find(x => x.id === abierta) : leer('grab', abierta));

function datosMinuta(f) {
  const i = f.info || info({}), d = new Date(f.inicio);
  const local = `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}T${dos(d.getHours())}:${dos(d.getMinutes())}`;
  return Object.assign({}, i, { nombre: f.nombre, inicio: i.inicio || local, duracion_s: i.duracion_s || f.duracion_s || 0, apuntes: f.apuntes || '' });
}

async function abrirMinuta(tipo) {
  minuta = datosMinuta(await fichaAbierta());
  const s = $('m-tipo');
  s.textContent = '';
  if (minuta.apuntes) s.append(new Option('PDF reunión completa', 'completa'), new Option('PDF ejecutivo', 'breve'));
  if (minuta.transcripcion) s.append(new Option('Transcripción íntegra', 'transcripcion'));
  if (minuta.apuntes) s.value = tipo;
  seccionesMinuta();
  vistaMinuta(false);
  ver('minuta');
}

function seccionesMinuta() {
  const caja = $('m-secciones');
  caja.textContent = '';
  for (const titulo of Minuta.disponibles(minuta, $('m-tipo').value)) {
    const l = document.createElement('label'), c = document.createElement('input');
    l.className = 'interruptor'; c.type = 'checkbox'; c.value = titulo; c.checked = true; c.onchange = componerMinuta;
    l.append(c, ' ' + titulo.replace(/\u200b+$/, '')); caja.append(l);
  }
  componerMinuta();
}

function componerMinuta() {
  const incluir = Array.from($('m-secciones').querySelectorAll('input:checked'), c => c.value);
  $('m-texto').value = Minuta.componer(minuta, $('m-tipo').value, incluir);
  if (!$('m-vista').hidden) vistaMinuta(true);
}

/* Vista previa del contenido revisado (títulos, puntos y tabla), sin generar el archivo. */
function vistaMinuta(mostrar_) {
  const caja = $('m-vista');
  caja.textContent = '';
  caja.hidden = !mostrar_;
  $('m-texto').hidden = mostrar_;
  $('m-ver').textContent = mostrar_ ? 'Volver a editar' : 'Vista previa';
  if (!mostrar_) return;
  const nuevo = (etiqueta, texto, padre = caja) => {
    const e = document.createElement(etiqueta);
    e.textContent = texto.replace(/\*\*(.+?)\*\*/g, '$1');
    return padre.appendChild(e);
  };
  let tabla = null;
  for (const linea of $('m-texto').value.split('\n')) {
    const x = linea.trim();
    if (!x.startsWith('|')) tabla = null;
    if (!x) continue;
    if (x.startsWith('# ')) nuevo('h3', x.slice(2));
    else if (x.startsWith('##')) nuevo('h4', x.replace(/^[#\s]+/, ''));
    else if (x.startsWith('|')) {
      const encabezado = !tabla;
      tabla = tabla || caja.appendChild(document.createElement('table'));
      const fila = tabla.appendChild(document.createElement('tr'));
      x.replace(/^\||\|$/g, '').split('|').forEach(c => nuevo(encabezado ? 'th' : 'td', c.trim(), fila));
    } else if (x.startsWith('- ')) nuevo('p', '• ' + x.slice(2).replace(/^\[ \] /, ''));
    else nuevo('p', x.replace(/^> /, ''));
  }
}

async function compartirMinuta() {
  // Sin esperas antes de compartir: iOS solo abre la hoja de compartir como respuesta directa al toque.
  const archivo = new File([Minuta.pdf($('m-texto').value)], Minuta.nombreArchivo(minuta, $('m-tipo').value), { type: 'application/pdf' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [archivo] })) { await navigator.share({ files: [archivo] }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(archivo); a.download = archivo.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function consultarEstados() {
  const r = await pedir('estados', {});
  const mapa = r.reuniones || {};
  const locales = await fichas();
  const porArchivo = {};
  Object.values(mapa).forEach(s => { if (s.archivo) porArchivo[s.archivo] = s; });
  const fuera = (r.archivos || []).filter(x => !locales.some(f => f.md5 === x.md5)).map(x => {
    const s = porArchivo[x.nombre] || {};
    return { id: 'r' + x.md5, remoto: true, nombre: s.nombre || x.nombre.replace(/\.\w+$/, ''), inicio: x.fecha, estado: 'subida',
      etapa: s.etapa, apuntes: s.apuntes || '', enlace: s.enlace || '', drive: enlaceDrive(x.enlace), info: info(s) };
  });
  try { localStorage.setItem('remotos', JSON.stringify(fuera)); }
  catch (e) {          // sin espacio: se guarda todo menos las transcripciones
    fuera.forEach(f => { f.info.transcripcion = ''; });
    localStorage.setItem('remotos', JSON.stringify(fuera));
  }
  for (const f of locales) {
    const s = mapa[f.sha256];
    if (!s) continue;
    Object.assign(f, { info: info(s), etapa: s.etapa, apuntes: s.apuntes || '', enlace: s.enlace || '', nombre: f.renombrada ? f.nombre : s.nombre || f.nombre, estado: 'subida' });
    await escribir('grab', f);
  }
}

/* ---------- historial y detalle ---------- */
function textoEstado(f) {
  if (subiendo.has(f.id)) return `Subiendo ${subiendo.get(f.id)} %`;
  if (f.etapa) return ETAPAS[f.etapa] || f.etapa;
  if (f.estado === 'subida') return 'Subida a Drive';
  if (errores.has(f.id)) return 'Sin subir (error)';
  return f.estado === 'grabando' ? 'Grabando' : 'Guardada en el teléfono';
}

async function pintarLista() {
  const lista = (await fichas()).filter(f => f.estado !== 'grabando').concat(remotos()).sort((a, b) => b.inicio.localeCompare(a.inicio));
  const ul = $('lista');
  ul.textContent = '';
  if (!lista.length) { const li = document.createElement('li'); li.className = 'suave'; li.textContent = 'Aún no hay grabaciones.'; ul.append(li); }
  for (const f of lista) {
    const li = document.createElement('li'), b = document.createElement('button');
    const n = document.createElement('strong'), d = document.createElement('span'), e = document.createElement('span');
    n.textContent = f.nombre;
    d.className = 'suave';
    d.textContent = new Date(f.inicio).toLocaleString('es-CL', { dateStyle: 'medium', timeStyle: 'short' }) + (f.remoto ? ' (subida)' : ` · ${corto(f.duracion_s)}`);
    e.className = 'chip'; e.textContent = textoEstado(f);
    b.append(n, d, document.createElement('br'), e);
    b.onclick = () => abrir(f.id);
    li.append(b); ul.append(li);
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
  $('d-audio').hidden = $('d-acciones').hidden = !!f.remoto;
  $('d-minuta').hidden = !(f.apuntes || (f.info && f.info.transcripcion));
  $('d-drive').hidden = !f.drive;
  if (f.drive) $('d-drive').href = f.drive;
  $('d-nombre').textContent = f.nombre;
  const cuando = new Date(f.inicio).toLocaleString('es-CL', { dateStyle: 'long', timeStyle: 'short' });
  $('d-datos').textContent = f.remoto ? `Subida a Drive: ${cuando} · El audio no está guardado en esta app` :
    `${cuando} · ${corto(f.duracion_s)} · ${mb(f.bytes)}` + (f.interrumpida ? ' · tuvo una interrupción' : '');
  $('d-estado').textContent = textoEstado(f);
  $('subir').hidden = f.estado === 'subida';
  $('subir').disabled = subiendo.has(f.id);
  mostrar('d-msg', errores.get(f.id));
  $('d-apuntes').hidden = !f.apuntes;
  $('d-texto').textContent = f.apuntes || '';
  const enlace = /^https:\/\/([\w-]+\.)*notion\.(so|com|site)\//.test(f.enlace || '') ? f.enlace : '';
  $('d-enlace').hidden = !enlace;
  if (enlace) $('d-enlace').href = enlace;
}

function pintarPosicion() {
  $('d-pos').textContent = `${corto($('audio').currentTime || 0)} / ${corto(Number($('posicion').max))}`;
}

function saltar(segundos) {
  const a = $('audio');
  a.currentTime = Math.max(0, Math.min(Number($('posicion').max), segundos));
}

async function renombrarAbierta() {
  const f = await leer('grab', abierta);
  const nuevo = limpiar(prompt(f.estado === 'subida' ? 'Nuevo nombre (solo en el teléfono; en el computador cámbialo en su Historial)' : 'Nuevo nombre', f.nombre) || '');
  if (!nuevo) return;
  f.nombre = nuevo.slice(0, 100);
  f.renombrada = true;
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
function refrescar() { if (vista === 'historial') pintarLista(); else if (vista === 'detalle') pintarDetalle(); }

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
  try { await pedir('estados', {}); $('conexion').textContent = 'Conectado ✓'; $('sin-conexion').hidden = true; reintentar(); }
  catch (e) { $('conexion').textContent = 'No conecta: ' + e.message; }
  diagnostico();
}

async function actualizar() {
  mostrar('msg-historial', 'Actualizando…');
  try { await consultarEstados(); mostrar('msg-historial', 'Actualizado desde Drive. Si falta una reunión, aún no ha llegado.'); }
  catch (e) { mostrar('msg-historial', 'No se pudo actualizar: ' + e.message); }
  pintarLista();
  reintentar();
}

/* Al volver de «Finalizar y enviar» se abre Historial y se pregunta a Drive: la app no da nada por enviado. */
function trasFinalizar() {
  const cuando = Number(localStorage.getItem('finalizada') || 0);
  if (!cuando) return false;
  localStorage.removeItem('finalizada');
  if (Date.now() - cuando > 3600000 || !ajustes.url) return false;
  ver('historial');
  actualizar();
  return true;
}

async function arrancar() {
  db = await abrirDB();
  document.querySelectorAll('nav button').forEach(b => { b.onclick = () => ver(b.dataset.v); });
  $('boton').onclick = () => (g ? detener() : iniciar());
  $('finalizar-reunion').onclick = () => localStorage.setItem('finalizada', Date.now());
  $('pausa').onclick = () => (g && g.rec.state === 'paused' ? continuar() : pausar());
  $('oscurecer').onclick = () => { $('telon').hidden = false; };
  let toque = 0;
  $('telon').onclick = () => { if (Date.now() - toque < 600) $('telon').hidden = true; toque = Date.now(); };
  $('importar').onchange = e => { importar(e.target.files[0]); e.target.value = ''; };
  $('actualizar').onclick = actualizar;
  $('volver').onclick = () => ver('historial');
  $('d-pdf-completo').onclick = () => abrirMinuta('completa');
  $('d-pdf-ejecutivo').onclick = () => abrirMinuta('breve');
  $('m-ver').onclick = () => vistaMinuta($('m-vista').hidden);
  $('m-volver').onclick = () => ver('detalle');
  $('m-tipo').onchange = seccionesMinuta;
  $('m-compartir').onclick = compartirMinuta;
  const a = $('audio');
  $('play').onclick = () => (a.paused ? a.play().catch(() => mostrar('d-msg', 'No se pudo reproducir este audio.')) : a.pause());
  a.onplay = () => { $('play').textContent = 'Pausar'; };
  a.onpause = () => { $('play').textContent = 'Reproducir'; };
  a.ontimeupdate = () => { $('posicion').value = a.currentTime; pintarPosicion(); };
  $('posicion').oninput = () => { saltar(Number($('posicion').value)); };
  $('atras').onclick = () => saltar(a.currentTime - 10);
  $('adelante').onclick = () => saltar(a.currentTime + 10);
  $('subir').onclick = () => subir(abierta);
  $('renombrar').onclick = renombrarAbierta;
  $('compartir').onclick = compartir;
  $('borrar').onclick = borrar;
  $('url').value = ajustes.url; $('clave').value = ajustes.clave;
  $('calidad').value = ajustes.calidad; $('auto').checked = ajustes.auto;
  $('calidad').onchange = e => localStorage.setItem('calidad', e.target.value);
  $('auto').onchange = e => { localStorage.setItem('auto', e.target.checked ? 'si' : 'no'); reintentar(); };
  $('probar').onclick = probar;
  addEventListener('online', reintentar);
  addEventListener('beforeunload', e => { if (g) e.preventDefault(); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if (navigator.serviceWorker) navigator.serviceWorker.register('sw.js').catch(() => {});
  await recuperar();
  reintentar();
  $('sin-conexion').hidden = !!(ajustes.url && ajustes.clave);
  trasFinalizar();
}
arrancar().catch(e => mostrar('aviso', 'La app no pudo iniciar: ' + e.message));
