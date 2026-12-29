/* Minuta en PDF desde los apuntes ya recibidos (sin IA, sin internet). Misma lógica que src/grabador_reuniones/minuta.py:
   si cambia una, cambiar la otra. El PDF se arma aquí mismo, sin bibliotecas externas. */
'use strict';
const Minuta = (() => {
  const PENDIENTES = 'Pendientes y alertas';
  const BREVE = ['Resumen ejecutivo', 'Temas discutidos', 'Cifras relevantes', 'Decisiones', 'Tareas', 'Compromisos',
    'Fechas importantes', 'Próximos pasos', PENDIENTES];
  const TIPOS = { breve: 'Ejecutivo', completa: 'Reunión completa', transcripcion: 'Transcripción', tema: 'Temática' };
  const TAREA = /^- (?:\[[ xX]?\] )?(.*?)(?: — responsable: (.*?))?(?: — plazo: (.*))?$/;

  function secciones(md) {
    const res = {};
    let actual = null;
    for (const linea of md.replace(/\r\n/g, '\n').split('\n')) {
      if (linea.trim() === '---') actual = null;
      else if (linea.startsWith('## ')) { let t = linea.slice(3).trim(); while (t in res) t += '\u200b'; actual = res[t] = []; }
      else if (actual) actual.push(linea.trimEnd());
    }
    for (const k of Object.keys(res)) if (!res[k].some(x => x.trim())) delete res[k];
    return res;
  }

  // Ejecutivo: una página (lo esencial, hasta página y media). Igual que en minuta.py.
  const PAGINA = 40, PAGINA_Y_MEDIA = 60;
  const ESENCIAL = [['Tareas', 2], ['Decisiones', 2], ['Próximos pasos', 1], [PENDIENTES, 1], ['Cifras relevantes', 1]];
  const RESTO = [['Fechas importantes', 1], ['Compromisos', 1], ['Temas discutidos', 1]];
  const UNIDAD = { Decisiones: 'decisiones', Tareas: 'tareas', 'Próximos pasos': 'próximos pasos', [PENDIENTES]: 'pendientes',
    'Cifras relevantes': 'cifras', 'Fechas importantes': 'fechas', Compromisos: 'compromisos', 'Temas discutidos': 'temas' };

  function costo(titulo, linea) {
    if (titulo === 'Tareas') { const m = linea.trim().match(TAREA); return Math.ceil((m ? m[1] : linea).length / 52) + 0.5; }
    return Math.ceil(linea.length / 90) || 1;
  }
  const palabras = linea => new Set((linea.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [])
    .filter(p => (p.length > 3 || /\d/.test(p)) && p !== 'responsable' && p !== 'plazo'));
  const repetida = (a, b) => {
    const comun = [...a].filter(p => b.has(p)).length;
    return Math.min(a.size, b.size) >= 3 && comun >= 0.85 * (a.size + b.size - comun);
  };

  function breveLinea(titulo, linea) {
    if (titulo === 'Decisiones') return linea.split(' — ')[0];
    if (titulo === 'Cifras relevantes') { const m = linea.match(/^(.*\*\*[^*]+\*\*)/); return m ? m[1] : linea; }
    return linea;
  }

  function resumen(lineas, tope = 700) {
    const res = [];
    let largo = 0;
    for (const linea of lineas) {
      const frases = [];
      for (const f of linea.replace(/([.!?])\s+(?=[A-ZÁÉÍÓÚÑ¿¡0-9])/g, '$1\n').split('\n')) {
        if ((res.length || frases.length) && largo + f.length > tope) break;
        frases.push(f); largo += f.length;
      }
      if (!frases.length) break;
      res.push(frases.join(' '));
    }
    return res;
  }

  function sintetizar(bloques) {
    const total = b => [...b].reduce((s, [t, ls]) => s + 2.5 + ls.reduce((a, x) => a + costo(t, x), 0), 0);
    if (total(bloques) <= PAGINA) return [bloques, ''];
    const res = new Map();
    if (bloques.has('Resumen ejecutivo')) res.set('Resumen ejecutivo', resumen(bloques.get('Resumen ejecutivo')));
    const vistos = [], cola = {}, elegidas = {}, fuera = {};
    for (const [titulo] of [...ESENCIAL, ...RESTO]) {
      (bloques.get(titulo) || []).forEach((original, n) => {
        const linea = breveLinea(titulo, original), p = palabras(linea);
        if (!vistos.some(v => repetida(p, v))) { vistos.push(p); (cola[titulo] = cola[titulo] || []).push([n, linea]); }
      });
    }
    let usado = total(res);
    for (const [grupo, tope] of [[ESENCIAL, PAGINA_Y_MEDIA], [RESTO, PAGINA]]) {
      while (grupo.some(([t]) => cola[t] && cola[t].length)) {
        for (const [titulo, turnos] of grupo) {
          for (let i = 0; i < turnos && cola[titulo] && cola[titulo].length; i++) {
            const [n, linea] = cola[titulo].shift();
            const c = costo(titulo, linea) + (titulo in elegidas ? 0 : 2.5);
            if (usado + c <= tope) { usado += c; (elegidas[titulo] = elegidas[titulo] || []).push([n, linea]); }
            else fuera[titulo] = (fuera[titulo] || 0) + 1;
          }
        }
      }
    }
    const final = new Map();
    for (const t of bloques.keys()) {
      if (t in elegidas) final.set(t, elegidas[t].sort((a, b) => a[0] - b[0]).map(x => x[1]));
      else if (res.has(t)) final.set(t, res.get(t));
    }
    const aviso = [...ESENCIAL, ...RESTO].filter(([t]) => t in fuera).map(([t]) => `${fuera[t]} ${UNIDAD[t]}`).join(', ');
    return [final, aviso ? `Quedan en la minuta completa: ${aviso}.` : ''];
  }

  function disponibles(d, tipo) {
    if (tipo === 'transcripcion') return [];
    const s = secciones(d.apuntes);
    if (tipo === 'completa') return Object.keys(s);
    return BREVE.filter(t => (t === 'Temas discutidos' ? t in s || d.temas.length > 0
      : t === PENDIENTES ? 'Preguntas pendientes' in s || 'Riesgos' in s : t in s));
  }

  function tabla(lineas) {
    const filas = ['| Tarea | Responsable | Plazo |'];
    for (const x of lineas) {
      const m = x.trim().match(TAREA);
      if (m && m[1]) filas.push('| ' + [m[1], m[2], m[3]].map(v => (v || '—').replace(/\|/g, '/').trim()).join(' | ') + ' |');
      else if (x.trim()) filas.push(x);
    }
    return filas;
  }

  function fecha(iso) {
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})T?(\d{2}:\d{2})?/);
    return m ? `${m[3]}-${m[2]}-${m[1]}` + (m[4] ? ' ' + m[4] : '') : iso;
  }

  function duracion(segundos) {
    if (segundos < 60) return Math.max(1, Math.round(segundos)) + ' s';
    const min = Math.max(1, Math.round(segundos / 60));
    return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min` : `${min} min`;
  }

  function componer(d, tipo, incluir) {
    const L = ['# ' + d.nombre];
    if (d.proyecto) L.push('Proyecto: ' + d.proyecto);
    L.push('Fecha: ' + fecha(d.inicio) + (d.duracion_s ? ' · Duración: ' + duracion(d.duracion_s) : ''));
    const m = d.apuntes.match(/^\*\*Participantes identificados:\*\*\s*(.+)$/m);
    const participantes = m ? m[1].trim() : d.participantes;
    if (participantes) L.push('Participantes: ' + participantes);
    L.push(...d.apuntes.split(/\r?\n/).filter(x => x.startsWith('> ')));
    if (tipo === 'transcripcion') return L.concat('', '## Transcripción', d.transcripcion.trim() || '(Sin transcripción)').join('\n') + '\n';
    const s = secciones(d.apuntes);
    let bloques = new Map(), aviso = '';
    for (const titulo of incluir || disponibles(d, tipo)) {
      let lineas = titulo === PENDIENTES ? [...(s['Preguntas pendientes'] || []), ...(s['Riesgos'] || [])]
        : titulo === 'Temas discutidos' && !(titulo in s) ? d.temas.map(t => '- ' + t) : s[titulo] || [];
      lineas = lineas.filter(x => x.trim());
      if (lineas.length) bloques.set(titulo, lineas);
    }
    if (tipo === 'breve') [bloques, aviso] = sintetizar(bloques);
    for (const [titulo, lineas] of bloques) L.push('', '## ' + titulo.replace(/\u200b+$/, ''), ...(titulo === 'Tareas' ? tabla(lineas) : lineas));
    if (aviso) L.push('', aviso);
    return L.join('\n') + '\n';
  }

  function nombreArchivo(d, tipo) {
    const limpio = d.nombre.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Reunión';
    return `${String(d.inicio).slice(0, 10)} ${limpio} - ${TIPOS[tipo]}.pdf`;
  }

  /* ---------- PDF (A4, Helvetica, que todo lector trae) ---------- */
  const ESPECIALES = { '€': 128, '…': 133, '‘': 145, '’': 146, '“': 147, '”': 148, '•': 149, '–': 150, '—': 151 };
  function winAnsi(t) {
    return Array.from(t.normalize('NFC').replace(/→/g, '->'), c => {
      const n = c.charCodeAt(0);
      if (c in ESPECIALES) return String.fromCharCode(ESPECIALES[c]);
      return (n >= 32 && n < 127) || (n >= 160 && n < 256) ? c : n === 9 ? ' ' : '';
    }).join('');
  }
  const limpio = t => t.replace(/\*\*(.+?)\*\*/g, '$1').replace(/(^|[^\w])\*(.+?)\*(?!\w)/g, '$1$2');

  const ETIQUETAS = { completa: 'APUNTES DE LA REUNIÓN', breve: 'MINUTA EJECUTIVA', transcripcion: 'TRANSCRIPCIÓN', tema: 'MINUTA TEMÁTICA' };
  function pdf(texto, tipo, titulo) {
    const ANCHO = 595, ALTO = 842, X = 57, W = ANCHO - 2 * X, BASE = 62;
    const lienzo = document.createElement('canvas').getContext('2d');
    const medir = (t, tam, negrita) => { lienzo.font = `${negrita ? 'bold ' : ''}${tam * 10}px Helvetica, Arial, sans-serif`; return lienzo.measureText(t).width / 10; };
    const paginas = [[]];
    let y = ALTO - 50;
    const op = s => paginas[paginas.length - 1].push(s);
    const color = c => (c === 'azul' ? '0.114 0.306 0.847' : c === 'gris' ? '0.45 0.47 0.5' : '0.067 0.094 0.153');
    const escribir = (t, x, yy, tam, negrita, c) =>
      op(`BT /F${negrita ? 2 : 1} ${tam} Tf ${color(c)} rg ${x.toFixed(2)} ${yy.toFixed(2)} Td (${winAnsi(t).replace(/[\\()]/g, '\\$&')}) Tj ET`);
    const asegurar = alto => { if (y - alto < BASE) { paginas.push([]); y = ALTO - 50; return true; } return false; };

    function partir(t, ancho, tam, negrita) {
      const lineas = [];
      let actual = '';
      for (const palabra of t.split(/\s+/).filter(Boolean)) {
        const prueba = actual ? actual + ' ' + palabra : palabra;
        if (medir(prueba, tam, negrita) <= ancho) { actual = prueba; continue; }
        if (actual) lineas.push(actual);
        actual = '';
        for (const c of palabra) {          // palabras más largas que la línea (p. ej. enlaces)
          if (medir(actual + c, tam, negrita) > ancho) { lineas.push(actual); actual = c; } else actual += c;
        }
      }
      if (actual) lineas.push(actual);
      return lineas;
    }

    function parrafo(t, tam, negrita, c, sangria, marca) {
      partir(limpio(t), W - sangria, tam, negrita).forEach((linea, i) => {
        asegurar(tam * 1.45);
        y -= tam * 1.45;
        if (marca && !i) escribir(marca, X + sangria - 10, y, tam, false, c);
        escribir(linea, X + sangria, y, tam, negrita, c);
      });
    }

    const COLS = [0.55, 0.27, 0.18].map(p => p * W);
    function fila(celdas, encabezado) {
      const cols = celdas.length === 3 ? COLS : celdas.map(() => W / celdas.length);
      const partes = celdas.map((c, i) => partir(limpio(c), cols[i] - 10, 9.5, encabezado));
      let resto = Math.max(1, ...partes.map(p => p.length)), desde = 0;
      while (resto > 0) {                  // una fila muy alta continúa en la página siguiente
        asegurar(Math.min(resto, 3) * 13 + 8);
        const caben = Math.max(1, Math.min(resto, Math.floor((y - BASE - 8) / 13)));
        const alto = caben * 13 + 8;
        let x = X;
        cols.forEach((ancho, i) => {
          if (encabezado) op(`0.937 0.957 1 rg ${x} ${(y - alto).toFixed(2)} ${ancho} ${alto} re f`);
          op(`0.81 0.835 0.875 RG 0.6 w ${x} ${(y - alto).toFixed(2)} ${ancho} ${alto} re S`);
          partes[i].slice(desde, desde + caben).forEach((l, n) => escribir(l, x + 5, y - 13 * (n + 1), 9.5, encabezado));
          x += ancho;
        });
        y -= alto; resto -= caben; desde += caben;
      }
    }

    const raya = yy => op(`0.81 0.835 0.875 RG 0.8 w ${X} ${yy.toFixed(2)} m ${ANCHO - X} ${yy.toFixed(2)} l S`);
    if (ETIQUETAS[tipo]) { parrafo(ETIQUETAS[tipo], 8.5, true, 'azul', 0); y -= 4; }
    let enTabla = false, portada = false;
    for (const linea of texto.split('\n')) {
      const x = linea.trim();
      const esFila = x.startsWith('|');
      if (enTabla && !esFila) y -= 4;
      if (!x) { y -= 4; enTabla = false; continue; }
      if (x.startsWith('# ')) { parrafo(x.slice(2), 19, true, '', 0); y -= 6; portada = true; }
      else if (x.startsWith('###')) { asegurar(40); y -= 4; parrafo(x.replace(/^[#\s]+/, ''), 10.5, true, '', 0); y -= 2; }
      else if (x.startsWith('##')) { asegurar(70); if (portada) { y -= 10; raya(y); y -= 4; portada = false; } y -= 10; parrafo(x.replace(/^[#\s]+/, ''), 12, true, 'azul', 0); y -= 3; }
      else if (esFila) { if (!enTabla) y -= 4; fila(x.replace(/^\||\|$/g, '').split('|').map(c => c.trim()), !enTabla); }
      else if (x.startsWith('- ')) parrafo(x.slice(2).replace(/^\[ \] /, ''), 10, false, '', 14, '•');
      else if (portada) parrafo(x.replace(/^> /, ''), 9.5, false, 'gris', 0);
      else parrafo(x.replace(/^> /, ''), 10, false, '', 0);
      enTabla = esFila;
    }
    paginas.forEach((p, i) => {
      const t = `Página ${i + 1} de ${paginas.length}`;
      p.push(`0.81 0.835 0.875 RG 0.6 w ${X} 42 m ${ANCHO - X} 42 l S`);
      p.push(`BT /F1 8 Tf ${color('gris')} rg ${X} 30 Td (${winAnsi((titulo || '').slice(0, 70)).replace(/[\\()]/g, '\\$&')}) Tj ET`);
      p.push(`BT /F1 8 Tf ${color('gris')} rg ${(ANCHO - X - medir(t, 8)).toFixed(2)} 30 Td (${winAnsi(t)}) Tj ET`);
    });

    const objetos = ['<< /Type /Catalog /Pages 2 0 R >>', '',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'];
    const hijos = [];
    for (const p of paginas) {
      const flujo = p.join('\n');
      const n = objetos.length + 1;
      hijos.push(n + ' 0 R');
      objetos.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${ANCHO} ${ALTO}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${n + 1} 0 R >>`);
      objetos.push(`<< /Length ${flujo.length} >>\nstream\n${flujo}\nendstream`);
    }
    objetos[1] = `<< /Type /Pages /Kids [${hijos.join(' ')}] /Count ${hijos.length} >>`;
    let salida = '%PDF-1.4\n';
    const posiciones = objetos.map((o, i) => { const p = salida.length; salida += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
    const xref = salida.length;
    salida += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n` + posiciones.map(p => String(p).padStart(10, '0') + ' 00000 n \n').join('') +
      `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Uint8Array.from(salida, c => c.charCodeAt(0));
  }

  return { disponibles, componer, nombreArchivo, pdf, duracion, limpio };
})();
