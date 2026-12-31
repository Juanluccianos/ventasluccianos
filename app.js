/* =============================================================================
 *  Ventas — Lucciano's (frontend)
 *  Ventas diarias por local de Lucciano's USA y Europa, contra el mismo período del año anterior.
 *  Los datos los manda cada mañana el robot del reporte de ventas (no se cargan acá).
 *  Vanilla JS, sin build. Habla con el Worker ventas-api (window.VENTAS_API).
 *  Rutas por hash: #/inicio, #/periodo, #/meses, #/config, #/guia, #/cuenta
 *  Misma base visual y de código que Monitoreo BPM, Calidad y Asientos (marco común de Herramientas).
 * ============================================================================= */
'use strict';
/* Entrada desde Herramientas: si en este navegador quedó la sesión de OTRA persona,
   se descarta y el portal consigue la de quien está usando la compu. */
(function controlarCuenta() {
  const m = location.hash.match(/^#portal(?:!(\d+))?(?:=.*)?$/);
  if (!m) return;
  try {
    const uid = m[1];
    const token = localStorage.getItem('ventas_token') || '';
    const dueno = localStorage.getItem('herr_uid');
    if (token && uid && dueno !== uid) { localStorage.removeItem('ventas_token'); localStorage.removeItem('herr_uid'); }
    if (uid) history.replaceState(null, '', location.pathname + location.search + location.hash.replace('!' + uid, ''));
  } catch (e) { /* sin storage */ }
})();
try { if (localStorage.getItem('herr_portal') === '0') document.head.insertAdjacentHTML('beforeend', '<style>[aria-label="Volver al portal"]{display:none!important}</style>'); } catch (e) { /* sin storage */ }

// ---------------------------------------------------------------------------
//  Estado y utilidades
// ---------------------------------------------------------------------------
// La dirección del servidor es fija: no se puede cambiar desde un link ni queda guardada en el navegador.
// Se borra la que pudo haber quedado de versiones anteriores.
try { localStorage.removeItem('ventas_api'); } catch (e) { /* sin storage */ }
const API = String(window.VENTAS_API).replace(/\/$/, '');
const PORTAL = 'https://herramientas.luccianos.com.ar';
const ACCESO_API = 'https://acceso-api.lucciano-viaticos.workers.dev';
const ACCESO_APP = 'ventas';

const S = {
  token: null, user: null, ro: false, instalar: null,
  regiones: [], region: '', q: '',
  vi: 'mes',       // Inicio: tabla por local del último día, del mes o del año
  fp: null,        // filtros de Comparar períodos
  ultimo: {},      // último día cargado por región
};
try { S.token = localStorage.getItem('ventas_token'); S.region = localStorage.getItem('ventas_region') || ''; } catch { /* sin storage */ }

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const esAdmin = () => S.user && S.user.rol === 'admin';

function toast(msg, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'ver' + (error ? ' error' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.className = ''; }, error ? 6000 : 3000);
}

/* Redibujo suave: cuando llegan datos nuevos de fondo, la pantalla se actualiza sin saltos (sin animaciones,
   en el mismo lugar del scroll). Si la persona está escribiendo o tiene una ventana abierta, espera a que termine. */
let redibujoPendiente = null;
function ocupadoParaRedibujar() {
  const a = document.activeElement;
  if (a && a.matches && a.matches('input, textarea, select, [contenteditable="true"]')) return true;
  // Solo cuenta una ventana que se esté viendo de verdad (la caja de la ventana existe siempre, adentro de un contenedor oculto)
  return [...document.querySelectorAll('dialog[open], .modal-bg:not(.hidden), .modal.abierto, .hoja.abierta, .overlay.abierto, [aria-modal="true"]')]
    .some(e => !e.closest('[hidden]') && e.getClientRects().length > 0);
}
function redibujoSuave(dibujar) {
  clearTimeout(redibujoPendiente);
  if (ocupadoParaRedibujar()) { redibujoPendiente = setTimeout(() => redibujoSuave(dibujar), 2500); return; }
  if (!document.getElementById('estilo-redibujo')) document.head.insertAdjacentHTML('beforeend', '<style id="estilo-redibujo">.redibujo-suave *, .redibujo-suave *::before, .redibujo-suave *::after { animation: none !important; transition: none !important; }</style>');
  const y = window.scrollY, raiz = document.documentElement;
  const scrolls = [...document.querySelectorAll('main, .main, .contenido, .tabla-wrap')].map(e => [e, e.scrollTop]);
  raiz.classList.add('redibujo-suave');
  Promise.resolve().then(dibujar).catch(() => null).then(() => new Promise(r => setTimeout(r, 60))).then(() => {
    window.scrollTo(0, y);
    scrolls.forEach(([e, t]) => { if (e.isConnected) e.scrollTop = t; });
    requestAnimationFrame(() => requestAnimationFrame(() => raiz.classList.remove('redibujo-suave')));
  });
}

/* ---- 1.8.0: TODAS las pantallas listas antes de tocarlas ----
   Lo que ya se trajo queda en memoria y en el equipo (IndexedDB, sin el tope de 5 MB que tenía antes: Argentina sola lo llenaba y el resto no entraba).
   - Una pantalla se dibuja siempre con lo que hay, en el acto. Si hay algo más nuevo, se trae por detrás y se cambia sin parpadeo.
   - GET /api/marcas dice qué región cambió: si no cambió nada, no se vuelve a pedir nada.
   - precargarTodo() trae de fondo las pantallas, los períodos y las regiones que se pueden tocar. */
const RAPIDAS = /^\/api\/(?!detalle)/;   // el detalle para Excel se pide siempre
const RAPIDA_FRESCA_MS = 15000, GUARDADO_VERSION = 'v3';   // subir la versión si cambia la forma de lo que manda la API
const GUARDADO = new Map();      // ruta -> { at, m (marca), txt }
const ANTERIORES = new Set();   // rutas que el servicio contestó con lo anterior mientras calcula lo nuevo
const EN_CURSO = new Map();      // ruta -> pedido en viaje (no se pide dos veces lo mismo)
let USADAS = new Set();          // rutas con las que está dibujada la pantalla actual
let rapidaRedibujo = null, pedidosAlaVista = 0, dbGuardado = null;
S.marcas = null; S.marcasAt = 0;
const regionDe = (path) => (path.match(/[?&]region=([A-Z]+)/) || [])[1] || '-';
const idUsuario = () => { try { return localStorage.getItem('herr_uid') || '0'; } catch (e) { return '0'; } };
const prefGuardado = (region = '') => `${GUARDADO_VERSION}|${idUsuario()}|${region}`;
const tieneGuardada = (path) => GUARDADO.has(path);
function abrirGuardado() {
  if (!dbGuardado) dbGuardado = new Promise((ok) => {
    try {
      const q = indexedDB.open('ventas-pantallas', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('p', { keyPath: 'k' });
      q.onsuccess = () => ok(q.result); q.onerror = q.onblocked = () => ok(null);
      setTimeout(() => ok(null), 1500);
    } catch (e) { ok(null); }
  });
  return dbGuardado;
}
async function leerGuardado(region) {
  const db = await abrirGuardado(); if (!db) return;
  await new Promise((ok) => {
    try {
      const pre = prefGuardado(region + '|'), q = db.transaction('p').objectStore('p').getAll(IDBKeyRange.bound(pre, pre + '\uffff'));
      q.onsuccess = () => { for (const x of q.result) { const path = x.k.slice(pre.length); if (!GUARDADO.has(path)) { GUARDADO.set(path, { at: x.at, m: x.m, txt: x.txt }); anotarUltimo(path, x.txt); } } ok(); };
      q.onerror = () => ok();
    } catch (e) { ok(); }
  });
}
// El último día con ventas de cada región define los rangos ("7 días", "Este mes"): se sabe aunque todavía no se haya entrado a esa región
function anotarUltimo(path, txt) { if (path.startsWith('/api/tablero?')) try { const u = JSON.parse(txt).ultimo_dia; if (u) S.ultimo[regionDe(path)] = u; } catch (e) { /* se ignora */ } }
async function escribirGuardado(path, x) {
  const db = await abrirGuardado(); if (!db) return;
  try { db.transaction('p', 'readwrite').objectStore('p').put({ k: prefGuardado(regionDe(path)) + '|' + path, ...x }); } catch (e) { /* sin lugar: queda en memoria */ }
}
async function limpiarGuardado(todo = false) {
  try { Object.keys(localStorage).filter(k => k.startsWith('rapida:')).forEach(k => localStorage.removeItem(k)); } catch (e) { /* sin storage */ }
  const db = await abrirGuardado(); if (!db) return;
  try {
    const st = db.transaction('p', 'readwrite').objectStore('p');
    if (todo) { st.clear(); return; }
    const q = st.openCursor(), viejo = Date.now() - 3 * 864e5;
    q.onsuccess = () => { const c = q.result; if (!c) return; if (c.value.at < viejo || !String(c.key).startsWith(GUARDADO_VERSION + '|')) c.delete(); c.continue(); };
  } catch (e) { /* se ignora */ }
}
const marcaDe = (path) => { const m = S.marcas?.[regionDe(path)]; return m ? m + (path.startsWith('/api/clima-datos') ? '|' + new Date().toISOString().slice(0, 13) : '') : null; };
const ANIO_CERRADO = /^\/api\/comparables\?.*&anio=\d{4}$/;   // 2.11.0: un año ya cerrado no cambia con cada actualización: se vuelve a pedir una vez por día
function alDia(path, x) {
  if (ANIO_CERRADO.test(path)) return x.at > 0 && Date.now() - x.at < 20 * 3600e3;
  const m = marcaDe(path);
  if (m && Date.now() - S.marcasAt < 3 * 60e3) return x.at > 0 && x.m === m;
  return Date.now() - x.at < RAPIDA_FRESCA_MS;
}
// Pide una ruta a la red, la guarda y, si es de la pantalla que se está viendo y cambió, la vuelve a dibujar sin parpadeo
function traer(path) {
  if (EN_CURSO.has(path)) return EN_CURSO.get(path);
  const m = marcaDe(path);
  const p = apiRed(path).then(d => {
    const vieja = ANTERIORES.delete(path), txt = JSON.stringify(d), antes = GUARDADO.get(path), x = { at: Date.now(), m: vieja ? null : m, txt };
    if (vieja) setTimeout(() => traer(path).catch(() => null), 6000);
    if (d && d.region !== S.region) seguirMoneda(d); GUARDADO.set(path, x); anotarUltimo(path, txt); escribirGuardado(path, x);
    if (antes && antes.txt !== txt && USADAS.has(path)) { clearTimeout(rapidaRedibujo); rapidaRedibujo = setTimeout(() => redibujoSuave(() => router()), 150); }
    return txt;
  }).finally(() => EN_CURSO.delete(path));
  EN_CURSO.set(path, p);
  return p;
}
// La misma consulta con las fechas corridas hasta 3 días (la de ayer): sirve para dibujar en el acto mientras llega la de hoy
function parecida(path) {
  const m = path.match(/^(.*[?&]desde=)(\d{4}-\d\d-\d\d)&hasta=(\d{4}-\d\d-\d\d)(.*)$/); if (!m || !/^\/api\/(analisis|productos|periodo)\?/.test(path)) return null;
  const dif = (a, b) => (Date.parse(b) - Date.parse(a)) / 864e5; let mejor = null;
  for (const [k, x] of GUARDADO) { if (!k.startsWith(m[1]) || x.at === 0) continue; const q = k.match(/desde=(\d{4}-\d\d-\d\d)&hasta=(\d{4}-\d\d-\d\d)(.*)$/); if (!q || q[3] !== m[4]) continue;
    const a = dif(q[1], m[2]), b = dif(q[2], m[3]), hoy = m[3] === S.ultimo[regionDe(path)]; if (hoy && a >= 0 && a <= 3 && b > 0 && b <= 3 && (a === 0 || a === b) && (!mejor || b < mejor.b)) mejor = { b, txt: x.txt }; }
  return mejor && mejor.txt;
}
const marcarViejas = () => GUARDADO.forEach(x => { x.at = 0; });
async function api(path, opts = {}) {
  const metodo = String(opts.method || 'GET').toUpperCase();
  if (metodo !== 'GET') { const r = await apiRed(path, opts); marcarViejas(); return r; }   // se cambió algo: lo guardado se sigue mostrando, pero se vuelve a pedir
  if (opts.raw || !RAPIDAS.test(path)) return apiRed(path, opts);
  if (!opts.aparte) USADAS.add(path);
  const c = GUARDADO.get(path);
  if (c) { if (!alDia(path, c)) traer(path).catch(() => { /* sin conexión: queda lo guardado */ }); return seguirMoneda(JSON.parse(c.txt)); }   // copia nueva: las pantallas le agregan cosas
  const cerca = parecida(path);
  if (cerca) { GUARDADO.set(path, { at: 0, m: null, txt: cerca }); traer(path).catch(() => GUARDADO.delete(path)); return JSON.parse(cerca); }
  pedidosAlaVista++;
  try { return seguirMoneda(JSON.parse(await traer(path))); } finally { pedidosAlaVista--; }
}
// Qué región recibió datos nuevos desde la última vez (una consulta mínima, cada minuto y medio con la app a la vista)
async function verMarcas() {
  if (!S.token) return;
  let n = null; try { n = await apiRed('/api/marcas'); } catch (e) { return; }
  S.marcas = n; S.marcasAt = Date.now();
  for (const p of USADAS) { const x = GUARDADO.get(p); if (x && regionDe(p) !== '-' && !alDia(p, x)) traer(p).catch(() => null); }
  precargarTodo();
}
setInterval(() => { if (!document.hidden && S.marcas) verMarcas(); }, 90e3);
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.marcas && Date.now() - S.marcasAt > 60e3) verMarcas(); });

async function apiRed(path, { method = 'GET', body } = {}) {
  path = path.replace(/([?&]local=[^&]*%20)II(?=&|$)/, '$1Ii');   // los nombres se muestran "II" y en la base están "Ii"
  let res;
  for (let intento = 0; ; intento++) {
    try {
      res = await fetch(API + path, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(S.token ? { Authorization: 'Bearer ' + S.token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (method === 'GET' && [502, 503, 504].includes(res.status) && intento < 2) throw new TypeError('HTTP ' + res.status);
      break;
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      if (method !== 'GET' || intento >= 2) throw new Error(method === 'GET' ? 'No hay conexión con el servidor. Probá de nuevo en unos segundos.' : 'Se cortó la conexión y no sé si se guardó. Probá de nuevo: si ya se había guardado, no se duplica.');
      await new Promise(r => setTimeout(r, 700 * (intento + 1)));
    }
  }
  if (res.status === 401 && S.token) {
    salir();
    throw new Error('La sesión se cerró. Volvé a entrar desde el portal.');
  }
  if (res.headers.get('X-Anterior')) ANTERIORES.add(path);
  const data = await res.text().then(t => JSON.parse(t.replace(/([a-záéíóúñü.] )Ii(?=")/g, '$1II'))).catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
  return data;
}

async function conBoton(btn, fn) {
  const txt = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="cargando"></span>'; }
  try { return await fn(); }
  catch (e) { toast(e.message, true); }
  finally { if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = txt; } }
}

function modal(html, { ancho = false, alMontar, foco = true } = {}) {
  const m = $('#modal');
  $('.modal-box', m).classList.toggle('ancho', ancho);
  $('.modal-cuerpo', m).innerHTML = html;
  m.hidden = false;
  document.body.classList.add('con-modal');
  const cerrar = () => { m.hidden = true; $('.modal-cuerpo', m).innerHTML = ''; document.body.classList.remove('con-modal'); };
  $('.modal-cerrar', m).onclick = cerrar;
  // un clic afuera solo cierra si empezó afuera (no al soltar después de seleccionar texto)
  let empezoAfuera = false;
  m.onmousedown = (e) => { empezoAfuera = e.target === m; };
  m.onclick = (e) => { if (e.target === m && empezoAfuera) cerrar(); };
  if (alMontar) alMontar($('.modal-cuerpo', m), cerrar);
  const primero = foco && matchMedia('(hover: hover)').matches ? $('input:not([type=checkbox]):not([disabled]), textarea:not([disabled])', m) : null;
  if (primero) setTimeout(() => primero.focus(), 30);
  return cerrar;
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').hidden) $('.modal-cerrar').click(); });

function confirmar(texto, { boton = 'Sí, seguir', peligro = false } = {}) {
  return new Promise((resolve) => {
    let hecho = false;
    modal(`<h2 style="margin-bottom:6px">¿Confirmás?</h2><p class="muted" style="white-space:pre-line;margin:0 0 18px">${esc(texto)}</p>
      <div class="acciones" style="justify-content:flex-end"><button class="btn" data-no>Cancelar</button><button class="btn ${peligro ? 'btn-rojo' : 'btn-acento'}" data-si>${esc(boton)}</button></div>`, {
      foco: false,
      alMontar: (el, cerrar) => {
        const fin = (v) => { if (hecho) return; hecho = true; cerrar(); resolve(v); };
        $('[data-si]', el).onclick = () => fin(true);
        $('[data-no]', el).onclick = () => fin(false);
        const obs = new MutationObserver(() => { if ($('#modal').hidden) { obs.disconnect(); if (!hecho) { hecho = true; resolve(false); } } });
        obs.observe($('#modal'), { attributes: true });
      },
    });
  });
}

// ---------------------------------------------------------------------------
//  Íconos (set de Facturas: trazo 2px estilo feather)
// ---------------------------------------------------------------------------
const svgI = (p) => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const ICO = {
  info: svgI('<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>'),
  analisis: svgI('<path d="M3 3v18h18"/><path d="m7 14 4-4 3 3 5-6"/>'),
  clima: svgI('<path d="M7 15.5a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17 9a3.3 3.3 0 0 1 .5 6.5"/><path d="M9 18v2M12.5 16v4M16 18v2"/>'),
  personal: svgI('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>'),
  comparables: svgI('<path d="M4 9.5V20a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V9.5"/><path d="M4.5 3h15L22 8a2.5 2.5 0 0 1-5 .5 2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0A2.5 2.5 0 0 1 2 8z"/><path d="M9.5 21v-6h5v6"/>'),
  helado: svgI('<path d="M7 10a5 5 0 0 1 10 0"/><path d="M6.5 10h11L12 21z"/>'),
  mastercard: '<i class="ic-mc" aria-hidden="true"></i>',
  caja: svgI('<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M7 15h3"/>'),
  recibo: svgI('<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>'),
  zeta: svgI('<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 8h6l-6 8h6"/>'),
  home: svgI('<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>'),
  libro: svgI('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>'),
  checklist: svgI('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3h6v3H9zM9 12l2 2 4-4M9 17h6"/>'),
  chart: svgI('<path d="M3 3v18h18"/><rect x="7" y="12" width="3" height="6"/><rect x="12" y="8" width="3" height="10"/><rect x="17" y="4" width="3" height="14"/>'),
  hist: svgI('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>'),
  gear: svgI('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
  mas: svgI('<path d="M12 5v14M5 12h14"/>'),
  search: svgI('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
  refresh: svgI('<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>'),
  check: svgI('<path d="M20 6 9 17l-5-5"/>'),
  arrow: svgI('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  back: svgI('<path d="M19 12H5M11 6l-6 6 6 6"/>'),
  x: svgI('<path d="M6 6l12 12M18 6 6 18"/>'),
  camera: svgI('<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>'),
  trash: svgI('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>'),
  download: svgI('<path d="M12 3v12M8 11l4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>'),
  copy: svgI('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>'),
  alert: svgI('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>'),
  shield: svgI('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>'),
  sun: svgI('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  moon: svgI('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
  grid: svgI('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  phone: svgI('<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>'),
  clock: svgI('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  chev: svgI('<path d="m6 9 6 6 6-6"/>'),
  calendar: svgI('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>'),
  globe: svgI('<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>'),
  factory: svgI('<path d="M2 20h20M4 20V10l5 3V10l5 3V6l6 3v11"/><path d="M8 17h2M14 17h2"/>'),
};
const iniciales = (s) => String(s || '?').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w && !/^(y|e|de|del|la|el|los|las)$/i.test(w)).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';

function temaActual() { const t = document.documentElement.dataset.theme; return t || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); }
function alternarTema() {
  const nuevo = temaActual() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = nuevo;
  try { localStorage.setItem('ventas_tema', nuevo); } catch { }
  const b = $('#b-tema'); if (b) b.innerHTML = nuevo === 'dark' ? ICO.sun : ICO.moon;
}

// ---------------------------------------------------------------------------
//  Fechas y números
// ---------------------------------------------------------------------------
const diaAR = (n = 0) => new Date(Date.now() - 3 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
const hoy = () => diaAR(0);
const horaAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(11, 16);
const fmtF = (d) => { if (!d) return '—'; const p = String(d).slice(0, 10).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : d; };
const fmtFC = (d) => { if (!d) return '—'; const p = String(d).slice(0, 10).split('-'); return p.length === 3 ? `${p[2]}/${p[1]}` : d; };
const fmtFH = (iso) => { if (!iso) return '—'; const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString('es-AR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); };
const pct = (x) => Math.round(x * 100) + '%';
const dec1 = (x) => (Number(x) || 0).toFixed(1).replace('.', ',');

// ---------------------------------------------------------------------------
//  Sesión (login único del portal)
// ---------------------------------------------------------------------------
function guardarToken(t) { S.token = t; try { t ? localStorage.setItem('ventas_token', t) : localStorage.removeItem('ventas_token'); } catch { } }
function salir() { guardarToken(null); S.user = null; S.marcas = null; GUARDADO.clear(); limpiarGuardado(true); vistaLogin(); }

async function canjearAcceso() {
  const mPortal = location.hash.match(/^#portal(?:=(.+))?$/);
  if (mPortal) {
    const destino = mPortal[1] ? decodeURIComponent(mPortal[1]) : '';
    history.replaceState(null, '', location.pathname + location.search + destino);
    if (!S.token) { location.replace(PORTAL + '/#ir=' + ACCESO_APP); return 'redirigiendo'; }
    return;
  }
  const m = location.hash.match(/^#acceso=([\w-]+)$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const res = await fetch(ACCESO_API + '/canjear', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codigo: m[1], app: ACCESO_APP }),
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.error || 'No se pudo ingresar.');
    guardarToken(r.token);
    try {
      localStorage.setItem('herr_uid', String(r.usuario?.id || ''));
      localStorage.setItem('herr_portal', r.ve_portal === false ? '0' : '1');
    } catch (e2) { /* sin storage */ }
  } catch (e) {
    setTimeout(() => toast(e.message.includes('fetch') ? 'No se pudo conectar para ingresar. Volvé a entrar desde el portal.' : e.message, true), 400);
  }
}

function vistaLogin() {
  $('#app').innerHTML = `<div class="login">
    <div class="login-arte"><img src="logo-negro.png" alt="Lucciano's"><p class="login-sub">Ventas</p>
      <div class="login-txt"><h2>Las ventas de cada local, contra el año anterior.</h2><p>Estados Unidos y Europa, día a día, con los mismos números del reporte diario por mail.</p></div>
      <div class="pasos"><span>${ICO.home}Inicio</span><span>${ICO.calendar}Comparar</span><span>${ICO.chart}Mes a mes</span></div></div>
    <div class="login-form"><div class="caja">
      <h1>Ingresar</h1>
      <p>Entrá desde el portal de Herramientas, con tu usuario de Lucciano's.</p>
      <a class="btn btn-acento btn-grande" href="${PORTAL}/#ir=${ACCESO_APP}" style="text-decoration:none;justify-content:center">Ir al portal ${ICO.arrow}</a>
    </div></div></div>`;
}

// ---------------------------------------------------------------------------
//  Región (Estados Unidos / Europa), números y fechas
// ---------------------------------------------------------------------------
const REG_NOMBRE = { USA: 'Estados Unidos', EUR: 'Europa' };
const reg = () => (S.regiones.find(r => r.id === S.region) || S.regiones[0] || { id: '', nombre: '—', moneda: 'USD' });
function ponerRegiones(lista) {
  S.regiones = Array.isArray(lista) ? lista : [];
  if (!S.regiones.some(r => r.id === S.region)) S.region = S.regiones[0]?.id || '';
}
// 1.6.1: nombre de la moneda para los títulos (antes todo lo que no era euro decía "dólares")
const NOM_MONEDA = { USD: 'dólares', EUR: 'euros', ARS: 'pesos', UYU: 'pesos uruguayos', CLP: 'pesos chilenos', PYG: 'guaraníes', MAD: 'dirhams' };
const nomMoneda = () => NOM_MONEDA[reg().moneda] || reg().moneda;
const SIMBOLO = { USD: 'USD', EUR: '€', ARS: '$', UYU: '$\u00a0UY', CLP: 'CLP$', PYG: '₲', MAD: 'MAD' };
// 2.12.0: cada respuesta dice en qué moneda viene (Uruguay, Chile, Paraguay y Marruecos pasan a USD): el signo sigue siempre a los números que se muestran
function seguirMoneda(d) { if (!d || !d.region || !d.moneda) return d; const r = S.regiones.find(x => x.id === d.region); if (r && r.moneda !== d.moneda) { r.moneda = d.moneda; const e = document.querySelector(`.soc-op[data-region="${r.id}"] small`); if (e) e.textContent = SIMBOLO[r.moneda] || r.moneda; } return d; }
const convertida = (id = S.region) => ['UY', 'CL', 'PY', 'MA'].includes(id) && reg().moneda === 'USD';
const fmtCache = new Map();
function money(v, { dec = 0 } = {}) {
  if (v == null || isNaN(v)) return '—';
  const k = reg().moneda + dec;
  if (!fmtCache.has(k)) {
    const f = new Intl.NumberFormat('es-AR', { style: 'currency', currency: reg().moneda, currencyDisplay: ['EUR', 'ARS'].includes(reg().moneda) ? 'narrowSymbol' : 'symbol', minimumFractionDigits: dec, maximumFractionDigits: dec });
    const simb = { USD: SIMBOLO.USD, UYU: SIMBOLO.UYU }[reg().moneda];   // 2.5.2: USD y $ UY, igual en todas las apps
    fmtCache.set(k, simb ? { format: (x) => f.formatToParts(x).map(p => p.type === 'currency' ? simb : p.value).join('') } : f);
  }
  return fmtCache.get(k).format(v);
}
// Montos cortos para los ejes de los gráficos (12 mil, 1,2 M)
function moneyCorto(v) {
  const s = SIMBOLO[reg().moneda] || reg().moneda;
  const a = Math.abs(v);
  if (a >= 1e6) return `${s} ${(v / 1e6).toLocaleString('es-AR', { maximumFractionDigits: 1 })} M`;
  if (a >= 1e3) return `${s} ${Math.round(v / 1e3).toLocaleString('es-AR')} mil`;
  return `${s} ${Math.round(v)}`;
}
const num = (v) => (v == null || isNaN(v)) ? '—' : Math.round(v).toLocaleString('es-AR');
const ticketProm = (x) => x && x.tickets ? x.venta / x.tickets : null;
const MESES_C = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const MESES_L = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const nomMes = (k, largo = false) => { const [y, m] = k.split('-').map(Number); return largo ? `${MESES_L[m - 1]} ${y}` : `${MESES_C[m - 1]} ${String(y).slice(2)}`; };
const fechaLarga = (d) => { const [y, m, dd] = d.split('-').map(Number); return `${dd} de ${MESES_L[m - 1]}${y !== new Date().getFullYear() ? ' de ' + y : ''}`; };
const diaCorto = (d) => new Date(d + 'T12:00:00').toLocaleDateString('es-AR', { weekday: 'short' }).replace('.', '');
const rangoTxt = (a, b) => {
  if (a === b) return fechaLarga(a);
  const [ya, ma, da] = a.split('-').map(Number), [yb, mb, db] = b.split('-').map(Number);
  if (ya === yb && ma === mb) return `${da} al ${db} de ${MESES_L[mb - 1]}${yb !== new Date().getFullYear() ? ' de ' + yb : ''}`;
  return `${fechaLarga(a)} al ${fechaLarga(b)}`;
};
const espejoF = (s) => (s.slice(5) === '02-29' ? `${+s.slice(0, 4) - 1}-02-28` : `${+s.slice(0, 4) - 1}${s.slice(4)}`);
const sumarDiasF = (s, n) => new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10) + n)).toISOString().slice(0, 10);

// 2.2.0: lo que se compara de un período: los locales que ya funcionaban en esas fechas del año anterior, contra ellos mismos (lo arma la API: comparable).
// por: { local: [venta, venta del año anterior] } · nuevos: los que abrieron, reabrieron o apenas vendían entonces.
const COMP_MIN = 0.1;   // menos del 10% de la venta de hoy no es un año anterior: son ventas de prueba antes de abrir
function compDe(c) {
  const k = c?.actual?.comparable, nada = { venta: 0, tickets: 0, nuevos: [], antes: { venta: 0, tickets: 0 }, por: {} };
  if (!(c?.anterior?.venta > 0)) return nada;
  if (k?.por) return k;
  const o = nada, A = c.por_local?.actual || {}, B = c.por_local?.anterior || {};   // respuesta guardada de una versión anterior
  for (const l in A) { const x = A[l], y = B[l]; if (!(x.venta > 0)) continue; if (y?.venta >= x.venta * COMP_MIN) { o.por[l] = [x.venta, y.venta]; o.venta += x.venta; o.tickets += x.tickets; o.antes.venta += y.venta; o.antes.tickets += y.tickets; } else o.nuevos.push(l); }
  return o;
}
const varComp = (c, k = 'venta', op) => { const x = compDe(c); return variacion(x[k], x.antes[k], op); };
const notaNuevos = (c) => { const k = compDe(c), n = k.nuevos; if (!n.length || !(c.anterior?.venta > 0)) return '';
  const que = k.tramos > 1 ? 'De estos locales, que abrieron o reabrieron en el camino, la variación cuenta solo los meses en que ya vendían el año anterior' : 'La variación no incluye estos locales, que el año anterior no vendían en esas fechas o recién abrían';
  return `<details class="nota-tabla nota-nuevos"><summary>${que} (su venta sí suma al total): ${num(n.length)}. Ver cuáles</summary>${n.map(esc).join(', ')}.</details>`; };
// Variación contra el año anterior: flecha + texto (nunca solo el color). Sin comparable: "sin dato".
function variacion(a, b, { completo = true, chico = false } = {}) {
  if (!b || b <= 0 || a == null || b < a * COMP_MIN) return `<span class="var nd${chico ? ' chico' : ''}" title="El año anterior no vendía en esas fechas o recién abría">sin comparable</span>`;
  const v = (a - b) / b;
  const t = (v >= 0 ? '+' : '−') + Math.abs(v * 100).toLocaleString('es-AR', { maximumFractionDigits: 1, minimumFractionDigits: 1 }) + '%';
  return `<span class="var ${v >= 0 ? 'sube' : 'baja'}${chico ? ' chico' : ''}"${completo ? '' : ' title="Al año anterior le faltan días: la comparación es parcial"'}>${v >= 0 ? '▲' : '▼'} ${t}${completo ? '' : '*'}</span>`;
}

// ---------------------------------------------------------------------------
//  Marco (barra lateral + barra superior + menú inferior) y router
// ---------------------------------------------------------------------------
const RUTAS = [
  { re: /^#\/inicio$/, v: vistaInicio, nav: 'inicio', miga: 'Reportes / <b>Inicio</b>' },
  { re: /^#\/periodo$/, v: vistaPeriodo, nav: 'periodo', miga: 'Reportes / <b>Comparar períodos</b>' },
  { re: /^#\/meses$/, v: vistaMeses, nav: 'meses', miga: 'Reportes / <b>Mes a mes</b>' },
  { re: /^#\/productos$/, v: vistaProductos, nav: 'productos', miga: 'Reportes / <b>Productos</b>' },
  { re: /^#\/analisis$/, v: vistaAnalisis, nav: 'analisis', miga: 'Reportes / <b>Análisis</b>' },
  { re: /^#\/comparables$/, v: vistaComparables, nav: 'comparables', miga: 'Reportes / <b>Locales comparables</b>' },
  { re: /^#\/personal$/, v: vistaPersonal, nav: 'personal', miga: 'Reportes / <b>Personal</b>' },
  { re: /^#\/clima$/, v: vistaClima, nav: 'clima', miga: 'Reportes / <b>Clima</b>' },
  { re: /^#\/(?:cobros|caja|gastos|z)$/, v: vistaCobros, nav: 'cobros', miga: 'Reportes / <b>Medios de cobro</b>' },   // las direcciones viejas llevan acá
  { re: /^#\/mastercard$/, v: vistaMastercard, nav: 'mastercard', miga: 'Reportes / <b>Mastercard</b>' },
  { re: /^#\/local\/(.+)$/, v: vistaLocal, nav: 'inicio', miga: 'Reportes / <b>Local</b>' },
  { re: /^#\/config$/, v: vistaConfig, nav: 'config', miga: '<b>Configuración</b>', admin: true },
  { re: /^#\/guia$/, v: vistaGuia, nav: 'guia', miga: '<b>Guía de uso</b>' },
  { re: /^#\/cuenta$/, v: vistaMiCuenta, nav: '', miga: '<b>Mi cuenta</b>' },
];
const rutaInicial = () => '#/inicio';
const nombreRol = () => esAdmin() ? 'Administrador' : 'Consulta';

function shell(ruta) {
  const a = ruta.nav;
  const it = (k, ic, t) => `<a href="#/${k}" class="${k === a ? 'activo' : ''}" ${k === a ? 'aria-current="page"' : ''}>${ICO[ic]}<span>${t}</span></a>`;
  return `<div class="app">
    <aside class="side">
      <a class="brand" href="${rutaInicial()}"><img src="logo-negro.png" alt="Lucciano's"><span>Ventas</span></a>
      <nav class="nav" aria-label="Secciones">
        <div class="grp-t">Reportes</div>
        ${it('inicio', 'home', 'Inicio')}
        ${it('periodo', 'calendar', 'Comparar períodos')}
        ${it('meses', 'chart', 'Mes a mes')}
        ${S.region === 'AR' ? it('comparables', 'comparables', 'Locales comparables') : ''}
        ${esShares() ? `${it('productos', 'helado', 'Productos')}
        ${it('analisis', 'analisis', 'Análisis')}
        ${it('personal', 'personal', 'Personal')}
        ${it('cobros', 'caja', 'Medios de cobro')}
        ${S.region === 'AR' ? it('mastercard', 'mastercard', 'Mastercard') : ''}
        ${it('clima', 'clima', 'Clima')}` : it('clima', 'clima', 'Clima')}
        ${esAdmin() ? `<div class="grp-t">Configuración</div>${it('config', 'gear', 'Configuración')}` : ''}
        <div class="grp-t">Ayuda</div>
        ${it('guia', 'libro', 'Guía de uso')}
      </nav>
      <div class="me"><a class="av" href="#/cuenta" title="Mi cuenta">${esc(iniciales(S.user.nombre))}</a>
        <a class="who" href="#/cuenta"><b>${esc(S.user.nombre)}</b><small>${esc(nombreRol())}</small></a>
        <div class="ibtns"><button class="ibtn" id="b-tema" title="Claro / oscuro" aria-label="Cambiar tema">${temaActual() === 'dark' ? ICO.sun : ICO.moon}</button><a class="ibtn" href="${PORTAL}" title="Volver al portal" aria-label="Volver al portal">${ICO.grid}</a></div></div>
    </aside>
    <div style="min-width:0">
      <header class="top"><img class="marca-m" src="logo-negro.png" alt="Lucciano's"><div class="crumbs">${ruta.miga}</div>
        <label class="buscar">${ICO.search}<input id="buscar-global" placeholder="Buscar local…" aria-label="Buscar local (Ctrl K)" title="Filtrar por local (Ctrl K)"></label>
        ${S.ro ? '<span class="tag">Solo consulta</span>' : ''}
        ${selectorRegion()}<button class="ibtn" id="b-actualizar" title="Actualizar" aria-label="Actualizar">${ICO.refresh}</button></header>
      <main id="vista"><div class="vacio"><span class="cargando"></span></div></main>
    </div></div>
    <nav class="mnav" aria-label="Secciones">
      <a href="#/inicio" class="${a === 'inicio' ? 'activo' : ''}">${ICO.home}Inicio</a>
      <a href="#/periodo" class="${a === 'periodo' ? 'activo' : ''}">${ICO.calendar}Comparar</a>
      ${esShares() ? `<a href="#/productos" class="${a === 'productos' ? 'activo' : ''}">${ICO.helado}Productos</a>
      <a href="#/cobros" class="${a === 'cobros' ? 'activo' : ''}">${ICO.caja}Cobros</a>
      <a href="#" id="m-mas" class="${['meses', 'analisis', 'clima', 'mastercard', 'comparables', 'personal'].includes(a) ? 'activo' : ''}">${ICO.mas}Más</a>` : `<a href="#/meses" class="${a === 'meses' ? 'activo' : ''}">${ICO.chart}Mes a mes</a><a href="#/clima" class="${a === 'clima' ? 'activo' : ''}">${ICO.clima}Clima</a>`}
    </nav>`;
}

// ---- Selector de región (arriba, botón verde y lista, como el de sociedades de Facturas) ----
function selectorRegion() {
  const act = reg();
  return `<div class="soc-sel" id="soc-sel"><button type="button" class="soc-btn" aria-haspopup="listbox" aria-expanded="false" title="Región que estás mirando">
      <span class="soc-ic">${ICO.globe}</span><span class="soc-nom">${esc(act.nombre)}</span><span class="soc-ch">${ICO.chev}</span></button>
    <div class="soc-pan" role="listbox" hidden><div class="soc-g">Regiones</div>${S.regiones.map(x => `<button type="button" class="soc-op ${x.id === S.region ? 'sel' : ''}" role="option" aria-selected="${x.id === S.region}" data-region="${esc(x.id)}">
        <span class="soc-av">${ICO.globe}</span><span class="soc-t">${esc(x.nombre)}<small>${esc(SIMBOLO[x.moneda] || x.moneda)}</small></span><span class="soc-ok">${ICO.check}</span></button>`).join('')}
      ${S.regiones.length < 2 ? '<p class="soc-nota">Ves solo esta región. Las regiones salen de las sociedades que tenés asignadas en el portal.</p>' : ''}</div></div>`;
}
function elegirRegion(id) {
  S.region = id;
  try { localStorage.setItem('ventas_region', id); } catch { /* sin storage */ }
  router();
}
function conectarRegion() {
  const w = $('#soc-sel');
  if (!w) return;
  const btn = $('.soc-btn', w), pan = $('.soc-pan', w);
  const cerrar = () => { pan.hidden = true; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', fuera, true); document.removeEventListener('keydown', tecla, true); };
  const fuera = (e) => { if (!w.contains(e.target)) cerrar(); };
  const tecla = (e) => { if (e.key === 'Escape') { cerrar(); btn.focus(); } };
  btn.onclick = () => {
    if (!pan.hidden) return cerrar();
    pan.hidden = false; btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', fuera, true); document.addEventListener('keydown', tecla, true);
    ($('.soc-op.sel', pan) || $('.soc-op', pan))?.focus();
  };
  $$('.soc-op', pan).forEach(o => o.onclick = () => { cerrar(); if (o.dataset.region !== S.region) elegirRegion(o.dataset.region); });
}

async function router() {
  USADAS = new Set();
  if (!S.token) return vistaLogin();
  if (!S.regiones.length) return vistaSinRegion();
  let h = location.hash;
  let r = RUTAS.find(x => x.re.test(h));
  if (!r || (r.admin && !esAdmin())) { h = rutaInicial(); history.replaceState(null, '', location.pathname + location.search + h); r = RUTAS.find(x => x.re.test(h)); }
  const m = h.match(r.re) || [];
  const clave = [S.user.id, S.user.rol, S.ro, S.region, S.regiones.length, esShares()].join('|');
  if (S.marco !== clave || !$('#vista')) {
    $('#app').innerHTML = shell(r);
    S.marco = clave;
    conectarRegion();
  } else {
    $$('.side .nav a, .mnav a').forEach(a => { const on = a.getAttribute('href') === '#/' + r.nav; a.classList.toggle('activo', on); on ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'); });
    const cr = $('header.top .crumbs'); if (cr) cr.innerHTML = r.miga;
  }
  $('#b-actualizar').onclick = actualizar;
  const mm = $('#m-mas');
  if (mm) mm.onclick = (e) => { e.preventDefault(); modal(`<h2 style="margin-bottom:12px">Más secciones</h2><div class="mas-lista">${S.region === 'AR' ? `<a href="#/comparables">${ICO.comparables}Locales comparables</a>` : ''}
      <a href="#/personal">${ICO.personal}Personal</a><a href="#/analisis">${ICO.analisis}Análisis</a><a href="#/clima">${ICO.clima}Clima</a><a href="#/meses">${ICO.chart}Mes a mes</a>${S.region === 'AR' ? `<a href="#/mastercard">${ICO.mastercard}Mastercard</a>` : ''}
      ${esAdmin() ? `<a href="#/config">${ICO.gear}Configuración</a>` : ''}<a href="#/guia">${ICO.libro}Guía de uso</a></div>`, { alMontar: (el, cerrar) => $$('a', el).forEach(x => x.addEventListener('click', () => cerrar())) }); };
  $('#b-tema').onclick = alternarTema;
  const bg = $('#buscar-global');
  bg.value = S.q;
  bg.oninput = () => { S.q = bg.value.trim(); filtrarLocales(); };
  bg.onkeydown = (e) => { if (e.key === 'Escape' && bg.value) { e.preventDefault(); bg.value = ''; S.q = ''; filtrarLocales(); } };
  const redibujo = document.documentElement.classList.contains('redibujo-suave');
  if (!redibujo) window.scrollTo(0, 0);
  // Si cambia un filtro que todavía no está cargado, queda a la vista lo anterior (atenuado) hasta que llega lo nuevo: nunca un cuadro vacío
  const mismo = S.navVista === r.nav + S.region, CONT = ['#sh-c', '#per', '#cl-c', '#cl-r'];
  const previo = mismo ? CONT.map(c => { const e = $('#vista ' + c); return e && !$('.cargando, .es-carga', e) ? [c, [...e.childNodes]] : null; }).filter(Boolean) : [];
  S.navVista = r.nav + S.region;
  const soltar = () => $$('#vista .esperando').forEach(e => e.classList.remove('esperando'));
  try { const dibujo = r.v($('#vista'), ...m.slice(1));
    if (previo.length && $('#vista .cargando, #vista .es-carga')) previo.forEach(([c, ns]) => { const e = $('#vista ' + c); if (e && ns.length) { e.replaceChildren(...ns); e.classList.add('esperando'); } });
    await dibujo; soltar(); filtrarLocales();
    if (esShares() && ['inicio', 'periodo', 'meses', 'productos', 'analisis'].includes(r.nav)) { const reg0 = S.region, h0 = location.hash; api('/api/tablero?region=' + reg0, { aparte: true }).then(t => { const e = $('#vista .encabezado'); if (t.carga && e && S.region === reg0 && location.hash === h0 && !$('#vista .av-carga')) e.insertAdjacentHTML('afterend', avisoCarga(t.carga)); }).catch(() => null); } }
  catch (e) {
    if (S.token && $('#vista')) {
      $('#vista').innerHTML = `<div class="panel panel-pad"><h2>No se pudo cargar</h2><p class="muted">${esc(e.message)}</p><button class="btn btn-acento" id="b-reint">${ICO.refresh}Reintentar</button></div>`;
      $('#b-reint').onclick = () => router();
    }
  }
}
// El buscador de arriba filtra los locales de las tablas de la pantalla, mientras escribís
function filtrarLocales() {
  const q = sinTilde(S.q);
  $$('#vista [data-local]').forEach(tr => {
    const ql = sinTilde(tr.closest('.tabla-wrap')?.dataset.q || '');   // buscador propio de la tabla (tablas largas)
    const n = sinTilde(tr.dataset.local);
    tr.hidden = (!!q && !n.includes(q)) || (!!ql && !n.includes(ql));
  });
  const md = $('#vista .cp-med'); if (md) { md.hidden = !q; md.previousElementSibling.hidden = !!q; }
  $$('#vista .tabla-larga').forEach(w => { const c = w.previousElementSibling?.querySelector('.tl-n'); if (c) c.textContent = cuentaTabla(w); });
}
// ---- 1.2.2 (app): tablas con muchos locales (Argentina tiene más de cien) ----
// Una tabla con más de 15 locales queda en un recuadro con su propio desplazamiento, el encabezado fijo arriba,
// un buscador propio y los títulos de columna para ordenar. Se aplica solo, a cualquier tabla de locales de la app.
const TL_MIN = 16;
const localesDe = (w) => new Set($$('tbody tr[data-local]', w).map(x => x.dataset.local)).size;   // en un detalle un local aparece en varias filas
const cuentaTabla = (w) => { const t = $$('tbody tr[data-local]', w), v = t.filter(x => !x.hidden).length; const u = localesDe(w) < t.length ? 'registros' : 'locales'; return v === t.length ? `${num(t.length)} ${u}` : `${num(v)} de ${num(t.length)} ${u}`; };
const valorCelda = (td) => {
  const t = (td?.textContent || '').trim();
  if (!t || /^(—|-|sin comparable|nuevo)/i.test(t)) return null;
  const m = t.replace(/\s/g, '').match(/-?[\d.]+(,\d+)?/);
  if (!m || !/\d/.test(m[0])) return t.toLowerCase();
  return Math.abs(Number(m[0].replace(/\./g, '').replace(',', '.'))) * (/^[−–-]/.test(t.replace(/\s/g, '').replace(/^[^\d−–-]*/, '')) ? -1 : 1);
};
function prepararTablasLargas(raiz) {
  for (const w of $$('.tabla-wrap', raiz)) {
    if (w.dataset.tl) continue;
    const filas = $$(':scope > table > tbody > tr[data-local]', w);
    if (filas.length < TL_MIN) continue;
    w.dataset.tl = '1'; w.classList.add('tabla-larga');
    w.insertAdjacentHTML('beforebegin', `<div class="tl-barra"><label class="tl-buscar" ${localesDe(w) < 2 ? 'hidden' : ''}>${ICO.search}<input type="search" placeholder="Buscar local en esta tabla" aria-label="Buscar local en esta tabla"></label><span class="tl-n">${cuentaTabla(w)}</span><span class="tl-ayuda">Tocá un título para ordenar</span></div>`);
    const inp = w.previousElementSibling.querySelector('input');
    inp.oninput = () => { w.dataset.q = inp.value.trim(); filtrarLocales(); };
    const ths = $$(':scope > table > thead th', w);
    ths.forEach((th, i) => {
      th.classList.add('ordenable'); th.tabIndex = 0;
      const ordenar = () => {
        const asc = th.dataset.dir === 'desc';   // primera vez: de mayor a menor (en Local, de la A a la Z)
        const esTexto = !th.matches('.num, .col-part'), esFechaCol = /^\d{2}\/\d{2}\/\d{4}/.test((w.querySelector(':scope > table > tbody > tr[data-local]')?.children[i]?.textContent || '').trim());
        ths.forEach(x => { delete x.dataset.dir; x.removeAttribute('aria-sort'); });
        const dir = esTexto && !esFechaCol ? (th.dataset.ordPrev === 'asc' ? 'desc' : 'asc') : (asc ? 'asc' : 'desc');
        th.dataset.dir = dir; th.dataset.ordPrev = dir; th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
        const tb = w.querySelector(':scope > table > tbody');
        // Si la tabla tiene subtotales (propios / franquicias), se ordena dentro de cada grupo
        const tramos = []; let actual = [];
        for (const tr of [...tb.children]) { if (tr.dataset.local) actual.push(tr); else { tramos.push([actual, tr]); actual = []; } }
        tramos.push([actual, null]);
        const cmp = (x, y) => {
          const leer = (tr) => { const t = (tr.children[i]?.textContent || '').trim(); if (esFechaCol) return t.replace(/^(\d{2})\/(\d{2})\/(\d{4})/, '$3-$2-$1'); return esTexto ? t.toLowerCase() : valorCelda(tr.children[i]); };
          const a = leer(x), b = leer(y);
          if (a == null && b == null) return 0; if (a == null) return 1; if (b == null) return -1;
          const r = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'es');
          return dir === 'asc' ? r : -r;
        };
        const frag = document.createDocumentFragment();
        for (const [ls, cierre] of tramos) { ls.sort(cmp).forEach(tr => frag.appendChild(tr)); if (cierre) frag.appendChild(cierre); }
        tb.appendChild(frag);
      };
      th.onclick = ordenar; th.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ordenar(); } };
    });
  }
}
let tlPend = false;
new MutationObserver(() => { if (tlPend) return; tlPend = true; queueMicrotask(() => { tlPend = false; const v = document.getElementById('vista'); if (v) prepararTablasLargas(v); }); }).observe(document.documentElement, { childList: true, subtree: true });
// Tocar un local en cualquier tabla, ranking o gráfico de barras abre su ficha (con el teclado: Enter)
const irLocal = (x) => { location.hash = '#/local/' + encodeURIComponent(x.dataset.ir || x.dataset.local); };
const SEL_IR = '#vista [data-ir], #vista .hm-f[data-local], #vista .mx-f[data-local]';
document.addEventListener('click', (e) => { const x = e.target.closest && e.target.closest(SEL_IR); if (x) irLocal(x); });
document.addEventListener('keydown', (e) => { if (e.key !== 'Enter' || !e.target.matches?.(SEL_IR) || e.target.tagName === 'BUTTON') return; e.preventDefault(); irLocal(e.target); });
const sinTilde = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function vistaSinRegion() {
  S.marco = null;
  $('#app').innerHTML = `<div class="vacio" style="padding-top:18vh"><span class="grande">No tenés regiones asignadas</span>
    Las ventas se ven por región (Estados Unidos o Europa) según las sociedades que tenés en el portal.<br>Solicitá a un administrador que te las asigne.
    <p><a class="btn btn-negro" href="${PORTAL}" style="text-decoration:none">Ir al portal</a></p></div>`;
}

async function actualizar() {
  const b = $('#b-actualizar');
  if (b) b.classList.add('girando');
  try {
    const regSW = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (regSW) { await regSW.update().catch(() => null); if (regSW.waiting || regSW.installing) { location.reload(); return; } }
    // Se vuelve a pedir lo que está a la vista y recién entonces se cambia: la pantalla nunca queda vacía
    marcarViejas();
    await Promise.all(['/api/yo', ...USADAS].map(p => traer(p)));
    const y = await api('/api/yo'); S.user = y.usuario; S.ro = !!y.usuario.solo_lectura; ponerRegiones(y.regiones);
    clearTimeout(rapidaRedibujo); redibujoSuave(() => router());
    toast('Actualizado'); verMarcas();
  } catch (e) { toast(e.message, true); }
  finally { const x = $('#b-actualizar'); if (x) x.classList.remove('girando'); }
}

async function iniciar() {
  if (await canjearAcceso() === 'redirigiendo') return;
  if (!S.token) return vistaLogin();
  await Promise.all([leerGuardado('-'), S.region ? leerGuardado(S.region) : null]);
  try {
    const r = await api('/api/yo');
    S.user = r.usuario; S.ro = !!r.usuario.solo_lectura;
    ponerRegiones(r.regiones);
  } catch (e) { if (S.token) { $('#app').innerHTML = `<div class="vacio"><span class="grande">No se pudo conectar</span>${esc(e.message)}<p><button class="btn btn-acento" onclick="location.reload()">Reintentar</button></p></div>`; } return; }
  if (!location.hash || !RUTAS.some(x => x.re.test(location.hash))) history.replaceState(null, '', location.pathname + location.search + rutaInicial());
  await router();
  await Promise.all(S.regiones.filter(x => x.id !== S.region).map(x => leerGuardado(x.id)));
  await leerGuardado(S.region); verMarcas(); setTimeout(limpiarGuardado, 8000);
}
window.addEventListener('hashchange', router);
document.addEventListener('DOMContentLoaded', iniciar);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { const b = $('#buscar-global'); if (b) { e.preventDefault(); b.focus(); b.select(); } }
});

// Precarga de fondo: primero la región que se está mirando, después las demás. Va de a dos pedidos y le cede el paso a lo que toca la persona.
let precargando = false, precargaOtra = false;
function rutasDe(region) {
  const u = S.ultimo[region], R = S.regiones.find(x => x.id === region), out = []; if (!u || !R) return out;
  const q = (ruta, [d, h]) => `/api/${ruta}?region=${region}&desde=${d}&hasta=${h}${ruta === 'analisis' ? '&detalle=1' : ''}`;
  const pre = ['7', 'mesant', 'mes', 'ayer', 'sem', 'semant'];
  out.push([urlClimaDatos(region), 10], [urlMeses(region), 10]);
  if (R.shares) { ['productos', 'analisis'].forEach(v => out.push([q(v, presetRango('7', u)), 10])); out.push(['/api/cobros?region=' + region, 10], [urlPersonal(region), 10]); }
  if (region === 'AR') { out.push([URL_CMP, 10], ['/api/mastercard?region=AR', 10]); for (const a of CMP_ANIOS) out.push([urlCmpAnio(a), 10]); }
  out.push([q('periodo', presetRango('mesant', u)), 10]);
  for (const p of [...pre, 'anio']) out.push([q('periodo', presetRango(p, u)), 60]);
  if (R.shares) for (const p of pre.slice(1)) ['productos', 'analisis'].forEach(v => out.push([q(v, presetRango(p, u)), 60]));
  const t = GUARDADO.get('/api/tablero?region=' + region);
  if (t) try { for (const l of JSON.parse(t.txt).locales || []) out.push([`/api/local?region=${region}&local=${encodeURIComponent(l.local)}`, 60]); } catch (e) { /* se ignora */ }
  return out;
}
async function precargarTodo() {
  if (precargando) { precargaOtra = true; return; }
  if (!S.token || !S.marcas || document.hidden) return;
  precargando = true;
  try {
    const orden = [S.region, ...S.regiones.map(x => x.id).filter(x => x !== S.region)];
    if (navigator.connection?.saveData) orden.length = 1;
    const hace = (p, min) => { const x = GUARDADO.get(p); return !x || (!alDia(p, x) && Date.now() - x.at > min * 60e3); };
    const cola = async (lista) => {
      let i = 0;
      const uno = async () => { while (i < lista.length) { const [p, min] = lista[i++]; if (!S.token || document.hidden) return; if (!hace(p, min)) continue;
        while (pedidosAlaVista > 0) await new Promise(r => setTimeout(r, 120));
        await traer(p).then(() => new Promise(r => setTimeout(r, 60)), () => new Promise(r => setTimeout(r, 5000))); } };   // si algo falla espera
      await Promise.all([uno(), uno()]);
    };
    await cola(orden.map(x => ['/api/tablero?region=' + x, 2]));
    if (esAdmin()) await cola([['/api/salud', 2], ['/api/shares/estado', 2], ['/api/shares/control', 2]]);
    for (const x of orden) await cola(rutasDe(x).filter(r => r[1] === 10));   // primero lo que se abre siempre, en todas las regiones
    for (const x of orden) await cola(rutasDe(x));
    // La cuenta del clima de cada período queda hecha en los ratos libres: al tocarlo ya está
    const libre = () => new Promise(r => (window.requestIdleCallback || ((f) => setTimeout(f, 60)))(r)), cd = GUARDADO.get(urlClimaDatos(S.region)), rg = S.region;
    if (cd) try { const datos = JSON.parse(cd.txt); if (datos.lista) for (const [p, tipo] of [['12', ''], ['6', ''], ['3', ''], ['todo', ''], ['12', 'Propios'], ['12', 'Franquicias']]) { await libre(); if (S.region !== rg || document.hidden) break; const [desde, hasta] = rangoClima(p); climaDe(rg, datos, { desde, hasta, tipo }); } } catch (e) { console.warn('clima', e.message); }
  } finally { precargando = false; }
  if (precargaOtra) { precargaOtra = false; setTimeout(precargarTodo, 1000); }
}

// ---------------------------------------------------------------------------
//  Piezas comunes
// ---------------------------------------------------------------------------
const kpi = (et, val, sub = '', { href = '', clase = '' } = {}) => href
  ? `<a class="kpi ${clase}" href="${href}"><div class="et">${et}</div><div class="val">${val}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</a>`
  : `<div class="kpi ${clase}"><div class="et">${et}</div><div class="val">${val}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;

// Tabla por local: venta, variación, tickets, ticket promedio y participación. Subtotales de propios y franquicias.
function tablaLocales(locs, c) {
  const act = c.por_local.actual, ant = c.por_local.anterior, completo = c.anterior?.completo, k = compDe(c), nuevos = new Set(k.nuevos);
  const todos = [...locs.map(l => l.local), ...Object.keys(act || {}).filter(l => !locs.some(x => x.local === l))];
  const grupoDe = Object.fromEntries(locs.map(l => [l.local, l.grupo || '']));
  const tot = todos.reduce((s, l) => s + (act[l]?.venta || 0), 0);
  const suma = (lista, src) => lista.reduce((s, l) => ({ venta: s.venta + (src[l]?.venta || 0), tickets: s.tickets + (src[l]?.tickets || 0) }), { venta: 0, tickets: 0 });
  const sumaComp = (lista) => lista.reduce((s, l) => { const q = k.por[l]; return q ? [s[0] + q[0], s[1] + q[1]] : s; }, [0, 0]);
  const fila = (nombre, a, b, { clase = '', local = true, vs = null } = {}) => {
    const part = tot ? (a.venta / tot) : 0;
    return `<tr class="${clase}${local ? ' click' : ''}" ${local ? `data-local="${esc(nombre)}" data-ir="${esc(nombre)}" title="Ver el detalle de ${esc(nombre)}"` : ''}><td><b>${esc(nombre)}</b>${local ? ` <span class="ir-local">${ICO.arrow}</span>` : ''}</td>
      <td class="num">${money(a.venta)}</td><td class="num">${vs ? variacion(vs[0], vs[1], { completo, chico: true }) : variacion(a.venta, nuevos.has(nombre) ? null : b?.venta, { completo, chico: true })}</td>
      <td class="num col-tk">${num(a.tickets)}</td><td class="num col-tk">${money(ticketProm(a), { dec: 2 })}</td>
      <td class="col-part">${local ? `<div class="part"><div class="track"><i style="width:${(part * 100).toFixed(1)}%"></i></div><span>${(part * 100).toLocaleString('es-AR', { maximumFractionDigits: 1 })}%</span></div>` : ''}</td></tr>`;
  };
  const grupos = [...new Set(todos.map(l => grupoDe[l] || ''))];
  let cuerpo = '';
  if (grupos.length > 1) {
    for (const g of grupos) {
      const ls = todos.filter(l => (grupoDe[l] || '') === g);
      cuerpo += ls.map(l => fila(l, act[l] || { venta: 0, tickets: 0 }, ant[l])).join('');
      cuerpo += fila(`Subtotal ${g ? g.toLowerCase() : 'otros'}`, suma(ls, act), suma(ls, ant), { clase: 'subt', local: false, vs: sumaComp(ls) });
    }
  } else cuerpo = todos.map(l => fila(l, act[l] || { venta: 0, tickets: 0 }, ant[l])).join('');
  return `<div class="tabla-wrap"><table class="t-locales"><thead><tr><th>Local</th><th class="num">Venta</th><th class="num">vs. año anterior</th><th class="num col-tk">Tickets</th><th class="num col-tk">Ticket prom.</th><th class="col-part">Participación</th></tr></thead>
    <tbody>${cuerpo}</tbody><tfoot>${fila('Total', suma(todos, act), suma(todos, ant), { clase: 'tot', local: false, vs: sumaComp(todos) })}</tfoot></table></div>`;
}

// ---------------------------------------------------------------------------
//  Gráfico: barras (este año) + línea (año anterior), con detalle al pasar el mouse o tocar
// ---------------------------------------------------------------------------
// Se dibuja al ancho real del recuadro (sin estirar letras ni puntos) y se vuelve a dibujar si cambia el ancho.
const GRAFS = new Map(); let grafN = 0;
function grafico(puntos, { alto = 220, etiquetaCada = 1 } = {}) {
  if (!puntos.length) return '<div class="vacio">Sin datos.</div>';
  const id = 'g' + (++grafN);
  GRAFS.set(id, { puntos, alto, etiquetaCada });
  const hayB = puntos.some(p => p.b != null);
  return `<div class="graf" data-g="${id}"><div class="g-ley"><span><i class="lz-a"></i>Este período</span>${hayB ? '<span><i class="lz-b"></i>Año anterior</span>' : ''}</div>
    <div class="g-svg" style="height:${alto}px"></div><div class="g-tip" hidden></div></div>`;
}
// 2.5.2: si un importe del eje no entra a la izquierda (USD 200 mil, $ UY 500 mil), se agranda el margen y se dibuja de nuevo
function ampliarEje(gr, cfg, ml, dibujar) {
  const svg = $('svg', gr), x0 = svg?.getBoundingClientRect(); if (!x0?.width || cfg.ejeListo) return false;
  const falta = Math.max(0, ...$$('text[text-anchor="end"]', svg).map(t => x0.left - t.getBoundingClientRect().left));
  if (falta <= 0) return false;
  cfg.ejeListo = true; cfg.ml = Math.ceil(ml + falta + 2); gr.dataset.w = ''; dibujar(gr);
  return true;
}
function dibujarGrafico(gr) {
  const cfg = GRAFS.get(gr.dataset.g); if (!cfg) return;
  const caja = $('.g-svg', gr), W = Math.max(280, Math.round(caja.clientWidth || 600));
  if (gr.dataset.w === String(W)) return;
  gr.dataset.w = String(W);
  const { puntos, alto: H } = cfg, n = puntos.length;
  const ml = cfg.ml || 64, mr = 8, mt = 10, mb = 24;
  // en pantallas chicas se muestran menos etiquetas abajo
  const cada = Math.max(cfg.etiquetaCada, Math.ceil(n / Math.max(4, Math.floor((W - ml) / 46))));
  const max = Math.max(1, ...puntos.map(p => Math.max(p.a || 0, p.b || 0)));
  const paso = (() => { const crudo = max / 4, p10 = 10 ** Math.floor(Math.log10(crudo)); return [1, 2, 2.5, 5, 10].map(k => k * p10).find(k => k >= crudo); })();
  const top = paso * Math.ceil(max / paso);
  const y = (v) => mt + (H - mt - mb) * (1 - v / top);
  const bw = (W - ml - mr) / n, barra = Math.max(3, Math.min(30, bw * 0.62));
  const cx = (i) => ml + bw * i + bw / 2;
  let g = '';
  for (let v = 0; v <= top + 1e-9; v += paso) g += `<line x1="${ml}" x2="${W - mr}" y1="${y(v)}" y2="${y(v)}" class="g-grid"/><text x="${ml - 8}" y="${y(v) + 4}" class="g-eje" text-anchor="end">${esc(moneyCorto(v))}</text>`;
  const barras = puntos.map((p, i) => {
    if (p.a == null || p.a <= 0) return '';
    const h = y(0) - y(p.a), r = Math.min(4, barra / 2, h);
    const x0 = cx(i) - barra / 2, y0 = y(p.a);
    return `<path class="g-a${p.parcial ? ' parcial' : ''}" d="M${x0},${y(0)} V${y0 + r} Q${x0},${y0} ${x0 + r},${y0} H${x0 + barra - r} Q${x0 + barra},${y0} ${x0 + barra},${y0 + r} V${y(0)} Z"/>`;
  }).join('');
  let linea = '', seg = [];
  puntos.forEach((p, i) => { if (p.b != null) seg.push(`${cx(i)},${y(p.b)}`); else { if (seg.length) linea += 'M' + seg.join(' L'); seg = []; } });
  if (seg.length) linea += 'M' + seg.join(' L');
  const marcas = bw >= 14 ? puntos.map((p, i) => p.b == null ? '' : `<circle cx="${cx(i)}" cy="${y(p.b)}" r="3.5" class="g-bp"/>`).join('') : '';
  const etq = puntos.map((p, i) => i % cada === 0 ? `<text x="${cx(i)}" y="${H - 6}" class="g-eje" text-anchor="middle">${esc(p.etq)}</text>` : '').join('');
  const hits = puntos.map((p, i) => `<rect class="g-hit" data-i="${i}" x="${ml + bw * i}" y="${mt}" width="${bw}" height="${H - mt - mb}"/>`).join('');
  caja.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gráfico de ventas">${g}${barras}<path d="${linea}" class="g-b"/>${marcas}${etq}<line class="g-cruz" x1="0" x2="0" y1="${mt}" y2="${y(0)}" visibility="hidden"/>${hits}</svg>`;
  if (ampliarEje(gr, cfg, ml, dibujarGrafico)) return;
  const tip = $('.g-tip', gr), cruz = $('.g-cruz', caja), svg = $('svg', caja);
  const mostrar = (rect) => {
    const p = puntos[Number(rect.dataset.i)]; if (!p) return;
    const x = Number(rect.getAttribute('x')) + Number(rect.getAttribute('width')) / 2;
    cruz.setAttribute('x1', x); cruz.setAttribute('x2', x); cruz.setAttribute('visibility', 'visible');
    tip.innerHTML = `<b>${esc(p.largo || p.etq)}</b>
      <div><i class="lz-a"></i>${p.a == null ? 'sin datos' : money(p.a)}${p.ta ? ` <small>· ${num(p.ta)} tickets</small>` : ''}</div>
      ${p.b != null || p.largoB ? `<div><i class="lz-b"></i>${p.b == null ? 'sin datos' : money(p.b)}${p.largoB ? ` <small>· ${esc(p.largoB)}</small>` : ''}</div>` : ''}
      ${p.a != null && p.b ? `<div class="tv">${variacion(p.a, p.b, { chico: true })}</div>` : ''}`;
    tip.hidden = false;
    tip.style.left = Math.max(0, x + 14 + tip.offsetWidth > W ? x - tip.offsetWidth - 14 : x + 14) + 'px';
  };
  $$('.g-hit', svg).forEach(h => { h.onmouseenter = () => mostrar(h); h.onclick = () => mostrar(h); });
  svg.onmouseleave = () => { tip.hidden = true; cruz.setAttribute('visibility', 'hidden'); };
}
function conectarGrafico(root) {
  $$('.graf[data-g]', root).forEach(gr => {
    dibujarGrafico(gr);
    if (window.ResizeObserver && !gr._ro) { gr._ro = new ResizeObserver(() => dibujarGrafico(gr)); gr._ro.observe($('.g-svg', gr)); }
  });
}

// ---------------------------------------------------------------------------
//  INICIO
// ---------------------------------------------------------------------------
// 1.7.0: mientras se carga el historial no se compara contra un año anterior a medias: esas comparaciones aparecen cuando están todos los locales
const avisoCarga = (c) => `<div class="an-aviso av-carga">${ICO.info || ''}<span><b>Historial en carga: ${num(c.avance)}%.</b> Las ventas de todos los locales están completas desde el ${esc(fechaLarga(c.completo_desde))}. Los totales y las comparaciones de fechas anteriores se completan solos.</span></div>`;
function sinIncompletos(t0) {
  const c = t0.carga?.completo_desde; if (!c) return t0;
  const t = structuredClone(t0), u = t.ultimo_dia, y = +u.slice(0, 4), ant = (f) => (y - 1) + f.slice(4), mes1 = u.slice(0, 7) + '-01';
  if (c > ant(u) && t.ayer) { t.ayer.anterior = null; if (t.ayer.por_local) t.ayer.por_local.anterior = {}; }
  if (c > ant(mes1)) { t.mes.anterior = { venta: 0, tickets: 0 }; if (t.mes.por_local) t.mes.por_local.anterior = {}; t.diario.forEach(d => { d.anterior = null; }); }
  t.meses.forEach(m => { if (c > ant(m.mes + '-01')) m.anterior = null; if (c > m.mes + '-01' && !m.parcial) m.actual = null; });
  if (c > (y - 1) + '-01-01') t.anio.anterior = { venta: 0, tickets: 0 };
  if (c > t.doce.desde + '-01') t.doce.actual.venta = 0;
  if (c > (+t.doce.desde.slice(0, 4) - 1) + t.doce.desde.slice(4) + '-01') t.doce.anterior = { venta: 0, tickets: 0 };
  return t;
}
async function vistaInicio(el) {
  let t = await api('/api/tablero?region=' + S.region);
  if (t.ultimo_dia) S.ultimo[S.region] = t.ultimo_dia;
  const primerNombre = String(S.user.nombre || '').split(' ')[0];
  const hora = new Date().getHours();
  const saludo = hora < 13 ? 'Buen día' : hora < 20 ? 'Buenas tardes' : 'Buenas noches';
  if (!t.ultimo_dia) {
    el.innerHTML = `<div class="encabezado"><div><h1>${saludo}${primerNombre ? ', ' + esc(primerNombre) : ''}</h1><p>Ventas de ${esc(reg().nombre)}</p></div></div>
      <div class="panel"><div class="vacio"><span class="grande">Todavía no llegaron ventas de ${esc(reg().nombre)}</span>${esShares() ? 'Se traen de Shares solas. La primera vez el historial se completa de a poco.' : 'Las manda el robot del reporte diario después de mandar el mail. Si ya lo configuraste, aparecen mañana a la mañana.'}</div></div>`;
    return;
  }
  t = sinIncompletos(t);
  AN.clear();
  const u = t.ultimo_dia, mesK = u.slice(0, 7), vista = S.vi || 'mes';
  const diasMes = Number(finDeMesF(mesK).slice(8)), diaN = +u.slice(8);
  const nomMesL = MESES_L[+mesK.slice(5) - 1];
  // ---- Mes: total, mismos locales y proyección del cierre ----
  const mA = t.mes.actual.venta, mB = t.mes.anterior.venta, mK = compDe(t.mes);
  const pl = t.mes.por_local || { actual: {}, anterior: {} };
  const mis = { a: mK.venta, b: mK.antes.venta }, nuevosM = new Set(mK.nuevos);
  const mesAntFull = t.meses.find(m => m.mes === mesK)?.anterior || 0;
  const completoAnt = t.mes.anterior.completo !== false && mB > 0;
  // 1.7.0: mientras el historial del mes no está completo, lo cargado no es el mes: sin proyección, y se dice desde qué día hay ventas
  const dia1 = t.diario.findIndex(d => (d.actual?.venta || 0) > 0) + 1, vacios = t.diario.slice(0, diaN).filter(d => !(d.actual?.venta > 0)).length;
  const parcial = (esShares() && vacios >= 3) || (t.carga && t.carga.completo_desde > mesK + '-01');
  const enMes = parcial ? `del ${dia1} al ${diaN} de ${nomMesL}` : `en ${nomMesL}`;
  let proj = null, projComo = '';
  if (!parcial && diaN < diasMes) {
    if (completoAnt && mesAntFull > mB) { proj = mA * mesAntFull / mB; projComo = `con el ritmo que tuvo ${nomMesL} del año pasado`; }
    else { proj = mA / diaN * diasMes; projComo = 'con el promedio diario del mes'; }
  }
  // ---- Curva acumulada del mes ----
  let accA = 0, accB = 0;
  const curA = [], curB = [], curP = [];
  t.diario.forEach((d, i) => {
    const dia = i + 1;
    if (d.anterior?.venta != null) accB += d.anterior.venta;
    curB.push(t.diario.slice(0, i + 1).some(x => x.anterior) ? accB : null);
    if (dia <= diaN) { accA += d.actual?.venta || 0; curA.push(parcial && dia < dia1 ? null : accA); } else curA.push(null);
  });
  if (proj) t.diario.forEach((d, i) => { const dia = i + 1; curP.push(dia < diaN ? null : mA + (proj - mA) * (dia - diaN) / Math.max(1, diasMes - diaN)); });
  const hayB = curB.some(v => v > 0);
  const gAcum = grafAn({ tipo: 'lineas', alto: proj ? 210 : 296, etqs: t.diario.map((d, i) => String(i + 1)), puntoFinal: true,
    ley: [['s1', `${nomMesL} ${mesK.slice(0, 4)}`], ...(hayB ? [['sg punteo', `${nomMesL} ${+mesK.slice(0, 4) - 1}`]] : []), ...(proj ? [['s1 rayita', 'Proyección']] : [])],
    series: [...(hayB ? [{ c: 'sg', dash: 'punteo', datos: curB }] : []), ...(proj ? [{ c: 's1', dash: 'rayita', datos: curP }] : []), { c: 's1', datos: curA, relleno: true }],
    aria: `Venta acumulada de ${nomMesL}: ${money(mA)} al día ${diaN}.`,
    tip: (i) => { const d = t.diario[i]; return `<b>${esc(diaCorto(d.fecha))} ${esc(fechaLarga(d.fecha))}</b>${curA[i] != null ? `<div><i class="lz s1"></i>Acumulado ${money(curA[i])} <small>· el día ${money(d.actual?.venta || 0)}</small></div>` : proj ? `<div><i class="lz s1"></i>Proyección ${money(curP[i])}</div>` : ''}${hayB && curB[i] != null ? `<div><i class="lz sg"></i>Año anterior ${money(curB[i])}</div>` : ''}`; } });
  const hero = `<section class="panel in-hero"><div class="panel-pad">
      <span class="in-et">${parcial ? `Del ${dia1} al ${diaN} de ${esc(nomMesL)}` : `${esc(nomMesL[0].toUpperCase() + nomMesL.slice(1))} hasta el ${diaN}`} · ${esc(reg().nombre)}${reg().con_iva ? ' (con IVA)' : ''}</span>
      <div class="in-num"><span title="${money(mA)}">${mA >= 1e8 ? moneyCorto(mA) : money(mA)}</span>${mB > 0 ? varComp(t.mes, 'venta', { completo: t.mes.anterior.completo }) : ''}</div>
      <div class="in-sub">${mB > 0 ? `contra el 1 al ${diaN} de ${nomMesL} ${+mesK.slice(0, 4) - 1}, con los mismos locales${mK.nuevos.length ? `. Contando todos los locales, <b>${pctS(mA / mB - 1)}</b>` : ''}` : parcial ? 'El resto del mes todavía se está cargando' : 'todavía sin el año anterior para comparar'}</div>
      ${proj ? `<div class="in-proy"><div><span>Proyección de cierre del mes</span><b title="${money(proj)}">${proj >= 1e8 ? moneyCorto(proj) : money(proj)}</b><small>${esc(projComo)}${mesAntFull > 0 && completoAnt ? ` · ${nomMesL} ${+mesK.slice(0, 4) - 1} cerró en ${mesAntFull >= 1e8 ? moneyCorto(mesAntFull) : money(mesAntFull)}` : ''}</small></div>
        <div class="in-prog"><div class="bar"><i style="width:${Math.min(100, diaN / diasMes * 100).toFixed(1)}%"></i></div><span>Día ${diaN} de ${diasMes}</span></div></div>` : ''}
      ${gAcum}</div></section>`;
  // ---- Tarjetas del costado ----
  const tpM = ticketProm(t.mes.actual), tpMc = ticketProm(mK), tpMa = ticketProm(mK.antes);
  const doceOk = t.doce.actual.venta > 0;
  const lado = `<div class="in-lado">
      ${kpi(`Último día · ${esc(diaCorto(u))} ${esc(fechaLarga(u))}`, money(t.ayer.actual.venta), `${t.ayer.anterior?.venta ? varComp(t.ayer) + ' · ' : ''}${num(t.ayer.actual.tickets)} tickets`)}
      ${kpi(`Año ${u.slice(0, 4)}`, t.anio.actual.venta >= 1e8 ? moneyCorto(t.anio.actual.venta) : money(t.anio.actual.venta), t.anio.anterior.venta ? varComp(t.anio, 'venta', { completo: t.anio.anterior.completo }) : t.carga && t.carga.completo_desde > u.slice(0, 4) + '-01-01' ? 'todavía se está cargando' : 'sin comparable')}
      ${kpi('Ticket promedio del mes', money(tpM, { dec: 0 }), tpMa ? `${variacion(tpMc, tpMa)} · antes ${money(tpMa, { dec: 0 })}` : 'sin comparable')}
      ${kpi('Últimos 12 meses', doceOk ? (t.doce.actual.venta >= 1e8 ? moneyCorto(t.doce.actual.venta) : money(t.doce.actual.venta)) : '—', doceOk ? `${t.doce.anterior.venta ? varComp(t.doce, 'venta', { completo: t.doce.anterior.completo }) + ' · ' : ''}${esc(nomMes(t.doce.desde))} a ${esc(nomMes(t.doce.hasta))}` : 'Se completa cuando termine de cargarse el historial')}
    </div>`;
  // ---- Lo destacado del último día ----
  const ay = t.ayer.por_local || { actual: {}, anterior: {} };
  const fr = [];
  const conVenta = Object.entries(ay.actual || {}).filter(([, x]) => x?.venta > 0).sort((a, b) => b[1].venta - a[1].venta);
  const kAy = compDe(t.ayer);
  if (kAy.antes.venta > 0) { const v = kAy.venta / kAy.antes.venta - 1; fr.push([v >= 0 ? 'sube' : 'baja', `El ${esc(diaCorto(u))} ${esc(fechaLarga(u))} se vendió <b>${money(t.ayer.actual.venta)}</b>: <b>${pctS(v)}</b> contra el mismo día del año pasado, con los mismos locales.`]); }
  if (conVenta.length >= 3) fr.push(['estrella', `<b>${esc(conVenta[0][0])}</b> fue el local que más vendió ese día: <b>${money(conVenta[0][1].venta)}</b> en ${num(conVenta[0][1].tickets)} tickets.`]);
  const varAy = Object.entries(kAy.por).map(([l, [a, b]]) => ({ l, v: a / b - 1 })).sort((a, b) => b.v - a.v);
  if (varAy.length >= 4) {
    if (varAy[0].v > 0) fr.push(['sube', `<b>${esc(varAy[0].l)}</b> fue el que más creció: <b>${pctS(varAy[0].v)}</b>.`]);
    const ul = varAy[varAy.length - 1]; if (ul.v < 0) fr.push(['baja', `<b>${esc(ul.l)}</b> fue el que más cayó: <b>${pctS(ul.v)}</b>.`]);
  }
  const sinCierre = Object.keys(pl.actual || {}).filter(l => (pl.actual[l]?.venta || 0) > 0 && !(ay.actual?.[l]?.venta > 0));
  if (sinCierre.length) fr.push(['alerta', `<b>${num(sinCierre.length)} ${sinCierre.length === 1 ? 'local no tiene' : 'locales no tienen'}</b> venta cargada ese día: ${esc(sinCierre.slice(0, 4).join(', '))}${sinCierre.length > 4 ? ` y ${num(sinCierre.length - 4)} más` : ''}.`]);
  const nuevosMes = mK.nuevos.length;
  if (mis.b > 0 && mB > 0) fr.push(['chart', nuevosMes ? `En el mes, con los <b>mismos locales</b> se vende <b>${pctS(mis.a / mis.b - 1)}</b> que el año pasado; contando todos los locales, <b>${pctS(mA / mB - 1)}</b>.` : `En el mes se vende <b>${pctS(mis.a / mis.b - 1)}</b> que el año pasado, con los mismos locales.`]);
  const ICI = { sube: '▲', baja: '▼', estrella: ICO.analisis, alerta: '!', chart: ICO.chart };
  const destacado = fr.length ? `<section class="panel an-dest"><div class="panel-titulo"><h2>Lo destacado</h2><span class="tag-sec">${esc(diaCorto(u))} ${esc(fechaLarga(u))}</span></div><div class="panel-pad"><ul>${fr.map(([i, x]) => `<li><span class="an-ic ${i === 'sube' ? 'pos' : i === 'baja' ? 'neg' : i === 'alerta' ? 'warn' : ''}">${ICI[i] || ''}</span><span>${x}</span></li>`).join('')}</ul></div></section>` : '';
  // ---- Mejores y los que más caen en el mes ----
  const rk = Object.keys(pl.actual || {}).map(l => ({ l, a: pl.actual[l]?.venta || 0, b: nuevosM.has(l) ? 0 : pl.anterior?.[l]?.venta || 0, abrio: !(pl.anterior?.[l]?.venta > 0) })).filter(x => x.a > 0);
  const mejores = [...rk].sort((x, y) => y.a - x.a).slice(0, 5);
  const caen = rk.filter(x => x.b > 0).map(x => ({ ...x, v: x.a / x.b - 1 })).filter(x => x.v < 0).sort((x, y) => x.v - y.v).slice(0, 5);
  const filaR = (x, i, conVar) => `<div class="an-tf in-tf" data-local="${esc(x.l)}" data-ir="${esc(x.l)}" role="link" tabindex="0"><span class="an-pos ${i === 0 && !conVar ? 'oro' : ''}">${i + 1}</span><b>${esc(x.l)}</b><span class="num" title="${money(x.a)}">${x.a >= 1e7 ? moneyCorto(x.a) : money(x.a)}</span><span class="num">${x.b > 0 ? variacion(x.a, x.b, { chico: true, completo: t.mes.anterior.completo }) : `<span class="var nd chico">${mB > 0 && x.abrio ? 'nuevo' : 'sin comparable'}</span>`}</span></div>`;
  const rankings = rk.length >= 4 ? `<div class="dos in-rk">
      <div class="panel"><div class="panel-titulo"><h2>Los que más venden ${esc(enMes)}</h2></div><div class="panel-pad">${mejores.map((x, i) => filaR(x, i)).join('')}</div></div>
      <div class="panel"><div class="panel-titulo"><h2>Los que más caen ${esc(enMes)}</h2></div><div class="panel-pad">${caen.length ? caen.map((x, i) => filaR(x, i, true)).join('') : `<div class="vacio">${mB > 0 ? 'Ningún local vende menos que el año pasado.' : 'Hace falta el año anterior para comparar.'}</div>`}</div></div></div>` : '';
  // ---- Mes a mes y tabla completa (desplegable) ----
  const pm = t.meses.map(m => ({ etq: MESES_C[+m.mes.slice(5) - 1], largo: nomMes(m.mes, true) + (m.parcial ? ' (en curso)' : ''), a: m.actual, b: m.anterior, parcial: m.parcial }));
  const fuente = { ayer: t.ayer, mes: t.mes, anio: t.anio }[vista];
  const titulos = { ayer: `${diaCorto(u)} ${fechaLarga(u)}`, mes: `${nomMesL}, del 1 al ${diaN}`, anio: `${u.slice(0, 4)}, hasta el ${fechaLarga(u)}` };
  el.innerHTML = `${avisoConsultas()}<div class="encabezado"><div><h1>${saludo}${primerNombre ? ', ' + esc(primerNombre) : ''}</h1>
      <p>Ventas de ${esc(reg().nombre)}${reg().con_iva ? convertida() ? ' (con IVA, en USD con la cotización de cada día)' : ' (con IVA)' : ''} · último día cargado: <b>${esc(diaCorto(u))} ${esc(fechaLarga(u))}</b> · siempre contra las mismas fechas del año anterior</p></div></div>
    <div class="in-top">${hero}${lado}</div>
    ${destacado}
    ${rankings}
    <div class="panel" style="margin-top:16px"><div class="panel-titulo"><h2>Mes a mes · ${u.slice(0, 4)}</h2><a class="btn btn-chico" href="#/meses">Ver por local</a></div><div class="panel-pad">${grafico(pm)}</div></div>
    <details class="panel in-det" ${S.inicioTabla ? 'open' : ''}><summary><span>${ICO.chev}</span><b>Ver los ${num(t.locales.length)} locales</b><small>Venta, variación, tickets y participación de cada local</small></summary>
      <div class="panel-titulo"><h2>Por local · ${esc(titulos[vista])}</h2>
        <div class="seg seg-f" id="seg-vi" style="margin:0">${[['ayer', 'Último día'], ['mes', 'Mes'], ['anio', 'Año']].map(([k, x]) => `<button type="button" data-v="${k}" class="${vista === k ? 'on' : ''}">${x}</button>`).join('')}</div></div>
      ${tablaLocales(t.locales, fuente)}
      ${notaNuevos(fuente)}${fuente.anterior?.completo ? '' : '<p class="nota-tabla">* Al año anterior le faltan días en este período: la comparación es parcial.</p>'}</details>
    ${pieEnvio(t.envio)}`;
  conectarGrafico(el); conectarAn(el);
  $('.in-det', el).ontoggle = (e) => { S.inicioTabla = e.target.open; };
  $('#seg-vi').onclick = (e) => { const b = e.target.closest('[data-v]'); if (!b || b.dataset.v === S.vi) return; S.vi = b.dataset.v; S.inicioTabla = true; redibujarYa(() => vistaInicio(el)); };
}
// Un cambio que hace la persona (tocar un filtro) se dibuja en el acto, sin esperar, en el mismo lugar del scroll
async function redibujarYa(dibujar) { const y = window.scrollY; await dibujar(); filtrarLocales(); window.scrollTo(0, y); }
const pieEnvio = (e) => e ? `<p class="pie-envio">${e.origen === 'Shares' ? 'Datos actualizados desde Shares el' : 'Datos recibidos del reporte diario el'} ${esc(fmtFH(e.at))}</p>` : '';

// ---------------------------------------------------------------------------
//  FICHA DE UN LOCAL
// ---------------------------------------------------------------------------
const DIAS_SEM = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const diaSemIdx = (f) => (new Date(f + 'T12:00:00Z').getUTCDay() + 6) % 7;
async function vistaLocal(el, nombreCod) {
  const nombre = decodeURIComponent(nombreCod);
  const ruta = `/api/local?region=${S.region}&local=${encodeURIComponent(nombre)}`;
  // Si todavía no está guardada, se muestra el nombre del local en el acto (nunca la pantalla anterior congelada)
  if (!tieneGuardada(ruta)) el.innerHTML = `<div class="encabezado"><div><a class="volver" href="#/inicio">${ICO.back}Todos los locales</a><h1>${esc(nombre)}</h1><p>${esc(reg().nombre)}</p></div></div><div class="panel"><div class="vacio"><span class="cargando"></span></div></div>`;
  const r = await api(ruta);
  const u = r.ultimo_dia;
  const por = new Map(r.dias.map(d => [d.fecha, d]));
  const venta = (f) => por.get(f)?.venta ?? null;
  // Últimos 30 días, contra la misma fecha del año anterior
  const d30 = []; for (let i = 29; i >= 0; i--) { const f = sumarDiasF(u, -i), a = por.get(f), b = por.get(espejoF(f)); d30.push({ f, a, b }); }
  const p30 = d30.map(x => ({ etq: String(+x.f.slice(8)), largo: `${diaCorto(x.f)} ${fechaLarga(x.f)}`, a: x.a?.venta ?? null, ta: x.a?.tickets, b: x.b?.venta ?? null, largoB: x.b ? `${diaCorto(espejoF(x.f))} del año anterior` : '' }));
  const s30 = d30.reduce((s, x) => ({ a: s.a + (x.a?.venta || 0), b: s.b + (x.b?.venta || 0), ta: s.ta + (x.a?.tickets || 0) }), { a: 0, b: 0, ta: 0 });
  // Por día de la semana: promedio de las últimas 8 semanas (días con venta) contra las mismas semanas del año anterior
  const sem = DIAS_SEM.map(() => ({ a: 0, na: 0, b: 0, nb: 0, t: 0 }));
  for (let i = 0; i < 56; i++) {
    const f = sumarDiasF(u, -i), k = diaSemIdx(f), a = por.get(f), b = por.get(espejoF(f));
    if (a && a.venta > 0) { sem[k].a += a.venta; sem[k].na++; sem[k].t += a.tickets; }
    if (b && b.venta > 0) { sem[k].b += b.venta; sem[k].nb++; }
  }
  const psem = sem.map((x, k) => ({ etq: DIAS_SEM[k].slice(0, 3), largo: `${DIAS_SEM[k]} (promedio de las últimas 8 semanas)`, a: x.na ? x.a / x.na : null, ta: x.na ? x.t / x.na : null, b: x.nb ? x.b / x.nb : null }));
  const mejorSem = psem.reduce((m, x, k) => (x.a || 0) > (psem[m].a || 0) ? k : m, 0);
  // Mes a mes: los últimos 13 meses contra el mismo mes del año anterior
  const mm = new Map(r.meses.map(x => [x.mes, x]));
  const pm = r.meses.slice(-13).map(x => { const [y, mo] = x.mes.split('-'); const ant = mm.get(`${+y - 1}-${mo}`); return { etq: nomMes(x.mes), largo: nomMes(x.mes, true) + (x.mes === u.slice(0, 7) ? ' (en curso)' : ''), a: x.venta, ta: x.tickets, b: ant?.venta ?? null, parcial: x.mes === u.slice(0, 7) }; });
  // Récords (desde que hay datos en la app: últimos 400 días y 26 meses)
  const propios = r.dias.filter(d => d.fecha >= r.desde && d.venta > 0);
  const mejorDia = propios.reduce((m, d) => (!m || d.venta > m.venta ? d : m), null);
  const mesesCerrados = r.meses.filter(x => x.venta && x.mes !== u.slice(0, 7));
  const mejorMes = mesesCerrados.reduce((m, x) => (!m || x.venta > m.venta ? x : m), null);
  const cerrados = d30.filter(x => !x.a || !x.a.venta).length;
  const tpm = ticketProm(r.mes.actual), tpa = r.mes.anterior && !r.mes.sin_comparar ? ticketProm(r.mes.anterior) : null;
  const part = r.mes.total_region ? r.mes.actual.venta / r.mes.total_region : 0;
  el.innerHTML = `<div class="encabezado"><div><a class="volver" href="#/inicio">${ICO.back}Todos los locales</a><h1>${esc(nombre)}</h1>
      <p>${esc(reg().nombre)}${r.grupo ? ' · ' + esc(r.grupo.toLowerCase().replace(/s$/, '')) : ''} · último día cargado: <b>${esc(diaCorto(u))} ${esc(fechaLarga(u))}</b></p></div></div>
    <div class="kpis">
      ${kpi(`Mes en curso · ${esc(MESES_L[+u.slice(5, 7) - 1])}`, money(r.mes.actual.venta), `${variacion(r.mes.actual.venta, r.mes.sin_comparar ? null : r.mes.anterior?.venta)} · ${num(r.mes.actual.tickets)} tickets`, { clase: 'pista' })}
      ${kpi(`Último día · ${esc(fechaLarga(u))}`, money(r.ayer.actual.venta), `${variacion(r.ayer.actual.venta, r.ayer.sin_comparar ? null : r.ayer.anterior?.venta)} · ${num(r.ayer.actual.tickets)} tickets`)}
      ${kpi(`Año ${u.slice(0, 4)}`, money(r.anio.actual.venta), variacion(r.anio.actual.venta, r.anio.sin_comparar ? null : r.anio.anterior?.venta))}
      ${kpi('Ticket promedio del mes', money(tpm, { dec: 2 }), tpa ? `${variacion(tpm, tpa)} · antes ${money(tpa, { dec: 2 })}` : 'sin comparable')}
      ${kpi('Puesto en el mes', r.mes.puesto ? `${r.mes.puesto}º <small>de ${r.mes.de}</small>` : '—', `${(part * 100).toLocaleString('es-AR', { maximumFractionDigits: 1 })}% de la venta de ${esc(reg().nombre)} · en el año, ${r.anio.puesto || '—'}º`)}
    </div>
    <div class="panel" style="margin-bottom:16px"><div class="panel-titulo"><h2>Últimos 30 días</h2>
        <span class="ayuda">${money(s30.a)} · ${variacion(s30.a, s30.b, { chico: true })} · ${num(s30.ta)} tickets${cerrados ? ` · ${cerrados} día${cerrados > 1 ? 's' : ''} sin venta` : ''}</span></div>
      <div class="panel-pad">${grafico(p30, { etiquetaCada: 3 })}</div></div>
    <div class="dos">
      <div class="panel"><div class="panel-titulo"><h2>Por día de la semana</h2><span class="ayuda">Promedio de las últimas 8 semanas</span></div>
        <div class="panel-pad">${grafico(psem)}<p class="nota-graf">El mejor día es el <b>${DIAS_SEM[mejorSem]}</b>${psem[mejorSem].a ? `: vende en promedio ${money(psem[mejorSem].a)}` : ''}.</p></div></div>
      <div class="panel"><div class="panel-titulo"><h2>Mes a mes</h2><span class="ayuda">Últimos 13 meses</span></div><div class="panel-pad">${grafico(pm)}</div></div>
    </div>
    <div class="dos" style="margin-top:16px">
      <div class="panel"><div class="panel-titulo"><h2>Día por día</h2><span class="ayuda">Últimos 14 días</span></div>
        <div class="tabla-wrap"><table class="t-locales"><thead><tr><th>Fecha</th><th class="num">Venta</th><th class="num">vs. año anterior</th><th class="num col-tk">Tickets</th><th class="num col-tk">Ticket prom.</th></tr></thead>
        <tbody>${d30.slice(-14).reverse().map(x => `<tr${x.a && x.a.venta ? '' : ' class="subt"'}><td><b>${esc(diaCorto(x.f))} ${esc(fmtFC(x.f))}</b></td><td class="num">${x.a && x.a.venta ? money(x.a.venta) : 'Sin venta'}</td>
          <td class="num">${x.a && x.a.venta ? variacion(x.a.venta, x.b?.venta, { chico: true }) : ''}</td><td class="num col-tk">${x.a ? num(x.a.tickets) : '—'}</td><td class="num col-tk">${money(ticketProm(x.a), { dec: 2 })}</td></tr>`).join('')}</tbody></table></div></div>
      <div class="panel"><div class="panel-titulo"><h2>Récords</h2><span class="ayuda">Desde que hay datos</span></div><div class="panel-pad recs">
        ${mejorDia ? `<div><small>Mejor día</small><b>${money(mejorDia.venta)}</b><span>${esc(diaCorto(mejorDia.fecha))} ${esc(fechaLarga(mejorDia.fecha))} · ${num(mejorDia.tickets)} tickets</span></div>` : ''}
        ${mejorMes ? `<div><small>Mejor mes</small><b>${money(mejorMes.venta)}</b><span>${esc(nomMes(mejorMes.mes, true))} · ${num(mejorMes.tickets)} tickets</span></div>` : ''}
        <div><small>Ticket promedio del año</small><b>${money(ticketProm(r.anio.actual), { dec: 2 })}</b><span>${r.anio.anterior && !r.anio.sin_comparar ? `antes ${money(ticketProm(r.anio.anterior), { dec: 2 })}` : 'sin comparable'}</span></div>
        <div><small>Tickets en el año</small><b>${num(r.anio.actual.tickets)}</b><span>${r.anio.anterior && !r.anio.sin_comparar ? variacion(r.anio.actual.tickets, r.anio.anterior.tickets, { chico: true }) : 'sin comparable'}</span></div>
      </div></div>
    </div>`;
  conectarGrafico(el);
}

// ---------------------------------------------------------------------------
//  COMPARAR PERÍODOS
// ---------------------------------------------------------------------------
function inicioSemanaF(s) { const d = new Date(s + 'T12:00:00Z'); const w = (d.getUTCDay() + 6) % 7; return sumarDiasF(s, -w); }
function finMes(k) { const [y, m] = k.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); }
function presetRango(p, ult) {
  const u = ult || diaAR(-1);
  if (p === 'ayer') return [u, u];
  if (p === '7') return [sumarDiasF(u, -6), u];
  if (p === 'sem') return [inicioSemanaF(u), u];
  if (p === 'semant') { const i = sumarDiasF(inicioSemanaF(u), -7); return [i, sumarDiasF(i, 6)]; }
  if (p === 'mes') return [u.slice(0, 7) + '-01', u];
  if (p === 'mesant') { const d = new Date(Date.UTC(+u.slice(0, 4), +u.slice(5, 7) - 2, 1)).toISOString().slice(0, 7); return [d + '-01', finMes(d)]; }
  if (p === 'anio') return [u.slice(0, 4) + '-01-01', u];
  return null;
}
const PRESETS = [['ayer', 'Último día'], ['7', '7 días'], ['sem', 'Esta semana'], ['semant', 'Semana pasada'], ['mes', 'Este mes'], ['mesant', 'Mes pasado'], ['anio', 'Este año']];
function filtrosPeriodo() { const [d, h] = presetRango('mesant', S.ultimo[S.region]); return { preset: 'mesant', desde: d, hasta: h }; }
const urlPeriodo = (P) => `/api/periodo?region=${S.region}&desde=${P.desde}&hasta=${P.hasta}`;

async function vistaPeriodo(el) {
  if (!S.fp || S.fp.region !== S.region) S.fp = { ...filtrosPeriodo(), region: S.region };
  const P = S.fp;
  el.innerHTML = `<div class="encabezado"><div><h1>Comparar períodos</h1><p>Elegí un rango y se compara automáticamente contra las mismas fechas del año anterior.</p></div>
      <div class="acciones"><button class="btn" id="b-csv">${ICO.download}Bajar a Excel</button></div></div>
    <div class="panel" style="margin-bottom:16px"><div class="filtros">
      <div class="seg seg-f" id="presets" style="margin:0">${PRESETS.map(([v, x]) => `<button type="button" data-p="${v}" class="${P.preset === v ? 'on' : ''}">${x}</button>`).join('')}</div>
      <div class="campo"><label for="p-d">Desde</label><input type="date" id="p-d" value="${esc(P.desde)}" required></div>
      <div class="campo"><label for="p-h">Hasta</label><input type="date" id="p-h" value="${esc(P.hasta)}" required></div>
    </div></div>
    <div id="per"><div class="vacio"><span class="cargando"></span></div></div>`;
  let datos = null;
  const cargar = async () => {
    const r = await api(urlPeriodo(P));
    if (P !== S.fp) return;
    datos = r; if (r.ultimo_dia) S.ultimo[S.region] = r.ultimo_dia;
    pintar();
  };
  const pintar = () => {
    const r = datos, a = $('#per');
    const tpa = ticketProm(r.actual), kP = compDe(r), tpc = ticketProm(kP), tpb = ticketProm(kP.antes);
    const n = r.diario.length;
    const pts = n <= 62
      ? r.diario.map(d => ({ etq: n <= 16 ? `${diaCorto(d.fecha)} ${+d.fecha.slice(8)}` : String(+d.fecha.slice(8)), largo: `${diaCorto(d.fecha)} ${fechaLarga(d.fecha)}`, a: d.actual?.venta ?? null, ta: d.actual?.tickets, b: d.anterior?.venta ?? null }))
      : agruparPorMes(r.diario);
    const faltan = r.actual.esperados - r.actual.dias;
    a.innerHTML = `<h2 class="titular">${esc(rangoTxt(r.desde, r.hasta))} <span class="muted">vs. ${esc(rangoTxt(r.desde_ant, r.hasta_ant))}</span></h2>
      ${faltan > 0 ? `<p class="txt-warn small">${faltan === r.actual.esperados ? 'No hay ventas cargadas en este rango.' : `Faltan ${faltan} día${faltan > 1 ? 's' : ''} del rango (todavía no llegaron o el robot no los mandó).`}</p>` : ''}
      <div class="kpis">
        ${kpi('Venta', money(r.actual.venta), `${varComp(r, 'venta', { completo: r.anterior.completo })} · antes ${money(r.anterior.venta)}`, { clase: 'pista' })}
        ${kpi('Tickets', num(r.actual.tickets), `${varComp(r, 'tickets', { completo: r.anterior.completo })} · antes ${num(r.anterior.tickets)}`)}
        ${kpi('Ticket promedio', money(tpa, { dec: 2 }), tpb ? `${variacion(tpc, tpb)} · antes ${money(tpb, { dec: 2 })}` : 'sin comparable')}
        ${kpi('Venta por día', money(r.actual.dias ? r.actual.venta / r.actual.dias : null), `${r.actual.dias} día${r.actual.dias === 1 ? '' : 's'} con ventas`)}
      </div>
      <div class="panel" style="margin-bottom:16px"><div class="panel-titulo"><h2>Por local</h2></div>
        ${tablaLocales(r.locales, r)}
        ${notaNuevos(r)}${r.anterior.completo ? '' : '<p class="nota-tabla">* Al año anterior le faltan días en este período: la comparación es parcial.</p>'}</div>
      <div class="panel"><div class="panel-titulo"><h2>${n <= 62 ? 'Día a día' : 'Mes a mes'}</h2></div><div class="panel-pad">${grafico(pts, { etiquetaCada: n > 31 && n <= 62 ? 4 : n > 16 && n <= 62 ? 2 : 1 })}</div></div>`;
    conectarGrafico(a);
    filtrarLocales();
  };
  const elegir = (preset) => {
    const rg = presetRango(preset, S.ultimo[S.region]);
    S.fp = { region: S.region, preset, desde: rg[0], hasta: rg[1] };
    router();
  };
  $('#presets').onclick = (e) => { const b = e.target.closest('[data-p]'); if (b) elegir(b.dataset.p); };
  ['#p-d', '#p-h'].forEach(s => $(s).onchange = () => {
    const d = $('#p-d').value, h = $('#p-h').value;
    if (!d || !h) return;
    if (d > h) return toast('“Desde” tiene que ser antes que “Hasta”', true);
    S.fp = { region: S.region, preset: '', desde: d, hasta: h };
    router();
  });
  $('#b-csv').onclick = (e) => conBoton(e.currentTarget, () => exportarPeriodo(datos));
  await cargar();
}
function agruparPorMes(diario) {
  const m = new Map();
  for (const d of diario) {
    const k = d.fecha.slice(0, 7), x = m.get(k) || { etq: nomMes(k), largo: nomMes(k, true), a: null, b: null, ta: 0 };
    if (d.actual) { x.a = (x.a || 0) + d.actual.venta; x.ta += d.actual.tickets; }
    if (d.anterior) x.b = (x.b || 0) + d.anterior.venta;
    m.set(k, x);
  }
  return [...m.values()];
}

// ---------------------------------------------------------------------------
//  MES A MES (por local)
// ---------------------------------------------------------------------------
const urlMeses = (region = S.region) => `/api/meses?region=${region}`;
// ===========================================================================
//  1.9.0: MES A MES — la ola (locales de siempre y aperturas), el mosaico (todos los locales) y la carrera (ranking).
//  La medida elegida arriba (venta, tickets o ticket promedio) manda en las tres vistas. Estado en S.m2: se conserva al actualizar por detrás.
// ===========================================================================
const MM_MED = [['venta', 'Venta'], ['tickets', 'Tickets'], ['ticket', 'Ticket promedio']];
const estMeses = () => { if (!S.m2 || S.m2.region !== S.region) S.m2 = { met: 'venta', vista: 'ola', color: 'var', orden: 'venta', tipo: '', q: '', ...(S.m2 ? { met: S.m2.met, vista: S.m2.vista, color: S.m2.color } : {}), region: S.region, i: null, sel: null, car: null }; return S.m2; };
const medida = (x, met) => !x || (!x.v && !x.t) ? null : met === 'venta' ? x.v : met === 'tickets' ? x.t : x.t ? x.v / x.t : null;
// Una medida escrita entera ("$ 16.903 M") o corta para un cuadrito ("375"); div es la escala de la región
const txtMed = (v, met) => v == null ? '—' : met === 'tickets' ? num(v) : met === 'ticket' ? money(v, { dec: v < 1000 ? 2 : 0 }) : dinero(v);
const escalaMed = (mx) => mx >= 1e7 ? [1e6, 'millones'] : mx >= 1e4 ? [1e3, 'miles'] : [1, ''];
function datosMeses(r) {
  const n = r.meses.length, N = n * 2, parcial = !!r.meses[n - 1]?.parcial, grupo = Object.fromEntries(r.locales.map(l => [l.local, l.grupo || ''])), M = new Map();
  const de = (l) => { if (!M.has(l)) M.set(l, { n: l, g: grupo[l] || '', v: Array(N).fill(0), t: Array(N).fill(0), pv: 0, pt: 0 }); return M.get(l); };
  r.locales.forEach(l => de(l.local));
  r.meses.forEach((m, k) => [['anterior', k], ['actual', n + k]].forEach(([c, i]) => Object.entries(m[c] || {}).forEach(([l, x]) => { const o = de(l); o.v[i] += x.venta; o.t[i] += x.tickets; })));
  const u = r.meses[n - 1], dias = parcial ? +String(r.ultimo_dia).slice(8) : 0, largo = u ? +finDeMesF(u.mes).slice(8) : 30;
  // Mes en curso: se compara contra los mismos días del año anterior (lo manda la API); si no está el detalle por día, contra la parte proporcional
  if (parcial) for (const o of M.values()) { const a = u.anterior_tramo ? u.anterior_tramo[o.n] : null; o.pv = u.anterior_tramo ? a?.venta || 0 : o.v[n - 1] * dias / largo; o.pt = u.anterior_tramo ? a?.tickets || 0 : o.t[n - 1] * dias / largo; }
  const ls = [...M.values()].filter(o => o.v.some(x => x > 0)); ls.forEach(o => { o.s = o.v.findIndex(x => x > 0); });
  const s0 = ls.length ? Math.min(...ls.map(o => o.s)) : 0;
  const claves = [...r.meses.map(m => `${+m.mes.slice(0, 4) - 1}${m.mes.slice(4)}`), ...r.meses.map(m => m.mes)];
  const suma = (xs, i) => xs.reduce((a, o) => ({ v: a.v + o.v[i], t: a.t + o.t[i] }), { v: 0, t: 0 });
  const previo = (o, i) => i < n ? null : i === N - 1 && parcial ? { v: o.pv, t: o.pt } : { v: o.v[i - n], t: o.t[i - n] };
  const sumaPrev = (xs, i) => i < n || !ls.some(o => o.v[i - n] > 0) ? null : xs.reduce((a, o) => { const p = previo(o, i); return { v: a.v + p.v, t: a.t + p.t }; }, { v: 0, t: 0 });
  const anio = claves[0]?.slice(5) === '01', corto = (k) => nomMes(claves[k]);
  const grupos = [{ k: 'a', t: 'Los de siempre', xs: ls.filter(o => o.s === s0) }, { k: 'b', t: anio ? 'Abrieron en ' + claves[0].slice(0, 4) : `Abrieron hasta ${corto(n - 1)}`, xs: ls.filter(o => o.s > s0 && o.s < n) }, { k: 'c', t: anio ? 'Abrieron en ' + claves[n].slice(0, 4) : `Abrieron desde ${corto(n)}`, xs: ls.filter(o => o.s > s0 && o.s >= n) }].filter((g, i) => !i || g.xs.length);
  // Variación de un local: solo si el mes de referencia fue completo (no el de su apertura)
  const vari = (o, i, met) => { const p = previo(o, i); if (!p || !(p.v > 0) || !(o.v[i] > 0) || p.v < o.v[i] * COMP_MIN || (o.s > s0 && i - n === o.s)) return null; const a = medida({ v: o.v[i], t: o.t[i] }, met), b = medida(p, met); return a != null && b ? a / b - 1 : null; };
  return { n, N, parcial, dias, largo, ls, s0, claves, suma, sumaPrev, previo, grupos, vari, uDia: r.ultimo_dia, val: (o, i, met) => medida({ v: o.v[i], t: o.t[i] }, met) };
}
const pctM = (v) => pctN(v) + (v >= 0 ? ' más' : ' menos');
const nomMesMay = (k) => { const t = nomMes(k, true).replace(' ', ' de '); return t[0].toUpperCase() + t.slice(1); };
let relojMeses = null;
async function vistaMeses(el) {
  clearInterval(relojMeses);
  const r = await api(urlMeses()), E = estMeses(), D = datosMeses(r);
  if (!D.ls.length) { el.innerHTML = `<div class="encabezado"><div><h1>Mes a mes</h1></div></div><div class="panel"><div class="vacio"><span class="grande">Todavía no hay ventas de ${esc(reg().nombre)}</span></div></div>`; return; }
  if (E.i == null || E.i < D.s0 || E.i >= D.N) E.i = D.parcial && D.N - 2 >= D.s0 ? D.N - 2 : D.N - 1;
  const hayCarrera = D.ls.filter(o => o.v[D.N - 1] > 0).length > 2; if (!hayCarrera) E.vista = 'ola';
  el.innerHTML = `<div class="encabezado"><div><h1>Mes a mes</h1><p>Venta, tickets y ticket promedio de ${esc(reg().nombre)}, mes por mes y local por local${notaIva()}.</p></div>
      <div class="acciones">${hayCarrera ? `<div class="seg seg-f mm-vista" id="mm-vista"><button type="button" data-v="ola" class="${E.vista === 'ola' ? 'on' : ''}">Evolución</button><button type="button" data-v="car" class="${E.vista === 'car' ? 'on' : ''}">Carrera</button></div>` : ''}<button class="btn" id="b-csv">${ICO.download}Bajar a Excel</button></div></div>
    <section class="panel mm-cab"><div class="mm-mes"><h2 id="mm-nom"></h2><p id="mm-frase"></p></div><div class="mm-kpis" id="mm-kpis" role="group" aria-label="Elegir la medida"></div></section><div id="mm-c"></div>`;
  const c = $('#mm-c', el), prop = D.ls.map(o => o.n);
  const cab = () => {
    const i = E.i, T = D.suma(D.ls, i), P = D.sumaPrev(D.ls, i), ab = D.ls.filter(o => o.s === i && o.s > D.s0).map(o => o.n), enCurso = D.parcial && i === D.N - 1;
    // Todo de alto fijo: al pasar el mouse por la ola cambian los números, nunca el lugar de las cosas
    $('#mm-nom', el).textContent = nomMesMay(D.claves[i]);
    $('#mm-frase', el).textContent = !P ? 'Sin año anterior para comparar' : enCurso ? `Contra los mismos ${D.dias} días de ${D.claves[i].slice(0, 4) - 1}` : `Contra ${nomMes(D.claves[i - D.n], true).replace(' ', ' de ')}`;
    const pa = $('#mm-abr', el); if (pa) { const t = ab.length ? `${ab.length === 1 ? 'Empezó a vender' : 'Empezaron a vender'} ${listaY(ab)}.` : i === D.s0 ? 'Primer mes cargado.' : 'Ningún local empezó a vender este mes.'; pa.textContent = t; pa.title = t; }
    $('#mm-kpis', el).innerHTML = MM_MED.map(([k, t]) => { const a = medida(T, k), b = medida(P, k), d = a != null && b ? a / b - 1 : null;
      return `<button type="button" data-k="${k}" class="${E.met === k ? 'on' : ''}" aria-pressed="${E.met === k}"><span>${t}</span><strong>${txtMed(a, k)}</strong><small class="${d == null ? '' : d < 0 ? 'men' : 'mas'}">${d == null ? 'Sin dato' : pctM(d)}</small></button>`; }).join('');
  };
  $('#mm-kpis', el).onclick = (e) => { const b = e.target.closest('[data-k]'); if (!b || b.dataset.k === E.met) return; E.met = b.dataset.k; cab(); cuerpo(); };
  const v = $('#mm-vista', el); if (v) v.onclick = (e) => { const b = e.target.closest('[data-v]'); if (!b || b.dataset.v === E.vista) return; E.vista = b.dataset.v; $$('button', v).forEach(x => x.classList.toggle('on', x === b)); clearInterval(relojMeses); cuerpo(); };
  const cuerpo = () => { clearInterval(relojMeses); if (E.vista === 'car') verCarrera(c, D, E); else verOla(c, D, E, cab); filtrarLocales(); };
  cab(); cuerpo();
  $('#b-csv').onclick = () => exportarMeses(r, prop);
}
const alAncho = (nodo, f) => { let w = 0; const g = () => { const x = Math.round(nodo.clientWidth); if (x && x !== w) { w = x; f(x); } }; g(); if (window.ResizeObserver) { const o = new ResizeObserver(() => nodo.isConnected ? g() : o.disconnect()); o.observe(nodo); } };
// ---- La ola y el mosaico ----
function verOla(c, D, E, cab) {
  const { met } = E, nomMed = { venta: 'La venta', tickets: 'Los tickets', ticket: 'El ticket promedio' }[met];
  c.innerHTML = `<section class="panel mm-ola"><div class="cl-tit con"><div><h2>${nomMed}, ${met === 'ticket' ? 'grupo por grupo' : 'separad' + (met === 'venta' ? 'a' : 'os') + ' por antigüedad del local'}</h2><p>${met === 'ticket' ? 'El promedio no se suma: cada línea es un grupo y la negra, el total.' : 'De dónde sale el total de cada mes.'} Los círculos indican cuántos locales empezaron a vender ese mes.</p></div><button type="button" class="btn" id="mm-play">Ver la película</button></div>
      <div class="mm-capas" id="mm-capas"></div><div class="mm-des"><div class="mm-lienzo" id="mm-lienzo"></div><div class="mm-meses" id="mm-meses">${D.claves.map((k, i) => `<button type="button" data-i="${i}" ${i < D.s0 ? 'disabled' : ''} aria-label="${esc(nomMes(k, true))}">${MESES_C[+k.slice(5) - 1]}<small>${k.slice(2, 4)}</small></button>`).join('')}</div></div><p class="mm-abr" id="mm-abr"></p></section>
    <section class="panel mm-mos" id="mm-mos"></section>`;
  const lz = $('#mm-lienzo', c), H = 320, base = 312; let W = 0;
  const serie = (xs) => D.claves.map((_, i) => medida(D.suma(xs, i), met) || 0), tot = serie(D.ls), ac = [];
  if (met !== 'ticket') D.grupos.forEach((g, k) => { const s = serie(g.xs); ac.push(s.map((x, i) => x + (k ? ac[k - 1][i] : 0))); });
  const ind = met === 'ticket' ? D.grupos.map(g => serie(g.xs)) : [], pos = [...tot, ...ind.flat()].filter(x => x > 0), mx = Math.max(...pos) * 1.12, mn = met === 'ticket' ? Math.min(...pos) * 0.85 : 0;
  const X = (i) => (i + 0.5) * W / D.N, Y = (x) => base - (x - mn) / (mx - mn || 1) * (base - 12);
  const curva = (a, d, h, ini) => { let s = ''; const p = Math.sign(h - d) || 1; for (let i = d; p > 0 ? i <= h : i >= h; i += p) { const m = (X(i) + X(i - p)) / 2; s += i === d ? `${ini}${X(i).toFixed(1)} ${Y(a[i]).toFixed(1)}` : `C${m.toFixed(1)} ${Y(a[i - p]).toFixed(1)} ${m.toFixed(1)} ${Y(a[i]).toFixed(1)} ${X(i).toFixed(1)} ${Y(a[i]).toFixed(1)}`; } return s; };
  const tramo = (a) => { let s = '', ab = false; for (let i = D.s0; i < D.N; i++) { if (!(a[i] > 0)) { ab = false; continue; } if (!ab) s += `M${X(i).toFixed(1)} ${Y(a[i]).toFixed(1)}`; else { const m = ((X(i) + X(i - 1)) / 2).toFixed(1); s += `C${m} ${Y(a[i - 1]).toFixed(1)} ${m} ${Y(a[i]).toFixed(1)} ${X(i).toFixed(1)} ${Y(a[i]).toFixed(1)}`; } ab = true; } return s; };
  const dibujar = () => {
    const paso = [1, 2, 2.5, 5, 10].map(q => q * 10 ** Math.floor(Math.log10((mx - mn) / 3))).find(q => (mx - mn) / q <= 4) || (mx - mn) / 3;
    let s = ''; for (let g = Math.ceil((mn || paso) / paso) * paso; g < mx * 0.97; g += paso) s += `<path class="g-grid" d="M0 ${Y(g).toFixed(1)}H${W}"/><text class="g-eje mm-eje" x="2" y="${(Y(g) - 5).toFixed(1)}">${esc(txtMed(g, met))}</text>`;
    const ult = D.N - 1;
    if (met === 'ticket') { D.grupos.forEach((g, k) => { s += `<path class="mm-l mm-${g.k}" d="${tramo(ind[k])}"/>`; }); s += `<path class="mm-l mm-tot" d="${tramo(tot)}"/>`; }
    else D.grupos.forEach((g, k) => { s += `<path class="mm-p mm-${g.k}" d="${curva(ac[k], D.s0, ult, 'M')}${k ? curva(ac[k - 1], ult, D.s0, 'L') : `L${X(ult).toFixed(1)} ${base}L${X(D.s0).toFixed(1)} ${base}`}Z"/>`; });
    for (let i = D.s0 + 1; i < D.N; i++) { const q = D.ls.filter(o => o.s === i); if (q.length) { const y = Math.max(13, Y(Math.max(tot[i], ...ind.map(a => a[i]))) - 19); s += `<g class="mm-pin"><title>${esc(q.map(o => o.n).join(', '))}</title><circle cx="${X(i).toFixed(1)}" cy="${y.toFixed(1)}" r="11"/><text x="${X(i).toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="middle">${q.length}</text></g>`; } }
    lz.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(nomMed)} de ${esc(nomMes(D.claves[D.s0], true))} a ${esc(nomMes(D.claves[ult], true))}">${s}<line class="mm-cur" y2="${base}"/><circle class="mm-cp" r="6"/></svg>`;
    cursor();
  };
  const cursor = () => {
    const i = E.i, l = $('.mm-cur', lz), p = $('.mm-cp', lz); if (!l) return;
    l.setAttribute('x1', X(i)); l.setAttribute('x2', X(i)); l.setAttribute('y1', Y(tot[i])); p.setAttribute('cx', X(i)); p.setAttribute('cy', Y(tot[i]));
    $$('#mm-meses button', c).forEach((b, k) => { b.classList.toggle('on', k === i); b.setAttribute('aria-pressed', k === i); });
    const T = tot[i], bm = medida(D.suma(D.grupos[0].xs, i), met);
    $('#mm-capas', c).innerHTML = D.grupos.map((g, k) => { const a = medida(D.suma(g.xs, i), met), pr = k ? null : medida(D.sumaPrev(g.xs, i), met), d = a != null && pr ? a / pr - 1 : null;
      const nota = a == null ? 'Todavía ninguno.' : !k ? (d == null ? `${num(g.xs.length)} ${g.xs.length === 1 ? 'local' : 'locales'}` : `${pctM(d)} que un año antes.`) : met === 'ticket' ? (bm ? `${pctM(a / bm - 1)} que los de siempre.` : '') : `${pctN(a / T)} del total del mes.`;
      return `<div class="mm-g mm-${g.k}"><span>${esc(g.t)}</span><strong>${txtMed(a, met)}</strong><small>${nota}</small></div>`; }).join('');
  };
  const elegir = (i) => { if (i === E.i || i < D.s0 || i >= D.N) return; E.i = i; cab(); cursor(); };
  alAncho(lz, (w) => { W = w; dibujar(); }); cab();
  const des = $('.mm-des', c); des.scrollLeft = des.scrollWidth;
  const parar = () => { clearInterval(relojMeses); relojMeses = null; const b = $('#mm-play', c); if (b) b.textContent = 'Ver la película'; };
  const en = (e) => { parar(); elegir(Math.floor((e.clientX - lz.getBoundingClientRect().left) / (W / D.N))); };
  lz.onpointermove = (e) => { if (e.pointerType === 'mouse' && !relojMeses) en(e); }; lz.onclick = en;
  $('#mm-meses', c).onclick = (e) => { const b = e.target.closest('[data-i]'); if (b) { parar(); elegir(+b.dataset.i); } };
  $('#mm-play', c).onclick = (e) => { if (relojMeses) return parar(); e.currentTarget.textContent = 'Pausar'; elegir(D.s0);
    relojMeses = setInterval(() => { if (!lz.isConnected) return clearInterval(relojMeses); if (E.i >= D.N - 1) return parar(); elegir(E.i + 1); const b = $(`#mm-meses [data-i="${E.i}"]`, c); if (des.scrollWidth > des.clientWidth) des.scrollLeft = b.offsetLeft - des.clientWidth / 2; }, 650); };
  verMosaico($('#mm-mos', c), D, E);
}
const COL_VAR = (v) => v == null ? 'sn' : v >= 0.4 ? 'm3' : v >= 0.15 ? 'm2' : v >= 0.03 ? 'm1' : v > -0.03 ? 'ig' : v > -0.15 ? 'p1' : 'p2';
const COL_MEJ = (v) => v >= 0.92 ? 'm3' : v >= 0.75 ? 'm2' : v >= 0.5 ? 'm1' : 'ig';
function verMosaico(c, D, E) {
  const { met } = E, u = D.N - 1, ref = D.parcial ? u - 1 : u, hayTipos = new Set(D.ls.map(o => o.g).filter(Boolean)).size > 1;
  const val = (o, i) => o.v[i] > 0 ? D.val(o, i, met) : null, ritmo = (o, i) => { const x = val(o, i); return x == null ? null : i === u && D.parcial && met !== 'ticket' ? x / D.dias * D.largo : x; };
  const [div, uni] = escalaMed(Math.max(...D.ls.map(o => val(o, ref) || 0))), corto = (x) => { const q = x / div; return q.toLocaleString('es-AR', { maximumFractionDigits: q < 100 && div > 1 || q < 100 && met === 'ticket' ? 1 : 0 }); };
  const act = D.ls.filter(o => o.v.slice(D.n).some(x => x > 0));
  c.innerHTML = `<div class="cl-tit con"><div><h2>Todos los locales de un vistazo</h2><p id="mo-sub"></p></div><div class="seg seg-f" id="mo-col">${[['var', 'Contra el año anterior'], ['mejor', 'Contra su mejor mes'], ['num', 'Números']].map(([k, t]) => `<button type="button" data-k="${k}">${t}</button>`).join('')}</div></div>
    <div class="mo-filtros">${act.length > 12 ? `<label class="tl-buscar">${ICO.search}<input type="search" id="mo-q" placeholder="Buscar local" aria-label="Buscar local" value="${esc(E.q)}"></label>` : ''}${hayTipos ? `<div class="seg seg-f" id="mo-tipo">${TIPOS_LOC.map(([k, t]) => `<button type="button" data-t="${k}">${t}</button>`).join('')}</div>` : ''}
      <div class="seg seg-f" id="mo-orden" role="group" aria-label="Orden">${[['venta', { venta: 'Mayor venta', tickets: 'Más tickets', ticket: 'Mayor promedio' }[met]], ['sube', 'Más crecen'], ['baja', 'Más caen'], ['nombre', 'A a Z']].map(([k, t]) => `<button type="button" data-o="${k}">${t}</button>`).join('')}</div></div>
    <div class="mo-det" id="mo-det"></div><div class="mo-g" id="mo-g"></div><div class="mo-ley" id="mo-ley"></div>`;
  let cols = 0;
  const lista = () => { const q = sinTilde(E.q), xs = act.filter(o => (!E.tipo || o.g === E.tipo) && (!q || sinTilde(o.n).includes(q))), k = { venta: o => -(val(o, ref) || 0), sube: o => { const w = D.vari(o, u, met); return w == null ? 1e9 : -w; }, baja: o => { const w = D.vari(o, u, met); return w == null ? 1e9 : w; } }[E.orden];
    return k ? xs.map(o => [k(o), o]).sort((a, b) => a[0] - b[0]).map(x => x[1]) : xs.sort((a, b) => a.n.localeCompare(b.n, 'es')); };
  const cabeza = `<div class="mo-f mo-h"><span></span>${D.claves.slice(D.n).map(k => `<span>${MESES_C[+k.slice(5) - 1]}</span>`).join('')}</div>`;
  const pintar = () => {
    $$('#mo-col button', c).forEach(b => b.classList.toggle('on', b.dataset.k === E.color)); $$('#mo-tipo button', c).forEach(b => b.classList.toggle('on', b.dataset.t === E.tipo)); $$('#mo-orden button', c).forEach(b => b.classList.toggle('on', b.dataset.o === E.orden));
    $('#mo-sub', c).textContent = { var: 'Porcentaje de cada mes contra el mismo mes del año anterior.', mejor: 'Cada mes como porcentaje del mejor mes de ese local.', num: `${{ venta: 'Venta en ' + nomMoneda(), tickets: 'Tickets', ticket: 'Ticket promedio en ' + nomMoneda() }[met]}${uni ? `, en ${uni}` : ''}. El color es la variación contra el año anterior.` }[E.color] + (D.parcial ? ` ${nomMesMay(D.claves[u]).split(' ')[0]} va hasta el ${D.dias}${E.color === 'num' ? '' : E.color === 'var' ? ' y se compara con los mismos días' : met === 'ticket' ? '' : ' y se proyecta a mes completo'}.` : '');
    const xs = lista(), alto = Math.ceil(xs.length / cols);
    const fila = (o) => { const mej = Math.max(...D.claves.slice(D.n).map((_, j) => ritmo(o, D.n + j) || 0));
      return `<div class="mo-f" data-local="${esc(o.n)}"><a href="#/local/${encodeURIComponent(o.n)}" title="Ver el detalle de ${esc(o.n)}">${esc(o.n)}</a>${D.claves.slice(D.n).map((_, j) => { const i = D.n + j, x = val(o, i); if (x == null) return '<i></i>'; const w = E.color === 'mejor' ? ritmo(o, i) / mej : D.vari(o, i, met);
        const t = E.color === 'num' ? corto(x) : E.color === 'mejor' ? Math.round(w * 100) : w == null ? '' : w > 2 ? '>200' : (Math.round(w * 100) > 0 ? '+' : Math.round(w * 100) < 0 ? '−' : '') + Math.abs(Math.round(w * 100));
        return `<button type="button" class="${E.color === 'mejor' ? COL_MEJ(w) : COL_VAR(w)}${E.sel && E.sel[0] === o.n && E.sel[1] === i ? ' sel' : ''}" data-i="${i}" aria-label="${esc(o.n)}, ${esc(nomMes(D.claves[i], true))}">${t}</button>`; }).join('')}</div>`; };
    $('#mo-g', c).innerHTML = xs.length ? Array.from({ length: Math.min(cols, xs.length) }, (_, k) => `<div>${cabeza}${xs.slice(k * alto, (k + 1) * alto).map(fila).join('')}</div>`).join('') : '<div class="vacio">Ningún local coincide con la búsqueda.</div>';
    $('#mo-ley', c).innerHTML = (E.color === 'mejor' ? [['m3', 'Cerca de su mejor mes'], ['m2', 'Más del 75%'], ['m1', 'Más de la mitad'], ['ig', 'Menos de la mitad']] : [['m3', 'Más de 40% arriba'], ['m2', '15 a 40% arriba'], ['m1', '3 a 15% arriba'], ['ig', 'Igual'], ['p1', '3 a 15% abajo'], ['p2', 'Más de 15% abajo'], ['sn', 'Sin año anterior completo']]).map(([k, t]) => `<span><i class="${k}"></i>${t}</span>`).join('');
    filtrarLocales();
  };
  const detalle = () => {
    const o = D.ls.find(x => x.n === E.sel?.[0]), i = E.sel?.[1]; if (!o) return;
    const mx = Math.max(...D.claves.map((_, k) => val(o, k) || 0)) || 1;
    $('#mo-det', c).innerHTML = `<div class="mo-q"><a href="#/local/${encodeURIComponent(o.n)}">${esc(o.n)}${ICO.arrow}</a><span>${esc(nomMesMay(D.claves[i]))}${D.parcial && i === u ? `, hasta el ${D.dias}` : ''}</span></div>
      ${MM_MED.map(([k, t]) => { const w = D.vari(o, i, k); return `<div class="mo-k${k === met ? ' on' : ''}"><span>${k === 'ticket' ? 'Ticket prom.' : t}</span><strong>${txtMed(D.val(o, i, k), k)}</strong><small class="${w == null ? '' : w < 0 ? 'men' : 'mas'}">${w == null ? 'Sin comparación' : pctM(w)}</small></div>`; }).join('')}
      <div class="mo-b" role="img" aria-label="Los últimos 24 meses">${D.claves.map((_, k) => `<i class="${k === i ? 'x' : k < D.n ? 'a' : ''}" style="height:${((val(o, k) || 0) / mx * 100).toFixed(1)}%"></i>`).join('')}</div>`;
  };
  if (!D.ls.some(o => o.n === E.sel?.[0]) && act.length) { const o = lista()[0] || act[0]; let i = ref; while (i > D.n && !(o.v[i] > 0)) i--; E.sel = [o.n, o.v[i] > 0 ? i : u]; }
  const g = $('#mo-g', c), tomar = (b) => { const f = b.closest('[data-local]'); if (!f || (E.sel && E.sel[0] === f.dataset.local && E.sel[1] === +b.dataset.i)) return; $('.sel', g)?.classList.remove('sel'); b.classList.add('sel'); E.sel = [f.dataset.local, +b.dataset.i]; detalle(); };
  g.onpointerover = (e) => { if (e.pointerType !== 'mouse') return; const b = e.target.closest('button[data-i]'); if (b) tomar(b); };
  g.onclick = (e) => { const b = e.target.closest('button[data-i]'); if (b) tomar(b); };
  g.onfocusin = (e) => { const b = e.target.closest('button[data-i]'); if (b) tomar(b); };
  $('#mo-col', c).onclick = (e) => { const b = e.target.closest('[data-k]'); if (b) { E.color = b.dataset.k; pintar(); } };
  const ti = $('#mo-tipo', c); if (ti) ti.onclick = (e) => { const b = e.target.closest('[data-t]'); if (b) { E.tipo = b.dataset.t; pintar(); } };
  $('#mo-orden', c).onclick = (e) => { const b = e.target.closest('[data-o]'); if (b) { E.orden = b.dataset.o; pintar(); } };
  const qi = $('#mo-q', c); if (qi) qi.oninput = () => { E.q = qi.value.trim(); pintar(); };
  alAncho(g, (w) => { const k = w >= 860 ? 2 : 1; g.classList.toggle('angosto', k === 2 && w < 1040); if (k !== cols) { cols = k; pintar(); } });
  detalle();
}
// ---- La carrera: puesto de cada local, mes a mes ----
function verCarrera(c, D, E) {
  const { met } = E, u = D.n - 1, act = D.ls.filter(o => o.v.slice(D.n).some(x => x > 0)), P = new Map(act.map(o => [o.n, Array(D.n).fill(null)]));
  for (let j = 0; j < D.n; j++) act.filter(o => o.v[D.n + j] > 0).sort((a, b) => D.val(b, D.n + j, met) - D.val(a, D.n + j, met)).forEach((o, k) => { P.get(o.n)[j] = k + 1; });
  const top = Math.min(15, act.length), fin = act.filter(o => P.get(o.n)[u] && P.get(o.n)[u] <= top).sort((a, b) => P.get(a.n)[u] - P.get(b.n)[u]);
  const ini = (o) => P.get(o.n).findIndex(x => x);
  if (!act.some(o => o.n === E.car)) E.car = [...fin].sort((a, b) => (P.get(b.n)[ini(b)] - P.get(b.n)[u]) - (P.get(a.n)[ini(a)] - P.get(a.n)[u]))[0]?.n || act[0].n;
  const que = { venta: 'vende más', tickets: 'hace más tickets', ticket: 'tiene el ticket promedio más alto' }[met], nuevos = act.some(o => o.s >= D.n && o.s > D.s0);
  c.innerHTML = `<section class="panel mm-car"><div class="cl-tit con"><div><h2>Quién ${que} cada mes</h2><p>Los primeros ${top} puestos entre ${num(act.length)} locales. Tocá una línea o un nombre para seguirlo.${nuevos ? ` En naranja, los que empezaron a vender desde ${nomMes(D.claves[D.n], true).replace(' ', ' de ')}.` : ''}</p></div>
      <div class="mo-ord"><label for="ca-loc">Seguir a un local</label>${comboHtml('ca-loc', E.car, 'Escribir un local')}</div></div>
    <div class="ca-txt"><h3 id="ca-nom"></h3><p id="ca-fr"></p></div><div class="mm-des"><div class="ca-g"><div id="ca-lz"></div><div class="ca-l" id="ca-l"></div></div></div></section>`;
  const lz = $('#ca-lz', c), F = 38, H0 = 30, H = H0 + top * F + 6; let W = 0;
  const X = (j) => 44 + j * (W - 66) / Math.max(1, D.n - 1), Y = (p) => H0 + (Math.min(p, top + 2) - 0.5) * F;
  const camino = (r) => { let s = '', ab = false; r.forEach((p, j) => { if (!p) { ab = false; return; } const x = X(j).toFixed(1), y = Y(p); if (ab) { const m = ((X(j) + X(j - 1)) / 2).toFixed(1); s += `C${m} ${Y(r[j - 1])} ${m} ${y} ${x} ${y}`; } else s += `M${x} ${y}h.1`; ab = true; }); return s; };
  const pintar = () => {
    const sel = act.find(o => o.n === E.car), r = P.get(sel.n), nuevo = (o) => o.s >= D.n && o.s > D.s0, orden = [...act.filter(o => o !== sel && !nuevo(o)), ...act.filter(o => o !== sel && nuevo(o)), sel];
    lz.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Puesto de cada local, mes a mes"><defs><clipPath id="ca-clip"><rect x="0" y="${H0 - 4}" width="${W}" height="${H - H0 + 4}"/></clipPath></defs>
      ${D.claves.slice(D.n).map((k, j) => `<text class="g-eje" x="${X(j).toFixed(1)}" y="16" text-anchor="middle">${MESES_C[+k.slice(5) - 1]}</text>`).join('')}${Array.from({ length: top }, (_, k) => `<text class="g-eje" x="2" y="${Y(k + 1) + 4}">${k + 1}</text>`).join('')}
      <g clip-path="url(#ca-clip)">${orden.map(o => { const d = camino(P.get(o.n)); return `<path class="ca-li${o === sel ? ' sel' : nuevo(o) ? ' nv' : ''}" d="${d}"/><path class="ca-t" data-n="${esc(o.n)}" d="${d}"><title>${esc(o.n)}</title></path>`; }).join('')}
      ${r.map((p, j) => p && p <= top ? `<g class="mm-pin"><circle cx="${X(j).toFixed(1)}" cy="${Y(p)}" r="13"/><text x="${X(j).toFixed(1)}" y="${Y(p) + 4.500}" text-anchor="middle">${p}</text></g>` : '').join('')}</g></svg>`;
    $('#ca-l', c).innerHTML = fin.map(o => { const q = P.get(o.n), m = q[u - 1] ? q[u - 1] - q[u] : null; return `<button type="button" data-n="${esc(o.n)}" class="${o === sel ? 'on' : ''}"><span>${esc(o.n)}</span><small class="${m > 0 ? 'mas' : m < 0 ? 'men' : ''}">${m == null ? 'nuevo' : m > 0 ? 'sube ' + m : m < 0 ? 'baja ' + -m : 'igual'}</small></button>`; }).join('');
    const j0 = r.findIndex(x => x), mj = Math.min(...r.filter(x => x)), jm = r.indexOf(mj), mes = (j) => nomMes(D.claves[D.n + j], true).replace(' ', ' de ');
    $('#ca-nom', c).textContent = sel.n;
    $('#ca-fr', c).textContent = `${nuevo(sel) ? `Empezó a vender en ${mes(j0)} y entró en el puesto ${r[j0]}.` : `En ${mes(j0)} estaba en el puesto ${r[j0]}.`} Su mejor puesto fue el ${mj}, en ${mes(jm)}, con ${txtMed(D.val(sel, D.n + jm, met), met)}${met === 'tickets' ? ' tickets' : ''}.${r[u] ? ` Ahora está en el ${r[u]}.` : ''}`;
    if (document.activeElement?.id !== 'ca-loc') $('#ca-loc', c).value = sel.n;
  };
  const elegir = (n) => { if (n && n !== E.car) { E.car = n; pintar(); } };
  c.onclick = (e) => { const b = e.target.closest('.ca-t, .ca-l button'); if (b && E.vista === 'car') elegir(b.dataset.n); };
  conectarCombo($('#ca-loc', c), $('#ca-loc-l', c), { valor: () => E.car, opciones: () => act.map(o => ({ local: o.n, grupo: o.g })).sort((a, b) => a.local.localeCompare(b.local, 'es')), elegir });
  alAncho(lz, (w) => { W = w; pintar(); });
}
const sumaLoc = (o) => o ? Object.values(o).reduce((s, x) => ({ venta: s.venta + x.venta, tickets: s.tickets + x.tickets }), { venta: 0, tickets: 0 }) : null;

// ---------------------------------------------------------------------------
//  Excel (CSV con ; y coma decimal, se abre directo en Excel en castellano)
// ---------------------------------------------------------------------------
const csvNum = (v, dec = 2) => v == null || isNaN(v) ? '' : Number(v).toFixed(dec).replace('.', ',');
function bajarCSV(filas, nombre) {
  const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const blob = new Blob(['﻿' + filas.map(f => f.map(q).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = nombre; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast('Archivo descargado');
}
async function exportarPeriodo(r) {
  if (!r) return;
  const d = await apiRed(`/api/detalle?region=${S.region}&desde=${r.desde}&hasta=${r.hasta}`);
  const dAnt = await apiRed(`/api/detalle?region=${S.region}&desde=${r.desde_ant}&hasta=${r.hasta_ant}`);
  const mon = reg().moneda;
  const filas = [[`Ventas ${reg().nombre} · ${rangoTxt(r.desde, r.hasta)} vs. ${rangoTxt(r.desde_ant, r.hasta_ant)}`], [],
    ['Local', `Venta (${mon})`, `Venta año anterior (${mon})`, 'Variación % (mismos locales)', 'Tickets', 'Tickets año anterior', 'Ticket promedio', 'Ticket promedio año anterior']];
  const kX = compDe(r), nX = new Set(kX.nuevos);
  const locs = [...new Set([...r.locales.map(l => l.local), ...Object.keys(r.por_local.actual)])];
  for (const l of [...locs, null]) {
    const a = l ? r.por_local.actual[l] : r.actual, b = l ? r.por_local.anterior[l] : r.anterior;
    filas.push([l || 'Total', csvNum(a?.venta), csvNum(b?.venta), l ? (b?.venta && !nX.has(l) ? csvNum(((a?.venta || 0) - b.venta) / b.venta * 100, 1) : '') : kX.antes.venta ? csvNum((kX.venta / kX.antes.venta - 1) * 100, 1) : '', a?.tickets ?? '', b?.tickets ?? '', csvNum(ticketProm(a)), csvNum(ticketProm(b))]);
  }
  filas.push([], ['Detalle por día y local'], ['Fecha', 'Día', 'Local', `Venta (${mon})`, 'Tickets', 'Fecha año anterior', `Venta año anterior (${mon})`, 'Tickets año anterior']);
  const antMap = new Map(dAnt.filas.map(x => [x.fecha + '|' + x.local, x]));
  const espejo = (s) => (s.slice(5) === '02-29' ? `${+s.slice(0, 4) - 1}-02-28` : `${+s.slice(0, 4) - 1}${s.slice(4)}`);
  for (const x of d.filas) { const y = antMap.get(espejo(x.fecha) + '|' + x.local); filas.push([fmtF(x.fecha), diaCorto(x.fecha), x.local, csvNum(x.venta), x.tickets, fmtF(espejo(x.fecha)), csvNum(y?.venta), y?.tickets ?? '']); }
  bajarCSV(filas, `ventas-${S.region.toLowerCase()}-${r.desde}-al-${r.hasta}.csv`);
}
function exportarMeses(r, locs) {
  const mon = reg().moneda;
  const filas = [[`Ventas ${reg().nombre} por mes (${mon})`], [], ['Local', 'Dato', ...r.meses.map(m => nomMes(m.mes, true) + (m.parcial ? ' (en curso)' : ''))]];
  for (const l of [...locs, null]) {
    const src = (m, k) => l ? m[k]?.[l] : sumaLoc(m[k]);
    filas.push([l || 'Total', 'Venta', ...r.meses.map(m => csvNum(src(m, 'actual')?.venta))]);
    filas.push([l || 'Total', 'Venta año anterior', ...r.meses.map(m => csvNum(src(m, 'anterior')?.venta))]);
    filas.push([l || 'Total', 'Tickets', ...r.meses.map(m => src(m, 'actual')?.tickets ?? '')]);
    filas.push([l || 'Total', 'Tickets año anterior', ...r.meses.map(m => src(m, 'anterior')?.tickets ?? '')]);
    filas.push([l || 'Total', 'Ticket promedio', ...r.meses.map(m => csvNum(ticketProm(src(m, 'actual'))))]);
    filas.push([l || 'Total', 'Ticket promedio año anterior', ...r.meses.map(m => csvNum(ticketProm(src(m, 'anterior'))))]);
  }
  bajarCSV(filas, `ventas-${S.region.toLowerCase()}-por-mes.csv`);
}

// ---------------------------------------------------------------------------
//  CONFIGURACIÓN → Salud (solo admin)
// ---------------------------------------------------------------------------
// 2.13.0: ventas guardadas que Shares (o el robot) dejó de mandar o mandó por menos de la mitad. La base las conserva; acá se decide qué hacer.
const consultasGuardadas = () => { try { return JSON.parse(GUARDADO.get('/api/salud')?.txt || '{}').consultas || []; } catch { return []; } };
const avisoConsultas = () => { const n = esAdmin() ? consultasGuardadas().length : 0; return n ? `<div class="mc-aviso cons-av" role="status"><span>${n === 1 ? 'Hay una venta guardada para confirmar.' : `Hay ${num(n)} ventas guardadas para confirmar.`}</span><a href="#/config">Revisar</a></div>` : ''; };
const importeEn = (v, m) => v == null ? 'No figura' : `${SIMBOLO[m] || m || ''} ${Math.round(v).toLocaleString('es-AR')}`;
function pintarConsultas(xs) {
  const c = $('#consultas'); if (!c) return; c.hidden = !xs.length; if (!xs.length) { c.innerHTML = ''; return; }
  const cuando = (f) => f.length === 7 ? nomMes(f, true) : fmtF(f), pais = (id) => S.regiones.find(r => r.id === id)?.nombre || id;
  c.innerHTML = `<div class="panel-pad"><div class="cl-tit con"><div><h2>Ventas para confirmar</h2><p>El sistema de origen dejó de informar estas ventas o las informa por menos de la mitad. La aplicación conserva el importe guardado hasta que se decida.</p></div>${xs.length > 1 && !S.ro ? '<button class="btn" id="cons-todas">Conservar todas</button>' : ''}</div>
    <div class="cfg-tw"><table class="cfg-tb cons-tb"><thead><tr><th>Local</th><th>País</th><th>Fecha</th><th class="n">Guardado</th><th class="n">Informado ahora</th>${S.ro ? '' : '<th></th>'}</tr></thead><tbody>${xs.map((x, i) => `<tr><td><b>${esc(x.local)}</b></td><td>${esc(pais(x.region))}</td><td>${esc(cuando(x.fecha))}</td><td class="n">${esc(importeEn(x.antes, x.moneda))}</td><td class="n">${esc(importeEn(x.ahora, x.moneda))}</td>${S.ro ? '' : `<td class="cons-b"><button class="btn btn-chico" data-c="${i}">Conservar</button><button class="btn btn-chico" data-a="${i}">${x.motivo === 'baja' ? 'Usar el nuevo' : 'Quitar'}</button></td>`}</tr>`).join('')}</tbody></table></div></div>`;
  const mandar = (claves, accion, ahora) => {   // se ve al instante; si el servidor no lo acepta, vuelve a aparecer
    pintarConsultas(xs.filter(x => !claves.includes(x.clave)));
    api('/api/consultas', { method: 'POST', body: { claves, accion, ahora } }).then(() => { toast(accion === 'conservar' ? 'Se conserva lo guardado' : 'Cambio aplicado'); }, e => { toast(e.message, true); }).finally(() => { GUARDADO.delete('/api/salud'); api('/api/salud').then(s => pintarConsultas(s.consultas || []), () => null); });
  };
  c.onclick = async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'cons-todas') return mandar(xs.map(x => x.clave), 'conservar');
    if (b.dataset.c) return mandar([xs[+b.dataset.c].clave], 'conservar');
    if (b.dataset.a) { const x = xs[+b.dataset.a], txt = `${x.local}, ${cuando(x.fecha)}.\n` + (x.motivo === 'baja' ? `La venta pasa de ${importeEn(x.antes, x.moneda)} a ${importeEn(x.ahora, x.moneda)}.` : `Se quita la venta guardada de ${importeEn(x.antes, x.moneda)}.`);
      if (await confirmar(txt, { boton: x.motivo === 'baja' ? 'Usar el nuevo' : 'Quitar la venta', peligro: true })) mandar([x.clave], 'aplicar', x.ahora); }
  };
}
async function vistaConfig(el) {
  el.innerHTML = `<div class="encabezado"><div><h1>Configuración</h1><p>Estado de la carga de ventas de cada región.</p></div></div>
    <div class="panel" id="consultas" style="margin-bottom:16px" hidden></div>
    <div class="panel"><div class="tabs"><button class="activo">Salud</button></div><div class="panel-pad" id="salud"><div class="vacio"><span class="cargando"></span></div></div></div>`;
  const [s, sh] = await Promise.all([api('/api/salud'), saludShares().catch(e => ({ titulo: 'Shares', filas: [{ ok: false, txtNo: 'Error', t: 'No se pudo leer el estado', det: cfgEsc(e.message) }] }))]);
  pintarConsultas(s.consultas || []);
  const hoyF = hoy();
  const dias = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);
  const bloques = [sh, ...s.regiones.filter(r => r.region === 'USA' || r.region === 'EUR').map(r => ({
    titulo: r.nombre, filas: [
      { ok: !!r.ultimo_dia && dias(r.ultimo_dia, hoyF) <= 3, txtNo: r.ultimo_dia ? 'Atrasado' : 'Falta',
        t: r.ultimo_dia ? `Último día cargado: ${fmtF(r.ultimo_dia)}` : 'Todavía no llegó ningún dato',
        det: r.envio ? `El robot mandó datos el ${cfgEsc(fmtFH(r.envio.at))}${r.envio.origen ? ` (${cfgEsc(r.envio.origen)})` : ''}: ${r.envio.dias_cambiados + r.envio.meses_cambiados ? `${num(r.envio.dias_cambiados + r.envio.meses_cambiados)} dato${r.envio.dias_cambiados + r.envio.meses_cambiados === 1 ? '' : 's'} nuevo${r.envio.dias_cambiados + r.envio.meses_cambiados === 1 ? '' : 's'} o corregido${r.envio.dias_cambiados + r.envio.meses_cambiados === 1 ? '' : 's'}` : 'nada nuevo (ya estaba todo)'}.` : 'El robot del reporte diario todavía no mandó nada.',
        err: r.ultimo_dia && dias(r.ultimo_dia, hoyF) > 3 ? 'Hace más de 3 días que no llegan ventas nuevas: revisá en GitHub (pestaña Actions) que el reporte diario haya corrido.' : '' },
      { ok: !r.faltan.length, txtNo: 'Revisar', t: r.faltan.length ? `${r.faltan.length > 1 ? `Faltan ${r.faltan.length} días` : 'Falta 1 día'} en los últimos 60` : 'Sin días faltantes en los últimos 60',
        det: r.faltan.length ? cfgEsc(r.faltan.slice(0, 12).map(fmtF).join(', ') + (r.faltan.length > 12 ? '…' : '')) + '. Si el local cerró ese día no hace falta nada; si no, se recupera corriendo “Rescatar historial” en el robot.' : '' },
      { ok: r.filas > 0, txtNo: 'Vacía', t: 'Historial', det: r.dias_desde ? `Días desde el ${fmtF(r.dias_desde)}${r.meses_desde ? ` · meses desde ${cfgEsc(nomMes(r.meses_desde, true))}` : ''}.` : 'Sin datos.' },
    ],
  }))];
  // Todo bien: un solo renglón. Si algo falla, aparece solo lo que hay que mirar. El detalle completo queda guardado abajo.
  const mal = bloques.map(b => ({ ...b, filas: b.filas.filter(f => f && !f.ok) })).filter(b => b.filas.length), us = s.regiones.map(r => r.ultimo_dia).filter(Boolean).sort(), ult = us[us.length - 1];
  const atras = s.regiones.filter(r => r.ultimo_dia && !['USA', 'EUR'].includes(r.region) && dias(r.ultimo_dia, ult) > 2).map(r => ({ ok: false, txtNo: 'Atrasado', t: `${r.nombre}: ventas hasta el ${fmtF(r.ultimo_dia)}`, det: 'Las demás regiones tienen ventas más nuevas.' }));
  if (s.candado === false) mal.unshift({ titulo: 'Protección de los datos', filas: [{ ok: false, txtNo: 'Revisar', t: 'La protección de la base contra borrados no está activa', det: 'La regla sigue vigente en la aplicación. Falta activarla también en la base.' }] });
  if (atras.length) mal.unshift({ titulo: 'Regiones', filas: atras });
  const res = mal.length ? saludHtml(mal) : saludHtml([{ titulo: 'Estado', filas: [{ ok: true, t: 'Todo funciona bien', det: `Ventas de ${num(us.length)} ${us.length === 1 ? 'región cargadas' : 'regiones cargadas'} hasta el ${fmtF(ult)}.${sh.ultima ? ` Última lectura de Shares: ${cfgEsc(fmtFH(sh.ultima))}` : ''}` }] }]);
  $('#salud').innerHTML = `${res}<div class="acciones cfg-pie-b">${S.ro ? '' : `<button class="btn" id="b-sh-act">${ICO.refresh}Actualizar desde Shares</button>`}<button class="btn" id="b-sal-det" aria-expanded="false">Ver detalle</button></div><div id="sal-det" hidden>${saludHtml(bloques)}</div>`;
  const bd = $('#b-sal-det'); bd.onclick = () => { const d = $('#sal-det'); d.hidden = !d.hidden; bd.textContent = d.hidden ? 'Ver detalle' : 'Ocultar detalle'; bd.setAttribute('aria-expanded', String(!d.hidden)); };
  const ba = $('#b-sh-act');
  if (ba) ba.onclick = () => { ba.disabled = true; toast('Actualizando desde Shares: los datos aparecen en unos minutos'); api('/api/shares/actualizar', { method: 'POST', body: { plan: true } }).catch(e => toast(e.message, true)); };
}


// ===========================================================================
//  1.2.0: lo que sale de Shares (Europa, Argentina, Uruguay, Chile, Paraguay y Marruecos)
//  Productos, Análisis y Medios de cobro. Todo se lee de la base propia de la app.
// ===========================================================================
const esShares = () => !!reg().shares;
const PRESETS_SH = PRESETS.filter(([k]) => k !== 'anio');
function filtrosShares() {
  if (!S.fs || S.fs.region !== S.region) { const [d, h] = presetRango('7', S.ultimo[S.region]); S.fs = { region: S.region, preset: '7', desde: d, hasta: h, tipo: S.fs?.tipo || '' }; }
  else if (S.fs.preset) { const [d, h] = presetRango(S.fs.preset, S.ultimo[S.region]); if (d !== S.fs.desde || h !== S.fs.hasta) S.fs = { ...S.fs, desde: d, hasta: h }; }
  return S.fs;
}
const TIPOS_LOC = [['', 'Todos'], ['Propios', 'Propios'], ['Franquicias', 'Franquicias']];
const pasaTipo = (g, local) => (!S.fs?.tipo || g === S.fs.tipo) && (!S.fs?.local || local == null || local === S.fs.local);
function barraShares(titulo, sub) {
  const F = filtrosShares();
  return `<div class="encabezado"><div><h1>${titulo}</h1><p>${sub}</p></div></div>
    <div class="panel" style="margin-bottom:16px"><div class="filtros">
      <div class="sh-fila"><div class="seg seg-f" id="sh-pre" style="margin:0">${PRESETS_SH.map(([v, x]) => `<button type="button" data-p="${v}" class="${F.preset === v ? 'on' : ''}">${x}</button>`).join('')}</div>
        ${botonLimpiar('lim-a')}</div>
      <div class="sh-fila">
        <div class="campo"><label for="sh-d">Desde</label><input type="date" id="sh-d" value="${esc(F.desde)}" required></div>
        <div class="campo"><label for="sh-h">Hasta</label><input type="date" id="sh-h" value="${esc(F.hasta)}" required></div>
        <div class="campo campo-local"><label for="sh-loc">Local</label><div class="cb"><input type="text" id="sh-loc" role="combobox" aria-expanded="false" aria-controls="sh-loc-l" aria-autocomplete="list" autocomplete="off" spellcheck="false" placeholder="Todos los locales" value="${esc(F.local || '')}"><span class="cb-ch">${ICO.chev}</span><div class="cb-l" id="sh-loc-l" role="listbox" hidden></div></div></div>
        <div class="campo"><span class="lbl-campo">Tipo de local</span><div class="seg seg-f" id="sh-tipo" style="margin:0">${TIPOS_LOC.map(([v, x]) => `<button type="button" data-t="${v}" class="${(F.tipo || '') === v ? 'on' : ''}">${x}</button>`).join('')}</div></div>
        ${botonLimpiar('lim-b')}
      </div>
    </div></div>`;
}
const hayFiltrosSh = () => !!S.fs && (S.fs.preset !== '7' || !!S.fs.local || !!S.fs.tipo);
// Va pegado a los períodos; en pantallas medianas, donde ahí no entra, pegado al tipo de local (se ve uno solo)
const botonLimpiar = (c) => `<button type="button" class="sh-limpiar ${c}" ${hayFiltrosSh() ? '' : 'hidden'}>${ICO.x}Limpiar filtros</button>`;
function mostrarLimpiar(el) { $$('.sh-limpiar', el).forEach(b => { b.hidden = !hayFiltrosSh(); }); }
// Campo de local: se escribe y la lista se va achicando (sin importar tildes ni mayúsculas). Flechas, Enter y Escape.
// La lista se guarda por región la primera vez que llega de cualquier pantalla de Shares.
// Regla de la app: todo filtro de local se puede escribir. comboHtml + conectarCombo sirven para cualquiera.
const comboHtml = (id, valor, ayuda) => `<div class="cb"><input type="text" id="${id}" role="combobox" aria-expanded="false" aria-controls="${id}-l" aria-autocomplete="list" autocomplete="off" spellcheck="false" placeholder="${esc(ayuda)}" value="${esc(valor || '')}"><span class="cb-ch">${ICO.chev}</span><div class="cb-l" id="${id}-l" role="listbox" hidden></div></div>`;
function conectarLocal(el, elegir) {
  conectarCombo($('#sh-loc', el), $('#sh-loc-l', el), { valor: () => S.fs?.local || '', opciones: () => S.locSh?.[S.region] || [], todos: true, elegir: (v) => { S.fs = { ...S.fs, local: v, tipo: v ? '' : S.fs.tipo }; elegir(v); } });
}
function conectarCombo(inp, lista, { valor, opciones, todos = false, vacio = 'Ningún local coincide con la búsqueda.', elegir }) {
  if (!inp) return;
  let act = -1, escribio = false;
  const actual = valor;
  const ops = () => $$('.cb-o', lista);
  const marcar = (i) => { const o = ops(); act = o.length ? Math.max(0, Math.min(o.length - 1, i)) : -1; o.forEach((x, k) => x.classList.toggle('act', k === act));
    if (act >= 0) { inp.setAttribute('aria-activedescendant', o[act].id); o[act].scrollIntoView({ block: 'nearest' }); } else inp.removeAttribute('aria-activedescendant'); };
  const pintar = () => {
    const q = escribio ? sinTilde(inp.value.trim()) : '', ls = opciones(), sel = actual();
    let n = 0;
    const op = (v, t) => `<div class="cb-o${v === sel ? ' sel' : ''}" role="option" id="${inp.id}-o${n++}" aria-selected="${v === sel}" data-v="${esc(v)}"><span>${esc(t)}</span>${v === sel ? ICO.check : ''}</div>`;
    // primero los que empiezan con lo escrito, después los que lo contienen
    const orden = (xs) => q ? [...xs].sort((a, b) => sinTilde(b.local).startsWith(q) - sinTilde(a.local).startsWith(q)) : xs;
    const grupo = (g) => { const xs = orden(ls.filter(l => l.grupo === g && (!q || sinTilde(l.local).includes(q)))); return xs.length ? `<div class="cb-g">${g}</div>${xs.map(l => op(l.local, l.local)).join('')}` : ''; };
    const sueltos = orden(ls.filter(l => !['Propios', 'Franquicias'].includes(l.grupo) && (!q || sinTilde(l.local).includes(q)))), cuerpo = (q || !todos ? '' : op('', 'Todos los locales')) + grupo('Propios') + grupo('Franquicias') + sueltos.map(l => op(l.local, l.local)).join('');
    lista.innerHTML = !ls.length ? '<div class="cb-v">Cargando los locales…</div>' : cuerpo || '<div class="cb-v">' + vacio + '</div>';
    const i = ops().findIndex(o => o.classList.contains('sel'));
    marcar(escribio ? 0 : Math.max(0, i));   // si borró todo, queda marcado "Todos los locales"
  };
  const abrir = () => { if (!lista.hidden) return; lista.hidden = false; inp.setAttribute('aria-expanded', 'true'); pintar();
    if (innerWidth <= 860) scrollTo({ top: Math.max(0, inp.getBoundingClientRect().top + scrollY - 100) }); };   // celular: que la lista entre arriba del teclado y de la barra de abajo
  const cerrar = () => { lista.hidden = true; escribio = false; inp.setAttribute('aria-expanded', 'false'); inp.removeAttribute('aria-activedescendant'); inp.value = actual(); };
  const tomar = (v) => { const cambia = v !== actual() && (v || todos); escribio = false; lista.hidden = true; if (cambia) elegir(v); cerrar(); inp.blur(); };
  inp.onfocus = () => { inp.select(); abrir(); };
  inp.onclick = abrir;
  inp.oninput = () => { escribio = true; abrir(); pintar(); };
  inp.onblur = cerrar;
  inp.onkeydown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (lista.hidden) abrir(); else marcar(act + (e.key === 'ArrowDown' ? 1 : -1)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (lista.hidden) return abrir(); const o = ops()[act]; if (o) tomar(o.dataset.v); }
    else if (e.key === 'Escape' && !lista.hidden) { e.preventDefault(); e.stopPropagation(); cerrar(); }
  };
  lista.onmousedown = (e) => e.preventDefault();   // que tocar la lista (o su barra) no le saque el foco al campo
  lista.onclick = (e) => { const o = e.target.closest('.cb-o'); if (o) tomar(o.dataset.v); };
  inp._refrescar = () => { if (!lista.hidden) pintar(); };
}
function guardarLocalesSh(locs) {
  if (!locs || !locs.length) return;
  const prev = S.locSh?.[S.region] || [], m = new Map(prev.map(l => [l.local, l]));
  locs.forEach(l => m.set(l.local, { local: l.local, grupo: l.grupo }));
  S.locSh = { ...(S.locSh || {}), [S.region]: [...m.values()].sort((a, b) => a.local.localeCompare(b.local, 'es')) };
  document.getElementById('sh-loc')?._refrescar?.();
}
function conectarBarraShares(el, repintar, { recargarLocal = false } = {}) {
  $$('.sh-limpiar', el).forEach(b => { b.onclick = () => { S.fs = null; router(); }; });
  const sl = $('#sh-loc', el);
  conectarLocal(el, (v) => { if (v) $$('#sh-tipo button', el).forEach(x => x.classList.toggle('on', !x.dataset.t)); mostrarLimpiar(el); recargarLocal ? router() : repintar(); });
  $('#sh-pre', el).onclick = (e) => { const b = e.target.closest('[data-p]'); if (!b) return; const rg = presetRango(b.dataset.p, S.ultimo[S.region]); S.fs = { ...S.fs, preset: b.dataset.p, desde: rg[0], hasta: rg[1] }; router(); };
  $('#sh-tipo', el).onclick = (e) => { const b = e.target.closest('[data-t]'); if (!b || b.dataset.t === (S.fs.tipo || '')) return;
    const habiaLocal = !!S.fs.local, g = (S.locSh?.[S.region] || []).find(l => l.local === S.fs.local)?.grupo;
    const sacarLocal = habiaLocal && b.dataset.t && g && g !== b.dataset.t;   // el local elegido no es de ese tipo: se vuelve a "Todos los locales"
    S.fs = { ...S.fs, tipo: b.dataset.t, local: sacarLocal ? '' : S.fs.local }; if (sacarLocal && sl) sl.value = '';
    $$('#sh-tipo button', el).forEach(x => x.classList.toggle('on', x === b)); mostrarLimpiar(el); sacarLocal && recargarLocal ? router() : repintar(); };
  ['#sh-d', '#sh-h'].forEach(s => $(s, el).onchange = () => {
    const d = $('#sh-d', el).value, h = $('#sh-h', el).value;
    if (!d || !h) return;
    if (d > h) return toast('“Desde” tiene que ser antes que “Hasta”', true);
    if ((new Date(h) - new Date(d)) / 864e5 > 92) return toast('Elegí hasta tres meses', true);
    S.fs = { ...S.fs, preset: '', desde: d, hasta: h }; router();
  });
}
const urlSh = (ruta) => `/api/${ruta}?region=${S.region}&desde=${S.fs.desde}&hasta=${S.fs.hasta}${ruta === 'analisis' ? '&detalle=1' : ''}`;
// Análisis de un solo local, armado con lo que ya se bajó de toda la región (igual a lo que contestaría el servicio)
function analisisDe(r, local) {
  if (!local || !r.por_local) return r;
  const g = r.locales.find(l => l.local === local)?.grupo || 'Propios', P = r.por_local, uno = (o) => o && o[local] !== undefined ? { [local]: o[local] } : {}, K = ['v', 'o', 'kg', 'hi', 'ef', 'tj', 'mp', 'on'];
  const pasar = (o, ks) => Object.fromEntries(Object.entries(o || {}).map(([k, a]) => [k, Object.fromEntries(ks.map((x, i) => [x, a[i]]))])), en = (x) => x && Object.keys(x).length ? { [g]: x } : {};
  return { ...r, local, por_local: null, meses: uno(r.meses), meses_grupo: en(pasar(P.meses[local], K)), semanas: en(P.semanas[local]), periodo: uno(r.periodo), periodo_ant: uno(r.periodo_ant), dias_semana: uno(r.dias_semana), diario: en(pasar(P.diario[local], K.slice(0, 3))), locales: r.locales.filter(l => l.local === local) };
}
function sinShares(el, titulo) {
  el.innerHTML = `<div class="encabezado"><div><h1>${titulo}</h1><p>${esc(reg().nombre)}</p></div></div>
    <div class="panel"><div class="vacio"><span class="grande">Esta información sale de Shares</span>Estados Unidos no está en Shares: sus ventas llegan del robot de TouchBistro. Elegí otra región arriba a la derecha.</div></div>`;
}
const notaIva = () => reg().con_iva ? ' · importes con IVA' : ' · importes sin IVA';
const kgFmt = (v) => v == null || isNaN(v) ? '—' : (Math.round(v * 10) / 10).toLocaleString('es-AR', { maximumFractionDigits: 1 }) + ' kg';
const nomCat = { helados: 'Helado (kg)', palitos: 'Palitos', alfajores: 'Alfajores', conitos: 'Conitos', geladots: 'Geladot’s', frascos: 'Envases frasco', chocolates: 'Chocolates', varios: 'Varios' };
const cantCat = (c, v) => c === 'helados' ? kgFmt(v) : num(v);
const barraPart = (p) => `<div class="part"><div class="track"><i style="width:${Math.max(0, Math.min(100, p * 100)).toFixed(1)}%"></i></div><span>${(p * 100).toLocaleString('es-AR', { maximumFractionDigits: 1 })}%</span></div>`;

// ---- PRODUCTOS ----
async function vistaProductos(el) {
  if (!esShares()) return sinShares(el, 'Productos');
  el.innerHTML = barraShares('Productos', `Qué se vende, cuánto y dónde, contra las mismas fechas del año anterior${notaIva()}.`) + '<div id="sh-c"><div class="vacio"><span class="cargando"></span></div></div>';
  let r = null;
  const pintar = () => {
    const c = $('#sh-c', el); if (!c || !r) return;
    AN.clear();
    const locs = r.locales.filter(l => pasaTipo(l.grupo, l.local));
    const nada = () => ({ venta: 0, operaciones: 0, cats: Object.fromEntries(r.categorias.map(k => [k, { importe: 0, cantidad: 0 }])) });
    const sumar = (src) => locs.reduce((t, l) => { const x = src.por[l.local]; if (!x) return t; t.venta += x.venta; t.operaciones += x.operaciones; for (const k of r.categorias) { t.cats[k].importe += x.cats[k].importe; t.cats[k].cantidad += x.cats[k].cantidad; } return t; }, nada());
    const A = sumar(r.actual), B = sumar(r.anterior);
    const totCat = (X) => r.categorias.reduce((a, k) => a + X.cats[k].importe, 0) || 1;
    const tA = totCat(A), tB = totCat(B);
    const kgA = A.cats.helados.cantidad, kgB = B.cats.helados.cantidad;
    const ppk = (x) => x.cats.helados.cantidad ? x.cats.helados.importe / x.cats.helados.cantidad : null;
    const cats = r.categorias.map((k, i) => ({ k, a: A.cats[k].importe, b: B.cats[k].importe, q: A.cats[k].cantidad, qb: B.cats[k].cantidad })).filter(x => x.a > 0).sort((x, y) => y.a - x.a);
    const COL = ['s1', 's2', 's3', 's4'];
    const colorDe = (k) => { const i = cats.findIndex(x => x.k === k); return i < 3 ? COL[i] : 's4'; };
    if (!S.pCat || !cats.some(x => x.k === S.pCat)) S.pCat = cats[0]?.k || 'helados';
    // Torta "Qué vendemos": las 3 categorías más grandes y el resto junto
    const porciones = [...cats.slice(0, 3).map(x => ({ n: nomCat[x.k] || x.k, v: x.a / tA, c: colorDe(x.k) })), { n: 'Resto', v: cats.slice(3).reduce((a, x) => a + x.a, 0) / tA, c: 's4' }].filter(x => x.v > 0.0005);
    let ac = 0; const R = 15.915;
    const torta = `<svg class="pr-torta" viewBox="0 0 42 42" role="img" aria-label="${esc(porciones.map(p => p.n + ' ' + pctA(p.v, 0)).join(', '))}">${porciones.map(p => { const s = `<circle cx="21" cy="21" r="${R}" class="pr-arco ${p.c}" stroke-dasharray="${Math.max(0, p.v * 100 - 0.6).toFixed(2)} ${(100 - p.v * 100 + 0.6).toFixed(2)}" stroke-dashoffset="${(25 - ac).toFixed(2)}"><title>${esc(p.n)}: ${pctA(p.v)}</title></circle>`; ac += p.v * 100; return s; }).join('')}
      <text x="21" y="20.5" text-anchor="middle" class="pr-t1">${pctA(cats[0] ? cats[0].a / tA : 0, 0)}</text><text x="21" y="25.5" text-anchor="middle" class="pr-t2">${esc((nomCat[cats[0]?.k] || '').replace(' (kg)', '').toLowerCase())}</text></svg>`;
    const head = `<h2 class="titular">${esc(rangoTxt(r.desde, r.hasta))} <span class="muted">vs. ${esc(rangoTxt(r.desde_ant, r.hasta_ant))}</span></h2>
      <div class="pr-top">
        <section class="panel"><div class="panel-titulo"><h2>Qué vendemos</h2></div><div class="panel-pad pr-mix">${torta}
          <div class="pr-ley">${porciones.map(p => `<div><i class="lz ${p.c}"></i><span>${esc(p.n)}</span><b>${pctA(p.v)}</b></div>`).join('')}
            <p class="an-lec" style="margin-top:10px">Se vendieron <b>${kgFmt(kgA)}</b> de helado${kgB ? ` (${pctS(kgA / kgB - 1)})` : ''}, a <b>${money(ppk(A))}</b> el kilo${ppk(B) ? ` (${pctS(ppk(A) / ppk(B) - 1)})` : ''}.</p></div></div></section>
        <div class="pr-cats">${cats.map(x => `<button type="button" class="pr-cat ${x.k === S.pCat ? 'on' : ''}" data-cat="${esc(x.k)}"><span class="pr-cn"><i class="lz ${colorDe(x.k)}"></i>${esc((nomCat[x.k] || x.k).replace(' (kg)', ''))}</span>
            <strong>${x.k === 'helados' ? kgFmt(x.q) : num(x.q) + ' u.'}</strong><span class="pr-cv">${x.qb > 0 ? variacion(x.q, x.qb, { chico: true }) : '<span class="var nd chico">sin comparable</span>'}</span>
            <small>${x.a >= 1e7 ? moneyCorto(x.a) : money(x.a)} · ${pctA(x.a / tA, 0)} de la venta</small></button>`).join('')}</div>
      </div>`;
    // Detalle de la categoría elegida: sus locales
    const det = (k) => {
      const filas = locs.map(l => { const a = r.actual.por[l.local], b = r.anterior.por[l.local]; if (!a || !(a.cats[k]?.importe > 0)) return null;
        return { l: l.local, i: a.cats[k].importe, q: a.cats[k].cantidad, ib: b?.cats[k]?.importe || 0, p: a.venta ? a.cats[k].importe / a.venta : 0 }; }).filter(Boolean).sort((x, y) => y.i - x.i);
      const nom = (nomCat[k] || k).replace(' (kg)', '');
      return `<div class="panel-titulo"><h2>${esc(nom)} por local</h2><span class="tag-sec">${num(filas.length)} locales con venta</span></div>
        <div class="tabla-wrap"><table class="t-locales t-sh"><thead><tr><th>Local</th><th class="num">Venta</th><th class="num">vs. año anterior</th><th class="num">${k === 'helados' ? 'Kilos' : 'Unidades'}</th><th class="col-part">Peso en el local</th></tr></thead>
        <tbody>${filas.map(f => `<tr class="click" data-local="${esc(f.l)}" data-ir="${esc(f.l)}"><td><b>${esc(f.l)}</b></td><td class="num">${money(f.i)}</td><td class="num">${f.ib > 0 ? variacion(f.i, f.ib, { chico: true }) : '<span class="var nd chico">sin comparable</span>'}</td><td class="num">${cantCat(k, f.q)}</td><td class="col-part">${barraPart(f.p)}</td></tr>`).join('')}</tbody></table></div>
        <p class="nota-tabla">"Peso en el local": qué parte de la venta de cada local es ${esc(nom.toLowerCase())}.</p>`;
    };
    // Precio del kilo por local (sin locales con muy pocos kilos)
    const pk = locs.map(l => { const a = r.actual.por[l.local]; const kg = a?.cats.helados.cantidad || 0; return kg > 0 ? { l: l.local, kg, p: a.cats.helados.importe / kg } : null; }).filter(Boolean);
    const medKg = (() => { const s = pk.map(x => x.kg).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; })();
    const pk2 = pk.filter(x => x.kg >= medKg * 0.1).sort((a, b) => b.p - a.p), fueraPk = pk.filter(x => x.kg < medKg * 0.1);
    const prom = ppk(A) || 0, mxP = Math.max(...pk2.map(x => x.p), 1) * 1.04;
    const gPk = pk2.length ? ley([['s1', 'Cobrado por kilo'], ['s2', '10% o más debajo del promedio'], ['ref', `Promedio: ${money(prom)}`]]) + `<div class="kt"><div class="kt-cuerpo">${pk2.map(x => `<div class="kt-f" role="link" tabindex="0" data-local="${esc(x.l)}" data-ir="${esc(x.l)}"><b title="${esc(x.l)}">${esc(x.l)}</b><div class="kt-pista"><i class="${x.p <= prom * 0.9 ? 's2' : 's1'}" style="width:${(x.p / mxP * 100).toFixed(2)}%"></i><em style="left:${(prom / mxP * 100).toFixed(2)}%"></em></div><span>${money(x.p)}</span></div>`).join('')}</div></div>${fueraPk.length ? `<p class="nota-tabla">No se muestran por vender muy pocos kilos: ${esc(fueraPk.map(x => x.l).join(', '))}.</p>` : ''}` : '<div class="vacio">Sin datos de helado en el período.</div>';
    // Kilos de helado por día, este año contra el anterior
    const sumDia = (m) => r.dias.map((_, i) => locs.reduce((a, l) => a + (m?.[l.local]?.[i] || 0), 0));
    const kA = sumDia(r.kg_dia), kB = sumDia(r.kg_dia_ant), hayKB = kB.some(v => v > 0);
    // Al lado de la lista de locales, el gráfico toma su mismo alto (la lista llega hasta 560 px); en una sola columna, el alto normal
    const altoKg = innerWidth > 1100 ? Math.max(240, Math.min(560, pk2.length * 25.5) + 30) : 240;
    const gKg = r.dias.length >= 2 ? grafAn({ tipo: 'lineas', alto: Math.round(altoKg), etqs: r.dias.map(d => String(+d.slice(8))), fmtY: (v) => num(v) + ' kg', ml: 70,
      ley: [['s1', 'Este año'], ...(hayKB ? [['sg punteo', 'Año anterior']] : [])], series: [...(hayKB ? [{ c: 'sg', dash: 'punteo', datos: kB.map(v => v || null) }] : []), { c: 's1', datos: kA.map(v => v || null), relleno: true }],
      aria: `Kilos de helado por día: ${kgFmt(kgA)} en el período.`,
      tip: (i) => `<b>${esc(diaCorto(r.dias[i]))} ${esc(fechaLarga(r.dias[i]))}</b><div><i class="lz s1"></i>${kgFmt(kA[i])}</div>${hayKB ? `<div><i class="lz sg"></i>Año anterior ${kgFmt(kB[i])}</div>` : ''}${kA[i] && kB[i] ? `<div class="tv">${variacion(kA[i], kB[i], { chico: true })}</div>` : ''}` }) : '<div class="vacio">Elegí al menos dos días para ver la evolución.</div>';
    // Tabla completa (desplegable)
    const tabla = `<details class="panel in-det" ${S.prTabla ? 'open' : ''}><summary><span>${ICO.chev}</span><b>Ver todas las categorías por local</b><small>Venta total y cantidades de cada categoría, local por local</small></summary>
      <div class="tabla-wrap tabla-mm"><table class="t-locales t-sh"><thead><tr><th class="fija">Local</th><th class="num">Venta</th>${r.categorias.map(k => `<th class="num">${esc(nomCat[k] || k)}</th>`).join('')}</tr></thead>
        <tbody>${locs.map(l => { const a = r.actual.por[l.local]; if (!a) return ''; return `<tr class="click" data-local="${esc(l.local)}" data-ir="${esc(l.local)}"><td class="fija"><b>${esc(l.local)}</b></td><td class="num">${money(a.venta)}</td>${r.categorias.map(k => `<td class="num">${cantCat(k, a.cats[k].cantidad)}</td>`).join('')}</tr>`; }).join('')}</tbody>
        <tfoot><tr><td class="fija">Total</td><td class="num">${money(A.venta)}</td>${r.categorias.map(k => `<td class="num">${cantCat(k, A.cats[k].cantidad)}</td>`).join('')}</tr></tfoot></table></div>
      <p class="nota-tabla">Cantidades: helado en kilos; el resto, en unidades. Tocá un local para ver su ficha.</p></details>`;
    c.innerHTML = `${head}
      <section class="panel" id="pr-det" style="margin-top:16px">${det(S.pCat)}</section>
      <div class="an-grid" style="margin-top:16px">
        <section class="panel an-card pr-kilo"><div class="panel-titulo"><h2>Cuánto se cobra por kilo en cada local</h2></div><div class="panel-pad"><p class="an-sub">Todo lo cobrado por helado dividido por los kilos vendidos, sin importar el tamaño. No es el precio de lista: un local que vende más tamaños chicos da un valor más alto. Tocá un local para ver su detalle.</p>${gPk}</div></section>
        <section class="panel an-card"><div class="panel-titulo"><h2>Kilos de helado por día</h2></div><div class="panel-pad"><p class="an-sub">Kilos vendidos cada día, contra el mismo día del año anterior.</p>${gKg}</div></section>
      </div>
      ${tabla}`;
    conectarAn(c); filtrarLocales();
    $('.in-det', c).ontoggle = (e) => { S.prTabla = e.target.open; };
    $$('.pr-cat', c).forEach(b => b.onclick = () => { S.pCat = b.dataset.cat; $$('.pr-cat', c).forEach(x => x.classList.toggle('on', x === b)); const d = $('#pr-det', c); d.innerHTML = det(S.pCat); filtrarLocales(); });
  };
  conectarBarraShares(el, pintar);
  r = await api(urlSh('productos'));
  guardarLocalesSh(r.locales);
  pintar();
}

// ---- CONTROL DE CAJA ----
// ===========================================================================
//  2.0.0: MEDIOS DE COBRO — cada medio es un gusto de un helado: la bocha es más grande cuanto más pesa en la venta.
//  Reemplaza a Control de caja, Gastos e ingresos e Informes Z. GET /api/cobros trae 24 meses por local: todo lo demás se calcula acá, sin más pedidos.
// ===========================================================================
// Confirmado por Shares (23/12): operaciones_online = PedidosYa pagado en la aplicación; efectivo_online = PedidosYa pagado en efectivo (el repartidor lo paga en la caja al retirar).
const COBROS = [
  { k: 'tarjeta', n: 'Tarjeta', f: 'con tarjeta', c: '#93b45f', o: '#7b9c49', t: '#1c1b16' },
  { k: 'operaciones_online', n: 'PedidosYa', f: 'por PedidosYa', c: '#dd7389', o: '#c65a71', t: '#1c1b16' },
  { k: 'efectivo', n: 'Efectivo', f: 'en efectivo', c: '#e8b566', o: '#d29b45', t: '#1c1b16' },
  { k: 'mercado_pago', n: 'Mercado Pago', f: 'con Mercado Pago', c: '#7dbbe4', o: '#5fa2d0', t: '#1c1b16' },
  { k: 'efectivo_online', n: 'PedidosYa en efectivo', l2: ['PedidosYa', 'en efectivo'], f: 'en efectivo por PedidosYa', c: '#7a5140', o: '#5f3c2d', t: '#ffffff' },
];
// 2.1.2: en Argentina tarjeta, QR y Mercado Pago van juntos: el mismo pago puede quedar registrado de las dos formas y solo la suma es confiable.
// Lo registrado como Mercado Pago queda como dato en la Tabla y en el Excel. Si Shares los separa bien, se quita COBROS_AR.
const COBROS_AR = [{ ...COBROS[0], ks: ['tarjeta', 'mercado_pago'], l2: ['Tarjeta, QR y', 'Mercado Pago'], n: 'Tarjeta, QR y Mercado Pago', f: 'con tarjeta, QR o Mercado Pago' }, COBROS[1], COBROS[2], COBROS[4]];
let conoN = 0;
// Un helado en un recuadro de W x H. partes: [{ p: 0..100, c, o, t }], de abajo hacia arriba. El alto total es siempre el mismo.
function heladoSvg(partes, { W = 300, H = 430, detalle = true, sel = null, cls = '', etiqueta = '' } = {}) {
  const ps = partes.map((x, i) => ({ ...x, i })).filter(x => x.p > 0.4), id = 'hl' + (++conoN), alCono = H * 0.36, arriba = H * 0.02;
  const R0 = ps.map(x => Math.sqrt(x.p)), paso = 0.7;
  // alto de la pila en unidades de radio: base hundida en el cono + separación entre bochas + punta
  let alto = R0.length ? R0[0] * 0.62 + R0[R0.length - 1] : 1; for (let i = 1; i < R0.length; i++) alto += (R0[i - 1] + R0[i]) * paso;
  const k = R0.length ? Math.min((H - alCono - arriba) / alto, (W / 2 - 4) / Math.max(...R0) / 1.06) : 1, yc = H - alCono, cx = W / 2;
  const boca = Math.max(W * 0.2, Math.min(W * 0.33, (R0[0] || 5) * k * 0.86));
  let s = '', y = yc - (R0[0] || 0) * k * 0.62;
  const bochas = ps.map((x, i) => { const r = R0[i] * k; if (i) y -= (R0[i - 1] + R0[i]) * k * paso; return { ...x, r, y }; });
  const cono = `M${cx - boca} ${yc}L${cx + boca} ${yc}L${cx + W * 0.018} ${H - W * 0.03}Q${cx} ${H} ${cx - W * 0.018} ${H - W * 0.03}Z`;
  if (detalle) s += `<defs><pattern id="${id}" width="22" height="22" patternUnits="userSpaceOnUse" patternTransform="rotate(38)"><rect width="22" height="22" fill="#e2a55c"/><path d="M0 0H22M0 0V22" stroke="#bd7c36" stroke-width="3.500"/></pattern></defs>`;
  s += `<path d="${cono}" fill="${detalle ? `url(#${id})` : '#dba25d'}"${detalle ? ' stroke="#bd7c36" stroke-width="2.5" stroke-linejoin="round"' : ''}/>`;
  for (const b of bochas) {
    const op = sel == null || sel === b.i ? 1 : 0.2, n = Math.max(5, Math.round(b.r / 9)), rr = b.r * 1.02 / n * 1.18;
    s += `<g opacity="${op}">`;
    if (detalle && b.r > 9) { for (let j = 0; j < n; j++) { const u = (j + 0.5) / n * 2 - 1; s += `<circle cx="${(cx + u * b.r * 0.98).toFixed(1)}" cy="${(b.y + b.r * (0.42 + 0.16 * (1 - u * u)) + (j % 2 ? rr * 0.25 : 0)).toFixed(1)}" r="${rr.toFixed(1)}" fill="${b.o}"/>`; } }
    s += `<circle cx="${cx}" cy="${b.y.toFixed(1)}" r="${b.r.toFixed(1)}" fill="${b.c}"/>`;
    if (detalle && b.r > 9) { for (let j = 0; j < n; j++) { const u = (j + 0.5) / n * 2 - 1; s += `<circle cx="${(cx + u * b.r * 0.92).toFixed(1)}" cy="${(b.y + b.r * (0.34 + 0.16 * (1 - u * u))).toFixed(1)}" r="${(rr * 0.92).toFixed(1)}" fill="${b.c}"/>`; }
      s += `<ellipse cx="${(cx - b.r * 0.42).toFixed(1)}" cy="${(b.y - b.r * 0.5).toFixed(1)}" rx="${(b.r * 0.24).toFixed(1)}" ry="${(b.r * 0.13).toFixed(1)}" fill="#fff" opacity=".45" transform="rotate(-35 ${(cx - b.r * 0.42).toFixed(1)} ${(b.y - b.r * 0.5).toFixed(1)})"/>`;
      const fs = Math.min(30, b.r * 0.62); if (fs >= 11) s += `<text x="${cx}" y="${(b.y + fs * 0.42).toFixed(1)}" text-anchor="middle" font-size="${fs.toFixed(1)}" fill="${b.t}">${Math.round(b.p)}%</text>`; }
    s += '</g>';
  }
  return `<svg class="helado ${cls}" viewBox="0 0 ${W} ${H}" ${etiqueta ? `role="img" aria-label="${esc(etiqueta)}"` : 'aria-hidden="true"'}>${s}</svg>`;
}
const pct1 = (v) => v.toLocaleString('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
async function vistaCobros(el) {
  if (!esShares()) return sinShares(el, 'Medios de cobro');
  const JUNTOS = S.region === 'AR', MEDIOS = JUNTOS ? COBROS_AR : COBROS;
  const r = await api('/api/cobros?region=' + S.region), N = r.meses.length;
  if (!S.cb || S.cb.region !== S.region) S.cb = { region: S.region, i: null, med: null, loc: null, tipo: '', modo: 'huella' };
  const E = S.cb, IX = MEDIOS.map(x => (x.ks || [x.k]).map(k => r.medios.indexOf(k))), iMP = r.medios.indexOf('mercado_pago'), val = (x, j) => IX[j].reduce((a, k) => a + (x[k] || 0), 0), iG = r.medios.indexOf('gift_cards_luccianos'), iV = r.medios.length;
  // Suma de un conjunto de locales en un mes: importe por medio, total cobrado (sin gift cards) y venta
  const suma = (ls, i) => { const m = MEDIOS.map(() => 0); let g = 0, v = 0, mp = 0; for (const l of ls) { const x = l.m[i]; if (!x) continue; IX.forEach((_, j) => { m[j] += val(x, j); }); mp += x[iMP] || 0; g += x[iG] || 0; v += x[iV] || 0; } const t = m.reduce((a, b) => a + b, 0); return { m, t, g, v, mp, p: m.map(x => t ? x / t * 100 : 0) }; };
  const deTipo = () => r.locales.filter(l => !E.tipo || l.grupo === E.tipo);
  const cab = `<div class="encabezado"><div><h1>Medios de cobro</h1><p>Con qué se paga en ${esc(reg().nombre)}, mes por mes y local por local · importes con IVA.</p></div><div class="acciones"><button class="btn" id="b-csv">${ICO.download}Bajar a Excel</button></div></div>`;
  const conDatos = (i) => r.locales.some(l => l.m[i] && MEDIOS.some((_, j) => val(l.m[i], j) > 0));
  const hay = r.meses.map((_, i) => conDatos(i)), ult = hay.lastIndexOf(true);
  if (ult < 0) { el.innerHTML = cab.replace(/<div class="acciones">.*?<\/div>/, '') + `<div class="panel"><div class="vacio"><span class="grande">Todavía no hay cobros de ${esc(reg().nombre)}</span>Los cierres de caja de esta región llegan sin el detalle de los medios de cobro.</div></div>`; return; }
  const parcial = r.ultimo_dia && r.meses[N - 1] === r.ultimo_dia.slice(0, 7) && r.ultimo_dia !== finDeMesF(r.meses[N - 1]);
  if (E.i == null || !hay[E.i]) E.i = ult === N - 1 && parcial && hay[N - 2] ? N - 2 : ult;
  const tipos = new Set(r.locales.map(l => l.grupo)).size > 1;
  // Solo los gustos que existen en la región (Europa informa efectivo y tarjeta)
  const usados = MEDIOS.map((_, j) => r.locales.some(l => l.m.some(x => x && val(x, j) > 0)));
  if (E.med != null && !usados[E.med]) E.med = null;
  el.innerHTML = `${cab}
    <section class="panel cb-hero"><div class="cb-helado" id="cb-helado"></div><div class="cb-info"><p class="cb-mes" id="cb-mes"></p><h2 id="cb-frase"></h2><div class="cb-filas" id="cb-filas"></div><p class="cb-nota" id="cb-nota"></p>${JUNTOS ? '<p class="cb-nota cb-aclara">Tarjeta, QR y Mercado Pago van juntos: un mismo pago puede registrarse de las dos formas.</p>' : ''}</div></section>
    <section class="panel cb-meses"><div class="cl-tit con"><div><h2 id="cb-tit"></h2><p id="cb-tp"></p></div>${tipos ? `<div class="seg seg-f" id="cb-tipo">${TIPOS_LOC.map(([k, t]) => `<button type="button" data-t="${k}">${t}</button>`).join('')}</div>` : ''}</div><div class="mm-des"><div class="cb-minis" id="cb-minis"></div></div></section>
    <section class="panel cb-loc"><div class="cl-tit con"><div><h2>La huella de cada local</h2><p id="cb-sub"></p></div><div class="seg seg-f" id="cb-modo"><button type="button" data-m="huella">Huella</button><button type="button" data-m="tabla">Tabla</button></div></div><div id="cb-cuerpo"></div></section>`;
  const nomI = (i) => nomMesMay(r.meses[i]);
  const partes = (p) => MEDIOS.map((c, j) => ({ ...c, p: p[j] }));
  const arriba = () => {
    const i = E.i, T = suma(deTipo(), i), A = i >= 12 && hay[i - 12] ? suma(deTipo(), i - 12) : null, j = E.med;
    $('#cb-helado', el).innerHTML = heladoSvg(partes(T.p), { sel: j, etiqueta: `Medios de cobro de ${nomI(i)}: ${MEDIOS.map((c, q) => usados[q] ? `${c.n} ${Math.round(T.p[q])}%` : '').filter(Boolean).join(', ')}` });
    $('#cb-mes', el).textContent = `${nomI(i)}${parcial && i === N - 1 ? `, hasta el ${+r.ultimo_dia.slice(8)}` : ''}: ${dinero(T.t)}`;
    const orden = T.p.map((p, q) => [p, q]).sort((a, b) => b[0] - a[0]), my = orden[0][1], sg = my === 2 ? orden[1][1] : 2, un = SIMBOLO[reg().moneda] || reg().moneda;
    $('#cb-frase', el).textContent = j == null ? `De cada ${un} 100, ${Math.round(T.p[my])} entraron ${MEDIOS[my].f} y ${Math.round(T.p[sg])} ${MEDIOS[sg].f}.` : `De cada ${un} 100, ${Math.round(T.p[j])} entraron ${MEDIOS[j].f}${!A ? '' : Math.abs(T.p[j] - A.p[j]) < 0.5 ? ', igual que un año antes' : `, contra ${Math.round(A.p[j])} un año antes`}.`;
    $('#cb-filas', el).innerHTML = MEDIOS.map((c, q) => { if (!usados[q]) return ''; const d = A ? T.p[q] - A.p[q] : null, ig = d != null && Math.abs(d) < 0.3;
      return `<button type="button" data-j="${q}" class="${j === q ? 'on' : ''}" aria-pressed="${j === q}"><i style="background:${c.c}"></i><span class="n">${c.n}</span><b>${T.p[q] >= 9.95 ? Math.round(T.p[q]) + '%' : pct1(T.p[q])}</b><span class="v">${dinero(T.m[q])}</span><small class="${d == null || ig ? '' : d > 0 ? 'mas' : 'men'}">${d == null ? 'Sin año anterior' : ig ? 'Sin cambios' : `${Math.abs(d).toLocaleString('es-AR', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} puntos ${d > 0 ? 'más' : 'menos'}`}</small></button>`; }).join('');
    $('#cb-nota', el).textContent = T.g > 0 ? `Aparte, ${dinero(T.g)} en gift cards.` : '';
  };
  const minis = () => {
    const j = E.med, xs = deTipo(), P = r.meses.map((_, i) => hay[i] ? suma(xs, i) : null), pr = P.findIndex(Boolean);
    $('#cb-tit', el).textContent = j == null ? 'Los últimos 24 meses' : MEDIOS[j].n;
    $('#cb-tp', el).textContent = j == null ? 'Tocá un mes para verlo arriba. Al elegir un medio de cobro se ve cómo cambió.' : `Del ${Math.round(P[pr].p[j])}% en ${nomMes(r.meses[pr], true).replace(' ', ' de ')} al ${Math.round(P[ult].p[j])}% en ${nomMes(r.meses[ult], true).replace(' ', ' de ')}. Tocá un mes para verlo arriba.`;
    $('#cb-minis', el).innerHTML = P.map((x, i) => `<button type="button" data-i="${i}" class="${i === E.i ? 'on' : ''}" ${x ? '' : 'disabled'} aria-pressed="${i === E.i}" aria-label="${esc(nomMes(r.meses[i], true))}">${heladoSvg(x ? partes(x.p) : [], { W: 44, H: 92, detalle: false, sel: j })}<b>${j == null || !x ? '&nbsp;' : Math.round(x.p[j]) + '%'}</b><span>${MESES_C[+r.meses[i].slice(5) - 1]}</span><span>${r.meses[i].slice(2, 4)}</span></button>`).join('');
    $$('#cb-tipo button', el).forEach(b => b.classList.toggle('on', b.dataset.t === E.tipo));
  };
  let pintarH = null;
  const abajo = () => {
    $$('#cb-modo button', el).forEach(b => b.classList.toggle('on', b.dataset.m === E.modo));
    const c = $('#cb-cuerpo', el), i = E.i, red = suma(deTipo(), i), ls = deTipo().map(l => ({ n: l.local, g: l.grupo, ...suma([l], i) })).filter(l => l.t > 0).sort((a, b) => b.t - a.t);
    $('#cb-sub', el).textContent = E.modo === 'tabla' ? `Lo que cobró cada local en ${nomI(i).toLowerCase()} y qué parte fue con cada medio.` : `${nomI(i)}. Cada punto es un local: más a la derecha, más cobra con ese medio. La raya punteada es el promedio de la red.`;
    if (E.modo === 'tabla') { pintarH = null;
      const cs = MEDIOS.map((x, q) => [x, q]).filter(([, q]) => usados[q]);
      c.innerHTML = `<div class="tabla-wrap tabla-mm"><table class="t-locales t-sh"><thead><tr><th class="fija">Local</th><th class="num">Total</th>${cs.map(([x]) => `<th class="num">${x.n}</th><th class="num">%</th>`).join('')}${JUNTOS ? '<th class="num">Registrado como Mercado Pago</th><th class="num">%</th>' : ''}</tr></thead><tbody>${ls.map(l => `<tr class="click" data-local="${esc(l.n)}" data-ir="${esc(l.n)}"><td class="fija"><b>${esc(l.n)}</b></td><td class="num">${money(l.t)}</td>${cs.map(([, q]) => `<td class="num">${money(l.m[q])}</td><td class="num">${pct1(l.p[q])}</td>`).join('')}${JUNTOS ? `<td class="num">${money(l.mp)}</td><td class="num">${pct1(l.mp / l.t * 100)}</td>` : ''}</tr>`).join('')}</tbody><tfoot><tr class="tot"><td class="fija">Total</td><td class="num">${money(red.t)}</td>${cs.map(([, q]) => `<td class="num">${money(red.m[q])}</td><td class="num">${pct1(red.p[q])}</td>`).join('')}${JUNTOS ? `<td class="num">${money(red.mp)}</td><td class="num">${pct1(red.mp / red.t * 100)}</td>` : ''}</tr></tfoot></table></div>`;
      prepararTablasLargas(c); filtrarLocales(); return; }
    if (!ls.some(l => l.n === E.loc)) E.loc = ls[0].n;
    c.innerHTML = `<div class="cb-sel"><div class="mo-ord"><label for="cb-local">Local</label>${comboHtml('cb-local', E.loc, 'Escribir un local')}</div><p id="cb-lf"></p></div>
      <div class="cb-hu"><div class="cb-dos"><figure>${heladoSvg(partes(red.p), { W: 170, H: 260, etiqueta: 'La red' })}<figcaption>La red</figcaption></figure><figure><div id="cb-lh"></div><figcaption id="cb-ln"></figcaption></figure></div><div class="cb-lz" id="cb-lz"></div></div>`;
    const lz = $('#cb-lz', c), cs = MEDIOS.map((x, q) => ({ ...x, q })).filter(x => usados[x.q]); let pts = [], W = 0, X, alto, ch;
    const local = () => { const l = ls.find(x => x.n === E.loc), d = cs.map(x => ({ x, d: l.p[x.q] - red.p[x.q] })).sort((a, b) => Math.abs(b.d) - Math.abs(a.d))[0];
      $('#cb-lf', c).textContent = Math.abs(d.d) < 2 ? 'Cobra casi igual que la red.' : `Cobra ${pct1(l.p[d.x.q])} ${d.x.f}, ${Math.abs(d.d).toLocaleString('es-AR', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} puntos ${d.d > 0 ? 'más' : 'menos'} que la red.`;
      $('#cb-lh', c).innerHTML = heladoSvg(partes(l.p), { W: 170, H: 260, etiqueta: l.n }); $('#cb-ln', c).textContent = l.n; if (document.activeElement?.id !== 'cb-local') $('#cb-local', c).value = l.n;
      const m = pts.filter(p => p.n === l.n); $('.cb-marca', lz).innerHTML = `<path d="M${m.map(p => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join('L')}"/>${m.map(p => { const iz = p.x > W - 74; return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="9" fill="${p.c}"/><rect x="${(p.x + (iz ? -66 : 13)).toFixed(1)}" y="${(p.y - 11).toFixed(1)}" width="53" height="22" rx="11"/><text x="${(p.x + (iz ? -39.5 : 39.5)).toFixed(1)}" y="${(p.y + 4.5).toFixed(1)}" text-anchor="middle">${pct1(p.p)}</text>`; }).join('')}`; };
    const pintar = (w) => { W = w; ch = w < 620; const izq = ch ? 14 : JUNTOS ? 134 : 128, carril = ch ? 92 : 84, mxP = Math.max(...ls.flatMap(l => cs.map(x => l.p[x.q]))), tope = mxP > 80 ? 100 : mxP > 60 ? 80 : 60; alto = cs.length * carril + 26; X = (p) => izq + p / tope * (W - izq - 16);
      const mxT = Math.max(...ls.map(l => l.t)), md = carril / 2 - (ch ? 16 : 8); pts = [];
      const fondo = cs.map((x, k) => { const yc = k * carril + carril / 2 + (ch ? 8 : 0), us = []; for (const l of ls) { const r1 = (ch ? 2.5 : 3.5) + Math.sqrt(l.t / mxT) * (ch ? 3 : 4.5), px = X(l.p[x.q]); let y = 0; for (let a = 0; a < 50; a++) { y = (a % 2 ? 1 : -1) * Math.ceil(a / 2) * 3; if (Math.abs(y) > md) { y = ((us.length * 7) % (2 * md)) - md; break; } if (!us.some(u => (u.x - px) ** 2 + (u.y - y) ** 2 < (u.r + r1) ** 2 * 0.8)) break; } us.push({ x: px, y, r: r1 }); pts.push({ n: l.n, x: px, y: yc + y, r: r1, c: x.c, p: l.p[x.q] }); }
        const xr = X(red.p[x.q]).toFixed(1); return `${!ch && x.l2 ? `<text class="cb-car" y="${yc - 4}">${x.l2[0]}</text><text class="cb-car" y="${yc + 14}">${x.l2[1]}</text>` : `<text class="cb-car" x="0" y="${ch ? k * carril + 14 : yc + 5}">${x.n}</text>`}<path class="cb-red" d="M${xr} ${yc - md}V${yc + md}"/>`; }).join('');
      const eje = Array.from({ length: tope / 20 + 1 }, (_, k) => k * 20).map(p => `<path class="g-grid" d="M${X(p).toFixed(1)} 4V${alto - 24}"/><text class="g-eje" x="${X(p).toFixed(1)}" y="${alto - 6}" text-anchor="middle">${p}%</text>`).join('');
      lz.innerHTML = `<svg width="${W}" height="${alto}" viewBox="0 0 ${W} ${alto}" role="img" aria-label="Porcentaje de cada medio de cobro en cada local">${eje}${fondo}${pts.map(p => `<circle class="cb-pt" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.r.toFixed(1)}" fill="${p.c}" data-n="${esc(p.n)}"><title>${esc(p.n)}</title></circle>`).join('')}<g class="cb-marca"></g></svg>`; local(); };
    const elegir = (n) => { if (n && n !== E.loc) { E.loc = n; local(); } };
    lz.onpointerover = (e) => { if (e.pointerType === 'mouse') elegir(e.target.closest('.cb-pt')?.dataset.n); };
    lz.onclick = (e) => { const b = lz.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top, q = pts.map(p => [(p.x - x) ** 2 + (p.y - y) ** 2, p]).sort((a, z) => a[0] - z[0])[0]; if (q && q[0] < 500) elegir(q[1].n); };
    conectarCombo($('#cb-local', c), $('#cb-local-l', c), { valor: () => E.loc, opciones: () => ls.map(l => ({ local: l.n, grupo: l.g })).sort((a, b) => a.local.localeCompare(b.local, 'es')), elegir });
    alAncho(lz, pintar);
  };
  arriba(); minis(); abajo();
  const des = $('.cb-meses .mm-des', el); des.scrollLeft = des.scrollWidth;
  $('#cb-filas', el).onclick = (e) => { const b = e.target.closest('[data-j]'); if (!b) return; E.med = E.med === +b.dataset.j ? null : +b.dataset.j; arriba(); minis(); };
  $('#cb-minis', el).onclick = (e) => { const b = e.target.closest('[data-i]'); if (!b || b.disabled) return; E.i = +b.dataset.i; arriba(); minis(); abajo(); };
  const ti = $('#cb-tipo', el); if (ti) ti.onclick = (e) => { const b = e.target.closest('[data-t]'); if (b && b.dataset.t !== E.tipo) { E.tipo = b.dataset.t; arriba(); minis(); abajo(); } };
  $('#cb-modo', el).onclick = (e) => { const b = e.target.closest('[data-m]'); if (b && b.dataset.m !== E.modo) { E.modo = b.dataset.m; abajo(); } };
  $('#b-csv', el).onclick = () => {
    const cs = MEDIOS.map((x, q) => [x, q]).filter(([, q]) => usados[q]), t = (x) => [csvNum(x.t), ...cs.map(([, q]) => csvNum(x.m[q])), ...cs.map(([, q]) => csvNum(x.p[q])), csvNum(x.g), ...(JUNTOS ? [csvNum(x.mp), csvNum(x.t ? x.mp / x.t * 100 : 0)] : [])], enc = ['Total', ...cs.map(([x]) => x.n), ...cs.map(([x]) => x.n + ' (%)'), 'Gift cards', ...(JUNTOS ? ['Registrado como Mercado Pago', 'Registrado como Mercado Pago (%)'] : [])], xs = deTipo();
    bajarCSV([[`Medios de cobro ${reg().nombre} (${reg().moneda})`], [], ['Por mes'], ['Mes', ...enc], ...r.meses.map((k, i) => hay[i] ? [nomMes(k, true), ...t(suma(xs, i))] : null).filter(Boolean), [], [`Por local, ${nomMes(r.meses[E.i], true)}`], ['Local', ...enc], ...xs.map(l => [l.local, suma([l], E.i)]).filter(x => x[1].t > 0).sort((a, b) => b[1].t - a[1].t).map(([n, x]) => [n, ...t(x)])], `cobros-${S.region.toLowerCase()}.csv`);
  };
}

// ---- 2.3.0: ACUERDO CON MASTERCARD (solo Argentina) ----
// Los regalos salen a $ 0,01 en la caja: acá se valorizan y se suman aparte de la venta. Los datos llegan del panel web de Shares (ver ventas-api).
const MC_P = [{ k: 'c', n: 'Cuartos', c: '#93b45f', o: '#7b9c49' }, { k: 'k', n: 'Kilos', c: '#dd7389', o: '#c65a71' }];
// Pote de telgopor de heladería, bajo y ancho (el de 1 kg mide 17,5 x 11,5 cm), destapado y con el helado asomando
function poteTelgopor(c, o) {
  const id = 'pt' + (++conoN), bolitas = Array.from({ length: 330 }, (_, i) => { const az = (n) => { const v = Math.sin(i * 12.9898 + n * 78.233) * 43758.5453; return v - Math.floor(v); }; return `<circle cx="${(22 + az(1) * 196).toFixed(1)}" cy="${(116 + az(2) * 104).toFixed(1)}" r="${(2.4 + az(3) * 2.6).toFixed(1)}"/>`; }).join('');
  const cuerpo = 'M20 104L33 200C36 226 204 226 207 200L220 104C200 132 40 132 20 104Z';
  return `<svg class="helado pote-t" viewBox="0 0 240 226" aria-hidden="true"><defs><linearGradient id="${id}"><stop offset="0" stop-color="#dcdad5"/><stop offset=".22" stop-color="#f7f6f3"/><stop offset=".55" stop-color="#ffffff"/><stop offset="1" stop-color="#d3d0ca"/></linearGradient><clipPath id="${id}c"><path d="${cuerpo}"/></clipPath></defs>
    <ellipse cx="120" cy="92" rx="112" ry="31" fill="#f1efeb" stroke="#bdb8af" stroke-width="1.5"/><ellipse cx="120" cy="91" rx="93" ry="23" fill="#d6d2ca"/>
    <path d="M28 94C22 66 44 50 66 54C68 26 108 8 132 24C158 12 190 34 184 56C208 52 220 72 212 94C200 118 40 118 28 94Z" fill="${c}"/>
    <path d="M66 54C78 48 96 52 102 64M132 24C118 28 110 40 114 52M184 56C172 48 152 52 146 66M44 84C64 74 88 78 102 90M128 88C146 74 178 74 198 86M92 40C100 32 112 30 118 34" fill="none" stroke="${o}" stroke-width="4.5" stroke-linecap="round"/>
    <path d="M52 68C56 62 62 61 66 62M138 32C146 29 154 31 158 35M172 64C180 61 188 62 192 66" fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="4.5" stroke-linecap="round"/>
    <path d="${cuerpo}" fill="url(#${id})" stroke="#bdb8af" stroke-width="1.5"/><g clip-path="url(#${id}c)" fill="none" stroke="#c4c0b8" stroke-width=".7" opacity=".6">${bolitas}</g>
    <path d="M8 92C8 132 232 132 232 92L232 106C232 147 8 147 8 106Z" fill="url(#${id})" stroke="#bdb8af" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 92A112 31 0 0 0 232 92L213 91A93 23 0 0 1 27 91Z" fill="#fbfaf8" stroke="#bdb8af" stroke-width="1"/></svg>`;
}
// 2.10.0: unidades entregadas contra el tope del acuerdo y, al ritmo de los últimos 7 días, con cuánto cerraría
function mcAvance(r) {
  const ult = r.evol[r.evol.length - 1][0], sem = r.evol.slice(-7);
  return MC_P.map((x, i) => {
    const P = [r.prods.C, r.prods.K][i], u = r.evol.reduce((a, d) => a + d[i + 1], 0), q = P.tope - u, ritmo = sem.reduce((a, d) => a + d[i + 1], 0) / sem.length, faltan = r.fin > ult ? Math.round((Date.parse(r.fin) - Date.parse(ult)) / 864e5) : 0, cierre = Math.round(u + ritmo * faltan), dia = ritmo > 0 ? Math.ceil(q / ritmo) : 0;
    const fin = q <= 0 ? 'Se alcanzó el tope' : !faltan ? `El acuerdo cerró con <b>${pct1(u / P.tope * 100)}</b> del tope` : cierre >= P.tope ? `A este ritmo, se llega al tope el <b>${fmtF(sumarDiasF(ult, dia))}</b>` : `A este ritmo, cierra el ${fmtFC(r.fin)} con <b>${num(cierre)}</b>, el ${pct1(cierre / P.tope * 100)} del tope`;
    return `<div class="mc-av"><div class="mc-av1"><h3>${x.n}</h3><strong>${pct1(u / P.tope * 100)}</strong></div><div class="mc-avb" role="img" aria-label="${x.n}: ${num(u)} de ${num(P.tope)}"><i style="width:${Math.min(100, u / P.tope * 100).toFixed(1)}%;background:${x.c}"></i></div>
      <dl><div><dt>Entregados</dt><dd>${num(u)}</dd></div><div><dt>Tope</dt><dd>${num(P.tope)}</dd></div><div><dt>${q < 0 ? 'Excedidos' : 'Quedan'}</dt><dd>${num(Math.abs(q))}</dd></div><div><dt>Por día</dt><dd>${num(ritmo)}</dd></div></dl><p>${fin}</p></div>`;
  }).join('');
}
async function vistaMastercard(el) {
  if (S.region !== 'AR') { el.innerHTML = '<div class="encabezado"><div><h1>Mastercard</h1></div></div><div class="panel"><div class="vacio"><span class="grande">El acuerdo es de Argentina</span>Para verlo, elegí Argentina arriba a la derecha.</div></div>'; return; }
  const E = S.mc || (S.mc = { mes: '', local: '', tipo: '', dia: null });
  const r = await api('/api/mastercard?region=AR' + (E.mes ? '&mes=' + E.mes : '')), PR = [r.prods.C, r.prods.K], N = r.dias.length;
  if (E.dia != null && E.dia >= N) E.dia = null;
  if (E.local && !r.locales.some(l => l.local === E.local)) E.local = '';
  const nomM = (k) => nomMesMay(k), sum = (a) => E.dia == null ? a.reduce((x, y) => x + y, 0) : a[E.dia] || 0;
  const cuenta = (ls) => { const o = { v: 0, t: 0, tj: 0, c: 0, k: 0 }; for (const l of ls) for (const q in o) o[q] += sum(l[q]); o.mc = o.c * PR[0].valor + o.k * PR[1].valor; o.min = o.c * PR[0].minimo + o.k * PR[1].minimo; return o; };
  const elegidos = () => r.locales.filter(l => (!E.local || l.local === E.local) && (!E.tipo || l.grupo === E.tipo));
  const hayAlgo = r.locales.some(l => l.c.some(Boolean) || l.k.some(Boolean)), fd = (i) => fmtF(r.dias[i]);
  // 2.12.2: días con regalos cuya venta todavía no llegó (vendió menos de la mitad de los locales habituales): no se calcula ningún porcentaje con ellos
  const conV = r.dias.map((_, i) => r.locales.filter(l => l.v[i] > 0).length), normalV = Math.max(...conV, 1), sinV = r.dias.map((_, i) => conV[i] < normalV * .5 && r.locales.some(l => l.c[i] || l.k[i])), faltaV = r.dias.filter((_, i) => sinV[i]);
  const incompleta = () => (E.dia == null ? faltaV.length > 0 : sinV[E.dia]);
  const aviso = !r.estado.configurado && hayAlgo ? '' : !r.estado.configurado ? 'Falta cargar en Cloudflare el acceso al panel de Shares para poder leer estos datos.'
    : r.estado.error ? `La última lectura de Shares no se pudo hacer: ${r.estado.error}${hayAlgo ? ' Se muestra lo que ya estaba guardado.' : ''}`
      : faltaV.length ? `Los regalos están completos hasta el ${fmtF(r.dias[N - 1])}. Falta la venta de los locales ${faltaV.length === 1 ? `del ${fmtF(faltaV[0])}` : `de ${faltaV.length} días, entre el ${fmtF(faltaV[0])} y el ${fmtF(faltaV[faltaV.length - 1])}`}, que Shares todavía no envió: en esos días no se muestra el porcentaje.`
      : r.sin_leer.length ? `Se están leyendo los datos de Shares: ${r.sin_leer.length === 1 ? 'falta 1 día' : `faltan ${r.sin_leer.length} días`}.` : '';
  const vacio = !hayAlgo && !!aviso;   // todavía no se leyó nada: no se muestran ceros como si fueran el resultado
  el.innerHTML = `<div class="encabezado"><div><h1>Mastercard</h1><p>Cada cuarto se valoriza a ${money(PR[0].valor)} y cada kilo a ${money(PR[1].valor)}.</p></div><div class="acciones">${esAdmin() && r.estado.configurado && (r.estado.error || r.sin_leer.length) ? `<button class="btn" id="mc-leer">${ICO.refresh}Leer ahora</button>` : ''}${vacio ? '' : `<button class="btn" id="b-csv">${ICO.download}Bajar a Excel</button>`}</div></div>
    ${vacio ? `<div class="panel"><div class="vacio"><span class="grande">Todavía no hay datos del acuerdo</span>${esc(aviso)}</div></div>` : `${aviso ? `<div class="mc-aviso" role="status">${esc(aviso)}</div>` : ''}
    <div class="mc-filtros"><div class="mo-ord"><label for="mc-mes">Mes</label>${comboHtml('mc-mes', nomM(r.mes), 'Escribir un mes')}</div><div class="mo-ord"><label for="mc-local">Local</label>${comboHtml('mc-local', E.local, 'Todos los locales')}</div>
      <div class="seg seg-f" id="mc-tipo">${TIPOS_LOC.map(([k, t]) => `<button type="button" data-t="${k}">${t}</button>`).join('')}</div><button type="button" class="sh-limpiar" id="mc-lim">${ICO.x}Limpiar filtros</button></div>
    <section class="panel mc-pan"><div class="mc-hero"><div class="mc-cob"><div class="mc-marcas"><img class="mc-lu" src="logo-negro.png" alt="Lucciano's"><span aria-hidden="true">+</span><img class="mc-logo" src="mastercard.png" alt="Mastercard"></div><p class="mc-per" id="mc-per"></p><strong id="mc-tot"></strong><p class="mc-rep" id="mc-rep"></p></div><div class="mc-hel" id="mc-hel"></div></div>
      <dl id="mc-suma"></dl><div class="mc-barra" id="mc-barra" aria-hidden="true"><i></i><i></i></div></section>
    ${r.evol?.length && r.fin && r.prods.C.tope ? `<section class="panel cb-loc" id="mc-evo"><div class="cl-tit con"><div><h2>Evolución del acuerdo</h2><p>Todos los locales. El acuerdo ${r.evol[r.evol.length - 1][0] >= r.fin ? 'terminó' : 'termina'} el ${fmtF(r.fin)}; datos del ${fmtFC(r.evol[0][0])} al ${fmtFC(r.evol[r.evol.length - 1][0])}.</p></div></div><div class="mc-evs">${mcAvance(r)}</div><div class="mc-gr"><div class="mm-des"><div class="mc-ev" id="mc-ev"></div></div><div class="g-tip" id="mc-evt" hidden></div></div></section>` : ''}
    <section class="panel cb-loc"><div class="cl-tit con"><div><h2>Día por día</h2><p id="mc-sub"></p></div><div class="mc-ley">${MC_P.map(x => `<span><i style="background:${x.c}"></i>${x.n}</span>`).join('')}</div></div><div class="mc-gr"><div class="mm-des"><div class="mc-lz" id="mc-lz"></div></div><div class="g-tip" id="mc-tip" hidden></div></div></section>
    <section class="panel cb-loc"><div class="cl-tit con"><div><h2>Por local</h2><p id="mc-tp"></p></div></div><div id="mc-tabla"></div></section>
    ${esAdmin() ? '<section class="panel cb-loc" id="mc-rev"></section>' : ''}`}`;
  const bl = $('#mc-leer', el); if (bl) bl.onclick = async () => { bl.disabled = true; toast('Leyendo Shares. La pantalla se completa sola.'); try { await api('/api/mastercard/leer', { method: 'POST' }); } catch (e) { toast(e.message, true); } marcarViejas(); if (location.hash === '#/mastercard') redibujoSuave(() => router()); };
  if (vacio) return;
  const lz = $('#mc-lz', el); let W = 0;
  const arriba = () => {
    const T = cuenta(elegidos()), quien = E.local || ({ Propios: 'Locales propios', Franquicias: 'Franquicias' }[E.tipo] || 'Todos los locales');
    $('#mc-per', el).textContent = `${quien}, ${E.dia == null ? `del 1 al ${N} de ${MESES_L[+r.mes.slice(5) - 1].toLowerCase()}` : fmtF(r.dias[E.dia])}`;
    $('#mc-tot', el).textContent = money(T.mc);
    $('#mc-hel', el).innerHTML = MC_P.map((x, i) => `<figure>${poteTelgopor(x.c, x.o)}<figcaption><b>${num(T[x.k])}</b><span>${i ? 'kilos' : 'cuartos'}</span><strong>${money(T[x.k] * PR[i].valor)}</strong></figcaption></figure>`).join('');
    $('#mc-suma', el).innerHTML = `<div><dt>Venta de los locales</dt><dd>${money(T.v)}</dd></div><span aria-hidden="true">+</span><div class="mc"><dt>Regalos del acuerdo</dt><dd>${money(T.mc)}</dd></div><span aria-hidden="true">=</span><div class="tot"><dt>Total</dt><dd>${money(T.v + T.mc)}</dd></div>`;
    const pc = T.v + T.mc ? T.mc / (T.v + T.mc) * 100 : 0; $('#mc-rep', el).innerHTML = `<b>${pct1(pc)}</b> de la venta total`; const inc = incompleta(); for (const q of ['#mc-rep', '#mc-suma', '#mc-barra']) $(q, el).style.display = inc ? 'none' : ''; $('#mc-barra', el).lastElementChild.style.flexBasis = pc + '%';
    $('#mc-lim', el).disabled = !(E.local || E.tipo || E.dia != null || E.mes);
    $$('#mc-tipo button', el).forEach(b => b.classList.toggle('on', b.dataset.t === E.tipo));
  };
  // Un día: canjes, importes y cuánto representan sobre la venta (la misma cuenta que el porcentaje de arriba)
  const delDia = (i) => { const o = { c: 0, k: 0, v: 0 }; for (const l of elegidos()) { o.c += l.c[i]; o.k += l.k[i]; o.v += l.v[i]; } o.ic = o.c * PR[0].valor; o.ik = o.k * PR[1].valor; o.mc = o.ic + o.ik; o.p = o.v + o.mc ? o.mc / (o.v + o.mc) * 100 : 0; return o; };
  const barras = () => {
    if (!W) return; const izq = 74, an = (W - izq) / N, chico = an < 32, H = 268, sup = chico ? 44 : 24, base = H - 44;
    const D = r.dias.map((_, i) => delDia(i)), mx = Math.max(1, ...D.map(x => x.mc)), y = (v) => base - v / mx * (base - sup), q = Math.min(4, an * 0.12), b = Math.min(38, an - 2 * q);
    lz.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="group" aria-label="Importe a cobrar a Mastercard por día">${[0, .5, 1].map(f => `<path class="g-grid" d="M${izq} ${y(mx * f).toFixed(1)}H${W}"/><text class="g-eje" x="${izq - 8}" y="${(y(mx * f) + 4).toFixed(1)}" text-anchor="end">${f && mx > 1 ? moneyCorto(mx * f) : f ? '' : '$ 0'}</text>`).join('')}<text class="g-eje mc-pv" x="${izq - 8}" y="${H - 6}" text-anchor="end">% s/ venta</text>
      ${D.map((d, i) => { const m = izq + an * (i + .5), x = m - b / 2, yc = y(d.ic), yk = y(d.mc), n = d.c + d.k, ty = yk - 7; return `<g class="mc-dia ${E.dia == null || E.dia === i ? '' : 'no'}" data-i="${i}" tabindex="0" role="button" aria-pressed="${E.dia === i}" aria-label="${fd(i)}: ${num(n)} canjes, ${money(d.mc)}${sinV[i] ? '' : `, ${pct1(d.p)} de la venta`}"><rect class="fdo" x="${(izq + an * i).toFixed(1)}" y="0" width="${an.toFixed(1)}" height="${H}"/>${d.c ? `<rect x="${x.toFixed(1)}" y="${yc.toFixed(1)}" width="${b.toFixed(1)}" height="${(base - yc).toFixed(1)}" fill="${MC_P[0].c}"/>` : ''}${d.k ? `<rect x="${x.toFixed(1)}" y="${yk.toFixed(1)}" width="${b.toFixed(1)}" height="${Math.max(1, yc - yk - (d.c ? 2 : 0)).toFixed(1)}" fill="${MC_P[1].c}"/>` : ''}${n ? `<text class="mc-n" ${chico ? `transform="translate(${(m + 4).toFixed(1)} ${ty.toFixed(1)}) rotate(-90)"` : `x="${m.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="middle"`}>${num(n)}</text>` : ''}<text class="g-eje" x="${m.toFixed(1)}" y="${H - 25}" text-anchor="middle">${+r.dias[i].slice(8)}</text>${d.mc ? `<text class="mc-p" x="${m.toFixed(1)}" y="${H - 6}" text-anchor="middle">${sinV[i] ? '—' : (d.p < .5 ? '<1' : Math.round(d.p)) + (chico ? '' : '%')}</text>` : ''}</g>`; }).join('')}</svg>`;
  };
  // Recuadro que acompaña al mouse: queda dentro del gráfico y no mueve nada
  const verTip = (t, caja, x, html) => { const des = $('.mm-des', caja), an = caja.clientWidth, px = x - des.scrollLeft; t.innerHTML = html; t.hidden = false; t.style.left = Math.max(0, px + 14 + t.offsetWidth > an ? px - t.offsetWidth - 14 : px + 14) + 'px'; };
  const tip = $('#mc-tip', el), tipDia = (i) => { const d = delDia(i), w = (W - 74) / N; verTip(tip, tip.parentElement, 74 + w * (i + .5), `<b>${fd(i)}</b>${MC_P.map((x, q) => `<div class="mc-l"><i style="background:${x.c}"></i><span>${x.n}</span><em>${num(d[x.k])}</em><em>${money(q ? d.ik : d.ic)}</em></div>`).join('')}<div class="mc-l tot"><i></i><span>Total</span><em>${num(d.c + d.k)}</em><em>${money(d.mc)}</em></div><div class="tv">${sinV[i] ? 'Venta pendiente de Shares' : `${pct1(d.p)} de la venta`}</div>`); };
  // Evolución: porcentaje acumulado del tope
  const ev = $('#mc-ev', el), evt = $('#mc-evt', el); let WE = 0;
  const TP = [r.prods.C.tope, r.prods.K.tope], ac = []; if (ev) r.evol.reduce((a, d) => { const z = [a[0] + d[1], a[1] + d[2]]; ac.push(z); return z; }, [0, 0]);
  const evolucion = () => {
    if (!WE) return; const H = 236, izq = 46, der = 52, base = H - 26, n = ac.length, mx = Math.max(100, ...ac[n - 1].map((v, q) => v / TP[q] * 100)), X = (i) => n < 2 ? izq : izq + (WE - izq - der) * i / (n - 1), y = (p) => base - p / mx * (base - 14), cada = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((WE - izq - der) / 52))));
    const fin = ac[n - 1].map((v, q) => ({ q, p: v / TP[q] * 100 })), ys = fin.map(f => y(f.p) + 4); if (Math.abs(ys[0] - ys[1]) < 15) { const s = ys[0] <= ys[1] ? 0 : 1, c = (ys[0] + ys[1]) / 2; ys[s] = c - 7.5; ys[1 - s] = c + 7.5; }
    ev.innerHTML = `<svg width="${WE}" height="${H}" viewBox="0 0 ${WE} ${H}" role="img" aria-label="Porcentaje del tope entregado, acumulado por día">${[0, 25, 50, 75, 100].map(p => `<path class="${p === 100 ? 'mc-top' : 'g-grid'}" d="M${izq} ${y(p).toFixed(1)}H${WE - der}"/><text class="g-eje" x="${izq - 8}" y="${(y(p) + 4).toFixed(1)}" text-anchor="end">${p}%</text>`).join('')}<text class="g-eje" x="${WE - der + 6}" y="${(y(100) + 4).toFixed(1)}">Tope</text>
      ${r.evol.map((d, i) => (n - 1 - i) % cada ? '' : `<text class="g-eje" x="${X(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${fmtFC(d[0])}</text>`).join('')}<path class="mc-cz" d="" />
      ${MC_P.map((x, q) => `<path d="${ac.map((z, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${y(z[q] / TP[q] * 100).toFixed(1)}`).join('')}" fill="none" stroke="${x.c}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${X(n - 1).toFixed(1)}" cy="${y(fin[q].p).toFixed(1)}" r="4.5" fill="${x.c}"/><text class="mc-n" x="${WE - der + 8}" y="${ys[q].toFixed(1)}">${Math.round(fin[q].p)}%</text>`).join('')}</svg>`;
    const de = (e) => { const b = ev.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.round((e.clientX - b.left - izq) / (WE - izq - der) * (n - 1)))); $('.mc-cz', ev).setAttribute('d', `M${X(i).toFixed(1)} 10V${base}`); verTip(evt, evt.parentElement, X(i), `<b>${fmtF(r.evol[i][0])}</b>${MC_P.map((x, q) => `<div class="mc-l"><i style="background:${x.c}"></i><span>${x.n}</span><em>${num(ac[i][q])}</em><em>${pct1(ac[i][q] / TP[q] * 100)}</em></div>`).join('')}<div class="tv">Acumulado contra el tope</div>`); };
    ev.onpointermove = de; ev.onpointerdown = de; ev.onpointerleave = () => { evt.hidden = true; $('.mc-cz', ev).setAttribute('d', ''); };
  };
  if (ev) alAncho(ev, (w) => { WE = w; evolucion(); });
  const detalleDia = (i) => { if (i == null) { $('#mc-sub', el).textContent = 'Importe de los regalos por día; arriba de cada barra, la cantidad de canjes. Tocá un día para ver solo ese día en toda la pantalla.'; return; }
    const ls = elegidos(), c = ls.reduce((a, l) => a + l.c[i], 0), k = ls.reduce((a, l) => a + l.k[i], 0); $('#mc-sub', el).textContent = `${fd(i)}: ${num(c)} cuartos y ${num(k)} kilos, ${money(c * PR[0].valor + k * PR[1].valor)}.`; };
  const tabla = () => {
    const xs = elegidos().map(l => ({ n: l.local, ...cuenta([l]) })).sort((a, b) => b.mc - a.mc || b.v - a.v), T = cuenta(elegidos()), mV = Math.max(1, ...xs.map(x => x.v)), mM = Math.max(1, ...xs.map(x => x.mc)), con = xs.filter(x => x.mc > 0).length;
    $('#mc-tp', el).textContent = E.local ? (con ? 'El local entregó regalos en este período.' : 'El local no entregó regalos en este período.') : `${num(con)} de ${num(xs.length)} locales entregaron regalos.`;
    const f = (x, b) => `<td class="num">${b ? `<i class="mc-b v"><i style="width:${x.v / mV * 100}%"></i></i>` : ''}${money(x.v)}</td><td class="num">${num(x.c)}</td><td class="num">${num(x.k)}</td><td class="num">${b ? `<i class="mc-b"><i style="width:${x.c * PR[0].valor / mM * 100}%;background:${MC_P[0].c}"></i><i style="width:${x.k * PR[1].valor / mM * 100}%;background:${MC_P[1].c}"></i></i>` : ''}${money(x.mc)}</td><td class="num mc-t">${money(x.v + x.mc)}</td><td class="num">${x.v && !incompleta() ? pct1(x.mc / (x.v + x.mc) * 100) : '—'}</td>`;
    const c = $('#mc-tabla', el), q = $('.tl-buscar input', c)?.value || '';
    c.innerHTML = `<div class="tabla-wrap tabla-mm"><table class="t-locales t-sh"><thead><tr><th class="fija">Local</th><th class="num">Venta</th><th class="num">Cuartos</th><th class="num">Kilos</th><th class="num">Regalos</th><th class="num">Total</th><th class="num">%</th></tr></thead><tbody>${xs.map(x => `<tr class="click" data-local="${esc(x.n)}" data-ir="${esc(x.n)}"><td class="fija"><b>${esc(x.n)}</b></td>${f(x, 1)}</tr>`).join('')}</tbody><tfoot><tr class="tot"><td class="fija">Total</td>${f(T, 0)}</tr></tfoot></table></div>`;
    prepararTablasLargas(c); const n = $('.tl-buscar input', c); if (q && n) { n.value = q; n.dispatchEvent(new Event('input', { bubbles: true })); } filtrarLocales();
  };
  // Controles antes de reclamarle el importe a Mastercard
  const raros = () => { const out = []; for (const l of elegidos()) r.dias.forEach((f, i) => { if (E.dia != null && E.dia !== i) return; const min = l.c[i] * PR[0].minimo + l.k[i] * PR[1].minimo; if (l.tj[i] > 0 && min > l.tj[i]) out.push({ local: l.local, f, c: l.c[i], k: l.k[i], min, tj: l.tj[i] }); }); return out.sort((a, b) => b.min / b.tj - a.min / a.tj); };
  const caros = () => r.precio_lista.filter(x => elegidos().some(l => l.local === x.local) && (E.dia == null || r.dias[E.dia] === x.fecha));
  const revisar = () => {   // control interno: solo administradores
    if (!esAdmin()) return;
    const xs = raros(), cs = caros();
    $('#mc-rev', el).innerHTML = `<div class="cl-tit con"><div><h2>Para revisar antes de cobrar</h2><p>${xs.length ? `En ${xs.length === 1 ? 'este caso' : `estos ${num(xs.length)} casos`} las compras mínimas para dar esos regalos superan todo lo que el local cobró ese día con tarjeta, QR y Mercado Pago. Pueden ser regalos mal cargados en la caja.` : 'Ningún local entregó más regalos de los que permite lo que cobró con tarjeta, QR y Mercado Pago.'}</p></div></div>
      ${xs.length ? `<div class="tabla-wrap tabla-mm"><table class="t-locales t-sh"><thead><tr><th class="fija">Local</th><th>Día</th><th class="num">Cuartos</th><th class="num">Kilos</th><th class="num">Compra mínima</th><th class="num">Cobrado</th></tr></thead><tbody>${xs.map(x => `<tr data-local="${esc(x.local)}"><td class="fija"><b>${esc(x.local)}</b></td><td>${fmtF(x.f)}</td><td class="num">${num(x.c)}</td><td class="num">${num(x.k)}</td><td class="num">${money(x.min)}</td><td class="num">${money(x.tj)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${cs.length ? `<p class="mc-caros">${cs.map(x => `${esc(x.local)}, ${fmtF(x.fecha)}: ${x.cantidad === 1 ? 'una unidad salió' : `${num(x.cantidad)} unidades salieron`} a precio real en la caja. ${x.cantidad === 1 ? 'Ya está' : 'Ya están'} en la venta y ${x.cantidad === 1 ? 'figura' : 'figuran'} también en los regalos.`).join('<br>')}</p>` : ''}`;
    prepararTablasLargas($('#mc-rev', el)); filtrarLocales();
  };
  const todo = () => { arriba(); barras(); detalleDia(E.dia); tabla(); revisar(); };
  alAncho(lz, (w) => { W = w; barras(); });
  todo(); const des = lz.parentElement; des.scrollLeft = des.scrollWidth;
  const elegirDia = (g) => { E.dia = E.dia === +g.dataset.i ? null : +g.dataset.i; const i = g.dataset.i; todo(); $(`.mc-dia[data-i="${i}"]`, lz)?.focus({ preventScroll: true }); };
  lz.onclick = (e) => { const g = e.target.closest('.mc-dia'); if (g) elegirDia(g); };
  lz.onkeydown = (e) => { const g = e.target.closest('.mc-dia'); if (g && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); elegirDia(g); } };
  lz.onpointerover = (e) => { const g = e.target.closest('.mc-dia'); if (g && e.pointerType === 'mouse') { detalleDia(+g.dataset.i); tipDia(+g.dataset.i); } };
  lz.onpointerleave = () => { tip.hidden = true; detalleDia(E.dia); };
  lz.parentElement.onscroll = () => { tip.hidden = true; };
  $('#mc-tipo', el).onclick = (e) => { const b = e.target.closest('[data-t]'); if (!b || b.dataset.t === E.tipo) return; E.tipo = b.dataset.t; if (E.local && E.tipo && r.locales.find(l => l.local === E.local)?.grupo !== E.tipo) { E.local = ''; $('#mc-local', el).value = ''; } todo(); };
  conectarCombo($('#mc-local', el), $('#mc-local-l', el), { valor: () => E.local, opciones: () => r.locales, todos: true, elegir: (v) => { E.local = v; if (v) E.tipo = ''; todo(); } });
  conectarCombo($('#mc-mes', el), $('#mc-mes-l', el), { valor: () => nomM(r.mes), opciones: () => [...r.meses].reverse().map(k => ({ local: nomM(k), grupo: '' })), elegir: (v) => { const k = r.meses.find(x => nomM(x) === v); E.mes = k === r.meses[r.meses.length - 1] ? '' : k; E.dia = null; router(); } });
  $('#mc-lim', el).onclick = () => { const otro = !!E.mes; S.mc = null; if (otro) return router(); Object.assign(E, { local: '', tipo: '', dia: null }); S.mc = E; $('#mc-local', el).value = ''; todo(); };
  $('#b-csv', el).onclick = () => {
    const ls = elegidos(), fila = (x) => [num0(x.c), num0(x.k), csvNum(x.c * PR[0].valor), csvNum(x.k * PR[1].valor), csvNum(x.mc), csvNum(x.v), csvNum(x.v + x.mc)], enc = ['Cuartos', 'Kilos', 'Importe cuartos', 'Importe kilos', 'A cobrar a Mastercard', 'Venta', 'Venta con Mastercard'], ds = E.dia == null ? r.dias.map((_, i) => i) : [E.dia];
    bajarCSV([[`Acuerdo con Mastercard, ${E.dia == null ? nomM(r.mes) : fmtF(r.dias[E.dia])}`], [`Valor por cuarto ${money(PR[0].valor)}, por kilo ${money(PR[1].valor)}`], [], ['Por local'], ['Local', ...enc], ...ls.map(l => ({ n: l.local, ...cuenta([l]) })).sort((a, b) => b.mc - a.mc).map(x => [x.n, ...fila(x)]), ['Total', ...fila(cuenta(ls))], [],
      ['Por día y local'], ['Fecha', 'Local', ...enc, 'Compra mínima necesaria', 'Cobrado con tarjeta, QR y Mercado Pago'], ...ds.flatMap(i => ls.filter(l => l.c[i] || l.k[i]).map(l => { const x = { c: l.c[i], k: l.k[i], v: l.v[i] }; x.mc = x.c * PR[0].valor + x.k * PR[1].valor; return [fmtF(r.dias[i]), l.local, ...fila(x), csvNum(x.c * PR[0].minimo + x.k * PR[1].minimo), csvNum(l.tj[i])]; }))], `mastercard-${E.dia == null ? r.mes : r.dias[E.dia]}.csv`);
  };
}
const num0 = (v) => String(Math.round(v || 0));

// ---- GASTOS E INGRESOS ----

// ---- INFORMES Z ----
const nombreLindo = (s) => String(s || '').toLowerCase().replace(/(^|[\s\-/(])([a-záéíóúñü])/g, (m, a, b) => a + b.toUpperCase()).replace(/ (De|Del|La|Las|Los|Y|E|O)(?= )/g, w => w.toLowerCase());

// ---- Configuración: actualización desde Shares ----
async function saludShares() {
  const [s, ct] = await Promise.all([api('/api/shares/estado'), api('/api/shares/control').catch(() => null)]);
  const u = s.ultima || {};
  const pend = (s.pendientes || []).reduce((a, x) => a + x.n - (x.fallidas || 0), 0);
  const NOM_T = { cajas: 'cajas', z: 'informes Z', cf: 'caja fuerte', ing: 'ingresos', gas: 'gastos' };
  const NOM_P = { AR: 'Argentina', ESP: 'España', ITA: 'Italia', U: 'Uruguay', CL: 'Chile', PY: 'Paraguay', MAR: 'Marruecos' };
  const paises = (s.paises || []).sort((a, b) => Object.keys(NOM_P).indexOf(a.pais) - Object.keys(NOM_P).indexOf(b.pais));
  const tablaPaises = paises.length ? `<div class="cfg-tw" style="margin-top:8px"><table class="cfg-tb"><thead><tr><th>País</th><th class="n">Locales</th><th>Ventas y cobros por día</th><th>Historial</th></tr></thead><tbody>${paises.map(p => `<tr>
      <td><b>${cfgEsc(NOM_P[p.pais] || p.pais)}</b></td><td class="n">${num(p.locales)}</td>
      <td>${p.ventas_desde ? `${fmtF(p.ventas_desde)} al ${fmtF(p.ventas_hasta)}` : '—'}</td>
      <td>${p.pendientes ? `<span class="cfg-b no">Faltan ${num(p.pendientes)}</span>` : '<span class="cfg-b ok">Completo</span>'}</td></tr>`).join('')}</tbody></table></div>` : 'Todavía nada.';
  return { titulo: 'Shares (Europa, Argentina, Uruguay, Chile, Paraguay y Marruecos)', ultima: u.at, filas: [
    { ok: s.configurado, txtNo: 'Falta', t: s.configurado ? 'Conexión con Shares (a través de Facturas)' : 'Falta el enlace con Facturas', det: s.configurado ? 'Se actualiza sola: primero lo de los últimos días y después el historial hacia atrás.' : 'En Cloudflare: ventas-api → Settings → Bindings → Add → Service binding, nombre FACTURAS, Worker facturas-api.' },
    { ok: !u.error && !u.frenado, txtNo: u.error ? 'Error' : 'Frenada', t: u.at ? `Última actualización: ${cfgEsc(fmtFH(u.at))}` : 'Todavía no corrió', det: u.error ? cfgEsc(u.error) : u.at ? (u.plan ? 'Preparó la lista de consultas del día.' : `${num(u.hechas || 0)} consulta${u.hechas === 1 ? '' : 's'} a Shares${u.errores ? ` · ${num(u.errores)} con error` : ''}${u.frenado ? ' · Shares pidió esperar: sigue en la próxima' : ''}.`) : '' },
    ...(s.errores || []).length ? s.errores.map(e => ({ ok: false, txtNo: e.tipo === 'ing' ? 'Falta' : 'Revisar',
      t: cfgEsc(`${NOM_P[e.pais] || e.pais}: ${e.tipo === 'ing' ? 'el detalle de los ingresos de caja' : NOM_T[e.tipo] || e.tipo} de ${num(e.locales)} ${e.locales === 1 ? 'local' : 'locales'}${e.grupo ? ' (' + String(e.grupo).toLowerCase() + ')' : ''}`),
      det: cfgEsc(e.tipo === 'ing' ? `Shares no lo entrega para estos locales. El total de ingresos sí está, porque viene en el cierre de caja. No afecta las ventas. ${num(e.n)} consultas del ${fmtF(e.desde)} al ${fmtF(e.hasta)}.` : `${num(e.n)} ${e.n === 1 ? 'consulta' : 'consultas'} del ${fmtF(e.desde)} al ${fmtF(e.hasta)}. Shares contestó: ${e.error}`) })) : [{ ok: true, t: 'Sin errores de Shares', det: '' }],
    ...(ct && (ct.meses || ct.pendientes.meses) ? [(() => { const q = ct.pendientes.meses + ct.pendientes.dias, d = ct.diferencias;   // 2.13.1: cada local y cada mes, contra el total que informa Shares
      return { ok: !q && !d.length, txtNo: q ? 'En curso' : 'Revisar', t: q ? `Control del historial contra Shares: ${num(ct.iguales)} de ${num(ct.meses + ct.pendientes.meses)} meses coinciden` : d.length ? `Control del historial contra Shares: ${d.length === 1 ? 'un mes no coincide' : `${num(d.length)} meses no coinciden`}` : 'El historial coincide con Shares, local por local y mes por mes',
        det: `Cada mes de cada local se compara con el total de Shares${ct.desde ? `, desde ${cfgEsc(nomMes(ct.desde, true))}` : ''}.${q ? ` Falta revisar ${num(ct.pendientes.meses)} meses y pedir ${num(ct.pendientes.dias)} días.` : ''}${!q && d.length ? ` ${cfgEsc(d.slice(0, 8).map(x => `${x.local}, ${nomMes(x.mes, true)}`).join('; '))}${d.length > 8 ? '…' : ''}.` : ''}` }; })()] : []),
    { ok: pend === 0, txtNo: 'En curso', t: pend ? `Historial guardado · faltan ${num(pend)} consultas` : 'Historial guardado completo', det: (pend ? 'Se completa solo, sobre todo de noche. ' : '') + tablaPaises },
  ] };
}

// ===========================================================================
//  1.3.0: ANÁLISIS — gráficos para ver la información de Shares de un vistazo
//  Todo sale de la base propia (/api/analisis). Los gráficos se dibujan al ancho real del recuadro,
//  con detalle al pasar el mouse o tocar, y se vuelven a dibujar si cambia el ancho.
// ===========================================================================
const DSEM = ['Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá', 'Do'];   // la base trae 0 = domingo
const idxDia = (w) => (w + 6) % 7;
const pctA = (v, dec = 1) => v == null || !isFinite(v) ? '—' : (v * 100).toLocaleString('es-AR', { maximumFractionDigits: dec, minimumFractionDigits: dec }) + '%';
const pctS = (v) => v == null || !isFinite(v) ? '—' : (v >= 0 ? '+' : '−') + Math.abs(v * 100).toLocaleString('es-AR', { maximumFractionDigits: 1, minimumFractionDigits: 1 }) + '%';
const kg2 = (v) => v == null || !isFinite(v) ? '—' : v.toLocaleString('es-AR', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const mesesAtras = (mes, n) => { let y = +mes.slice(0, 4), m = +mes.slice(5, 7) - n; while (m < 1) { m += 12; y--; } while (m > 12) { m -= 12; y++; } return `${y}-${String(m).padStart(2, '0')}`; };
const etqMes = (mes) => MESES_C[+mes.slice(5) - 1] + ' ' + mes.slice(2, 4);
const ley = (items) => `<div class="g-ley">${items.map(([c, t]) => `<span><i class="lz ${c}"></i>${t}</span>`).join('')}</div>`;

// ---- Motor de gráficos XY (líneas, barras, barras apiladas al 100%, puntos) ----
const AN = new Map(); let anN = 0;
function grafAn(cfg) {
  const id = 'a' + (++anN); AN.set(id, cfg);
  return `<div class="graf an-g" data-an="${id}">${cfg.ley ? ley(cfg.ley) : ''}<div class="g-svg" style="height:${cfg.alto || 230}px"></div><div class="g-tip" hidden></div></div>`;
}
function pasoLindo(max) { const crudo = max / 4 || 1, p10 = 10 ** Math.floor(Math.log10(crudo)); return [1, 2, 2.5, 5, 10].map(k => k * p10).find(k => k >= crudo); }
function dibujarAn(gr) {
  const cfg = AN.get(gr.dataset.an); if (!cfg) return;
  const caja = $('.g-svg', gr), W = Math.max(260, Math.round(caja.clientWidth || 560));
  if (gr.dataset.w === String(W)) return; gr.dataset.w = String(W);
  const H = cfg.alto || 230, mt = 12, mb = cfg.ejeX ? 40 : 26, ml = cfg.ml || 56, mr = 10;
  const iw = W - ml - mr, ih = H - mt - mb;
  let s = '', hits = '';
  const fy = cfg.fmtY || ((v) => moneyCorto(v));
  if (cfg.tipo === 'puntos') {
    const P = cfg.puntos; if (!P.length) { caja.innerHTML = '<div class="vacio">Sin datos en el período.</div>'; return; }
    const xs = P.map(p => p.x), ys = P.map(p => p.y);
    // Escala sin extremos: se toma del 3% al 97% de los locales; los que quedan afuera se dibujan en el borde, con un triángulo
    const q = (arr, p) => { const a = [...arr].sort((m, n) => m - n); return a[Math.min(a.length - 1, Math.max(0, Math.round(p * (a.length - 1))))]; };
    const rx = [q(xs, 0.03), q(xs, 0.97)], ry = [q(ys, 0.03), q(ys, 0.97)];
    const padX = (rx[1] - rx[0]) * 0.08 || 1, padY = (ry[1] - ry[0]) * 0.1 || 1;
    const x0 = Math.max(0, rx[0] - padX), x1 = rx[1] + padX, y0 = Math.max(0, ry[0] - padY), y1 = ry[1] + padY;
    const X = (v) => ml + iw * (Math.min(x1, Math.max(x0, v)) - x0) / (x1 - x0), Y = (v) => mt + ih * (1 - (Math.min(y1, Math.max(y0, v)) - y0) / (y1 - y0));
    const fuera = (p) => p.x > x1 || p.x < x0 || p.y > y1 || p.y < y0;
    const py = pasoLindo(y1 - y0); for (let v = Math.ceil(y0 / py) * py; v <= y1; v += py) s += `<line class="g-grid" x1="${ml}" x2="${W - mr}" y1="${Y(v)}" y2="${Y(v)}"/><text class="g-eje" x="${ml - 8}" y="${Y(v) + 4}" text-anchor="end">${esc(fy(v))}</text>`;
    const px = pasoLindo(x1 - x0); for (let v = Math.ceil(x0 / px) * px; v <= x1; v += px) s += `<text class="g-eje" x="${X(v)}" y="${H - mb + 16}" text-anchor="middle">${esc(cfg.fmtX(v))}</text>`;
    if (cfg.ejeX) s += `<text class="g-eje" x="${ml + iw / 2}" y="${H - 6}" text-anchor="middle">${esc(cfg.ejeX)}</text>`;
    if (cfg.refX != null) s += `<line class="g-ref" x1="${X(cfg.refX)}" x2="${X(cfg.refX)}" y1="${mt}" y2="${mt + ih}"/>`;
    if (cfg.refY != null) s += `<line class="g-ref" x1="${ml}" x2="${W - mr}" y1="${Y(cfg.refY)}" y2="${Y(cfg.refY)}"/>`;
    P.forEach((p, i) => {
      const cx = X(p.x), cy = Y(p.y);
      s += fuera(p) ? `<path class="g-pt ${p.c}" d="M${cx},${cy - 6} L${cx + 6},${cy + 5} L${cx - 6},${cy + 5} Z"/>`
        : p.forma === 'cuad' ? `<rect class="g-pt ${p.c}" x="${cx - 4.5}" y="${cy - 4.5}" width="9" height="9" rx="1.5"/>` : `<circle class="g-pt ${p.c}" cx="${cx}" cy="${cy}" r="5"/>`;
      hits += `<circle class="g-hit" data-i="${i}" cx="${cx}" cy="${cy}" r="11"${p.ir ? ` data-ir="${esc(p.ir)}"` : ''}/>`;
    });
    // Cuadrantes: qué significa cada zona
    const cuad = cfg.cuadrantes; if (cuad && cfg.refX != null && cfg.refY != null) {
      const xr = X(cfg.refX), yr = Y(cfg.refY);
      s += `<text class="g-cuad" x="${ml + 6}" y="${mt + 12}">${esc(cuad[0])}</text><text class="g-cuad" x="${W - mr - 4}" y="${mt + 12}" text-anchor="end">${esc(cuad[1])}</text>`
        + `<text class="g-cuad" x="${ml + 6}" y="${mt + ih - 6}">${esc(cuad[2])}</text><text class="g-cuad" x="${W - mr - 4}" y="${mt + ih - 6}" text-anchor="end">${esc(cuad[3])}</text>`; }
    caja.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(cfg.aria || '')}">${s}${hits}</svg>`;
    if (ampliarEje(gr, cfg, ml, dibujarAn)) return;
    conectarTip(gr, caja, W, (h) => ({ x: Number(h.getAttribute('cx')), html: cfg.tip(Number(h.dataset.i)) }));
    return;
  }
  const n = cfg.etqs.length, ser = cfg.series;
  const vals = ser.flatMap(x => x.datos).filter(v => v != null && isFinite(v));
  let lo = cfg.min != null ? cfg.min : Math.min(0, ...vals), hi = cfg.max != null ? cfg.max : Math.max(...vals, 0);
  if (cfg.tipo === 'lineas' && cfg.min == null) { const mn = Math.min(...vals); lo = mn > 0 ? Math.max(0, mn - (hi - mn) * 0.15) : mn; }
  if (hi === lo) hi = lo + 1;
  const paso = pasoLindo(hi - lo); lo = Math.floor(lo / paso) * paso; hi = Math.ceil(hi / paso) * paso;
  const Y = (v) => mt + ih * (1 - (v - lo) / (hi - lo));
  for (let v = lo; v <= hi + 1e-9; v += paso) s += `<line class="g-grid${Math.abs(v) < 1e-9 && lo < 0 ? ' g-base' : ''}" x1="${ml}" x2="${W - mr}" y1="${Y(v)}" y2="${Y(v)}"/><text class="g-eje" x="${ml - 8}" y="${Y(v) + 4}" text-anchor="end">${esc(fy(v))}</text>`;
  const bw = iw / n, cx = (i) => ml + bw * i + bw / 2;
  const cada = Math.max(cfg.etiquetaCada || 1, Math.ceil(n / Math.max(4, Math.floor(iw / 44))));
  cfg.etqs.forEach((e, i) => { if (i % cada === 0 && e) s += `<text class="g-eje" x="${cx(i)}" y="${H - mb + 16}" text-anchor="middle">${esc(e)}</text>`; });
  if (cfg.ejeX) s += `<text class="g-eje" x="${ml + iw / 2}" y="${H - 6}" text-anchor="middle">${esc(cfg.ejeX)}</text>`;
  const barra = (x, y1, y2, w, c) => { const top = Math.min(y1, y2), h = Math.abs(y2 - y1); if (h < 0.5) return ''; const r = Math.min(4, w / 2, h); const arriba = y2 < y1;
    return arriba ? `<path class="g-bar ${c}" d="M${x},${y1} V${top + r} Q${x},${top} ${x + r},${top} H${x + w - r} Q${x + w},${top} ${x + w},${top + r} V${y1} Z"/>`
      : `<path class="g-bar ${c}" d="M${x},${y1} V${y2 - r} Q${x},${y2} ${x + r},${y2} H${x + w - r} Q${x + w},${y2} ${x + w},${y2 - r} V${y1} Z"/>`; };
  if (cfg.tipo === 'barras') {
    const k = ser.length, w = Math.max(3, Math.min(14, bw * 0.7 / k - 2));
    ser.forEach((x, j) => x.datos.forEach((v, i) => { if (v == null) return; const x0 = cx(i) - (k * (w + 2) - 2) / 2 + j * (w + 2); s += barra(x0, Y(0), Y(v), w, x.c); }));
  } else if (cfg.tipo === 'apiladas') {
    const w = Math.max(4, Math.min(24, bw * 0.62));
    for (let i = 0; i < n; i++) { let acc = 0; ser.forEach((x, j) => { const v = x.datos[i] || 0; if (v <= 0) return; const ya = Y(acc), yb = Y(acc + v);
      s += j === ser.length - 1 || ser.slice(j + 1).every(z => !(z.datos[i] > 0)) ? barra(cx(i) - w / 2, ya, yb + 0, w, x.c) : `<rect class="g-bar ${x.c}" x="${cx(i) - w / 2}" y="${yb + 1}" width="${w}" height="${Math.max(0, ya - yb - 2)}"/>`; acc += v; }); }
  } else {
    ser.forEach((x) => {
      let d = '', abierto = false;
      x.datos.forEach((v, i) => { if (v == null) { abierto = false; return; } d += `${abierto ? 'L' : 'M'}${cx(i)},${Y(v)} `; abierto = true; });
      s += `<path class="g-linea ${x.c}${x.dash ? ' ' + x.dash : ''}" d="${d}"${x.relleno ? '' : ''}/>`;
      if (x.relleno) { const ix = x.datos.map((v, i) => v == null ? -1 : i).filter(i => i >= 0); if (ix.length) s = `<path class="g-area ${x.c}" d="${d} L${cx(ix[ix.length - 1])},${Y(lo)} L${cx(ix[0])},${Y(lo)} Z"/>` + s; }
      const ult = x.datos.map((v, i) => [v, i]).filter(([v]) => v != null).pop();
      if (ult && cfg.puntoFinal !== false) s += `<circle class="g-fin ${x.c}" cx="${cx(ult[1])}" cy="${Y(ult[0])}" r="4"/>`;
    });
  }
  (cfg.refs || []).forEach(r => { const izq = r.lado === 'izq'; s += `<line class="g-ref" x1="${ml}" x2="${W - mr}" y1="${Y(r.v)}" y2="${Y(r.v)}"/><text class="g-eje g-ref-t" x="${izq ? ml + 6 : W - mr}" y="${Y(r.v) - 6}" text-anchor="${izq ? 'start' : 'end'}">${esc(r.txt)}</text>`; });
  for (let i = 0; i < n; i++) hits += `<rect class="g-hit" data-i="${i}" x="${ml + bw * i}" y="${mt}" width="${bw}" height="${ih}"/>`;
  caja.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(cfg.aria || '')}">${s}<line class="g-cruz" x1="0" x2="0" y1="${mt}" y2="${mt + ih}" visibility="hidden"/>${hits}</svg>`;
  if (ampliarEje(gr, cfg, ml, dibujarAn)) return;
  conectarTip(gr, caja, W, (h) => ({ x: Number(h.getAttribute('x')) + Number(h.getAttribute('width')) / 2, html: cfg.tip(Number(h.dataset.i)), cruz: cfg.tipo === 'lineas' }));
}
function conectarTip(gr, caja, W, info) {
  const tip = $('.g-tip', gr), svg = $('svg', caja), cruz = $('.g-cruz', caja);
  const mostrar = (h) => { const r = info(h); if (!r.html) return;
    if (cruz && r.cruz) { cruz.setAttribute('x1', r.x); cruz.setAttribute('x2', r.x); cruz.setAttribute('visibility', 'visible'); }
    tip.innerHTML = r.html; tip.hidden = false; tip.style.left = Math.max(0, r.x + 14 + tip.offsetWidth > W ? r.x - tip.offsetWidth - 14 : r.x + 14) + 'px'; };
  $$('.g-hit', svg).forEach(h => { h.onmouseenter = () => mostrar(h); h.onclick = (e) => { if (h.dataset.ir) { e.stopPropagation(); location.hash = '#/local/' + encodeURIComponent(h.dataset.ir); return; } mostrar(h); }; });
  svg.onmouseleave = () => { tip.hidden = true; if (cruz) cruz.setAttribute('visibility', 'hidden'); };
}
function conectarAn(root) {
  $$('.an-g[data-an]', root).forEach(gr => { dibujarAn(gr); if (window.ResizeObserver && !gr._ro) { gr._ro = new ResizeObserver(() => dibujarAn(gr)); gr._ro.observe($('.g-svg', gr)); } });
}

// ---- La pantalla ----
async function vistaAnalisis(el) {
  if (!esShares()) return sinShares(el, 'Análisis');
  el.innerHTML = barraShares('Análisis', `La información de Shares en gráficos${notaIva()}. Pasá el mouse (o tocá) sobre un gráfico para ver el detalle.`) + '<div id="sh-c"><div class="vacio"><span class="cargando"></span></div></div>';
  let r = null;
  const pintar = () => { const c = $('#sh-c', el); if (!c || !r) return; AN.clear(); c.innerHTML = htmlAnalisis(r); conectarAn(c); conectarTop(c); filtrarLocales(); };
  const conectarTop = (c) => { const tl = $('#an-top-loc', c); if (!tl || !r._topLoc) return; tl.innerHTML = r._topLoc(S.anCat);
    $$('.an-top button[data-cat]', c).forEach(b => b.onclick = () => { S.anCat = b.dataset.cat; $$('.an-top button[data-cat]', c).forEach(x => x.classList.toggle('on', x === b)); tl.innerHTML = r._topLoc(S.anCat); filtrarLocales(); }); };
  conectarBarraShares(el, pintar, { recargarLocal: true });
  const todo = await api(urlSh('analisis'));
  guardarLocalesSh(todo.locales);
  r = analisisDe(todo, S.fs.local);
  pintar();
}

function htmlAnalisis(r) {
  const locs = r.locales.filter(l => pasaTipo(l.grupo, l.local)), noms = new Set(locs.map(l => l.local));
  const grupos = Object.keys(r.meses_grupo).filter(g => pasaTipo(g));
  const sumG = (fn) => grupos.reduce((a, g) => a + (fn(g) || 0), 0);
  const mesH = r.mes_hasta, parcial = r.hasta < finDeMesF(mesH);
  const ult12 = Array.from({ length: 12 }, (_, i) => mesesAtras(mesH, 11 - i));
  const MG = (mes, k) => sumG(g => r.meses_grupo[g]?.[mes]?.[k]);
  const sinHist = !ult12.some(m => MG(mesesAtras(m, 12), 'v') > 0);
  const aviso = sinHist ? `<div class="an-aviso">${ICO.info || ''}<span>Todavía no está el historial del año anterior: los gráficos que comparan contra el año pasado se completan solos cuando termine de cargarse (de a poco).</span></div>` : '';

  // 1) Precio contra volumen (meses completos)
  const m1 = (parcial ? ult12.map(m => mesesAtras(m, 1)) : ult12).filter(m => MG(m, 'kg') > 0);
  let g1 = '<div class="vacio">Sin datos suficientes.</div>';
  if (m1.length >= 2) {
    const b = m1[0], base = { v: MG(b, 'v'), kg: MG(b, 'kg'), pk: MG(b, 'hi') / MG(b, 'kg') };
    const V = m1.map(m => MG(m, 'v') / base.v * 100), K = m1.map(m => MG(m, 'kg') / base.kg * 100), P = m1.map(m => (MG(m, 'hi') / MG(m, 'kg')) / base.pk * 100);
    const ultI = m1.length - 1;
    g1 = grafAn({ tipo: 'lineas', alto: 240, etqs: m1.map(etqMes), fmtY: (v) => Math.round(v), refs: [{ v: 100, txt: `${etqMes(b)} = 100`, lado: 'izq' }],
      ley: [['s1', 'Venta'], ['s2 rayita', 'Precio del kg'], ['s3 punteo', 'Kilos de helado']],
      series: [{ c: 's1', datos: V }, { c: 's2', dash: 'rayita', datos: P }, { c: 's3', dash: 'punteo', datos: K }],
      aria: `Índice base ${etqMes(b)} = 100. Al final: venta ${Math.round(V[ultI])}, precio del kg ${Math.round(P[ultI])}, kilos ${Math.round(K[ultI])}.`,
      tip: (i) => { const m = m1[i]; return `<b>${esc(nomMes(m, true))}</b><div><i class="lz s1"></i>Venta ${money(MG(m, 'v'))} <small>· índice ${Math.round(V[i])}</small></div><div><i class="lz s2"></i>Precio del kg ${money(MG(m, 'hi') / MG(m, 'kg'))} <small>· ${Math.round(P[i])}</small></div><div><i class="lz s3"></i>${kgFmt(MG(m, 'kg'))} <small>· ${Math.round(K[i])}</small></div>`; } });
    const cv = V[ultI] / 100 - 1, cp = P[ultI] / 100 - 1, ck = K[ultI] / 100 - 1;
    g1 = `<p class="an-lec">De ${esc(nomMes(m1[0]))} a ${esc(nomMes(m1[ultI]))}: la venta ${cv >= 0 ? 'subió' : 'bajó'} <b>${pctS(cv)}</b>, el precio del kilo <b>${pctS(cp)}</b> y los kilos vendidos <b>${pctS(ck)}</b>.</p>` + g1;
  }

  // 2) Estacionalidad por semana
  const A = String(r.anio), Ap = String(r.anio - 1);
  const semH = semanaDelAnio(r.hasta);
  const SW = (a, s) => sumG(g => r.semanas[g]?.[a]?.[s]);
  const sems = Array.from({ length: 53 }, (_, i) => i);
  // la semana 0 y la última del año son incompletas (no son de 7 días): no se dibujan para no mostrar caídas falsas
  const incompleta = (anio, s) => s === 0 || (s === semanaDelAnio(`${anio}-12-31`) && diaSemF(`${anio}-12-31`) !== 0);
  const dA = sems.map(s => !incompleta(+A, s) && (s < semH || (s === semH && diaSemF(r.hasta) === 0)) ? (SW(A, s) || null) : null), dB = sems.map(s => incompleta(+Ap, s) ? null : (SW(Ap, s) || null));
  const g2 = grafAn({ tipo: 'lineas', alto: 230, etqs: sems.map(s => s % 4 === 1 ? 'S' + s : ''), etiquetaCada: 1, puntoFinal: true,
    ley: [['s1', A], ['sg punteo', Ap]], series: [{ c: 'sg', dash: 'punteo', datos: dB }, { c: 's1', datos: dA, relleno: true }],
    aria: `Venta por semana de ${A} contra ${Ap}.`,
    tip: (i) => `<b>Semana ${i}</b><div><i class="lz s1"></i>${A}: ${dA[i] == null ? 'sin datos' : money(dA[i])}</div><div><i class="lz sg"></i>${Ap}: ${dB[i] == null ? 'sin datos' : money(dB[i])}</div>${dA[i] && dB[i] ? `<div class="tv">${variacion(dA[i], dB[i], { chico: true })}</div>` : ''}` });

  // 3) Todos los locales contra mismos locales
  const v3 = ult12.map(m => {
    const ant = mesesAtras(m, 12); let a = 0, b = 0, ma = 0, mb = 0, n = 0;
    for (const l of noms) { const x = r.meses[l]?.[m], y = r.meses[l]?.[ant]; a += x?.v || 0; b += y?.v || 0;
      if (x?.v > 0 && y?.v >= x.v * COMP_MIN && y.d >= x.d * 0.8) { ma += x.v; mb += y.v; n++; } }
    return { m, tot: b > 0 ? a / b - 1 : null, mis: mb > 0 ? ma / mb - 1 : null, n };
  });
  const g3 = v3.some(x => x.tot != null) ? grafAn({ tipo: 'barras', alto: 230, etqs: v3.map(x => etqMes(x.m)), fmtY: (v) => Math.round(v * 100) + '%',
    ley: [['s1', 'Todos los locales'], ['s2', 'Mismos locales']], series: [{ c: 's1', datos: v3.map(x => x.tot) }, { c: 's2', datos: v3.map(x => x.mis) }],
    aria: 'Variación contra el año anterior, mes a mes: todos los locales y mismos locales.',
    tip: (i) => { const x = v3[i]; return `<b>${esc(nomMes(x.m, true))}${x.m === mesH && parcial ? ' (hasta el ' + (+r.hasta.slice(8)) + ')' : ''}</b><div><i class="lz s1"></i>Todos: ${pctS(x.tot)}</div><div><i class="lz s2"></i>Mismos locales: ${pctS(x.mis)} <small>· ${num(x.n)} locales</small></div>`; } })
    : '<div class="vacio">Hace falta el historial del año anterior.</div>';

  // Período: por local
  const P = locs.map(l => ({ l: l.local, g: l.grupo, x: r.periodo[l.local] })).filter(z => z.x && z.x.v > 0).sort((a, b) => b.x.v - a.x.v);
  const totP = P.reduce((a, z) => a + z.x.v, 0);

  // 4) Día de la semana
  const fila4 = (nombre, arr, extra = '') => {
    const prom = Array.from({ length: 7 }, (_, j) => { const w = (j + 1) % 7, x = arr[w]; return x && x.d ? x.v / x.d : null; });
    const mx = Math.max(...prom.filter(v => v != null), 0);
    return `<div class="hm-f"${extra}><b title="${esc(nombre)}">${esc(nombre)}</b>${prom.map((v, j) => { if (v == null || !mx) return '<span class="hm-c vacia">—</span>'; const p = v / mx, k = Math.min(4, Math.floor(p * 5 - 0.0001));
      return `<span class="hm-c n${k}" title="${esc(nombre)} · ${DSEM[j]}: promedio ${money(v)} por día (${Math.round(p * 100)}% del mejor día)">${Math.round(p * 100)}</span>`; }).join('')}</div>`; };
  const tot4 = Array.from({ length: 7 }, (_, w) => P.reduce((a, z) => { const x = r.dias_semana[z.l]?.[w]; return x ? { d: Math.max(a.d, x.d), v: a.v + x.v } : a; }, { d: 0, v: 0 }));
  const g4 = P.length ? `<div class="hm"><div class="hm-f hm-cab"><b></b>${DSEM.map(d => `<span>${d}</span>`).join('')}</div><div class="an-tot">${fila4('Total de la red', tot4)}</div>
      <div class="hm-cuerpo">${P.map(z => fila4(z.l, r.dias_semana[z.l] || [], ` data-local="${esc(z.l)}"`)).join('')}</div></div>
      <div class="hm-esc"><span>Menos</span>${[0, 1, 2, 3, 4].map(k => `<i class="hm-c n${k}"></i>`).join('')}<span>Más</span><small>Cada número es la venta promedio de ese día, en % del mejor día del local.</small></div>` : '<div class="vacio">Sin datos en el período.</div>';

  // 5) Mezcla de productos
  const CAT5 = [['helados', 'Helado', 's1'], ['palitos', 'Palitos', 's2'], ['alfajores', 'Alfajores', 's3']];
  const mix = (cats) => { const t = Object.values(cats).reduce((a, x) => a + x.i, 0) || 1; const p = CAT5.map(([k]) => (cats[k]?.i || 0) / t); return [...p, Math.max(0, 1 - p.reduce((a, b) => a + b, 0))]; };
  const catsTot = {}; P.forEach(z => Object.entries(z.x.cats).forEach(([k, v]) => { (catsTot[k] ||= { i: 0 }).i += v.i; }));
  const fila5 = (nombre, cats, extra = '') => { const m = mix(cats), nm = [...CAT5.map(c => c[1]), 'Resto']; return `<div class="mx-f"${extra}><b title="${esc(nombre)}">${esc(nombre)}</b><div class="mx-b" title="${esc(nombre)}: ${m.map((v, i) => nm[i] + ' ' + pctA(v, 0)).join(' · ')}">${m.map((v, i) => v > 0.004 ? `<span class="${['s1', 's2', 's3', 's4'][i]}" style="width:${(v * 100).toFixed(2)}%"></span>` : '').join('')}</div><span class="mx-p">${pctA(m[0], 0)}</span></div>`; };
  const g5 = P.length ? ley([...CAT5.map(c => [c[2], c[1]]), ['s4', 'Resto (conitos, chocolates, frascos, varios)']]) + `<div class="mx"><div class="an-tot">${fila5('Total de la red', catsTot)}</div><div class="mx-cuerpo">${[...P].sort((a, b) => mix(b.x.cats)[0] - mix(a.x.cats)[0]).map(z => fila5(z.l, z.x.cats, ` data-local="${esc(z.l)}"`)).join('')}</div></div><p class="nota-tabla">Ordenado por participación del helado. El % de la derecha es el helado.</p>` : '<div class="vacio">Sin datos en el período.</div>';

  // Locales con muy pocos tickets (menos del 10% de la mediana: tienda online, foodtruck, local que abrió hace días)
  // no entran en 6 y 7: un promedio sobre pocos tickets da cualquier cosa y aplasta al resto del gráfico
  const medOps = (() => { const a = P.map(z => z.x.o).filter(v => v > 0).sort((m, n) => m - n); return a.length ? a[Math.floor(a.length / 2)] : 0; })();
  const pocos = P.filter(z => z.x.o > 0 && z.x.o < medOps * 0.1), esPoco = new Set(pocos.map(z => z.l));
  const notaPocos = pocos.length ? `<p class="nota-tabla">No se muestran por tener muy pocos tickets en el período: ${esc(pocos.map(z => z.l).join(', '))}.</p>` : '';
  // 6) Kilos por ticket
  const K6 = P.filter(z => z.x.o > 0 && !esPoco.has(z.l) && z.x.cats.helados?.c > 0).map(z => ({ l: z.l, k: z.x.cats.helados.c / z.x.o })).sort((a, b) => b.k - a.k);
  const prom6 = K6.length ? P.reduce((a, z) => a + (z.x.cats.helados?.c || 0), 0) / P.reduce((a, z) => a + (z.x.o || 0), 0) : 0, mx6 = Math.max(...K6.map(x => x.k), 0.01) * 1.05;
  const g6 = K6.length ? ley([['s1', 'Kilos por ticket'], ['s2', '15% o más arriba del promedio'], ['ref', `Promedio de la red: ${kg2(prom6)} kg`]]) + `<div class="kt"><div class="kt-cuerpo">${K6.map(x => `<div class="kt-f" data-local="${esc(x.l)}" data-ir="${esc(x.l)}"><b title="${esc(x.l)}">${esc(x.l)}</b><div class="kt-pista"><i class="${x.k >= prom6 * 1.15 ? 's2' : 's1'}" style="width:${(x.k / mx6 * 100).toFixed(2)}%"></i><em style="left:${(prom6 / mx6 * 100).toFixed(2)}%"></em></div><span>${kg2(x.k)} kg</span></div>`).join('')}</div></div>${notaPocos}` : '<div class="vacio">Sin datos de helado en el período.</div>';

  // 7) Ticket contra clientes
  const P7 = P.filter(z => z.x.o > 0 && !esPoco.has(z.l));
  const tkProm = totP / (P7.reduce((a, z) => a + z.x.o, 0) || 1), opProm = P7.reduce((a, z) => a + z.x.o, 0) / (P7.length || 1);
  const g7 = P7.length ? grafAn({ tipo: 'puntos', alto: 280, ejeX: 'Clientes (tickets) en el período', fmtX: (v) => num(v), fmtY: (v) => money(v), ml: 76,
    refX: opProm, refY: tkProm, cuadrantes: ['Poca gente, ticket alto', 'Mucha gente, ticket alto', 'Poca gente, ticket bajo', 'Mucha gente, ticket bajo'],
    ley: [['s1', 'Propios'], ['s2 cuad', 'Franquicias'], ['ref', 'Promedio de la red'], ['tri', 'Fuera de escala (pasá el mouse)']],
    puntos: P7.map(z => ({ x: z.x.o, y: z.x.v / z.x.o, c: z.g === 'Propios' ? 's1' : 's2', forma: z.g === 'Propios' ? '' : 'cuad', ir: z.l })),
    aria: `${P7.length} locales: clientes contra ticket promedio.`,
    tip: (i) => { const z = P7[i]; return `<b>${esc(z.l)}</b><div>${num(z.x.o)} tickets</div><div>Ticket promedio ${money(z.x.v / z.x.o)}</div><div><small>Venta ${money(z.x.v)} · tocá para ver la ficha</small></div>`; } }) + notaPocos : '<div class="vacio">Sin datos en el período.</div>';

  // 8) Concentración
  let acc = 0; const cum = P.map(z => (acc += z.x.v) / (totP || 1));
  const nPara = (p) => cum.findIndex(v => v >= p) + 1;
  const g8 = P.length > 2 ? `<p class="an-lec">Los primeros <b>${num(nPara(0.5))}</b> locales hacen el 50% de la venta y los primeros <b>${num(nPara(0.8))}</b>, el 80% (sobre ${num(P.length)} locales con venta).</p>` + grafAn({ tipo: 'lineas', alto: 220, min: 0, max: 1, fmtY: (v) => Math.round(v * 100) + '%', etqs: cum.map((_, i) => String(i + 1)), ejeX: 'Cantidad de locales, de mayor a menor venta', puntoFinal: false,
    refs: [{ v: 0.8, txt: '80%' }, { v: 0.5, txt: '50%' }], series: [{ c: 's1', datos: cum, relleno: true }], aria: `Concentración de la venta en ${P.length} locales.`,
    tip: (i) => `<b>Primeros ${i + 1} locales</b><div>${pctA(cum[i])} de la venta</div><div><small>${esc(P[i].l)}: ${money(P[i].x.v)}</small></div>` }) : '<div class="vacio">Sin datos suficientes.</div>';

  // 9) Cómo se cobra
  const JUN9 = S.region === 'AR', CL9 = JUN9 ? ['s1', 's2', 's4', 'sg'] : ['s1', 's2', 's3', 's4', 'sg'];   // Argentina: tarjeta, QR y Mercado Pago juntos (ver COBROS_AR)
  const c9 = ult12.map(m => { const v = MG(m, 'v') || 0, tj = MG(m, 'tj'), ef = MG(m, 'ef'), mp = MG(m, 'mp'), on = MG(m, 'on'); const x = v > 0 ? [tj / v, ef / v, mp / v, on / v, Math.max(0, 1 - (tj + ef + mp + on) / v)] : [null, null, null, null, null]; return !JUN9 ? x : [v > 0 ? x[0] + x[2] : null, x[1], x[3], x[4]]; });
  const NOM9 = JUN9 ? ['Tarjeta, QR y Mercado Pago', 'Efectivo', 'PedidosYa', 'Otros'] : ['Tarjeta', 'Efectivo', 'Mercado Pago', 'PedidosYa', 'Otros'];
  const g9 = grafAn({ tipo: 'apiladas', alto: 230, min: 0, max: 1, etqs: ult12.map(etqMes), fmtY: (v) => Math.round(v * 100) + '%',
    ley: NOM9.map((t, i) => [CL9[i], t]), series: NOM9.map((t, i) => ({ c: CL9[i], datos: c9.map(x => x[i]) })),
    aria: 'Participación de cada medio de cobro, mes a mes.',
    tip: (i) => c9[i][0] == null ? '' : `<b>${esc(nomMes(ult12[i], true))}</b>${NOM9.map((t, j) => `<div><i class="lz ${CL9[j]}"></i>${t}: ${pctA(c9[i][j])}</div>`).join('')}` });

  const card = (n, t, sub, body, ancho) => `<section class="panel an-card${ancho ? ' an-ancho' : ''}"><div class="panel-titulo"><h2>${t}</h2></div><div class="panel-pad"><p class="an-sub">${sub}</p>${body}</div></section>`;

  // ---- 1.3.2: indicadores con minigráfico, "Lo destacado" en frases y Top 5 ----
  const PA = locs.map(l => ({ l: l.local, x: r.periodo_ant?.[l.local] })).filter(z => z.x && z.x.v > 0);
  const sumP = (arr, fn) => arr.reduce((a, z) => a + (fn(z.x) || 0), 0);
  const A0 = { v: totP, o: sumP(P, x => x.o), kg: sumP(P, x => x.cats.helados?.c) }, B0 = { v: sumP(PA, x => x.v), o: sumP(PA, x => x.o), kg: sumP(PA, x => x.cats.helados?.c) };
  const fechas = (d, h) => { const out = []; for (let f = d; f <= h; f = sumarDiasF(f, 1)) out.push(f); return out; };
  const fA = fechas(r.desde, r.hasta), fB = fechas(r.desde_ant || r.desde, r.hasta_ant || r.hasta);
  const DG = (f, k) => grupos.reduce((a, g) => a + (r.diario?.[g]?.[f]?.[k] || 0), 0);
  const serie = (fs, fn) => fs.map(f => { const v = fn(f); return v > 0 ? v : null; });
  const mini = (a, b) => { const vals = [...a, ...b].filter(v => v != null); if (vals.length < 2) return ''; const mx = Math.max(...vals), mn = Math.min(...vals, 0), n = Math.max(a.length, b.length);
    const pts = (arr) => arr.map((v, i) => v == null ? null : `${(i / Math.max(1, n - 1) * 100).toFixed(2)},${(30 - (v - mn) / ((mx - mn) || 1) * 26).toFixed(2)}`).filter(Boolean).join(' ');
    return `<svg class="an-mini" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">${b.some(v => v != null) ? `<polyline class="ant" points="${pts(b)}"/>` : ''}<polyline points="${pts(a)}"/></svg>`; };
  const kpiA = (et, val, a, b, serA, serB, ayuda) => `<div class="an-kpi"><small>${et}</small><strong>${val}</strong><div class="an-kpi-v">${b > 0 ? variacion(a, b, { chico: true }) + ' <span>vs. año anterior</span>' : '<span>sin comparable</span>'}</div>${mini(serA, serB)}${ayuda ? `<em>${ayuda}</em>` : ''}</div>`;
  const tk = (x) => x.o ? x.v / x.o : null;
  const kpis = P.length ? `<div class="an-kpis">
      ${kpiA('Venta', A0.v >= 1e8 ? `<span title="${money(A0.v)}">${moneyCorto(A0.v)}</span>` : money(A0.v), A0.v, B0.v, serie(fA, f => DG(f, 'v')), serie(fB, f => DG(f, 'v')))}
      ${kpiA('Tickets', num(A0.o), A0.o, B0.o, serie(fA, f => DG(f, 'o')), serie(fB, f => DG(f, 'o')))}
      ${kpiA('Ticket promedio', money(tk(A0), { dec: 0 }), tk(A0), tk(B0), serie(fA, f => DG(f, 'o') ? DG(f, 'v') / DG(f, 'o') : null), serie(fB, f => DG(f, 'o') ? DG(f, 'v') / DG(f, 'o') : null))}
      ${kpiA('Helado vendido', kgFmt(A0.kg), A0.kg, B0.kg, serie(fA, f => DG(f, 'kg')), serie(fB, f => DG(f, 'kg')))}
    </div><p class="an-kpi-pie">Línea punteada: mismas fechas del año anterior (${esc(rangoTxt(r.desde_ant || r.desde, r.hasta_ant || r.hasta))}).</p>` : '';

  // Lo destacado: frases armadas con los datos del período
  const fr = [];
  const NDIA = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
  const promDia = Array.from({ length: 7 }, (_, j) => { const x = tot4[(j + 1) % 7]; return x && x.d ? x.v / x.d : null; });
  const dOk = promDia.map((v, j) => [v, j]).filter(([v]) => v);
  if (dOk.length >= 5 && fA.length >= 7) { const mx = dOk.reduce((a, b) => b[0] > a[0] ? b : a), mn = dOk.reduce((a, b) => b[0] < a[0] ? b : a);
    fr.push(['calendar', `El mejor día es el <b>${NDIA[mx[1]]}</b>: vende <b>${(mx[0] / mn[0]).toLocaleString('es-AR', { maximumFractionDigits: 1 })} veces</b> lo que el ${NDIA[mn[1]]}, el día más flojo.`]); }
  const crec = P.filter(z => !esPoco.has(z.l)).map(z => { const b = r.periodo_ant?.[z.l]; return b && b.v > 0 && b.v >= z.x.v * COMP_MIN && b.d >= z.x.d * 0.8 ? { l: z.l, v: z.x.v / b.v - 1 } : null; }).filter(Boolean).sort((a, b) => b.v - a.v);
  if (crec.length >= 3) {
    if (crec[0].v > 0) fr.push(['sube', `<b>${esc(crec[0].l)}</b> es el local que más creció: <b>${pctS(crec[0].v)}</b> contra las mismas fechas del año anterior.`]);
    const ult = crec[crec.length - 1]; if (ult.v < 0) fr.push(['baja', `<b>${esc(ult.l)}</b> es el que más cayó: <b>${pctS(ult.v)}</b>.`]);
    const subenN = crec.filter(x => x.v > 0).length; fr.push(['local', `<b>${num(subenN)} de ${num(crec.length)}</b> locales comparables venden más que el año pasado.`]);
  }
  const misA = P.reduce((a, z) => { const b = r.periodo_ant?.[z.l]; return b && b.v > 0 && b.v >= z.x.v * COMP_MIN && b.d >= z.x.d * 0.8 ? { a: a.a + z.x.v, b: a.b + b.v } : a; }, { a: 0, b: 0 });
  if (misA.b > 0 && B0.v > 0) fr.push(['chart', `Con los <b>mismos locales</b> la venta ${misA.a >= misA.b ? 'creció' : 'bajó'} <b>${pctS(misA.a / misA.b - 1)}</b>; contando las aperturas, <b>${pctS(A0.v / B0.v - 1)}</b>.`]);
  if (B0.o > 0 && tk(B0)) { const vt = tk(A0) / tk(B0) - 1, vo = A0.o / B0.o - 1; fr.push(['recibo', `El ticket promedio ${vt >= 0 ? 'subió' : 'bajó'} <b>${pctS(vt)}</b> y la cantidad de tickets ${vo >= 0 ? 'subió' : 'bajó'} <b>${pctS(vo)}</b>.`]); }
  if (B0.kg > 0 && A0.kg > 0) { const pk = (A0.v ? catsTot.helados?.i / A0.kg : 0); const ant = PA.reduce((a, z) => a + (z.x.cats.helados?.i || 0), 0) / B0.kg; if (pk && ant) fr.push(['helado', `El kilo de helado se vendió a <b>${money(pk)}</b> en promedio (${pctS(pk / ant - 1)} contra el año anterior) y se vendieron <b>${pctS(A0.kg / B0.kg - 1)}</b> kilos.`]); }
  if (K6.length >= 5) { const arriba = K6.filter(x => x.k >= prom6 * 1.15).length; if (arriba) fr.push(['helado', `<b>${num(arriba)} locales</b> sirven 15% o más de helado por ticket que el promedio de la red (${kg2(prom6)} kg).`]); }
  const catsAnt = {}; PA.forEach(z => Object.entries(z.x.cats).forEach(([k, v]) => { (catsAnt[k] ||= { i: 0 }).i += v.i; }));
  const totCA = Object.values(catsTot).reduce((a, x) => a + x.i, 0), totCB = Object.values(catsAnt).reduce((a, x) => a + x.i, 0);
  if (totCA > 0 && totCB > 0) { const cam = r.categorias.filter(k => k !== 'helados').map(k => ({ k, a: (catsTot[k]?.i || 0) / totCA, b: (catsAnt[k]?.i || 0) / totCB })).filter(x => x.b > 0.005).sort((x, y) => Math.abs(y.a - y.b) - Math.abs(x.a - x.b))[0];
    if (cam && Math.abs(cam.a - cam.b) >= 0.005) fr.push(['producto', `<b>${esc(nomCat[cam.k] || cam.k)}</b> ${cam.a > cam.b ? 'gana' : 'pierde'} lugar: pasó de ${pctA(cam.b)} a <b>${pctA(cam.a)}</b> de la venta.`]); }
  if (P.length >= 15) fr.push(['estrella', `Los <b>10 locales</b> que más venden hacen el <b>${pctA(cum[9], 0)}</b> de la venta de la red.`]);
  const ICF = { calendar: ICO.calendar, sube: '▲', baja: '▼', local: ICO.home, chart: ICO.chart, recibo: ICO.recibo, helado: ICO.helado, producto: ICO.helado, estrella: ICO.analisis };
  const destacado = fr.length ? `<section class="panel an-dest"><div class="panel-titulo"><h2>Lo destacado del período</h2><span class="tag-sec">${esc(rangoTxt(r.desde, r.hasta))}</span></div><div class="panel-pad"><ul>${fr.map(([i, t]) => `<li><span class="an-ic ${i === 'sube' ? 'pos' : i === 'baja' ? 'neg' : ''}">${ICF[i] || ''}</span><span>${t}</span></li>`).join('')}</ul></div></section>` : '';

  // Top 5: categorías y, por categoría, los 5 locales que más venden
  const rankCat = r.categorias.map(k => ({ k, a: catsTot[k]?.i || 0, b: catsAnt[k]?.i || 0 })).filter(x => x.a > 0).sort((x, y) => y.a - x.a);
  S.anCat = rankCat.some(x => x.k === S.anCat) ? S.anCat : (rankCat[0]?.k || 'helados');
  const top5 = rankCat.length ? `<div class="an-top">
      <div><h3>Categorías</h3>${rankCat.map((x, i) => `<button type="button" class="an-tf ${x.k === S.anCat ? 'on' : ''}" data-cat="${esc(x.k)}"><span class="an-pos">${i + 1}</span><b>${esc(nomCat[x.k] || x.k)}</b><span class="an-bar"><i style="width:${(x.a / rankCat[0].a * 100).toFixed(1)}%"></i></span><span class="num">${pctA(x.a / (totCA || 1), 0)}</span><span class="num">${x.b > 0 ? variacion(x.a, x.b, { chico: true }) : ''}</span></button>`).join('')}<p class="nota-tabla">% de la venta y variación contra el año anterior. Tocá una categoría para ver sus 5 locales.</p></div>
      <div id="an-top-loc"></div></div>` : '<div class="vacio">Sin datos en el período.</div>';
  r._topLoc = (k) => { const xs = P.map(z => ({ l: z.l, a: z.x.cats[k]?.i || 0, c: z.x.cats[k]?.c || 0, b: r.periodo_ant?.[z.l]?.cats?.[k]?.i || 0 })).filter(x => x.a > 0).sort((x, y) => y.a - x.a).slice(0, 5);
    return `<h3>${S.fs?.local ? esc(S.fs.local) + ': ' + esc((nomCat[k] || k).toLowerCase()) : 'Top 5 locales en ' + esc((nomCat[k] || k).toLowerCase())}</h3>${xs.map((x, i) => `<div class="an-tf" data-local="${esc(x.l)}" data-ir="${esc(x.l)}" role="link" tabindex="0"><span class="an-pos ${i === 0 ? 'oro' : ''}">${i + 1}</span><b>${esc(x.l)}</b><span class="an-bar"><i style="width:${(x.a / xs[0].a * 100).toFixed(1)}%"></i></span><span class="num" title="${money(x.a)}">${x.a >= 1e7 ? moneyCorto(x.a) : money(x.a)}</span><span class="num">${k === 'helados' ? kgFmt(x.c) : num(x.c) + ' u.'}</span></div>`).join('') || '<div class="vacio">Sin ventas de esta categoría.</div>'}`; };

  return `${aviso}${kpis}${destacado}
    <section class="panel an-card an-ancho" style="margin-top:16px"><div class="panel-titulo"><h2>Top 5</h2></div><div class="panel-pad"><p class="an-sub">Qué categorías mueven la venta y qué locales lideran cada una, en el período elegido.</p>${top5}</div></section>
    <h2 class="an-sec">Tendencia <small>· los 12 meses que terminan en ${esc(nomMes(mesH))}</small></h2>
    <div class="an-grid">
      ${card(1, 'Precio contra volumen', 'Índice: el primer mes vale 100. Si la venta sube por precio y no por kilos, se ve acá.', g1)}
      ${card(2, 'Estacionalidad', 'Venta semana a semana: este año contra el anterior.', g2)}
      ${card(3, 'Todos los locales contra mismos locales', 'Variación contra el año anterior. "Mismos locales" cuenta solo los que ya vendían ese mes del año pasado.', g3)}
      ${card(9, 'Cómo se cobra', 'Participación de cada medio de cobro sobre la venta, mes a mes.', g9)}
    </div>
    <h2 class="an-sec">En el período elegido <small>· ${esc(rangoTxt(r.desde, r.hasta))}</small></h2>
    <div class="an-grid">
      ${card(4, 'Día de la semana', 'Qué días vende más cada local.', g4)}
      ${card(5, 'Mezcla de productos', 'Qué parte de la venta es cada categoría, por local.', g5)}
      ${card(6, 'Kilos por ticket', 'Cuánto helado lleva cada cliente. La línea punteada es el promedio de la red.', g6)}
      ${card(7, 'Ticket contra clientes', 'Cada punto es un local. Tocá un punto para ver su ficha.', g7)}
      ${card(8, 'Concentración', 'Qué parte de la venta hacen los locales que más venden.', g8, true)}
    </div>`;
}
const finDeMesF = (mes) => { const [y, m] = mes.split('-').map(Number); return `${mes}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };
const diaSemF = (f) => new Date(f + 'T12:00:00Z').getUTCDay();
// Semana del año como la cuenta la base (strftime %W: semanas que empiezan el lunes; los días antes del primer lunes son la semana 0)
function semanaDelAnio(f) { const d = new Date(f + 'T12:00:00Z'), ene1 = new Date(Date.UTC(d.getUTCFullYear(), 0, 1, 12)); const yd = Math.round((d - ene1) / 864e5); return Math.floor((yd + 7 - ((d.getUTCDay() + 6) % 7)) / 7); }

// ---------------------------------------------------------------------------
//  Guía de uso
// ---------------------------------------------------------------------------
// ===========================================================================
//  1.6.0: CLIMA — el efecto del clima en la venta, contado con una escena que cambia (sol, nubes, lluvia, rayos)
//  Sin tablas: escena con conos (cada cono = 10% de la venta de un día habitual), lluvia contra venta día por día,
//  termómetros, nube con los locales más afectados y tarjetas de pronóstico. Local y tipo de local: los filtros de siempre (S.fs).
// ===========================================================================
const PER_CLIMA = [['3', '3 meses'], ['6', '6 meses'], ['12', '12 meses'], ['todo', 'Todo lo cargado']];
function rangoClima(p, region = S.region) {
  const u = S.ultimo[region] || diaAR(-1);
  if (p === 'todo') return [sumarDiasF(u, -760), u];
  const d = new Date(u + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() - Number(p)); return [sumarDiasF(d.toISOString().slice(0, 10), 1), u];
}
// ---- Dibujos ----
const NUBE_D = 'M18 46a14 14 0 0 1 1.6-27.9A20 20 0 0 1 58 14.5a16 16 0 0 1 20.5 10.300A11 11 0 0 1 76 46Z';
// Ícono del tiempo con movimiento: sol que gira, nube que flota, gotas que caen, rayo que destella
function icoCielo(t, cls = '') {
  const sol = (x, y, r) => `<g class="ic-sol" style="transform-origin:${x}px ${y}px">${Array.from({ length: 8 }, (_, i) => { const a = i * Math.PI / 4; return `<path d="M${(x + Math.cos(a) * (r + 5)).toFixed(1)} ${(y + Math.sin(a) * (r + 5)).toFixed(1)}L${(x + Math.cos(a) * (r + 11)).toFixed(1)} ${(y + Math.sin(a) * (r + 11)).toFixed(1)}"/>`; }).join('')}</g><circle class="ic-disco" cx="${x}" cy="${y}" r="${r}"/>`;
  const nube = (dy, c = '') => `<g transform="translate(0 ${dy})"><path class="ic-nube ${c}" d="${NUBE_D}"/></g>`;
  const gotas = (n) => Array.from({ length: n }, (_, i) => `<path class="ic-gota" style="animation-delay:${(-i * 0.37).toFixed(2)}s" d="M${28 + i * (40 / Math.max(1, n - 1))} 62l-3 9"/>`).join('');
  const c = { sol: sol(48, 42, 17), par: sol(64, 28, 13) + nube(18), nub: nube(4, 'atras') + nube(18), llu: nube(8) + gotas(4), tor: nube(4, 'oscura') + gotas(3) + '<path class="ic-rayo" d="M50 48l-9 16h8l-4 14 14-19h-8l5-11z"/>' };
  return `<svg class="ic ${cls}" viewBox="0 0 96 84" aria-hidden="true">${c[t] || c.nub}</svg>`;
}
const NOM_CIELO = { sol: 'Despejado', par: 'Parcialmente nublado', nub: 'Nublado', llu: 'Lluvia', tor: 'Tormenta' };
const CONO = (i) => { const g = [['#f3e2b8', '#e9b7c0'], ['#c9d8a0', '#f3e2b8'], ['#e9b7c0', '#8a5a3c'], ['#f6efe0', '#c9d8a0'], ['#8a5a3c', '#f3e2b8']][i % 5];
  const f = (a, b, c, d) => `<path d="M8 34h28L22 78z" fill="${c}"/><path d="M13 34l15 25M22 34l9 15M31 34L16 59M22 34l-9 15" stroke="${d}" stroke-width="1.4" fill="none"/><path d="M7 35a15 13 0 0 1 30 0q-3.5 4-7.5 0-3.5 4-7.5 0-4 4-7.5 0-4 4-7.5 0z" fill="${a}"/><circle cx="22" cy="16" r="11.5" fill="${b}"/>`;
  return `<span class="co" style="--i:${i}"><svg viewBox="0 0 44 80" class="co-v" aria-hidden="true">${f('#fff', '#fff', '#fff', 'none')}</svg><svg viewBox="0 0 44 80" class="co-l" aria-hidden="true">${f(g[0], g[1], '#d99a4e', '#b87a35')}</svg></span>`; };

const ESCENAS = [
  ['sol', 'Sol', 'En un día de sol', 'sol'], ['calor', 'Mucho calor', 'Con más de 4° sobre lo normal', 'sol'], ['nublado', 'Nublado', 'Con el cielo nublado', 'nub'], ['frio', 'Mucho frío', 'Con más de 4° bajo lo normal', 'par'],
  ['lluvia', 'Lluvia', 'Cuando llueve de 3 a 5 horas', 'llu'], ['lluviazo', 'Lluvia todo el día', 'Cuando llueve 6 horas o más', 'llu'], ['tormenta', 'Tormenta', 'Con tormenta eléctrica', 'tor'],
];
const azar = (i, k) => { const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return x - Math.floor(x); };
function cieloHtml() {
  const nubes = [[68, 2, 1.9, 46], [50, 21, .95, 60], [57, 5, 1.35, 52], [86, 19, 1.15, 66], [76, 33, .8, 74]].map(([x, y, e, d], i) => `<svg class="es-nube n${i}" viewBox="0 0 96 50" style="left:${x}%;top:${y}%;--e:${e};--d:${d}s" aria-hidden="true"><path d="${NUBE_D}"/></svg>`).join('');
  const gotas = Array.from({ length: 170 }, (_, i) => `<i class="${i > 79 ? 'mas' : ''}" style="left:${(azar(i, 1) * 104 - 2).toFixed(1)}%;--y:${(azar(i, 2) * 80).toFixed(0)}%;--t:${(0.75 + azar(i, 3) * 0.55).toFixed(2)}s;--r:${(-azar(i, 4) * 2).toFixed(2)}s;--h:${(16 + azar(i, 5) * 20).toFixed(0)}px"></i>`).join('');
  return `<div class="es-cielo" aria-hidden="true"><div class="es-sol"><b></b></div><div class="es-nubes">${nubes}</div><div class="es-lluvia">${gotas}</div>
    <svg class="es-rayo r1" viewBox="0 0 60 150"><path d="M34 0L12 62h17L16 150 52 48H33L46 0z"/></svg><svg class="es-rayo r2" viewBox="0 0 60 150"><path d="M34 0L12 62h17L16 150 52 48H33L46 0z"/></svg><div class="es-destello"></div><div class="es-piso"></div></div>`;
}

// Una nube del ancho del recuadro: globos de distinto tamaño sobre una base pareja (no se deforma en el celular)
function nubeLarga(W) {
  const n = Math.max(4, Math.round(W / 105)), paso = (W - 60) / (n - 1);
  return `<svg class="nb-n" width="${W}" height="96" viewBox="0 0 ${W} 96" aria-hidden="true"><rect x="4" y="50" width="${W - 8}" height="38" rx="19"/>${Array.from({ length: n }, (_, i) => { const r = i === 0 || i === n - 1 ? 26 : 30 + azar(i, 7) * 14; return `<circle cx="${(30 + paso * i).toFixed(0)}" cy="${(62 - r * 0.42).toFixed(0)}" r="${r.toFixed(0)}"/>`; }).join('')}${Array.from({ length: n - 1 }, (_, i) => `<circle cx="${(30 + paso * (i + 0.5)).toFixed(0)}" cy="50" r="30"/>`).join('')}</svg>`;
}
// 2.1.0: LA CUENTA DEL CLIMA SE HACE ACÁ. La app baja una vez los datos de la región (/api/clima-datos) y cambiar de local, tipo o período no consulta nada.
// Este bloque es copia exacta de ventas-api (entre <clima-app> y </clima-app>, más climaCalcular): se cambia allá y se vuelve a copiar.
const climaArmar = (() => {
const r2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
const CLIMA_H0 = 11, CLIMA_HORAS = 13, CLIMA_MIN_HORAS = 11, CLIMA_LLUVIA_H = 3, CLIMA_PISO = '2025-01-01';
const climaNorm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const climaMed = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const CLIMA_FERIADOS = { AR: '2025:0101,0303,0304,0324,0402,0417,0418,0501,0502,0525,0616,0620,0709,0815,0817,1012,1121,1124,1208,1225 2026:0101,0216,0217,0323,0324,0402,0403,0501,0525,0615,0620,0709,0710,0817,1012,1109,1123,1207,1208,1225 2027:0101,0208,0209,0324,0325,0326,0402,0501,0525,0620,0621,0709,0816,1011,1120,1208,1225 2028:0101,0228,0229,0324,0402,0413,0414,0501,0525,0617,0620,0709,0821,1016,1120,1208,1225', UY: '2025:0101,0501,0718,0825,1225 2026:0101,0501,0718,0825,1225 2027:0101,0501,0718,0825,1225 2028:0101,0501,0718,0825,1225', CL: '2025:0101,0418,0419,0501,0521,0620,0629,0716,0815,0918,0919,1012,1031,1101,1208,1225 2026:0101,0403,0404,0501,0521,0621,0629,0716,0815,0918,0919,1012,1031,1101,1208,1225 2027:0101,0326,0327,0501,0521,0621,0628,0716,0815,0917,0918,0919,1011,1031,1101,1208,1225 2028:0101,0414,0415,0501,0521,0620,0626,0716,0815,0918,0919,1009,1027,1101,1208,1225', PY: '2025:0101,0303,0417,0418,0420,0501,0514,0515,0616,0815,0929,1208,1225 2026:0101,0301,0402,0403,0405,0501,0514,0515,0612,0622,0815,0929,1208,1225 2027:0101,0301,0325,0326,0328,0501,0514,0515,0612,0620,0815,0929,1208,1225 2028:0101,0301,0413,0414,0416,0501,0514,0515,0612,0620,0815,0929,1208,1225', MA: '2026:1031,1106,1118 2027:0101,0111,0114,0310,0311,0501,0516,0517,0606,0730,0814,0815,0816,0820,0821,1031,1106,1118 2028:0101,0111,0114,0227,0228,0501,0505,0506,0525,0730,0803,0804,0814,0820,0821,1031,1106,1118', ES: '2025:0101,0106,0418,0501,0815,1101,1206,1208,1225 2026:0101,0106,0403,0501,0815,1012,1208,1225 2027:0101,0106,0326,0501,1012,1101,1206,1208,1225 2028:0101,0106,0414,0501,0815,1012,1101,1206,1208,1225', IT: '2025:0101,0106,0420,0421,0425,0501,0602,0815,1101,1102,1208,1225,1226 2026:0101,0106,0405,0406,0425,0501,0602,0815,1004,1101,1208,1225,1226 2027:0101,0106,0328,0329,0425,0501,0602,0815,1004,1101,1107,1208,1225,1226 2028:0101,0106,0416,0417,0425,0501,0602,0815,1004,1101,1105,1208,1225,1226', US: '2025:0101,0120,0217,0526,0619,0704,0901,1127,1225 2026:0101,0119,0216,0525,0619,0703,0704,0907,1126,1225 2027:0101,0118,0215,0531,0618,0619,0704,0705,0906,1125,1224,1225,1231 2028:0101,0117,0221,0529,0619,0704,0904,1110,1123,1225' };
const climaFer = {};
function climaFeriados(pais) {
  if (!climaFer[pais]) { climaFer[pais] = new Set(); climaFer[pais].id = Object.keys(climaFer).length - 1; for (const a of (CLIMA_FERIADOS[pais] || '').split(' ')) { const [y, ds] = a.split(':'); for (const d of (ds || '').split(',')) if (d) climaFer[pais].add(Date.UTC(+y, +d.slice(0, 2) - 1, +d.slice(2)) / 864e5); } }
  return climaFer[pais];
}
const climaPais = (region, L) => region === 'EUR' ? (L?.ciudad === 'Roma' ? 'IT' : 'ES') : region === 'USA' ? 'US' : region;
const CLIMA_EXTREMO = 35, CLIMA_DIAS_MIN = 15;
function climaCalcular(ventas, clima, mapa, desde, hasta, region) {
  // las fechas se pasan a número de día: con 111 locales y un año, sumar días como texto es muy lento
  const nd = (f) => Date.UTC(+f.slice(0, 4), +f.slice(5, 7) - 1, +f.slice(8, 10)) / 864e5, memo = new Map(), dia = (f) => { let n = memo.get(f); if (n === undefined) memo.set(f, n = nd(f)); return n; };
  const D0 = nd(desde), D1 = nd(hasta), cn = {};
  for (const e in clima) { cn[e] = new Map(); for (const f in clima[e]) cn[e].set(dia(f), clima[e][f]); }
  const por = new Map(); for (const v of ventas) { if (!(v.venta > 0)) continue; let m = por.get(v.local); if (!m) por.set(v.local, m = new Map()); m.set(dia(v.fecha), v.venta); }
  const tNormal = new Map();   // temperatura normal de la época: promedio de las máximas de los 14 días de cada lado
  const normalT = (est, d) => { const k = est + d; if (tNormal.has(k)) return tNormal.get(k); let s = 0, n = 0; for (let i = -14; i <= 14; i++) { if (!i) continue; const x = cn[est]?.get(d + i); if (x && x.tmax != null) { s += x.tmax; n++; } } const r = n >= 14 ? s / n : null; tNormal.set(k, r); return r; };
  // Día especial: feriado, víspera de feriado o fiestas
  const memoE = new Map(), especial = (d, fer) => { const k = d * 8 + fer.id; let q = memoE.get(k); if (q !== undefined) return q; const f = new Date(d * 864e5), md = (f.getUTCMonth() + 1) * 100 + f.getUTCDate(); q = md >= 1222 || md <= 106 ? 'fiestas' : fer.has(d) ? 'feriado' : fer.has(d + 1) ? 'vispera' : ''; memoE.set(k, q); return q; };
  // Lo habitual: el mismo día de la semana, 4 semanas antes y 4 después, sin días especiales. Se promedia lo de antes con lo de después
  // (con al menos 2 de cada lado) para que la temporada que sube o baja no se confunda con el clima.
  const lado = (m, d, fer, ns) => { const o = []; for (const n of ns) { const x = m.get(d + n); if (x > 0 && !especial(d + n, fer)) o.push(x); } return o; };
  const habitual = (m, d, fer) => { const a = lado(m, d, fer, [-28, -21, -14, -7]), b = lado(m, d, fer, [7, 14, 21, 28]); return a.length < 2 || b.length < 2 ? null : (climaMed(a) + climaMed(b)) / 2; };
  const calMes = [[], [], []], calEsp = { feriado: [], vispera: [], fiestas: [] };
  const pts = [], cuenta = { dias: 0, sin_dato: 0, sin_habitual: 0, especiales: 0 };
  for (const [local, m] of por) {
    const L = mapa.get(climaNorm(local)); if (!L || !L.est) continue;
    const esp = climaFeriados(climaPais(region, L));
    for (const [d, v] of m) {
      if (d < D0 || d > D1) continue; cuenta.dias++;
      const h = habitual(m, d, esp), que = especial(d, esp);
      if (h && !que) { const dm = new Date(d * 864e5).getUTCDate(); calMes[dm <= 10 ? 0 : dm <= 20 ? 1 : 2].push({ f: d, i: v / h - 1 }); }
      else if (h) calEsp[que].push({ f: d, i: v / h - 1 });
      if (que) { cuenta.especiales++; continue; }
      const c = cn[L.est]?.get(d); if (!c || c.horas < CLIMA_MIN_HORAS) { cuenta.sin_dato++; continue; }
      if (!h) { cuenta.sin_habitual++; continue; }
      const tn = normalT(L.est, d);
      pts.push({ local, est: L.est, f: d, v, h, i: v / h - 1, ll: c.lluvia, nb: c.nubes, tr: c.tormenta, t: c.tmax, dt: tn == null || c.tmax == null ? null : c.tmax - tn, tipo: L.tipo });
    }
  }
  // Momento del mes (cuando se cobra): se mide siempre; solo si pesa de verdad (8 puntos o más entre tramos) se descuenta
  const tramos = calMes.map(q => q.length ? climaMed(q.map(x => x.i)) : 0), pesaMes = calMes.every(q => new Set(q.map(x => x.f)).size >= 40) && Math.max(...tramos) - Math.min(...tramos) >= 0.08;
  if (pesaMes) for (const x of pts) { const dm = new Date(x.f * 864e5).getUTCDate(); x.h *= 1 + tramos[dm <= 10 ? 0 : dm <= 20 ? 1 : 2]; x.i = x.v / x.h - 1; }
  // Cada resultado lleva sus días distintos y si la diferencia es clara: tiene que superar el vaivén propio de la venta (dos errores de la mediana).
  // Los locales que comparten estación y fecha cuentan como un solo día: les tocó el mismo clima.
  const res = (q, clave = (x) => x.est + x.f, min = CLIMA_DIAS_MIN) => {
    if (!q.length) return { n: 0, dias: 0, var: null, claro: false, alcanza: false };
    const v = climaMed(q.map(x => x.i)), dias = new Set(q.map(clave)).size, err = 1.858 * climaMed(q.map(x => Math.abs(x.i - v))) / Math.sqrt(dias);
    return { n: q.length, dias, var: v, alcanza: dias >= min, claro: dias >= min && Math.abs(v) >= 0.01 && Math.abs(v) > 2 * err };
  };
  const cal = { mes: calMes.map((q, k) => ({ k: ['1-10', '11-20', '21-fin'][k], ...res(q, x => x.f) })), pesa_mes: pesaMes, especiales: Object.entries(calEsp).map(([k, q]) => ({ k, ...res(q, x => x.f, 5) })) };
  const lluvia = [['sin', (x) => x.ll === 0], ['aislada', (x) => x.ll >= 1 && x.ll < CLIMA_LLUVIA_H], ['h3', (x) => x.ll >= CLIMA_LLUVIA_H && x.ll < 6], ['h6', (x) => x.ll >= 6]].map(([k, fn]) => ({ k, ...res(pts.filter(fn)) }));
  // Escenas: sol y nublado son días sin lluvia (nublado: 8 horas o más con el cielo cubierto; sol: 4 o menos). Tormenta: rayos en la estación, llueva mucho o poco.
  const escenas = [['sol', (x) => x.ll === 0 && x.nb != null && x.nb <= 4], ['nublado', (x) => x.ll === 0 && x.nb >= 8], ['lluvia', (x) => x.ll >= CLIMA_LLUVIA_H && x.ll < 6 && !(x.tr > 0)], ['lluviazo', (x) => x.ll >= 6 && !(x.tr > 0)], ['tormenta', (x) => x.tr > 0 && x.ll > 0]].map(([k, fn]) => ({ k, ...res(pts.filter(fn)) }));
  // Día por día: la venta de todos contra lo habitual, y qué parte de la red (pesada por su venta) tuvo lluvia
  const dd = new Map();
  for (const x of pts) { let o = dd.get(x.f); if (!o) dd.set(x.f, o = { v: 0, h: 0, l: 0, r: 0, t: 0, tn: 0, hl: 0 }); o.v += x.v; o.h += x.h; if (x.ll >= CLIMA_LLUVIA_H) o.l += x.h; if (x.tr > 0 && x.ll > 0) o.r += x.h; o.hl += x.ll * x.h; if (x.t != null) { o.t += x.t * x.h; o.tn += x.h; } }
  const hMed = climaMed([...dd.values()].map(o => o.h)) || 0;
  const diario = [...dd].filter(([, o]) => o.h >= hMed * 0.35).sort((a, b) => a[0] - b[0]).map(([d, o]) => [new Date(d * 864e5).toISOString().slice(0, 10), Math.round((o.v / o.h - 1) * 1000) / 10, Math.round(o.l / o.h * 100), Math.round(o.hl / o.h * 10) / 10, o.r > o.h * 0.15 ? 1 : 0, o.tn ? Math.round(o.t / o.tn) : null, Math.round(o.v), Math.round(o.h)]);
  const secos = pts.filter(x => x.ll === 0 && x.dt != null);
  const temp = [['mfrio', (x) => x.dt < -4], ['frio', (x) => x.dt >= -4 && x.dt < -2], ['normal', (x) => Math.abs(x.dt) <= 2], ['calor', (x) => x.dt > 2 && x.dt <= 4], ['mcalor', (x) => x.dt > 4]].map(([k, fn]) => ({ k, ...res(secos.filter(fn)) }));
  // Por estación del año: más calor o más frío que lo normal no pesa igual en invierno que en verano
  const sur = !['EUR', 'USA', 'MA'].includes(region), epoca = (d) => { const m = new Date(d * 864e5).getUTCMonth(); return ['verano', 'otono', 'invierno', 'primavera'][(Math.floor(((m + 1) % 12) / 3) + (sur ? 0 : 2)) % 4]; };
  const epocas = ['invierno', 'primavera', 'verano', 'otono'].map(k => { const q = secos.filter(x => epoca(x.f) === k); return { k, frio: res(q.filter(x => x.dt < -2)), normal: res(q.filter(x => Math.abs(x.dt) <= 2)), calor: res(q.filter(x => x.dt > 2)) }; });
  const extremo = { desde: CLIMA_EXTREMO, ...res(secos.filter(x => x.t >= CLIMA_EXTREMO)) };
  const conLluvia = pts.filter(x => x.ll >= CLIMA_LLUVIA_H);
  const diasLluvia = new Set(conLluvia.map(x => x.est + x.f)).size;
  const pl = new Map(); for (const x of pts) { let q = pl.get(x.local); if (!q) pl.set(x.local, q = []); q.push(x); }
  const locales = [...por.keys()].map(local => { const q = pl.get(local) || [], a = q.filter(x => x.ll >= CLIMA_LLUVIA_H), b = q.filter(x => x.ll === 0 && x.dt != null && x.dt > 2); return { local, dias: q.length, lluvia: res(a), calor: res(b) }; }).filter(x => x.dias);
  const tipos = ['calle', 'shopping'].map(k => ({ k, ...res(conLluvia.filter(x => x.tipo === k)) }));
  const base = conLluvia.reduce((a, x) => a + x.h, 0), real = conLluvia.reduce((a, x) => a + x.v, 0), total = pts.reduce((a, x) => a + x.v, 0);
  return { cuenta: { ...cuenta, usados: pts.length }, dias_lluvia: diasLluvia, alcanza: conLluvia.length >= 20 && diasLluvia >= CLIMA_DIAS_MIN, lluvia, temp, epocas, extremo, cal, escenas, diario, dia_tipico: dd.size ? r2([...dd.values()].reduce((a, o) => a + o.h, 0) / dd.size) : null, locales, tipos, impacto: { dif: r2(real - base), total: r2(total), claro: res(conLluvia).claro } };
}
function climaArmar(D, { desde, hasta: hasta0, local: soloLocal = '', tipo = '', hoy }) {
  const mas = (f, n) => new Date(Date.parse(f + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10), entre = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5) + 1;
  const hasta = hasta0 >= hoy ? mas(hoy, -1) : hasta0, region = D.region;   // el día en curso no está completo
  const pasan = D.lista.filter(l => (!soloLocal || l[0] === soloLocal) && (!tipo || l[1] === tipo)), ests = [...new Set(pasan.map(l => l[4]).filter(Boolean))];
  const mapa = new Map(D.lista.filter(l => l[2]).map(l => [climaNorm(l[0]), { ciudad: l[2], tipo: l[3], est: l[4], km: l[5] }]));
  const d0 = mas(desde, -28), h0 = mas(hasta, 28), fechas = new Map(), dia = (f0, n) => { const k = f0 + n; let f = fechas.get(k); if (!f) fechas.set(k, f = mas(f0, n)); return f; };
  const ventas = [], clima = {}, cob = {};
  for (const l of pasan) { const a = D.ventas[l[0]]; if (a) a[1].forEach((v, n) => { if (v > 0) { const f = dia(a[0], n); if (f >= d0 && f <= h0) ventas.push({ local: l[0], fecha: f, venta: v }); } }); }
  const cob0 = [desde, D.ventas_desde || desde, CLIMA_PISO].sort().pop(), nDias = Math.max(1, entre(cob0, hasta));   // cobertura: sobre los días en que además hay ventas
  for (const e of ests) { const a = D.est[e]?.d; if (a) a[1].forEach((x, n) => { if (!x) return; const f = dia(a[0], n); if (f < d0 || f > h0) return; (clima[e] ||= {})[f] = { tmax: x[0], horas: x[1], lluvia: x[2], nubes: x[3], tormenta: x[4] }; if (f >= cob0 && f <= hasta && x[1] >= CLIMA_MIN_HORAS) cob[e] = (cob[e] || 0) + 1; }); }
  const r = climaCalcular(ventas, clima, mapa, desde, hasta, region);
  const est = pasan.map(l => ({ local: l[0], grupo: l[1], ciudad: l[2], tipo: l[3], estacion: l[4] ? D.est[l[4]].n : null, km: l[5], cobertura: l[4] ? Math.round((cob[l[4]] || 0) / nDias * 100) : null }));
  const ciudades = new Map();
  for (const l of pasan) { const p = l[6] && D.pron[l[6]]; if (!p) continue; const x = ciudades.get(l[2]) || { ciudad: l[2], locales: 0, dias: p.filter(q => q.f >= hoy) }; x.locales++; ciudades.set(l[2], x); }
  // A cada estación se le pide el clima desde la primera venta de SUS locales. Con el historial a medio bajar no se manda ningún resultado: saldrían de pocos días y engañan.
  const faltanVentas = !!D.cv && D.cv.completo_desde > desde, metaEst = (e) => [desde, D.est[e].ini || desde, CLIMA_PISO].sort().pop();
  const faltaEst = (e) => { const x = D.est[e]; if (x.fija || (x.ini || '') > hasta) return false; return !x.bajado || x.bajado > metaEst(e); };
  const cargando = faltanVentas || ests.some(faltaEst); let avance = null;
  if (cargando) {
    const xs = ests.filter(e => !D.est[e].fija), parte = (e) => { if (!faltaEst(e)) return 1; const b = D.est[e].bajado, m = metaEst(e); return b ? Math.min(1, Math.max(0, entre(b < m ? m : b, hoy) / Math.max(1, entre(m, hoy)))) : 0; };
    avance = Math.min(99, Math.floor(xs.reduce((a, e) => a + parte(e), 0) / Math.max(1, xs.length) * 100));
    if (faltanVentas) avance = Math.min(avance, D.cv.avance);
    Object.assign(r, { alcanza: false, lluvia: [], temp: [], epocas: [], extremo: null, cal: null, escenas: [], diario: [], tipos: [], dia_tipico: null, impacto: null, locales: [] });
  }
  return { region, moneda: D.moneda, desde, hasta, ...r, estaciones: est, cargando, avance, ventas_desde: D.ventas_desde, ventas_dias: D.ventas_dias, carga: { ultima: D.ultima, estaciones: D.estaciones },
    pronostico: [...ciudades.values()].sort((a, b) => b.locales - a.locales || a.ciudad.localeCompare(b.ciudad, 'es')) };
}
return climaArmar;
})();
const climaDatosDe = new Map(), climaHecho = new Map();   // región -> { txt, datos }; y resultados ya calculados
const hoyClima = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const urlClimaDatos = (region) => '/api/clima-datos?region=' + region;
function climaDe(region, datos, q) {
  const txt = GUARDADO.get(urlClimaDatos(region))?.txt || '', k = [region, txt.length, datos.ventas_dias, q.desde, q.hasta, q.local || '', q.tipo || '', hoyClima(), GUARDADO.get(urlClimaDatos(region))?.at || 0].join('|');
  if (!climaHecho.has(k)) { if (climaHecho.size > 60) climaHecho.clear(); climaHecho.set(k, JSON.stringify(climaArmar(datos, { ...q, hoy: hoyClima() }))); }
  return JSON.parse(climaHecho.get(k));
}
async function vistaClima(el) {
  const F = filtrosShares(); S.clP = S.clP || '12';
  const hay = S.clP !== '12' || !!S.fs.local || !!S.fs.tipo;
  el.innerHTML = `<div class="encabezado"><div><h1>Clima</h1><p>Cuánto cambia la venta con el sol, la lluvia y las tormentas.</p></div></div>
    <div id="cl-c"><div class="es es-carga" data-e="nublado">${cieloHtml()}</div></div>
    <div class="panel cl-filtros"><div class="filtros"><div class="sh-fila">
        <div class="campo"><span class="lbl-campo">Período</span><div class="seg seg-f" id="sh-pre" style="margin:0">${PER_CLIMA.map(([v, x]) => `<button type="button" data-p="${v}" class="${S.clP === v ? 'on' : ''}">${x}</button>`).join('')}</div></div>
        <div class="campo campo-local"><label for="sh-loc">Local</label><div class="cb"><input type="text" id="sh-loc" role="combobox" aria-expanded="false" aria-controls="sh-loc-l" aria-autocomplete="list" autocomplete="off" spellcheck="false" placeholder="Todos los locales" value="${esc(F.local || '')}"><span class="cb-ch">${ICO.chev}</span><div class="cb-l" id="sh-loc-l" role="listbox" hidden></div></div></div>
        <div class="campo"><span class="lbl-campo">Tipo de local</span><div class="seg seg-f" id="sh-tipo" style="margin:0">${TIPOS_LOC.map(([v, x]) => `<button type="button" data-t="${v}" class="${(F.tipo || '') === v ? 'on' : ''}">${x}</button>`).join('')}</div></div>
        <button type="button" class="sh-limpiar" ${hay ? '' : 'hidden'}>${ICO.x}Limpiar filtros</button>
      </div></div></div><div id="cl-r"></div>`;
  $('.sh-limpiar', el).onclick = () => { S.clP = '12'; S.fs = { ...S.fs, local: '', tipo: '' }; router(); };
  conectarLocal(el, () => router());
  $('#sh-pre', el).onclick = (e) => { const b = e.target.closest('[data-p]'); if (b && b.dataset.p !== S.clP) { S.clP = b.dataset.p; router(); } };
  $('#sh-tipo', el).onclick = (e) => { const b = e.target.closest('[data-t]'); if (b && b.dataset.t !== (S.fs.tipo || '')) { S.fs = { ...S.fs, tipo: b.dataset.t, local: '' }; router(); } };
  const datos = await api(urlClimaDatos(S.region)), [desde, hasta] = rangoClima(S.clP);
  guardarLocalesSh(datos.lista.map(x => ({ local: x[0], grupo: x[1] })));
  const r = climaDe(S.region, datos, { desde, hasta, local: S.fs.local || '', tipo: S.fs.tipo || '' });
  if (!r.cal && !r.cargando) Object.assign(r, { alcanza: false, cargando: true });
  const c = $('#cl-c', el), c2 = $('#cl-r', el); if (!c || !c2) return;
  c.innerHTML = climaEscena(r); c2.innerHTML = climaResto(r);
  conectarEscena(c, r); conectarClima(c2, r);
}
const dinero = (v) => Math.abs(v) >= 1e7 ? moneyCorto(v) : money(v);
const pctN = (v) => Math.abs(v * 100).toLocaleString('es-AR', { maximumFractionDigits: 1, minimumFractionDigits: 1 }) + '%';
// 1.7.0: una diferencia se afirma solo si supera el vaivén propio de la venta (x.claro lo calcula la API); si no, se dice que es lo mismo
// 1.8.0: si no alcanza para afirmarla, igual se muestra cuánto dio la medición, dicho como orientación (en Estados Unidos ninguna escena llegaba y todas decían lo mismo)
const masMenos = (x) => Math.abs(x.var) < 0.0005 ? 'lo mismo' : `${pctN(x.var)} ${x.var > 0 ? 'más' : 'menos'}`;
const valCl = (x) => !x?.alcanza ? 'Pocos días' : pctS(x.var);
const signo = (x) => x?.alcanza && x.claro ? (x.var < 0 ? 'men' : 'mas') : 'dud';
const tituloCl = (x, t) => `${t}: ${!x?.n ? 'sin días así en el período' : !x.alcanza ? `solo ${num(x.dias)} ${x.dias === 1 ? 'día' : 'días'}, no alcanza` : `${x.claro ? '' : 'sin diferencia clara, '}${pctS(x.var)} en ${num(x.dias)} días`}`;
function datosEscena(r) {
  const E = Object.fromEntries((r.escenas || []).map(x => [x.k, x])), T = Object.fromEntries(r.temp.map(x => [x.k, x]));
  return { ...E, calor: T.mcalor, frio: T.mfrio };
}
function climaEscena(r) {
  const D = datosEscena(r);
  if (!r.alcanza) {   // sin conclusiones todavía: el tiempo de hoy en la ciudad con más locales
    const p = r.pronostico[0], hoy = p?.dias[0], e = { sol: 'sol', par: 'sol', nub: 'nublado', llu: 'lluvia', tor: 'tormenta' }[hoy?.s] || 'nublado';
    return `<div class="es" data-e="${e}">${cieloHtml()}<div class="es-txt">${hoy ? `<p class="es-pre">Pronóstico de hoy en ${esc(p.ciudad)}</p><h2 class="es-num">${hoy.tmax == null ? '' : hoy.tmax + '°'}</h2><p class="es-sub">${NOM_CIELO[hoy.s] || ''}</p>` : `<h2 class="es-num chico">Juntando datos del clima</h2>`}
        ${r.cargando ? `<div class="es-falta"><b>Se está cargando el historial${r.avance != null ? `: ${num(r.avance)}%` : ''}.</b> El efecto en la venta aparece cuando esté completo, para no sacar conclusiones de pocos días.${r.avance != null ? `<span class="es-av"><i style="width:${Math.max(2, r.avance)}%"></i></span>` : ''}</div>`
          : `<p class="es-falta"><b>El efecto en la venta todavía no se puede mostrar.</b> Para que sea confiable hacen falta al menos 15 días de lluvia medidos y las ventas de las semanas anteriores y siguientes.${S.fs?.local ? ' Con un solo local puede llevar más tiempo.' : r.ventas_dias ? ` En ${esc(reg().nombre)} hay ${num(r.ventas_dias)} ${r.ventas_dias === 1 ? 'día' : 'días'} de ventas ${r.ventas_dias === 1 ? 'cargado' : 'cargados'}. Se completa solo.` : ''}</p>`}</div></div>`;
  }
  const ok = ESCENAS.filter(([k]) => D[k]?.alcanza);
  return `<div class="es con-conos" data-e="${ok[0]?.[0] || 'sol'}">${cieloHtml()}
    <div class="es-txt" aria-live="polite" aria-atomic="true"><p class="es-pre"></p><h2 class="es-num"></h2><p class="es-sub"></p><p class="es-loc"></p></div>
    <div class="es-conos" role="img" aria-label="">${Array.from({ length: 12 }, (_, i) => CONO(i)).join('')}</div>
    <p class="es-ley">Cada cono es el 10% de la venta de un día habitual</p>
    <div class="es-sel" role="group" aria-label="Elegir el clima">${ok.map(([k, t, , ic]) => `<button type="button" data-e="${k}" aria-pressed="false">${icoCielo(ic)}<span>${t}</span></button>`).join('')}</div></div>`;
}
let relojEscena = null;
// En la red el efecto se compensa entre locales: se nombra a los que sí cambian de forma clara cuando llueve
const listaY = (xs) => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' y ' + xs[xs.length - 1];
function quienesSienten(r) {
  if (S.fs?.local) return '';
  const v = (r.locales || []).filter(l => l.lluvia.alcanza && l.lluvia.claro).sort((a, b) => Math.abs(b.lluvia.var) - Math.abs(a.lluvia.var)).slice(0, 3);
  return v.length ? `Los que más cambian cuando llueve: ${listaY(v.map(l => `${l.local} (${pctS(l.lluvia.var)})`))}.` : '';
}
function conectarEscena(c, r) {
  clearInterval(relojEscena);
  const es = $('.es.con-conos', c); if (!es) return;
  const D = datosEscena(r), bs = $$('.es-sel button', es), quieto = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const poner = (k) => {
    const def = ESCENAS.find(x => x[0] === k), x = D[k]; if (!def || !x) return;
    es.dataset.e = k; bs.forEach(b => { const on = b.dataset.e === k; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); if (on) { const t = b.parentNode; if (t.scrollWidth > t.clientWidth) t.scrollTo({ left: b.offsetLeft - (t.clientWidth - b.offsetWidth) / 2, behavior: quieto ? 'auto' : 'smooth' }); } });
    $('.es-pre', es).textContent = def[2] + ' se vende';
    $('.es-num', es).textContent = masMenos(x); es.classList.toggle('dudosa', !x.claro);
    $('.es-sub', es).textContent = r.dia_tipico ? `${S.fs?.local ? 'El local' : 'La red'} vende ${dinero(r.dia_tipico)} en un día habitual. ${x.claro ? `En un día así, unos ${dinero(r.dia_tipico * (1 + x.var))}.` : 'Es solo una orientación: la venta sube y baja eso por sí sola.'}` : '';
    $('.es-loc', es).textContent = ['lluvia', 'lluviazo', 'tormenta'].includes(k) && !x.claro ? quienesSienten(r) : '';
    const lleno = 10 * (1 + x.var);
    $$('.co', es).forEach((q, i) => { const f = Math.max(0, Math.min(1, lleno - i)); q.style.setProperty('--f', f.toFixed(3)); q.classList.toggle('extra', i >= 10); q.classList.toggle('fuera', i >= 10 && f <= 0.02); });
    $('.es-conos', es).setAttribute('aria-label', `${(Math.round(lleno * 10) / 10).toLocaleString('es-AR')} de 10 conos`);
  };
  const ks = bs.map(b => b.dataset.e), ini = ks.includes('lluvia') ? ks.indexOf('lluvia') : 0;
  bs.forEach(b => b.onclick = () => { clearInterval(relojEscena); $('.es-txt', es).setAttribute('aria-live', 'polite'); poner(b.dataset.e); });
  poner(ks[ini]);
  // Pasa sola por todos los climas una vez, hasta que alguien elige uno
  if (!quieto && ks.length > 1) { $('.es-txt', es).setAttribute('aria-live', 'off'); let i = ini, vueltas = 0;
    relojEscena = setInterval(() => { if (!es.isConnected) return clearInterval(relojEscena); if (es.matches(':hover') || document.hidden) return; i = (i + 1) % ks.length; poner(ks[i]); if (++vueltas >= ks.length) clearInterval(relojEscena); }, 5200); }
}

function climaResto(r) {
  const ais = r.lluvia.find(x => x.k === 'aislada'), imp = r.impacto, solo = S.fs?.local;
  let out = '';
  if (r.alcanza) {
    out += `<section class="cl-plata"><span class="cl-par">${icoCielo('llu')}</span>${imp.claro ? `<p>${imp.dif < 0 ? 'En este período los días de lluvia restaron' : 'En este período los días de lluvia sumaron'} <b>${dinero(Math.abs(imp.dif))}</b><small>Estimado contra un día habitual. Es el ${pctN(imp.dif / (imp.total || 1))} de la venta.</small></p>` : `<p>${solo ? 'La lluvia no le cambia la venta de forma clara' : 'La lluvia no pega igual en todos los locales'}<small>${solo ? 'La diferencia con un día habitual no se distingue de lo que la venta sube y baja sola.' : `Sumando toda la red la diferencia es chica (${pctS(imp.dif / (imp.total || 1))} de la venta). Más abajo está cuánto cambia cada uno.`}</small></p>`}</section>`;
    if (r.diario.length > 20) out += `<section class="panel cl-sec"><div class="cl-tit"><h2>${imp.claro && imp.dif < 0 ? 'Llueve y la venta baja' : 'La lluvia y la venta'}</h2><p>Arriba, las horas de lluvia de cada día. Abajo, cuánto se vendió contra un día habitual. ${solo ? 'En azul, los días de lluvia.' : 'Cuanto más azul la barra, en más locales llovió ese día.'}</p></div>
        <div class="graf cl-dia"><div class="g-svg" style="height:352px"></div><div class="g-tip" hidden></div></div></section>`;
    // Calor y frío por estación del año: el mismo calor no pesa igual en invierno que en verano
    const EP = [['invierno', 'Invierno'], ['primavera', 'Primavera'], ['verano', 'Verano'], ['otono', 'Otoño']], ep = Object.fromEntries((r.epocas || []).map(x => [x.k, x]));
    const mx = Math.max(0.05, ...(r.epocas || []).flatMap(e => [e.frio, e.calor]).filter(x => x.alcanza).map(x => Math.abs(x.var)));
    const tubo = (x, t, col, i) => `<div class="tm-c" title="${esc(tituloCl(x, t))}"><strong class="${signo(x)}">${valCl(x)}</strong><div class="tm-t${x?.alcanza ? '' : ' sin'}" style="--c:${col};--n:${(50 + (x?.alcanza ? x.var / mx * 42 : 0)).toFixed(1)}%;--i:${i}"><i></i></div><div class="tm-b" style="--c:${x?.alcanza ? col : 'var(--surface-2)'}"></div><span>${t}</span></div>`;
    const sube = EP.filter(([k]) => ep[k]?.calor.claro && ep[k].calor.alcanza && ep[k].calor.var > 0).sort((a, b) => ep[b[0]].calor.var - ep[a[0]].calor.var), ex = r.extremo;
    const termo = `<section class="panel cl-sec"><div class="cl-tit"><h2>${sube.length ? `El calor suma${sube.length < 4 || ep[sube[0][0]].calor.var > 2 * ep[sube[sube.length - 1][0]].calor.var ? ', sobre todo en ' + sube[0][1].toLowerCase() : ' todo el año'}` : 'La temperatura y la venta'}</h2><p>Días sin lluvia con al menos 2° más o 2° menos que lo normal para esas semanas. La línea punteada es un día habitual de la misma época. En gris, las diferencias que no alcanzan para afirmarse.</p></div>
      <div class="ep">${EP.map(([k, t], j) => `<div class="ep-c"><h3>${t}</h3><div class="tm">${tubo(ep[k]?.frio, 'Más frío', '#3f86c9', j * 2)}${tubo(ep[k]?.calor, 'Más calor', '#e2682c', j * 2 + 1)}</div></div>`).join('')}</div>
      ${ex?.n ? `<p class="ep-x">${icoCielo('sol')}<span><b>Calor extremo, ${num(ex.desde)}° o más:</b> ${!ex.alcanza ? `hubo solo ${num(ex.dias)} ${ex.dias === 1 ? 'día medido' : 'días medidos'} en el período, no alcanza para sacar una conclusión.` : ex.claro ? `se vende ${masMenos(ex)} que en un día habitual de la misma época.` : `se vende ${masMenos(ex)} que en un día habitual de la misma época, una diferencia que no alcanza para afirmarla.`}</span></p>` : ''}</section>`;
    const tp = Object.fromEntries(r.tipos.map(x => [x.k, x])), hayTp = tp.calle?.alcanza && tp.shopping?.alcanza;
    const edif = { calle: '<svg viewBox="0 0 120 90" aria-hidden="true"><path class="ed-p" d="M14 34h92v50H14z"/><path class="ed-t" d="M8 34l8-16h88l8 16z"/><path class="ed-v" d="M24 44h34v26H24zM70 44h22v40H70z"/><path class="ed-s" d="M8 86h104"/></svg>', shopping: '<svg viewBox="0 0 120 90" aria-hidden="true"><path class="ed-p" d="M8 22h104v62H8z"/><path class="ed-t" d="M8 14h104v10H8z"/><path class="ed-v" d="M18 32h20v14H18zM50 32h20v14H50zM82 32h20v14H82zM18 54h20v14H18zM82 54h20v14H82zM48 54h24v30H48z"/><path class="ed-s" d="M4 86h112"/></svg>' };
    const tipos = hayTp ? `<section class="panel cl-sec"><div class="cl-tit"><h2>A la calle o en un shopping</h2><p>Cuánto cambia la venta en los días de lluvia.</p></div><div class="ed">${['calle', 'shopping'].map(k => `<div class="ed-c">${edif[k]}<strong class="${signo(tp[k])}" title="${esc(tituloCl(tp[k], k === 'calle' ? 'A la calle' : 'En shopping'))}">${valCl(tp[k])}</strong><span>${k === 'calle' ? 'A la calle' : 'En shopping'}</span></div>`).join('')}</div></section>` : '';
    // Lo que mueve la venta además del clima: se mide aparte para que no se confunda
    let habit = '';
    if (r.cal) {
    const M = Object.fromEntries(r.cal.mes.map(x => [x.k, x])), Q = Object.fromEntries(r.cal.especiales.map(x => [x.k, x]));
    const fs = [['Del 1 al 10', M['1-10']], ['Del 11 al 20', M['11-20']], ['Del 21 a fin de mes', M['21-fin']], ['Víspera de feriado', Q.vispera], ['Feriado', Q.feriado], ['Del 22/12 al 6/1', Q.fiestas]].filter(([, x]) => x?.n);
    const mz = Math.max(0.05, ...fs.map(([, x]) => x.alcanza ? Math.abs(x.var) : 0));
      habit = `<section class="panel cl-sec"><div class="cl-tit"><h2>Qué es un día habitual</h2><p>Lo que vende ese local, ese día de la semana, en esa época del año. Los feriados, sus vísperas y las fiestas no se usan para medir el clima. ${r.cal.pesa_mes ? 'El momento del mes pesa, y por eso se descuenta antes de mirar el clima.' : 'El momento del mes casi no cambia la venta.'}</p></div>
      <div class="qm">${fs.map(([t, x], i) => { const a = x.alcanza ? x.var / mz * 50 : 0; return `<div class="qm-f" title="${esc(tituloCl(x, t))}"><span>${t}</span><div class="qm-b"><i class="${a < 0 ? 'neg' : ''}" style="--i:${i};${a < 0 ? `right:50%` : `left:50%`};width:${Math.abs(a).toFixed(1)}%"></i></div><b class="${signo(x)}">${valCl(x)}</b></div>`; }).join('')}</div></section>`;
    }
    out += `${termo}<div class="cl-dos${hayTp ? '' : ' uno'}">${habit}${tipos}</div>`;
    const conL = r.locales.filter(l => l.lluvia.alcanza);
    if (!solo && conL.length > 1) out += `<section class="panel cl-sec"><div class="cl-tit con"><div><h2>A quién le pega más la lluvia</h2><p>Cuanto más larga la lluvia, más baja la venta de ese local en un día de lluvia. En gris, lo que no alcanza para afirmarse.</p></div>${conL.length > 10 ? `<div class="seg seg-f" id="cl-ord"><button type="button" class="${S.clO === 'menos' ? '' : 'on'}" data-o="mas">Los más afectados</button><button type="button" class="${S.clO === 'menos' ? 'on' : ''}" data-o="menos">Los que mejor aguantan</button></div>` : ''}</div><div id="cl-nube"></div></section>`;
    if (ais?.alcanza) out += `<p class="cl-nota">Los días con 1 o 2 horas de lluvia no se cuentan como días de lluvia, porque pudo llover en la estación y no en el local. En esos días se vendió ${masMenos(ais)}${ais.claro ? '' : ', una diferencia que no alcanza para afirmarla'}.</p>`;
  }
  // Pronóstico
  const pr = r.pronostico.filter(x => x.dias.length);
  if (pr.length) out += `<section class="cl-pron"><div class="cl-tit con"><div><h2>Lo que viene</h2><p>Pronóstico de 11 a 24 h para las ciudades con locales. Puede cambiar y no interviene en los resultados.</p></div></div><div class="cd" id="cl-ciu"></div></section>`;
  // Estaciones: por estación, no por fila
  const porE = new Map(); r.estaciones.forEach(x => { const k = x.estacion || ''; if (!porE.has(k)) porE.set(k, []); porE.get(k).push(x); });
  const gr = [...porE].sort((a, b) => (a[0] === '') - (b[0] === '') || b[1].length - a[1].length);
  out += `<details class="panel in-det cl-est"><summary><span>${ICO.chev}</span><b>De dónde sale el clima</b><small>Qué estación mide a cada local y cómo se hace la cuenta</small></summary><div class="cl-como">
      <p><b>Solo mediciones.</b> Son los partes horarios de los aeropuertos y, para la costa atlántica, la estación de Telpin en Pinamar, que informa los milímetros del día. Si a un día le faltan mediciones, no se usa${r.cuenta.sin_dato && !r.cargando ? ` (${num(r.cuenta.sin_dato)} de ${num(r.cuenta.dias)} en este período)` : ''}.</p>
      <p><b>Día habitual.</b> Lo que ese local vende el mismo día de la semana en las 4 semanas anteriores y las 4 siguientes, sin feriados ni fiestas. Así no se confunde la lluvia con la temporada, ni un martes con un sábado. Como hacen falta las semanas siguientes, los últimos 14 días todavía no entran.</p>
      <p><b>Cuándo se afirma una diferencia.</b> Con 15 días distintos o más, y solo si supera lo que la venta sube y baja sola. Si no la supera, el porcentaje va en gris y sirve solo como orientación.</p>
      <p><b>Hasta dónde llega.</b> La estación puede estar a varios kilómetros. Sirve para ver cuánto pesa el clima en muchos días, no para explicar la venta de un día puntual.</p>
      <div class="ce">${gr.map(([k, xs]) => `<div class="ce-g"><h3>${k ? esc(k) : 'Sin estación asignada'}</h3><div>${xs.sort((a, b) => (a.km || 0) - (b.km || 0)).map(x => `<span data-local="${esc(x.local)}">${esc(x.local)}${x.estacion ? `<small>${num(x.km)} km</small>` : ''}</span>`).join('')}</div></div>`).join('')}</div>
      <p class="muted">Pronóstico: Instituto Meteorológico de Noruega.</p></div></details>`;
  return out;
}
function conectarClima(c, r) {
  const gr = $('.cl-dia', c); if (gr) { const f = () => dibujarLluvia(gr, r.diario); f(); if (window.ResizeObserver) new ResizeObserver(f).observe($('.g-svg', gr)); }
  const nb = $('#cl-nube', c);
  if (nb) { const pintar = () => { const ls = r.locales.filter(l => l.lluvia.alcanza).sort((a, b) => a.lluvia.var - b.lluvia.var), v = S.clO === 'menos' ? ls.slice(-10).reverse() : ls.slice(0, 10), mx = Math.max(0.1, ...ls.map(l => -l.lluvia.var));
      nb.innerHTML = `<div class="nb">${nubeLarga(nb.clientWidth || 600)}<div class="nb-f">${v.map((l, i) => { const x = l.lluvia.var; return `<button type="button" class="nb-c${l.lluvia.claro ? '' : ' dudoso'}" data-local="${esc(l.local)}" data-ir="${esc(l.local)}" style="--i:${i}" title="${esc(l.local)}: ${pctS(x)} en ${num(l.lluvia.n)} días de lluvia${l.lluvia.claro ? '' : ' (orientativo)'}"><i style="height:${(18 + Math.max(0, -x) / mx * 150).toFixed(0)}px"></i><strong>${pctS(x)}</strong><span>${esc(l.local)}</span></button>`; }).join('')}</div></div>`; filtrarLocales();
      $$('.nb-c', nb).forEach(b => b.onclick = () => { location.hash = '#/local/' + encodeURIComponent(b.dataset.ir); }); };
    pintar(); const o = $('#cl-ord', c); if (o) o.onclick = (e) => { const b = e.target.closest('[data-o]'); if (!b) return; S.clO = b.dataset.o; $$('button', o).forEach(x => x.classList.toggle('on', x === b)); pintar(); }; }
  const cd = $('#cl-ciu', c);
  if (cd) { let todas = false; const pr = r.pronostico.filter(x => x.dias.length);
    const efecto = (ciu) => { const ns = new Set(r.estaciones.filter(e => e.ciudad === ciu).map(e => e.local)), v = r.locales.filter(l => ns.has(l.local) && l.lluvia.alcanza && l.lluvia.claro).map(l => l.lluvia.var).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
    const pintar = () => { cd.innerHTML = (todas ? pr : pr.slice(0, 6)).map(p => { const h = p.dias[0], ll = p.dias.find(d => d.s === 'llu' || d.s === 'tor'), ef = efecto(p.ciudad);
        return `<article class="cd-c" data-s="${h.s || 'nub'}"><header><div><h3>${esc(p.ciudad)}</h3><small>${num(p.locales)} ${p.locales === 1 ? 'local' : 'locales'}</small></div>${icoCielo(h.s || 'nub', 'gr')}<b>${h.tmax == null ? '—' : h.tmax + '°'}</b></header>
          <div class="cd-d">${p.dias.slice(1, 7).map(d => `<div title="${NOM_CIELO[d.s] || ''}${d.mm >= 1 ? ', ' + num(d.mm) + ' mm' : ''}"><span>${esc(diaCorto(d.f))}</span>${icoCielo(d.s || 'nub')}<b>${d.tmax == null ? '—' : d.tmax + '°'}</b><small>${d.mm >= 1 ? num(d.mm) + ' mm' : ''}</small></div>`).join('')}</div>
          <p>${ll ? `${ll.s === 'tor' ? 'Tormenta' : 'Lluvia'} ${ll === h ? 'hoy' : 'el ' + new Date(ll.f + 'T12:00:00').toLocaleDateString('es-AR', { weekday: 'long' })}.${ef != null && ef < -0.01 ? ` Acá, cuando llueve se vende ${pctN(ef)} menos.` : ''}` : 'Sin lluvia a la vista.'}</p></article>`; }).join('') + (pr.length > 6 ? `<button type="button" class="btn cd-mas">${todas ? 'Ver menos ciudades' : `Ver las ${num(pr.length)} ciudades`}</button>` : '');
      const b = $('.cd-mas', cd); if (b) b.onclick = () => { todas = !todas; pintar(); }; };
    pintar(); }
}
// Lluvia (cuelga desde arriba) contra venta (abajo, contra un día habitual), día por día
function dibujarLluvia(gr, D0) {
  const caja = $('.g-svg', gr), W = Math.max(280, Math.round(caja.clientWidth || 600)); if (gr.dataset.w === String(W)) return; gr.dataset.w = String(W);
  const ml = 46, mr = 8, iw = W - ml - mr, D = D0.slice(-Math.max(30, Math.floor(iw / 6.5))), n = D.length, bw = iw / n, w = Math.max(2.5, Math.min(13, bw * 0.68));
  const H = 352, y0 = 14, hl = 108, base = 228, alto = 88, mxH = Math.max(6, ...D.map(d => d[3])), mxV = Math.min(70, Math.max(20, Math.ceil(Math.max(...D.map(d => Math.abs(d[1]))) / 10) * 10));
  const X = (i) => ml + bw * i + bw / 2; let s = '', hits = '';
  s += `<path class="cl-techo" d="M${ml} ${y0}H${W - mr}"/>`;
  [[mxV, '+'], [0, ''], [-mxV, '−']].forEach(([v, g]) => { const y = base - v / mxV * alto; s += `<path class="g-grid${v === 0 ? ' g-base' : ''}" d="M${ml} ${y}H${W - mr}"/><text class="g-eje" x="${ml - 8}" y="${y + 4}" text-anchor="end">${g}${Math.abs(v)}%</text>`; });
  s += `<text class="g-eje" x="${ml - 8}" y="${y0 + 5}" text-anchor="end">0 h</text><text class="g-eje" x="${ml - 8}" y="${y0 + hl * 0.92}" text-anchor="end">${Math.round(mxH)} h</text>`;
  let mes = '';
  D.forEach((d, i) => {
    const x = X(i), ll = d[2] >= 50 ? ' ll' : d[2] >= 20 ? ' lm' : '', l = d[3] / mxH * hl * 0.9, v = Math.max(-mxV, Math.min(mxV, d[1])), a = Math.abs(v) / mxV * alto;
    if (d[3] >= 0.3) s += `<path class="cl-ll" style="--i:${i}" stroke-width="${Math.max(2, w * 0.55).toFixed(1)}" d="M${x} ${y0 + 2}V${(y0 + 3 + l).toFixed(1)}"/>`;
    if (d[4]) s += `<path class="cl-ry" d="M${x + 2} ${y0 + 6 + l}l-6 10h5l-3 9 9-12h-5l3-7z"/>`;
    if (a > 0.5) s += `<rect class="cl-v${ll}" x="${(x - w / 2).toFixed(1)}" y="${(v >= 0 ? base - a : base).toFixed(1)}" width="${w.toFixed(1)}" height="${a.toFixed(1)}" rx="${Math.min(3, w / 3).toFixed(1)}"/>`;
    const m = d[0].slice(0, 7); if (m !== mes) { if (mes || +d[0].slice(8) <= 5) { if (X(i) < W - 40) s += `<text class="g-eje" x="${x}" y="${H - 14}">${esc(MESES_C[+m.slice(5) - 1])}</text>`; } mes = m; }
    hits += `<rect class="g-hit" data-i="${i}" x="${(ml + bw * i).toFixed(1)}" y="0" width="${bw.toFixed(1)}" height="${H - 26}"/>`;
  });
  caja.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Horas de lluvia y variación de la venta de los últimos ${n} días. En los días de lluvia la venta baja.">${s}<line class="g-cruz" x1="0" x2="0" y1="${y0}" y2="${H - 30}" visibility="hidden"/>${hits}</svg>`;
  conectarTip(gr, caja, W, (h) => { const d = D[+h.dataset.i]; return { x: Number(h.getAttribute('x')) + bw / 2, cruz: true, html: `<b>${esc(diaCorto(d[0]))} ${esc(fechaLarga(d[0]))}</b><div>${d[3] >= 0.3 ? `${d[3].toLocaleString('es-AR')} h de lluvia${S.fs?.local ? '' : ' en promedio'}${d[4] ? ', con tormenta' : ''}` : 'Sin lluvia'}${d[5] == null ? '' : ` · ${d[5]}°`}</div><div>${pctS(d[1] / 100)} contra un día habitual</div><div>${dinero(d[6])} <small>(lo habitual: ${dinero(d[7])})</small></div>` }; });
}

async function vistaGuia(el) {
  el.innerHTML = `<div class="encabezado"><div><h1>Guía de uso</h1><p>De dónde salen los números y cómo se leen.</p></div></div>
    <div class="dos"><div class="panel panel-pad guia-txt">
      <h2 style="margin-bottom:10px">Qué muestra</h2>
      <p><b>Inicio.</b> El mes en curso, el último día, el año y los últimos 12 meses, cada uno contra el año anterior. Abajo, cada local (con subtotales de propios y franquicias), el día a día del mes y el mes a mes del año.</p>
      <p><b>Comparar períodos.</b> Elegís cualquier rango (una semana, un mes, una temporada) y se compara contra las mismas fechas del año anterior. Se baja a Excel con el detalle por día y local.</p>
      <p><b>Mes a mes.</b> Venta, tickets y ticket promedio de los últimos 24 meses. <b>Evolución</b> separa los locales de siempre de los que fueron abriendo y muestra todos los locales, mes por mes. <b>Carrera</b> es el ranking de locales de cada mes.</p>
      <p><b>Locales comparables.</b> Solo en Argentina: los locales que también vendían en las mismas fechas del año anterior o de cualquier otro año, desde noviembre de 2017. Compara tickets, venta en dólares, venta neta de inflación y ticket promedio neto de inflación, local por local y contra el total de locales, para un día, un mes o cualquier período.</p>
      <p><b>Productos y Análisis.</b> Salen de Shares (todas las regiones menos Estados Unidos): qué se vende, cuánto y dónde. Arriba se elige el período y si mirar propios, franquicias o todos.</p>
      <p><b>Personal.</b> Cuántas personas ficharon por día en cada local contra los tickets de ese día: tickets por persona y por hora trabajada, comparados con el promedio de los locales parecidos (a la calle o en un shopping). No muestra nombres.</p>
      <p><b>Medios de cobro.</b> Qué parte de la venta entró con cada medio, en los últimos 24 meses y en cada local. Cuanto más grande la bocha, más pesa ese medio.</p>
      <p><b>Mastercard.</b> Los cuartos y kilos de regalo del acuerdo con Mastercard, por local y por día, con lo que corresponde cobrarle. En la caja salen a un centavo: por eso ese importe se muestra aparte y no se suma en las demás pantallas. Debajo de cada día figura cuánto representan los regalos sobre la venta. “Evolución del acuerdo” compara lo entregado con el tope de unidades: la estimación de cierre usa el ritmo de los últimos 7 días. Se actualiza cuatro veces por día, con las ventas hasta el día anterior.</p>
      <p><b>Clima.</b> Cuánto cambia la venta en los días de lluvia o de calor, contra un día habitual de cada local. Usa el clima medido en la estación más cercana. El pronóstico de los próximos días se muestra aparte.</p>
      <p><b>Región.</b> Arriba a la derecha elegís la región (según las sociedades que tengas en el portal). Argentina se ve en pesos, Europa en euros y las demás regiones en USD.</p>
    </div><div class="panel panel-pad guia-txt">
      <h2 style="margin-bottom:10px">De dónde salen los números</h2>
      <p><b>Estados Unidos:</b> el robot del reporte diario lee el Excel de TouchBistro, manda el mail y le pasa los números a esta app.</p>
      <p><b>El resto, de Shares:</b> la app trae sola los cierres de caja de cada local y los guarda (no consulta Shares cada vez que alguien entra). Europa también recibe el robot de los mails como respaldo.</p>
      <p><b>Venta neta</b> (sin impuestos) en Estados Unidos y Europa (Europa: bruto dividido por 1,10, igual que en el mail). <b>Argentina, Uruguay, Chile, Paraguay y Marruecos:</b> venta bruta, con IVA, como en Shares.</p>
      <p><b>Uruguay, Chile, Paraguay y Marruecos, en USD:</b> la venta de cada día se divide por la cotización de ese mismo día del banco central de cada país. Los fines de semana y feriados llevan la última anterior. Las variaciones contra el año anterior incluyen, entonces, lo que se movió el tipo de cambio.</p>
      <p><b>Año anterior:</b> misma fecha del calendario (el 5 de marzo contra el 5 de marzo), no el mismo día de la semana. Si al año anterior le faltan días, la variación lleva un <b>*</b>; si no hay ventas para comparar, dice “sin comparable”.</p>
      <p><b>Mismos locales:</b> las variaciones de los totales comparan, mes por mes, solo los locales que ya funcionaban en esas fechas del año anterior. Los que abrieron o reabrieron suman a la venta, pero no a la variación.</p>
    </div></div>
    <div class="panel panel-pad guia-txt" style="margin-top:16px"><p><b>Buscar:</b> <kbd>Ctrl</kbd> <kbd>K</kbd> y escribís el nombre de un local para filtrar las tablas. <b>Gráficos:</b> pasá el mouse (o tocá) una barra para ver el detalle.</p></div>`;
}

// ---------------------------------------------------------------------------
//  2.6.0: LOCALES COMPARABLES (Argentina)
//  La API manda la venta por local y por día de dos años, el dólar de cada día y el IPC de cada mes. La cuenta se hace acá:
//  cambiar de fecha, de mes, de medida o de tipo de local es instantáneo.
// ---------------------------------------------------------------------------
const URL_CMP = '/api/comparables?region=AR', urlCmpAnio = (a) => `${URL_CMP}&v=2&anio=${a}`;   // v: se sube si se corrige algo de los años cerrados, así cada equipo descarta lo guardado
// 2.11.0: toda la historia. La pantalla abre con los dos últimos años y los anteriores (desde 2017) llegan por detrás, de a uno, y quedan guardados en el equipo
let CMP_ANIOS = []; const CMP_HIST = new Map();   // años que hay antes de los dos últimos · año -> lo que mandó la API
async function cmpAnio(a) { const x = CMP_HIST.get(a); if (x && Date.now() - x.at < 3600e3) return x.d; const d = await api(urlCmpAnio(a), { aparte: true }); CMP_HIST.set(a, { at: Date.now(), d }); return d; }
// Une los años que ya llegaron con los dos últimos, sin huecos: si falta uno, los anteriores esperan
function cmpUnir(R) {
  const ys = []; for (let a = Math.max(0, ...(R.historia || [])); CMP_HIST.has(a); a--) ys.unshift(a); if (!ys.length) return R;
  const bs = ys.map(a => CMP_HIST.get(a).d), desde = bs[0].desde, dia = (f) => Math.round(Date.parse(f + 'T12:00:00Z') / 864e5), d0 = dia(desde), corte = dia(R.desde) - d0, dolar = [], ipc = {}, por = new Map();
  for (const b of [...bs, R]) {
    const o0 = dia(b.desde) - d0, fin = b === R ? Infinity : corte;
    b.dolar.forEach((x, i) => { if (o0 + i < fin) dolar[o0 + i] = x; }); Object.assign(ipc, b.ipc);
    for (const [n, g, f, v, t] of b.locales) {
      const o = dia(f) - d0; if (o >= fin) continue; let l = por.get(n); if (!l) por.set(n, l = { n, g, f, o, v: [], t: [] }); l.g = g;
      while (l.v.length < o - l.o) { l.v.push(0); l.t.push(0); } for (let i = 0; i < v.length && o + i < fin; i++) { l.v.push(v[i]); l.t.push(t[i]); }
    }
  }
  return { ...R, desde, dolar, ipc, locales: [...por.values()].map(l => [l.n, l.g, l.f, l.v, l.t]) };
}
const CMP_REAL_MIN = 0.135;   // el mismo corte que COMP_MIN (ventas de prueba), pero con lo anterior ya ajustado por inflación: así sirve contra cualquier año
const CMP_DIAS_MIN = 0.7;   // parte de los días de cada mes en que el local tiene que haber vendido, este año y el anterior
const CMP_PRE = [['ayer', 'Último día'], ['7', '7 días'], ['mes', 'Este mes'], ['mesant', 'Mes pasado'], ['3m', 'Últimos 3 meses'], ['anio', 'Este año']];
const CMP_MED = {
  t: { n: 'Tickets', c: 'Tickets', f: (x) => num(x), cor: (x) => x >= 1e6 ? (x / 1e6).toLocaleString('es-AR', { maximumFractionDigits: 1 }) + ' M' : num(x) },
  u: { n: 'Venta en USD', c: 'Venta en USD', f: (x) => 'USD ' + num(x), cor: (x) => x >= 1e6 ? 'USD ' + (x / 1e6).toLocaleString('es-AR', { maximumFractionDigits: 1 }) + ' M' : 'USD ' + num(x) },
  r: { n: 'Venta neta de inflación', c: 'Venta neta de inflación', f: (x) => dinero(x), cor: (x) => x >= 1e9 ? `$ ${num(x / 1e6)} M` : dinero(x) },
  p: { n: 'Ticket promedio neto de inflación', c: 'Ticket prom. neto de inflación', f: (x) => money(x), cor: (x) => money(x) },
};
const listaMesesF = (a, b) => { const out = []; for (let k = a; k <= b; k = mesesAtras(k, -1)) out.push(k); return out; };
function cmpPreset(p, u) { if (p !== '3m') return presetRango(p, u); return [mesesAtras(u.slice(0, 7), 2) + '-01', u]; }
// Prepara los datos una sola vez: cada día es un número desde el primero
function cmpPreparar(R) {
  const d0 = Date.parse(R.desde + 'T12:00:00Z') / 864e5, idx = (f) => Math.round(Date.parse(f + 'T12:00:00Z') / 864e5 - d0);
  const N = R.dolar.length, meses = Array.from({ length: N }, (_, i) => sumarDiasF(R.desde, i).slice(0, 7));
  // Apertura: el primer día con venta de verdad (se saltean las ventas de prueba, de menos del 10% de un día habitual del local)
  // En dólares: con años de inflación, la venta de los primeros meses en pesos siempre parecería de prueba
  const apertura = (v, o) => { const w = v.map((x, i) => x / R.dolar[o + i]), p = w.filter(x => x > 0).sort((a, b) => a - b), m = p[p.length >> 1] * COMP_MIN; return w.findIndex(x => x >= m); };
  const ls = R.locales.map(([n, g, f, v, t]) => ({ n, g, o: idx(f), ab: idx(f) + apertura(v, idx(f)), v, t }));
  return { R, idx, N, meses, ls, uso: new Map(), min: `${+R.desde.slice(0, 4) + 1}${R.desde.slice(4)}`, ult: R.ultimo_dia, primero: R.desde };
}
// Tramos de un período: un mes cada uno. Un pedazo de menos de 7 días se une al de al lado, para que un solo día cerrado no deje afuera a un local.
// Contra qué día se compara: la misma fecha de "n" años antes o, con "sem", el mismo día de la semana más cercano (un año antes, 364 días)
const espejoC = (f, sem, n = 1) => { if (sem) return sumarDiasF(f, -7 * Math.round(365.25 * n / 7)); const a = +f.slice(0, 4) - n; return f.slice(5) === '02-29' && new Date(Date.UTC(a, 2, 0)).getUTCDate() < 29 ? a + '-02-28' : a + f.slice(4); };
function cmpTramos(D, desde, hasta, sem, n = 1) {
  const out = []; let ant = null; for (let f = desde; f <= hasta; f = sumarDiasF(f, 1)) { const k = f.slice(0, 7); if (!out.length || out[out.length - 1].k !== k) out.push({ k, d: [] }); const j = D.idx(espejoC(f, sem, n)); out[out.length - 1].d.push([D.idx(f), j === ant ? -1 : j]); ant = j; }   // el 29/2 contra un año sin 29: ese día no se repite
  for (let i = 0; out.length > 1 && i < out.length; i++) if (out[i].d.length < 7) { const j = i ? i - 1 : 1; out[j].d = i ? [...out[j].d, ...out[i].d] : [...out[i].d, ...out[j].d]; out.splice(i, 1); i--; }
  return out;
}
const cmpCero = () => ({ t: [0, 0], u: [0, 0], r: [0, 0], v: [0, 0] });
function cmpCerrar(z) { z.p = [z.t[0] ? z.r[0] / z.t[0] : 0, z.t[1] ? z.r[1] / z.t[1] : 0]; z.inf = z.v[1] ? z.r[1] / z.v[1] - 1 : 0; z.w = {}; for (const m in CMP_MED) z.w[m] = z[m][1] ? z[m][0] / z[m][1] - 1 : null; return z; }
const cmpSumar = (a, b) => { for (const k of ['t', 'u', 'r', 'v']) { a[k][0] += b[k][0]; a[k][1] += b[k][1]; } return a; };
// Un período completo: qué locales se comparan (con sus cuatro medidas) y cuáles quedan afuera
function cmpCalcular(D, desde, hasta, sem = false, n = 1) {
  const clave = desde + hasta + sem + n; if (D.uso.has(clave)) return D.uso.get(clave);
  const T = cmpTramos(D, desde, hasta, sem, n), si = [], no = [], ya = [], { dolar, ipc } = D.R;
  for (const l of D.ls) {
    const V = (i) => l.v[i - l.o] || 0, K = (i) => l.t[i - l.o] || 0, z = cmpCero(); let ok = true, a = 0, vb = 0, mal = null;
    for (const t of T) {
      let na = 0, nb = 0, sa = 0, sb = 0, sr = 0;   // sr: lo anterior a los precios de este período
      for (const [i, j] of t.d) { const x = V(i), y = V(j); if (x > 0) { na++; sa += x; z.t[0] += K(i); z.u[0] += x / dolar[i]; z.r[0] += x; z.v[0] += x; } if (y > 0) { nb++; sb += y; z.t[1] += K(j); z.u[1] += y / dolar[j]; const q = y * ipc[D.meses[i]] / ipc[D.meses[j]]; sr += q; z.r[1] += q; z.v[1] += y; } }
      a += na; vb += nb; const n = t.d.length; // El mes que más lo deja afuera: { p: parte de los días que vendió, y: 1 = el año anterior }
      for (const [q, y] of [[nb, 1], [na, 0]]) if (q < n * CMP_DIAS_MIN && (!mal || q / n < mal.p)) mal = { p: q / n, y, q, n, i: t.d[t.d.length - 1][y] < 0 ? t.d[0][y] : t.d[t.d.length - 1][y] }; if (!mal && sr < sa * CMP_REAL_MIN) mal = { p: 1, y: 1, poco: true, i: t.d[0][1] }; if (na < n * CMP_DIAS_MIN || nb < n * CMP_DIAS_MIN || sr < sa * CMP_REAL_MIN) ok = false;
    }
    if (ok) si.push({ n: l.n, g: l.g, z: cmpCerrar(z) }); else if (!a && vb) ya.push({ n: l.n, g: l.g, z: cmpCerrar(z) });   // vendía el año anterior y este año no: solo cuenta en el total
    else if (a) no.push({ n: l.n, g: l.g, z: cmpCerrar(z), abrio: sumarDiasF(D.R.desde, l.ab), antes: vb, mal, l });
  }
  const r = { si, no, ya }; if (D.uso.size > 60) D.uso.clear(); D.uso.set(clave, r); return r;
}
const cmpTotal = (xs) => cmpCerrar(xs.reduce((a, x) => cmpSumar(a, x.z), cmpCero()));
const cmpSigno = (v) => v == null ? '' : v >= 0 ? 'mas' : 'men';
const cmpPct = (v) => v != null && Math.abs(v) < 0.0005 ? '0,0%' : pctS(v);

// En el celular, el campo sube al tope de la pantalla al abrirse: así la barra de abajo no tapa el calendario
const subirCampo = (c) => { if (innerWidth <= 860) scrollTo({ top: Math.max(0, c.getBoundingClientRect().top + scrollY - 66) }); };
// 2.7.0: rango de fechas en un solo calendario. El primer clic marca el inicio y el segundo, el final (el mismo día dos veces = un solo día).
// Las dos fechas también se escriben: 5/8/2026, 05082026 o 5/8 (toma el año del período elegido).
const rangoHtml = (id, t = 'Fechas') => `<div class="campo rg" id="${id}"><label for="${id}-d">${t}</label><div class="rg-c"><input type="text" id="${id}-d" inputmode="numeric" autocomplete="off" placeholder="dd/mm/aaaa" maxlength="10" aria-label="Desde"><span>al</span><input type="text" id="${id}-h" inputmode="numeric" autocomplete="off" placeholder="dd/mm/aaaa" maxlength="10" aria-label="Hasta"><button type="button" aria-label="Abrir el calendario" aria-expanded="false">${ICO.calendar}</button></div><div class="rg-p" role="dialog" aria-label="Elegir las fechas" hidden></div></div>`;
function leerFecha(t, anio) {
  const s = String(t).trim().replace(/[/.\- ]+$/, ''), m = s.match(/^(\d{1,2})[/.\- ](\d{1,2})(?:[/.\- ](\d{4}|\d{2}))?$/) || s.match(/^(\d{2})(\d{2})(\d{4}|\d{2})?$/); if (!m) return null;
  const y = m[3] ? (m[3].length === 2 ? '20' + m[3] : m[3]) : anio, f = `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`, d = new Date(f + 'T12:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === f ? f : null;
}
function conectarRango(caja, { valor, min: desdeCual, max, elegir }) {
  let min; const limite = () => { min = typeof desdeCual === 'function' ? desdeCual() : desdeCual; }; limite();   // 2.11.0: puede crecer mientras llega la historia
  const [iD, iH] = $$('input', caja), bt = $('button', caja), pan = $('.rg-p', caja), tactil = matchMedia('(pointer: coarse)').matches;
  let a = null, ver = '', enc = null;   // a: primer día ya elegido
  const poner = () => { const [d, h] = valor(); iD.value = fmtF(d); iH.value = fmtF(h); };
  const marcas = () => { const [d, h] = a ? (enc && enc < a ? [enc, a] : [a, enc || a]) : valor();
    $$('[data-f]', pan).forEach(b => { const f = b.dataset.f; b.className = f === d && f === h ? 'uno' : f === d ? 'ini' : f === h ? 'fin' : f > d && f < h ? 'med' : ''; });
    $('.rg-t', pan).textContent = a ? `Desde el ${fmtF(a)}. Elegí el último día, o el mismo para ver uno solo.` : 'Elegí el primer día.'; };
  const mes = (k) => { const n = +finDeMesF(k).slice(8), c = (new Date(k + '-01T12:00:00Z').getUTCDay() + 6) % 7;
    return `<div class="rg-m"><b>${nomMesMay(k).replace(' de ', ' ')}</b><div class="cal-sem">${['lu', 'ma', 'mi', 'ju', 'vi', 'sá', 'do'].map(x => `<span>${x}</span>`).join('')}</div><div class="rg-g">${'<i></i>'.repeat(c)}${Array.from({ length: n }, (_, i) => { const f = `${k}-${String(i + 1).padStart(2, '0')}`; return `<button type="button" data-f="${f}" ${f < min || f > max ? 'disabled' : ''} aria-label="${fechaLarga(f)}">${i + 1}</button>`; }).join('')}</div></div>`; };
  const pintar = () => { const dos = innerWidth > 700, k2 = dos ? mesesAtras(ver, -1) : ver;
    pan.innerHTML = `<div class="rg-cab"><button type="button" class="cal-nav" data-n="1" aria-label="Mes anterior" ${ver <= min.slice(0, 7) ? 'disabled' : ''}>‹</button><p class="rg-t"></p><button type="button" class="cal-nav" data-n="-1" aria-label="Mes siguiente" ${k2 >= max.slice(0, 7) ? 'disabled' : ''}>›</button></div><div class="rg-ms">${mes(ver)}${dos ? mes(k2) : ''}</div>`; marcas(); };
  const fuera = (e) => { if (!caja.contains(e.target)) cerrar(); };
  const cerrar = () => { if (pan.hidden) return; pan.hidden = true; a = enc = null; bt.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', fuera, true); };
  const abrir = () => { if (!pan.hidden) return; limite(); const [, h] = valor(); a = enc = null; ver = innerWidth > 700 ? mesesAtras(h.slice(0, 7), 1) : h.slice(0, 7); if (ver < min.slice(0, 7)) ver = min.slice(0, 7);
    pan.hidden = false; bt.setAttribute('aria-expanded', 'true'); pintar(); subirCampo(caja); const r = pan.getBoundingClientRect(), s = r.right - (innerWidth - 10); pan.style.marginLeft = ''; if (s > 0) pan.style.marginLeft = -s + 'px'; document.addEventListener('mousedown', fuera, true); };
  bt.onclick = () => pan.hidden ? abrir() : cerrar();
  pan.onclick = (e) => { const n = e.target.closest('[data-n]'), f = e.target.closest('[data-f]')?.dataset.f; if (n) { ver = mesesAtras(ver, +n.dataset.n); return pintar(); } if (!f) return;
    if (!a) { a = enc = f; return marcas(); } const [d, h] = f < a ? [f, a] : [a, f]; cerrar(); elegir(d, h); };
  pan.onpointerover = (e) => { if (!a || e.pointerType === 'touch') return; const f = e.target.closest('[data-f]:not(:disabled)')?.dataset.f; if (f && f !== enc) { enc = f; marcas(); } };
  const escrito = () => { limite(); const [d0, h0] = valor(), an = h0.slice(0, 4), d = leerFecha(iD.value, an), h = leerFecha(iH.value, an);
    if (d === d0 && h === h0) return poner();
    if (!d || !h) { toast('Escribí la fecha como día/mes/año. Por ejemplo, 05/08/2026.', true); return poner(); }
    if (d < min || h > max || h < min || d > max) { toast(`Hay comparación desde el ${fmtF(min)} hasta el ${fmtF(max)}.`, true); return poner(); }
    if (d > h) { toast('La primera fecha tiene que ser anterior a la segunda.', true); return poner(); } cerrar(); elegir(d, h); };
  for (const i of [iD, iH]) {
    if (tactil) i.readOnly = true;   // en el celular se elige en el calendario, sin que el teclado lo tape
    i.onclick = abrir; i.onfocus = () => { if (!tactil) i.select(); };
    i.oninput = (e) => { if (/^delete/.test(e.inputType || '')) return; let t = i.value.replace(/[^\d/]/g, ''); if (/^\d{2}$/.test(t) || /^\d{1,2}\/\d{2}$/.test(t)) t += '/'; i.value = t.replace(/\/{2,}/g, '/'); };
    i.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); if (i === iD && leerFecha(iD.value, valor()[1].slice(0, 4)) > valor()[1]) return iH.focus(); escrito(); i.blur(); } else if (e.key === 'Escape' && !pan.hidden) { e.preventDefault(); e.stopPropagation(); cerrar(); poner(); } };
  }
  // Se toma lo escrito al salir de las dos casillas (no al pasar de una a la otra)
  caja.onfocusout = (e) => { if (!caja.contains(e.relatedTarget) && pan.hidden) escrito(); else if (!caja.contains(e.relatedTarget)) { const [d, h] = valor(); if (iD.value !== fmtF(d) || iH.value !== fmtF(h)) escrito(); } };
  return { poner, cerrar };
}
// Mes: se escribe ("ago", "agosto 2026") o se elige en una grilla por año, siempre entera a la vista
const mesHtml = (id) => `<div class="campo ms" id="${id}"><label for="${id}-i">Mes</label><div class="cb"><input type="text" id="${id}-i" role="combobox" aria-expanded="false" autocomplete="off" spellcheck="false" placeholder="Elegir un mes"><span class="cb-ch">${ICO.chev}</span></div><div class="ms-p" hidden></div></div>`;
function conectarMes(caja, { valor, meses, elegir }) {
  const inp = $('input', caja), pan = $('.ms-p', caja), nom = (k) => nomMesMay(k).replace(' de ', ' '); let esc1 = false;
  const poner = () => { inp.value = valor() ? nom(valor()) : ''; };
  const van = () => { const q = esc1 ? sinTilde(inp.value.trim()).replace(' de ', ' ') : ''; return q ? meses.filter(k => sinTilde(nom(k)).startsWith(q) || k.slice(0, 4).startsWith(q)) : meses; };
  const pintar = () => { const ok = new Set(van()), anios = [...new Set(meses.map(k => k.slice(0, 4)))].reverse();
    pan.innerHTML = anios.map(y => `<b>${y}</b><div>${MESES_C.map((m, i) => { const k = `${y}-${String(i + 1).padStart(2, '0')}`; return meses.includes(k) ? `<button type="button" data-k="${k}" class="${k === valor() ? 'on' : ''}${ok.has(k) ? '' : ' no'}" aria-label="${nom(k)}">${m[0].toUpperCase() + m.slice(1)}</button>` : anios.indexOf(y) ? '' : `<button type="button" disabled>${m[0].toUpperCase() + m.slice(1)}</button>`; }).join('')}</div>`).join(''); };
  const fuera = (e) => { if (!caja.contains(e.target)) cerrar(); };
  const cerrar = () => { esc1 = false; poner(); if (pan.hidden) return; pan.hidden = true; inp.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', fuera, true); };
  const abrir = () => { if (!pan.hidden) return; pan.hidden = false; inp.setAttribute('aria-expanded', 'true'); pintar(); subirCampo(caja); $('.on', pan)?.scrollIntoView({ block: 'nearest' }); document.addEventListener('mousedown', fuera, true); };
  const tomar = (k) => { cerrar(); inp.blur(); elegir(k); };
  if (matchMedia('(pointer: coarse)').matches) inp.readOnly = true;
  inp.onfocus = () => { inp.select(); abrir(); }; inp.onclick = abrir; inp.oninput = () => { esc1 = true; abrir(); pintar(); };
  inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); const xs = van(); if (esc1 && xs.length) tomar(xs[xs.length - 1]); else cerrar(); } else if (e.key === 'Escape' && !pan.hidden) { e.preventDefault(); e.stopPropagation(); cerrar(); } else if (e.key === 'Tab') cerrar(); };
  pan.onmousedown = (e) => e.preventDefault(); pan.onclick = (e) => { const b = e.target.closest('[data-k]'); if (b) tomar(b.dataset.k); };
  return { poner };
}

async function vistaComparables(el) {
  if (S.region !== 'AR') { el.innerHTML = '<div class="encabezado"><div><h1>Locales comparables</h1></div></div><div class="panel"><div class="vacio"><span class="grande">Este análisis es de Argentina</span>Para verlo, elegí Argentina arriba a la derecha.</div></div>'; return; }
  const base = await api(URL_CMP); let R = cmpUnir(base);
  if (!R.ultimo_dia || !R.locales.length) { el.innerHTML = '<div class="encabezado"><div><h1>Locales comparables</h1></div></div><div class="panel"><div class="vacio"><span class="grande">Todavía no hay ventas cargadas</span></div></div>'; return; }
  let D = cmpPreparar(R); const u = D.ult; CMP_ANIOS = [...(R.historia || [])].reverse();
  const E = S.cmp || (S.cmp = { preset: 'mesant', desde: '', hasta: '', tipo: '', comp: '', n: 1, met: 't', graf: 'var', vista: 'rank', q: '', todos: false });
  if (E.preset) [E.desde, E.hasta] = cmpPreset(E.preset, u);
  if (E.n > 1 && espejoC(E.desde, false, E.n) < D.primero) E.n = 1; if (E.desde < D.min) E.desde = D.min; if (E.hasta > u) E.hasta = u; if (E.desde > E.hasta) E.desde = E.hasta;
  const meses = listaMesesF(D.min.slice(0, 7), u.slice(0, 7));   // crece cuando llega la historia
  // Contra qué año se compara: se elige por año y se guarda cuántos años atrás es
  const aH = () => +E.hasta.slice(0, 4), opAnios = () => { const out = []; for (let n = 1; espejoC(E.desde, false, n) >= D.primero; n++) out.push(n); return out.length ? out : [1]; };
  const nomAnio = (n) => `${aH() - n}${n === 1 ? ' (año anterior)' : ''}`, unAnio = () => E.desde.slice(0, 4) === E.hasta.slice(0, 4);
  // Títulos de las columnas: el año, si el período entra en uno solo
  const tA = () => unAnio() ? String(aH()) : 'Este período', tB = (aj = false) => (unAnio() ? String(aH() - E.n) : E.n === 1 ? 'Un año antes' : `${E.n} años antes`) + (aj ? ' ajustado' : ''), ajus = (m) => m === 'r' || m === 'p';
  const ventana = () => { const k = E.hasta.slice(0, 7), a = u.slice(0, 7), fin = k > mesesAtras(a, 12) ? a : k.slice(0, 4) + '-12'; return meses.filter(x => x <= fin).slice(-12); };   // los 12 meses del gráfico siguen al período elegido
  const finM = (k) => finDeMesF(k) > u ? u : finDeMesF(k);
  const mesElegido = () => E.desde.slice(8) === '01' && E.hasta === finM(E.desde.slice(0, 7)) ? E.desde.slice(0, 7) : '';
  // Un período de menos de una semana se compara, si no se elige otra cosa, contra los mismos días de la semana: un lunes contra un domingo engaña
  // Navidad y Año Nuevo caen siempre en la misma fecha: esos días van contra la misma fecha
  const fiesta = (a, h) => { for (let f = a; f <= h; f = sumarDiasF(f, 1)) if ([f, espejoC(f, true, E.n)].some(x => ['12-24', '12-25', '12-31', '01-01'].includes(x.slice(5)))) return true; return false; };
  const semana = (a = E.desde, h = E.hasta) => E.comp ? E.comp === 'sem' : a > sumarDiasF(h, -6) && !fiesta(a, h);
  el.innerHTML = `<div class="encabezado"><div><h1>Locales comparables</h1><p id="cp-sub"></p></div><div class="acciones"><button class="btn" id="b-csv">${ICO.download}Bajar a Excel</button></div></div>
    <div class="panel" style="margin-bottom:16px"><div class="filtros">
      <div class="sh-fila"><div class="seg seg-f" id="cp-pre" style="margin:0">${CMP_PRE.map(([v, x]) => `<button type="button" data-p="${v}">${x}</button>`).join('')}</div><button type="button" class="sh-limpiar" id="cp-lim">${ICO.x}Limpiar filtros</button></div>
      <div class="sh-fila cp-fila">${mesHtml('cp-mes')}${rangoHtml('cp-rg')}
        <div class="campo cp-anio"><label for="cp-anio">Comparar contra</label>${comboHtml('cp-anio', '', 'Elegir un año')}</div>
        <div class="campo cp-seg"><span class="lbl-campo">Fechas a comparar</span><div class="seg seg-f" id="cp-comp" style="margin:0"><button type="button" data-c="fecha">Misma fecha</button><button type="button" data-c="sem">Mismo día de la semana</button></div></div>
        <div class="campo cp-seg"><span class="lbl-campo">Tipo de local</span><div class="seg seg-f" id="cp-tipo" style="margin:0">${TIPOS_LOC.map(([v, x]) => `<button type="button" data-t="${v}">${x}</button>`).join('')}</div></div></div></div></div>
    <p class="cp-lec" id="cp-lec"></p><div class="cp-cards" id="cp-cards" role="group" aria-label="Elegir la medida"></div>
    <section class="panel cb-loc"><div class="cl-tit"><h2 id="cp-tt"></h2><p id="cp-ts"></p></div><div id="cp-tot"></div></section>
    <section class="panel cb-loc"><div class="cl-tit con"><div><h2 id="cp-mt"></h2><p id="cp-mp"></p></div><div class="cp-acc"><div class="g-ley cp-ley" id="cp-gl"></div><div class="seg seg-f" id="cp-graf"><button type="button" data-g="var">Variación</button><button type="button" data-g="dos">Los dos valores</button></div></div></div><div class="cp-meses" id="cp-meses"></div></section>
    <section class="panel cb-loc"><div class="cl-tit con"><div><h2 id="cp-lt"></h2><p id="cp-ls"></p></div><div class="cp-acc"><div class="seg seg-f" id="cp-vis"><button type="button" data-v="rank">Ranking</button><button type="button" data-v="cua">Cuadro completo</button></div><label class="tl-buscar">${ICO.search}<input type="search" id="cp-q" placeholder="Buscar local" aria-label="Buscar local" value="${esc(E.q)}"></label></div></div><div id="cp-lista"></div></section>
    <section class="panel cb-loc"><div class="cl-tit"><h2 id="cp-ft"></h2><p>Vendieron en este período, pero no tienen contra qué compararse. Primero las aperturas, de la más nueva a la más antigua; después, los que en alguno de los dos períodos estuvieron cerrados o vendieron pocos días.</p></div><div class="cp-fuera" id="cp-fuera"></div></section>
    <section class="panel cb-loc cp-notas"><div class="cl-tit"><h2>Cómo se calcula</h2></div>
      <p><b>Local comparable.</b> Vendió al menos el 70% de los días de cada mes del período, en los dos años que se comparan. Las aperturas y los que estuvieron cerrados quedan afuera de los dos lados. Cuanto más atrás es la comparación, menos locales quedan. Un local que abrió justo en ese mes del año contra el que se compara entra, y su variación suele verse más baja por el efecto de la apertura.</p>
      <p><b>Comparar contra.</b> Por defecto, el año anterior; se puede elegir cualquier otro desde que hay ventas en Shares (${fmtF('2017-11-01')}). <b>Misma fecha</b> compara el 28 contra el 28. <b>Mismo día de la semana</b> compara un lunes contra el lunes equivalente (un año antes, 364 días): conviene para un día o pocos días, y es lo que se usa en períodos de menos de una semana si no se elige otra cosa, salvo Navidad y Año Nuevo.</p>
      <p><b>Venta en USD.</b> La venta de cada día dividida por el dólar oficial del Banco Nación (billete, vendedor) de ese mismo día. Los fines de semana y feriados llevan la última cotización. Última cotización cargada: ${fmtF(R.dolar_hasta)}.</p>
      <p><b>Venta neta de inflación.</b> La venta del año contra el que se compara, llevada a los precios del período elegido con el índice de precios al consumidor del INDEC (nivel general). Último mes publicado: ${esc(nomMes(R.ipc_publicado, true))}.${R.ipc_estimados.length ? ` ${R.ipc_estimados.map(k => nomMesMay(k)).join(' y ')}: estimado repitiendo la última variación mensual (${pct1(R.ipc_ritmo * 100)}), hasta que se publique.` : ''}</p>
      <p><b>Ticket promedio neto de inflación.</b> Si el ticket promedio sube 19% en pesos y los precios suben 33%, cada compra vale menos que antes: 1,19 dividido 1,33 da 0,89, es decir, 11% menos. Refleja los precios y también lo que lleva cada cliente.</p></section>`;
  const cMes = conectarMes($('#cp-mes', el), { valor: mesElegido, meses, elegir: (k) => cambiar({ preset: '', desde: k + '-01', hasta: finM(k), todos: false }) });
  const cRg = conectarRango($('#cp-rg', el), { valor: () => [E.desde, E.hasta], min: () => D.min, max: u, elegir: (d, h) => cambiar({ preset: '', desde: d, hasta: h, todos: false }) });
  const iAnio = $('#cp-anio', el); conectarCombo(iAnio, $('#cp-anio-l', el), { valor: () => nomAnio(E.n), opciones: () => opAnios().map(n => ({ local: nomAnio(n), grupo: '' })), vacio: 'No hay ventas cargadas de ese año.', elegir: (v) => cambiar({ n: aH() - +v.slice(0, 4), todos: false }) });
  let C, T, xs, G0;

  const nom = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const perTxt = () => { const m = mesElegido(); return m ? `${nomMes(m, true).replace(' ', ' de ')}${E.hasta === finDeMesF(m) ? '' : ` (al ${+E.hasta.slice(8)})`}` : rangoCmp(E.desde, E.hasta); };
  const conDia = (f) => `${new Date(f + 'T12:00:00Z').toLocaleDateString('es-AR', { weekday: 'long', timeZone: 'UTC' })} ${fmtF(f)}`;
  const rangoCmp = (a, b) => a === b ? conDia(a) : `${fmtF(a)} al ${fmtF(b)}`;
  const filtros = () => {
    $$('#cp-pre button', el).forEach(b => b.classList.toggle('on', b.dataset.p === E.preset)); $$('#cp-tipo button', el).forEach(b => b.classList.toggle('on', b.dataset.t === E.tipo)); $$('#cp-comp button', el).forEach(b => b.classList.toggle('on', (b.dataset.c === 'sem') === semana()));
    cMes.poner(); cRg.poner(); if (document.activeElement !== iAnio) iAnio.value = nomAnio(E.n);
    $('#cp-lim', el).hidden = E.preset === 'mesant' && !E.tipo && !E.comp && E.n === 1;
  };
  const arriba = () => {
    const est = R.ipc_estimados.some(k => k >= E.desde.slice(0, 7) && k <= E.hasta.slice(0, 7)), n = xs.length, tot = n + C.no.filter(x => !E.tipo || x.g === E.tipo).length;
    $('#cp-sub', el).textContent = `${nom(perTxt())}, contra ${E.desde === E.hasta ? conDia(espejoC(E.desde, semana(), E.n)) : `${fmtF(espejoC(E.desde, semana(), E.n))} al ${fmtF(espejoC(E.hasta, semana(), E.n))}`}. ${num(n)} de ${num(tot)} locales tienen comparación.`;
    const par = (v, mas, menos) => `<em class="${cmpSigno(v)}">${pctN(v)} ${v >= 0 ? mas : menos}</em>`;
    const tp = n ? (T.v[0] / T.t[0]) / (T.v[1] / T.t[1]) - 1 : 0, pes = n ? T.v[0] / T.v[1] - 1 : 0, infl = `inflación ${cmpPct(T.inf)}${est ? ' (estimada en parte)' : ''}`;
    if (n) $('#cp-lec', el).innerHTML = `Los mismos locales tuvieron ${par(T.w.t, 'más tickets', 'menos tickets')} y vendieron ${par(T.w.u, 'más', 'menos')} en dólares. El ticket promedio ${tp >= 0 ? 'subió' : 'bajó'} ${pctN(tp)} en pesos${tp < 0 ? ` y los precios subieron ${pctN(T.inf)}` : tp < T.inf ? `, menos que la inflación (${pctN(T.inf)})` : `, más que la inflación (${pctN(T.inf)})`}: descontada la inflación, cada compra vale ${par(T.w.p, 'más', 'menos')}.`;
    else $('#cp-lec', el).textContent = 'Ningún local tiene comparación con estos filtros.';
    $('#cp-cards', el).innerHTML = Object.entries(CMP_MED).map(([m, o]) => { const up = xs.filter(x => x.z.w[m] >= 0).length, dn = n - up;
      return `<button type="button" class="${E.met === m ? 'on' : ''}" data-m="${m}" aria-pressed="${E.met === m}"><span>${o.n}</span><strong class="${n ? cmpSigno(T.w[m]) : ''}">${n ? cmpPct(T.w[m]) : '—'}</strong><small>${n ? (m === 'r' || m === 'p') ? `En pesos ${cmpPct(m === 'r' ? pes : tp)}, ${infl}` : `${o.cor(T[m][0]).replace(/ /g, '\u00a0')} contra ${o.cor(T[m][1]).replace(/ /g, '\u00a0')}` : 'Sin comparación'}</small><i class="cp-pro">${up ? `<i class="g" style="flex:${up}"></i>` : ''}${dn ? `<i class="p" style="flex:${dn}"></i>` : ''}</i><small>${num(up)} ${up === 1 ? 'sube' : 'suben'}, ${num(dn)} ${dn === 1 ? 'baja' : 'bajan'}</small></button>`; }).join('');
  };
  // Comparables, el resto y el total de la red: el total sube o baja también por las aperturas y los cierres
  const totales = () => {
    const m = E.met, o = CMP_MED[m], de = (x) => !E.tipo || x.g === E.tipo, no = C.no.filter(de), ya = C.ya.filter(de), Rz = cmpTotal([...no, ...ya]), G = cmpTotal([...xs, ...no, ...ya]), ant = xs.length + no.filter(x => x.z.v[1] > 0).length + ya.length;
    G0 = G; $('#cp-tt', el).textContent = `${o.n}: comparables y total de locales`;
    $('#cp-ts', el).textContent = `El total suma los locales que no entran en la comparación: aperturas, cierres y los que vendieron pocos días. Vendieron ${num(xs.length + no.length)} locales en el período elegido y ${num(ant)} en el que se compara.`;
    const filas = [[`Comparables (${num(xs.length)})`, T, xs.length], [`Resto de los locales (${num(no.length)})`, Rz, 0], [`Total (${num(xs.length + no.length)})`, G, 1]], vs = filas.filter(f => f[2] && f[1].w[m] != null).map(f => f[1].w[m]), hi = Math.max(0, ...vs), lo = Math.min(0, ...vs), px = (v) => (v - lo) / ((hi - lo) || 1) * 100, x0 = px(0);
    $('#cp-tot', el).innerHTML = `<div class="cp-f cab"><span></span><span class="r">${tA()}</span><span class="r">${tB(ajus(m))}</span><span></span><strong>Variación</strong></div>` + filas.map(([n, z, v], i) => { const w = v ? z.w[m] : null;
      return `<div class="cp-f${i === 2 ? ' tot' : ''}"><span class="n">${n}</span><span class="r">${z.v[0] ? o.f(z[m][0]) : '—'}</span><span class="r a">${z.v[1] ? o.f(z[m][1]) : '—'}</span><span class="cp-b">${w == null ? '' : `<u style="left:${x0}%"></u><i class="${w >= 0 ? 'g' : 'p'}" style="left:${Math.min(x0, px(w))}%;width:max(2px,${Math.abs(px(w) - x0)}%)"></i>`}</span><strong class="${cmpSigno(w)}">${w == null ? '—' : cmpPct(w)}</strong></div>`; }).join('');
  };
  const porMes = () => {
    const hay = (k) => espejoC(k + '-01', false, E.n) >= D.primero, ms = ventana().map(k => { const c = !hay(k) ? [] : cmpCalcular(D, k + '-01', finM(k), semana(k + '-01', finM(k)), E.n).si.filter(x => !E.tipo || x.g === E.tipo); const t = c.length ? cmpTotal(c) : null; return { k, n: c.length, w: t && t.w[E.met], z: t && t[E.met] }; });
    const mx = Math.max(1, ...ms.flatMap(x => x.z || [0])), H = (v) => Math.max(2, v / mx * 132).toFixed(1), f = CMP_MED[E.met].cor, vari = E.graf === 'var', vs = ms.map(x => x.w || 0), hi = Math.max(0, ...vs), lo = Math.min(0, ...vs), Y = (v) => 24 + (hi - v) / ((hi - lo) || 1) * 118;
    $$('#cp-graf button', el).forEach(b => b.classList.toggle('on', (b.dataset.g === 'var') === vari)); $('#cp-gl', el).style.visibility = vari ? 'hidden' : '';
    $('#cp-mt', el).textContent = `${CMP_MED[E.met].n}, mes a mes`; $('#cp-mp', el).textContent = `Cada mes contra el mismo mes de ${E.n === 1 ? 'un año' : E.n + ' años'} antes. Tocá un mes para verlo en toda la pantalla.`;
    $('#cp-gl', el).innerHTML = `<span><i class="a"></i>${E.n === 1 ? 'Un año' : E.n + ' años'} antes</span><span><i class="g"></i>Cada mes</span>`;
    $('#cp-meses', el).innerHTML = ms.map(x => { const parcial = finDeMesF(x.k) > u, t = `${nomMesMay(x.k)}${parcial ? ` (al ${+u.slice(8)})` : ''}: ${x.z ? `${f(x.z[0])} contra ${f(x.z[1])}, ${cmpPct(x.w)}. ${num(x.n)} locales` : 'sin locales comparables'}`, p = Math.round((x.w || 0) * 100);
      return `<button type="button" data-k="${x.k}" class="${x.k >= E.desde.slice(0, 7) && x.k <= E.hasta.slice(0, 7) ? 'on' : ''}" title="${esc(t)}" aria-label="${esc(t)}"><span class="cp-g${vari ? ' va' : ''}">${vari ? `<i class="eje" style="top:${Y(0).toFixed(1)}px"></i>${x.z ? `<i class="${x.w >= 0 ? 'g' : 'p'}" style="top:${Math.min(Y(0), Y(x.w)).toFixed(1)}px;height:${Math.max(2, Math.abs(Y(x.w) - Y(0))).toFixed(1)}px"></i><b class="${cmpSigno(x.w)}" style="top:${(x.w >= 0 ? Y(x.w) - 21 : Y(x.w) + 2).toFixed(1)}px">${(p > 0 ? '+' : p < 0 ? '−' : '') + Math.abs(p)}%</b>` : ''}` : x.z ? `<b class="${cmpSigno(x.w)}">${(p > 0 ? '+' : p < 0 ? '−' : '') + Math.abs(p)}%</b><span><i class="a" style="height:${H(x.z[1])}px"></i><i class="g" style="height:${H(x.z[0])}px"></i></span>` : ''}</span><small>${esc(nomMes(x.k))}</small></button>`; }).join('');
  };
  const lista = () => {
    const m = E.met, o = CMP_MED[m], q = sinTilde(E.q), ord = [...xs].sort((a, b) => b.z.w[m] - a.z.w[m]).filter(x => !q || sinTilde(x.n).includes(q)), rank = E.vista === 'rank';
    $$('#cp-vis button', el).forEach(b => b.classList.toggle('on', b.dataset.v === E.vista));
    $('#cp-lt', el).textContent = 'Local por local: ' + (rank ? o.n[0].toLowerCase() + o.n.slice(1) : 'las cuatro medidas');
    $('#cp-ls', el).textContent = (rank ? 'La línea punteada es el promedio de todos.' : 'Verde sube, rosa baja; cuanto más fuerte, más diferencia. Tocá un título para ordenar.') + ' Tocá un local para ver sus meses.';
    const corta = !E.todos && !q && ord.length > 24, partes = corta ? [ord.slice(0, 10), ord.slice(10, -10), ord.slice(-10)] : [ord];
    // Los del medio quedan plegados; si se usa el buscador de arriba, se despliegan solos (filtrarLocales)
    const armar = (fn) => partes.map((p, i) => i === 1 ? `<button type="button" class="cp-mas" data-todos>Ver los ${num(p.length)} locales del medio</button><div class="cp-med" hidden>${p.map(fn).join('')}</div>` : p.map(fn).join('')).join(''); let h;
    if (rank) {
      const vs = [...ord.map(x => x.z.w[m]), T.w[m] || 0], hi = Math.max(0, ...vs), lo = Math.min(0, ...vs), px = (v) => (v - lo) / ((hi - lo) || 1) * 100, x0 = px(0);
      const f = (n, z, l) => `<${l ? 'button type="button"' : 'div'} class="cp-f${l ? '' : ' tot'}" ${l ? `data-local="${esc(l)}"` : ''}><span class="n">${esc(n)}</span><span class="r">${o.f(z[m][0])}</span><span class="r a">${o.f(z[m][1])}</span><span class="cp-b"><u style="left:${x0}%"></u><i class="${z.w[m] >= 0 ? 'g' : 'p'}" style="left:${Math.min(x0, px(z.w[m]))}%;width:max(2px,${Math.abs(px(z.w[m]) - x0)}%)"></i><s style="left:${px(T.w[m])}%"></s></span><strong class="${cmpSigno(z.w[m])}">${cmpPct(z.w[m])}</strong></${l ? 'button' : 'div'}>`;
      h = `<div class="cp-f cab"><span>Local</span><span class="r">${tA()}</span><span class="r">${tB(ajus(m))}</span><span></span><strong>Variación</strong></div>${q ? '' : f('Total comparables', T)}${armar(x => f(x.n, x.z, x.n))}`;
    } else {
      const cel = (z) => Object.keys(CMP_MED).map(k => `<span class="q ${z.w[k] >= 0 ? 'g' : 'p'}" style="--f:${Math.round(12 + Math.min(1, Math.abs(z.w[k]) / 0.4) * 58)}%">${cmpPct(z.w[k])}</span>`).join('');
      h = `<div class="cp-f cua cab"><span>Local</span>${Object.entries(CMP_MED).map(([k, v]) => `<button type="button" data-m="${k}" class="${k === m ? 'on' : ''}" title="Ordenar por ${esc(v.n.toLowerCase().replace('usd', 'USD'))}">${v.c}</button>`).join('')}</div>${q ? '' : `<div class="cp-f cua tot"><span class="n">Total comparables</span>${cel(T)}</div>`}${armar(x => `<button type="button" class="cp-f cua" data-local="${esc(x.n)}"><span class="n">${esc(x.n)}</span>${cel(x.z)}</button>`)}`;
    }
    $('#cp-lista', el).innerHTML = !xs.length ? '<div class="vacio">Ningún local tiene comparación con estos filtros.</div>' : !ord.length ? '<div class="vacio">Ningún local comparable coincide con la búsqueda.</div>' : h + (E.todos && !q && ord.length > 24 ? '<button type="button" class="cp-mas" data-menos>Ver solo los extremos</button>' : '');
  };
  const fuera = () => {
    // Por qué queda afuera un local que ya existía: cerrado en esas fechas (y desde cuándo hasta cuándo) o abierto solo algunos días
    const corta = (f) => fmtF(f).replace(/\/20(\d\d)$/, '/$1');
    const motivo = (x) => {
      if (!x.antes) { const v = x.l.v, i0 = D.idx(espejoC(E.desde, semana(), E.n)) - x.l.o; let i = i0, j = i0; while (i >= 0 && !v[i]) i--; while (j < v.length && !v[j]) j++; const fe = (k) => corta(sumarDiasF(R.desde, x.l.o + k)); return i < 0 ? `sin ventas hasta el ${fe(j)}` : `cerrado del ${fe(i + 1)} al ${fe(j - 1)}`; }
      const m = x.mal, k = m && nomMes(D.meses[m.i]); return !m ? '' : m.poco ? `ventas muy bajas en ${k}` : m.q ? `${m.q} de ${m.n} días en ${k}` : `sin ventas en ${k}`; };
    const f = C.no.filter(x => !E.tipo || x.g === E.tipo), ini = espejoC(E.desde, semana(), E.n), t = (x) => x.abrio > ini ? 'abrió el ' + fmtF(x.abrio) : motivo(x);
    $('#cp-ft', el).textContent = `${num(f.length)} ${f.length === 1 ? 'local queda' : 'locales quedan'} afuera de la comparación`;
    $('#cp-fuera', el).innerHTML = f.sort((a, b) => (a.abrio > ini) === (b.abrio > ini) ? (a.abrio > ini ? (a.abrio < b.abrio ? 1 : a.abrio > b.abrio ? -1 : a.n.localeCompare(b.n, 'es')) : a.n.localeCompare(b.n, 'es')) : a.abrio > ini ? -1 : 1).map(x => `<div><span title="${esc(x.n)}">${esc(x.n)}</span><small>${t(x)}</small></div>`).join('');
  };
  const pintar = () => {
    C = cmpCalcular(D, E.desde, E.hasta, semana(), E.n); xs = C.si.filter(x => !E.tipo || x.g === E.tipo); T = cmpTotal(xs);
    filtros(); arriba(); totales(); porMes(); lista(); fuera(); filtrarLocales();
  };
  const cambiar = (x) => {
    const contra = aH() - E.n, antes = aH(); Object.assign(E, x);
    if (x.n == null && E.n > 1 && aH() !== antes) E.n = Math.max(1, aH() - contra);   // si cambia el año del período, se sigue comparando contra el mismo año
    const op = opAnios(); if (!op.includes(E.n)) E.n = op[op.length - 1]; pintar();
  };
  const verLocal = (n) => {
    const l = D.ls.find(x => x.n === n), Z = xs.find(x => x.n === n)?.z, m = E.met; if (!l || !Z) return;
    // Cada mes tal cual, tenga o no comparación: así se ve cuándo abrió o cerró
    const mm = ventana().map(k => { const z = cmpCero(); for (let f = k + '-01'; f <= finM(k); f = sumarDiasF(f, 1)) { const i = D.idx(f), j = D.idx(espejoC(f, E.comp === 'sem', E.n)), x = l.v[i - l.o] || 0, y = l.v[j - l.o] || 0; z.t[0] += l.t[i - l.o] || 0; z.t[1] += l.t[j - l.o] || 0; z.u[0] += x / R.dolar[i]; if (y > 0) { z.u[1] += y / R.dolar[j]; z.v[1] += y; z.r[1] += y * R.ipc[D.meses[i]] / R.ipc[D.meses[j]]; } z.r[0] += x; z.v[0] += x; } return { k, z: cmpCerrar(z)[m] }; });
    const mx = Math.max(1, ...mm.flatMap(x => x.z)), H = (v) => (v / mx * 100).toFixed(1);
    modal(`<div class="cp-loc"><h2>${esc(n)}</h2><p>${l.g === 'Propios' ? 'Local propio' : 'Franquicia'}. ${esc(nom(perTxt()))}, contra ${E.n === 1 ? 'el año anterior' : unAnio() ? aH() - E.n : E.n + ' años antes'}.</p>
      <div class="cp-k">${Object.entries(CMP_MED).map(([k, v]) => `<div><span>${v.c}</span><strong class="${cmpSigno(Z.w[k])}">${cmpPct(Z.w[k])}</strong></div>`).join('')}</div>
      <h3>${CMP_MED[m].n}, mes a mes</h3><div class="g-ley cp-ley"><span><i class="a"></i>${E.n === 1 ? 'Un año' : E.n + ' años'} antes${ajus(m) ? ', ajustado por inflación' : ''}</span><span><i class="g"></i>Cada mes</span></div>
      <p class="cp-det" id="cp-det"></p><div class="cp-bar">${mm.map((x, i) => `<button type="button" data-i="${i}" aria-label="${esc(nomMesMay(x.k))}"><span><i class="a" style="height:${H(x.z[1])}%"></i><i class="g" style="height:${H(x.z[0])}%"></i></span><small>${MESES_C[+x.k.slice(5) - 1]}</small></button>`).join('')}</div>
      <div class="acciones" style="justify-content:flex-end"><a class="btn" href="#/local/${encodeURIComponent(n)}" id="cp-ir">Ver la ficha del local${ICO.arrow}</a></div></div>`, { ancho: true, foco: false, alMontar: (c, cerrar) => {
      const det = (i) => { const x = mm[i], [a, b] = x.z; $$('.cp-bar button', c).forEach((q, k) => q.classList.toggle('on', k === i)); $('#cp-det', c).innerHTML = `<b>${esc(nomMesMay(x.k))}${finDeMesF(x.k) > u ? ` (al ${+u.slice(8)})` : ''}</b> ${a ? CMP_MED[m].f(a) : 'sin ventas'} contra ${b ? CMP_MED[m].f(b) : 'sin ventas'}${a && b ? ` <span class="${cmpSigno(a / b - 1)}">${cmpPct(a / b - 1)}</span>` : ''}`; };
      const bar = $('.cp-bar', c), de = (e) => { const b = e.target.closest('[data-i]'); if (b) det(+b.dataset.i); }; bar.onpointerover = de; bar.onclick = de; bar.onfocusin = de;
      const ie = mm.findIndex(x => x.k === E.hasta.slice(0, 7)); det(ie < 0 ? mm.length - 1 : ie); $('#cp-ir', c).onclick = () => cerrar(); } });
  };
  $('#cp-pre', el).onclick = (e) => { const b = e.target.closest('[data-p]'); if (!b) return; const [d, h] = cmpPreset(b.dataset.p, u); cambiar({ preset: b.dataset.p, desde: d < D.min ? D.min : d, hasta: h, todos: false }); };
  $('#cp-tipo', el).onclick = (e) => { const b = e.target.closest('[data-t]'); if (b) cambiar({ tipo: b.dataset.t, todos: false }); };
  $('#cp-lim', el).onclick = () => { const [d, h] = cmpPreset('mesant', u); cambiar({ preset: 'mesant', desde: d, hasta: h, tipo: '', comp: '', n: 1, todos: false }); };
  $('#cp-comp', el).onclick = (e) => { const b = e.target.closest('[data-c]'); if (b) cambiar({ comp: b.dataset.c, todos: false }); };
  $('#cp-cards', el).onclick = (e) => { const b = e.target.closest('[data-m]'); if (b) cambiar({ met: b.dataset.m }); };
  $('#cp-meses', el).onclick = (e) => { const b = e.target.closest('[data-k]'); if (b) cambiar({ preset: '', desde: b.dataset.k + '-01', hasta: finM(b.dataset.k), todos: false }); };
  $('#cp-graf', el).onclick = (e) => { const b = e.target.closest('[data-g]'); if (b) { E.graf = b.dataset.g; porMes(); } };
  $('#cp-vis', el).onclick = (e) => { const b = e.target.closest('[data-v]'); if (b) { E.vista = b.dataset.v; lista(); filtrarLocales(); } };
  $('#cp-q', el).oninput = (e) => { E.q = e.target.value.trim(); lista(); filtrarLocales(); };
  $('#cp-lista', el).onclick = (e) => { const t = e.target; if (t.closest('[data-m]')) return cambiar({ met: t.closest('[data-m]').dataset.m }); if (t.closest('[data-todos]')) { E.todos = true; lista(); return filtrarLocales(); } if (t.closest('[data-menos]')) { E.todos = false; lista(); return filtrarLocales(); } const l = t.closest('[data-local]'); if (l) verLocal(l.dataset.local); };
  $('#b-csv', el).onclick = () => {
    const c = (n, g, z) => [n, g, z.t[0], z.t[1], csvNum(z.w.t * 100, 1), csvNum(z.v[0]), csvNum(z.v[1]), csvNum(z.u[0]), csvNum(z.u[1]), csvNum(z.w.u * 100, 1), csvNum(z.r[1]), csvNum(z.w.r * 100, 1), csvNum(z.p[0]), csvNum(z.p[1]), csvNum(z.w.p * 100, 1)];
    bajarCSV([[`Locales comparables, Argentina: ${fmtF(E.desde)} al ${fmtF(E.hasta)} contra ${fmtF(espejoC(E.desde, semana(), E.n))} al ${fmtF(espejoC(E.hasta, semana(), E.n))}`], [],
      ['Local', 'Tipo', `Tickets ${tA()}`, `Tickets ${tB()}`, 'Tickets, variación %', `Venta ${tA()} ($)`, `Venta ${tB()} ($)`, `Venta ${tA()} (USD)`, `Venta ${tB()} (USD)`, 'Venta en USD, variación %', `Venta ${tB()} a precios de ${tA()} ($)`, 'Venta neta de inflación, variación %', `Ticket promedio ${tA()} ($)`, `Ticket promedio ${tB()} a precios de ${tA()} ($)`, 'Ticket promedio neto de inflación, variación %'],
      ...[...xs].sort((a, b) => a.n.localeCompare(b.n, 'es')).map(x => c(x.n, x.g, x.z)), ...(xs.length ? [c('Total comparables', '', T)] : []), c('Total de todos los locales', '', G0)], `locales-comparables-${E.desde}-al-${E.hasta}-contra-${aH() - E.n}.csv`);
  };
  pintar();
  // La historia, por detrás: del año más nuevo al más viejo. Lo que está a la vista no se mueve; solo se suman años para elegir
  (async () => {
    let nuevos = 0; const sumar = () => { if (!nuevos || !el.isConnected || !$('#cp-anio', el)) return; nuevos = 0; R = cmpUnir(base); D = cmpPreparar(R); meses.splice(0, meses.length, ...listaMesesF(D.min.slice(0, 7), u.slice(0, 7))); pintar(); iAnio._refrescar(); };
    for (const a of CMP_ANIOS) { if (CMP_HIST.has(a) && Date.now() - CMP_HIST.get(a).at < 3600e3) continue; const p = cmpAnio(a); try { await p; } catch (e) { break; } nuevos++; if (a >= +u.slice(0, 4) - 3) sumar(); }
    sumar();
  })();
}

// ---------------------------------------------------------------------------
//  2.9.0: PERSONAL (fichadas contra tickets). La API manda, por local y por día, tickets, personas y horas; la cuenta se hace acá.
// ---------------------------------------------------------------------------
const urlPersonal = (region = S.region) => `/api/personal?region=${region}`;
const PE_DIAS_MIN = 0.7;   // parte de los días con venta en que el local tiene que tener fichadas para poder compararse
const pe1 = (v) => v == null || !isFinite(v) ? '—' : v.toLocaleString('es-AR', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
const PE_MED = {
  p: { n: 'Tickets por persona', d: 'Tickets del día dividido por las personas que ficharon', f: (z) => z.P ? z.T / z.P : null, t: num, sg: true },
  h: { n: 'Tickets por hora trabajada', d: 'Tiene en cuenta que no todos los turnos duran lo mismo', f: (z) => z.M ? z.T / (z.M / 60) : null, t: pe1, sg: true },
  c: { n: 'Personas por día', d: 'Promedio de cada local', f: (z) => z.D ? z.P / z.D : null, t: pe1 },
  x: { n: 'Horas por persona', d: 'Horas que trabajó cada una por día', f: (z) => z.P ? z.M / 60 / z.P : null, t: pe1 },
};
const PE_ZONA = { calle: 'a la calle', shopping: 'en un shopping', aparte: 'caso aparte' };
const peCero = () => ({ T: 0, P: 0, M: 0, X: 0, S: 0, D: 0, V: 0 });
// Solo cuentan los días que tienen las dos cosas: tickets y fichadas
function peSumar(l, i0, i1, pasa = null) {
  const z = peCero();
  for (let i = i0; i <= i1; i++) { if (pasa && !pasa(i)) continue; if (l.t[i]) z.V++; if (!l.t[i] || !l.p[i]) continue; z.D++; z.T += l.t[i]; z.P += l.p[i]; z.M += l.m[i]; z.X += l.x[i]; z.S += l.s[i]; }
  return z;
}
const peTotal = (zs) => zs.reduce((a, z) => { for (const k in a) a[k] += z[k]; return a; }, peCero());

async function vistaPersonal(el) {
  const cab = '<div class="encabezado"><div><h1>Personal</h1></div></div>';
  if (!esShares()) { el.innerHTML = cab + '<div class="panel"><div class="vacio"><span class="grande">Esta región no tiene fichadas</span>Las fichadas salen de Shares: para verlas, elegí otra región arriba a la derecha.</div></div>'; return; }
  const R = await api(urlPersonal()), u = R.ultimo_dia, conF = (R.locales || []).some(l => l.p.some(Boolean));
  if (!u || !conF) { el.innerHTML = cab + `<div class="panel"><div class="vacio"><span class="grande">${R.faltan ? 'Las fichadas se están cargando' : 'Todavía no hay fichadas cargadas'}</span>${R.faltan ? 'La primera carga desde Shares lleva unas horas. La pantalla se completa sola.' : 'Ningún local de esta región ficha en Shares.'}</div></div>`; return; }
  const d0 = Date.parse(R.desde + 'T12:00:00Z') / 864e5, ix = (f) => Math.round(Date.parse(f + 'T12:00:00Z') / 864e5 - d0), fe = (i) => sumarDiasF(R.desde, i), dow = Array.from({ length: ix(u) + 1 }, (_, i) => diaSemIdx(fe(i)));
  const E = S.per && S.per.region === S.region ? S.per : (S.per = { region: S.region, preset: 'mes', desde: '', hasta: '', tipo: '', zona: '', met: 'p', q: '', todos: false });
  if (E.preset) [E.desde, E.hasta] = cmpPreset(E.preset, u);
  if (E.desde < R.desde) E.desde = R.desde; if (E.hasta > u) E.hasta = u; if (E.desde > E.hasta) E.desde = E.hasta;
  const meses = listaMesesF(R.desde.slice(0, 7), u.slice(0, 7)), finM = (k) => finDeMesF(k) > u ? u : finDeMesF(k);
  const mesElegido = () => E.desde.slice(8) === '01' && E.hasta === finM(E.desde.slice(0, 7)) ? E.desde.slice(0, 7) : '';
  const hayShopping = R.locales.some(l => l.z === 'shopping'), hayAparte = R.locales.some(l => l.z === 'aparte');
  el.innerHTML = `<div class="encabezado"><div><h1>Personal</h1><p id="pe-sub"></p></div><div class="acciones"><button class="btn" id="b-csv">${ICO.download}Bajar a Excel</button></div></div>
    <div class="panel" style="margin-bottom:16px"><div class="filtros">
      <div class="sh-fila"><div class="seg seg-f" id="cp-pre" style="margin:0">${CMP_PRE.map(([v, x]) => `<button type="button" data-p="${v}">${x}</button>`).join('')}</div><button type="button" class="sh-limpiar" id="cp-lim">${ICO.x}Limpiar filtros</button></div>
      <div class="sh-fila cp-fila">${mesHtml('cp-mes')}${rangoHtml('cp-rg')}
        ${hayShopping ? `<div class="campo cp-seg"><span class="lbl-campo">Ubicación</span><div class="seg seg-f" id="pe-zona" style="margin:0">${[['', 'Todas'], ['calle', 'A la calle'], ['shopping', 'Shopping']].map(([v, x]) => `<button type="button" data-z="${v}">${x}</button>`).join('')}</div></div>` : ''}
        <div class="campo cp-seg"><span class="lbl-campo">Tipo de local</span><div class="seg seg-f" id="cp-tipo" style="margin:0">${TIPOS_LOC.map(([v, x]) => `<button type="button" data-t="${v}">${x}</button>`).join('')}</div></div></div></div></div>
    ${R.faltan ? `<p class="pe-carga">${ICO.info}<span>Las fichadas se están cargando: faltan ${num(R.faltan)} lecturas de los últimos dos meses. Los números de esta pantalla se completan solos.</span></p>` : ''}
    <p class="cp-lec pe-lec" id="cp-lec"></p><div class="cp-cards pe-cards" id="cp-cards" role="group" aria-label="Elegir la medida"></div>
    <section class="panel cb-loc"><div class="cl-tit"><h2>Qué días sobra o falta gente</h2><p>Promedio de cada día de la semana en los locales elegidos.</p></div><div class="pe-sem" id="pe-sem"></div></section>
    <section class="panel cb-loc"><div class="cl-tit con"><div><h2 id="cp-lt"></h2><p id="cp-ls"></p></div><div class="cp-acc"><label class="tl-buscar">${ICO.search}<input type="search" id="cp-q" placeholder="Buscar local" aria-label="Buscar local" value="${esc(E.q)}"></label></div></div><div id="cp-lista" class="pe-lista"></div></section>
    ${hayAparte ? `<section class="panel cb-loc" id="pe-ap-s"><div class="cl-tit"><h2>Casos aparte</h2><p>Tienen salón, cocina u otro personal que ficha en el mismo local. No entran en los promedios ni en la lista de arriba.</p></div><div id="pe-ap" class="pe-lista"></div></section>` : ''}
    <section class="panel cb-loc" id="pe-fu-s"><div class="cl-tit"><h2 id="cp-ft"></h2><p>Vendieron en este período, pero en Shares no hay fichadas o hay muy pocas. No entran en los promedios.</p></div><div class="cp-fuera" id="cp-fuera"></div></section>
    <section class="panel cb-loc cp-notas"><div class="cl-tit"><h2>Cómo se calcula</h2></div>
      <p><b>Personas.</b> Quienes ficharon la entrada ese día en ese local. Si una persona entra, sale y vuelve, cuenta una sola vez. Quien no ficha no aparece: un número muy alto de tickets por persona puede ser eso.</p>
      <p><b>Horas.</b> Las horas trabajadas que informa Shares. Cuando falta marcar la salida, o el turno da más de 16 horas, se toma la duración promedio de los turnos de ese local.</p>
      <p><b>Días que se cuentan.</b> Los que tienen ventas y fichadas. Un local entra en la comparación si tiene fichadas en al menos el 70% de los días en que vendió.</p>
      <p><b>Locales parecidos.</b> ${hayShopping ? 'Un local a la calle se compara con el promedio de los que están a la calle, y uno de shopping con los de shopping.' : 'Cada local se compara con el promedio de todos los de la región.'} Un número bajo no siempre es gente de más: un local chico necesita un mínimo de personas para abrir.</p>
      <p><b>Desde cuándo.</b> Hay fichadas desde el ${fmtF(R.desde)}.${R.faltan_atras ? ' Los meses más viejos se siguen cargando por la noche.' : ''}</p></section>`;
  const cMes = conectarMes($('#cp-mes', el), { valor: mesElegido, meses, elegir: (k) => cambiar({ preset: '', desde: k + '-01', hasta: finM(k), todos: false }) });
  const cRg = conectarRango($('#cp-rg', el), { valor: () => [E.desde, E.hasta], min: R.desde, max: u, elegir: (d, h) => cambiar({ preset: '', desde: d, hasta: h, todos: false }) });
  let i0, i1, si, ap, no, T, REF;
  const perTxt = () => { const m = mesElegido(); return m ? `${nomMesMay(m)}${E.hasta === finDeMesF(m) ? '' : ` (al ${+E.hasta.slice(8)})`}` : E.desde === E.hasta ? `${fmtF(E.desde)}` : `${fmtF(E.desde)} al ${fmtF(E.hasta)}`; };
  const calcular = () => {
    i0 = ix(E.desde); i1 = ix(E.hasta); si = []; ap = []; no = []; const ref = {};
    for (const l of R.locales) {
      const z = peSumar(l, i0, i1); if (!z.V) continue; const x = { l, z };
      if (l.z === 'aparte') { if (z.D && (!E.tipo || l.g === E.tipo)) ap.push(x); continue; }
      const ok = z.D && z.D >= z.V * PE_DIAS_MIN; if (ok) (ref[l.z] ||= []).push(z);
      if ((E.tipo && l.g !== E.tipo) || (E.zona && l.z !== E.zona)) continue;
      (ok ? si : no).push(x);
    }
    REF = Object.fromEntries(Object.entries(ref).map(([k, zs]) => [k, peTotal(zs)])); T = peTotal(si.map(x => x.z));
  };
  const difDe = (x, m = E.met) => { const r = REF[x.l.z] && PE_MED[m].f(REF[x.l.z]), v = PE_MED[m].f(x.z); return r && v != null ? v / r - 1 : null; };
  const filtros = () => {
    $$('#cp-pre button', el).forEach(b => b.classList.toggle('on', b.dataset.p === E.preset)); $$('#cp-tipo button', el).forEach(b => b.classList.toggle('on', b.dataset.t === E.tipo)); $$('#pe-zona button', el).forEach(b => b.classList.toggle('on', b.dataset.z === E.zona));
    cMes.poner(); cRg.poner(); $('#cp-lim', el).hidden = E.preset === 'mes' && !E.tipo && !E.zona;
  };
  const arriba = () => {
    const n = si.length, M = PE_MED;
    $('#pe-sub', el).textContent = `${perTxt()}. ${num(n)} de ${num(n + no.length)} locales tienen las fichadas completas.`;
    $('#cp-lec', el).textContent = n ? `En cada local ficharon ${pe1(M.c.f(T))} personas por día y salieron ${num(M.p.f(T))} tickets por cada una.` : 'Ningún local tiene fichadas completas con estos filtros.';
    const pie = { p: `${num(T.T)} tickets`, h: `${num(T.M / 60)} horas trabajadas`, c: `${num(n)} ${n === 1 ? 'local' : 'locales'}`, x: T.X ? `${num(T.X / 60)} horas extras` : 'Sin horas extras' };
    $('#cp-cards', el).innerHTML = Object.entries(M).map(([m, o]) => `<button type="button" class="${E.met === m ? 'on' : ''}" data-m="${m}" aria-pressed="${E.met === m}"><span>${o.n}</span><strong>${n ? o.t(o.f(T)) : '—'}</strong><small>${n ? pie[m] : 'Sin fichadas'}</small></button>`).join('');
  };
  // Dos filas de barras con la misma base: cuánta gente hubo y cuántos tickets por persona salieron. xs: [{ e: etiqueta, z, t: detalle }]
  const doble = (xs) => {
    const c = xs.map(x => PE_MED.c.f(x.z)), p = xs.map(x => PE_MED.p.f(x.z)), mc = Math.max(1, ...c.map(v => v || 0)), mp = Math.max(1, ...p.map(v => v || 0)), tz = peTotal(xs.map(x => x.z)), pm = PE_MED.p.f(tz) || 0, denso = xs.length > 16;
    const fila = (vs, mx, cl, f, linea) => `<div class="pe-g${denso ? ' denso' : ''}" style="--n:${xs.length}">${vs.map((v, i) => `<span title="${esc(xs[i].t)}"><b>${v == null ? '' : f(v)}</b><i class="${v == null ? '' : linea && v < linea * 0.85 ? cl + ' bajo' : cl}" style="height:${v == null ? 0 : Math.max(2, v / mx * 100).toFixed(1)}%"></i></span>`).join('')}${linea ? `<s style="bottom:${(linea / mx * 96).toFixed(1)}px"></s>` : ''}</div>`;
    return `<h3>Personas por día</h3>${fila(c, mc, 'a', (v) => Number.isInteger(v) ? num(v) : pe1(v))}<h3>Tickets por persona</h3>${fila(p, mp, 'g', num, pm)}<div class="pe-e${denso ? ' denso' : ''}" style="--n:${xs.length}">${xs.map(x => `<small>${x.e}</small>`).join('')}</div>
      <div class="g-ley cp-ley"><span><i class="g"></i>Tickets por persona</span><span><i class="p"></i>Más de 15% por debajo del promedio</span><span><i class="ln"></i>Promedio: ${num(pm)}</span></div>`;
  };
  const semana = () => {
    const xs = DIAS_SEM.map((d, k) => { const z = peTotal(si.map(x => peSumar(x.l, i0, i1, (i) => dow[i] === k))); return { e: `<span class="lg">${d[0].toUpperCase() + d.slice(1)}</span><span class="ct">${d.slice(0, 2)}</span>`, z, t: z.P ? `${d}: ${pe1(PE_MED.c.f(z))} personas por local, ${num(PE_MED.p.f(z))} tickets por persona` : `${d}: sin datos en este período` }; });
    $('#pe-sem', el).innerHTML = si.length ? doble(xs) : '<div class="vacio">Sin datos con estos filtros.</div>';
  };
  const filaHtml = (x, esc0, tot) => { const o = PE_MED[E.met], v = o.f(x.z), r = REF[x.l?.z] && o.f(REF[x.l.z]), w = tot ? null : difDe(x), cl = o.sg ? (w >= 0 ? 'g' : 'p') : 'a', tag = tot ? 'div' : 'button type="button"';
    return `<${tag} class="cp-f${tot ? ' tot' : ''}" ${tot ? '' : `data-local="${esc(x.l.n)}"`}><span class="n">${esc(tot || x.l.n)}</span><span class="r"><b>${o.t(v)}</b></span><span class="r a">${r && x.l.z !== 'aparte' ? o.t(r) : ''}</span><span class="cp-b">${w == null || !esc0 ? '' : `<u style="left:${esc0(0)}%"></u><i class="${cl}" style="left:${Math.min(esc0(0), esc0(w))}%;width:max(2px,${Math.abs(esc0(w) - esc0(0))}%)"></i>`}</span><strong class="${w == null || !o.sg ? '' : cmpSigno(w)}">${w == null ? '' : cmpPct(w)}</strong></${tot ? 'div' : 'button'}>`; };
  const lista = () => {
    const o = PE_MED[E.met], q = sinTilde(E.q), ord = [...si].sort((a, b) => (o.sg ? difDe(b) - difDe(a) : 0) || o.f(b.z) - o.f(a.z)).filter(x => !q || sinTilde(x.l.n).includes(q));
    $('#cp-lt', el).textContent = 'Local por local: ' + o.n.toLowerCase(); $('#cp-ls', el).textContent = `${o.d}. La barra compara con el promedio de los locales parecidos. Tocá un local para ver sus días.`;
    const ws = ord.map(x => Math.max(-1, Math.min(1.2, difDe(x) || 0))), hi = Math.max(0.05, ...ws), lo = Math.min(-0.05, ...ws), px = (v) => (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * 100;
    const corta = !E.todos && !q && ord.length > 24, partes = corta ? [ord.slice(0, 10), ord.slice(10, -10), ord.slice(-10)] : [ord], fn = (x) => filaHtml(x, px);
    const cuerpo = partes.map((p, i) => i === 1 ? `<button type="button" class="cp-mas" data-todos>Ver los ${num(p.length)} locales del medio</button><div class="cp-med" hidden>${p.map(fn).join('')}</div>` : p.map(fn).join('')).join('');
    $('#cp-lista', el).innerHTML = !si.length ? '<div class="vacio">Ningún local tiene fichadas completas con estos filtros.</div>' : !ord.length ? '<div class="vacio">Ningún local con fichadas completas coincide con la búsqueda.</div>'
      : `<div class="cp-f cab"><span>Local</span><span class="r">Este local</span><span class="r a">Parecidos</span><span></span><strong>Diferencia</strong></div>${q ? '' : filaHtml({ z: T }, null, 'Promedio')}${cuerpo}${E.todos && !q && ord.length > 24 ? '<button type="button" class="cp-mas" data-menos>Ver solo los extremos</button>' : ''}`;
    if ($('#pe-ap', el)) { $('#pe-ap-s', el).hidden = !ap.length || !!E.zona; $('#pe-ap', el).innerHTML = [...ap].sort((a, b) => a.l.n.localeCompare(b.l.n, 'es')).map(x => filaHtml(x, null)).join(''); }
  };
  const fuera = () => {
    $('#pe-fu-s', el).hidden = !no.length; $('#cp-ft', el).textContent = `${num(no.length)} ${no.length === 1 ? 'local queda' : 'locales quedan'} afuera de la comparación`;
    $('#cp-fuera', el).innerHTML = [...no].sort((a, b) => b.z.D - a.z.D || a.l.n.localeCompare(b.l.n, 'es')).map(x => `<div><span title="${esc(x.l.n)}">${esc(x.l.n)}</span><small>${x.z.D ? `fichadas en ${num(x.z.D)} de ${num(x.z.V)} días` : 'sin fichadas'}</small></div>`).join('');
  };
  const pintar = () => { calcular(); filtros(); arriba(); semana(); lista(); fuera(); filtrarLocales(); };
  const cambiar = (x) => { Object.assign(E, x); pintar(); };
  const verLocal = (n) => {
    const x = [...si, ...ap].find(q => q.l.n === n); if (!x) return; const l = x.l, z = x.z, a = Math.max(i0, i1 - 30), xs = [];
    for (let i = a; i <= i1; i++) { const q = peSumar(l, i, i), f = fe(i); xs.push({ e: `<span>${DIAS_SEM[dow[i]][0]}</span><span>${+f.slice(8)}</span>`, z: q, t: `${DIAS_SEM[dow[i]]} ${fmtF(f)}: ${l.t[i] ? num(l.t[i]) + ' tickets' : 'sin ventas'}, ${l.p[i] ? `${num(l.p[i])} personas, ${pe1(l.m[i] / 60)} horas` : 'sin fichadas'}` }); }
    const dif = l.z === 'aparte' ? null : difDe(x, 'p'), H = l.h, hs = H ? [...Array(24).keys()].map(k => (k + 6) % 24).filter((k, _, t) => H[0][k] >= 0.1 || H[1][k] >= 0.1) : [], mh = Math.max(1, ...hs.flatMap(k => [H[0][k], H[1][k]]));
    const ph = hs.length ? hs.slice(0, hs.length) : [];
    modal(`<div class="cp-loc pe-loc"><h2>${esc(n)}</h2><p>${l.g === 'Propios' ? 'Local propio' : 'Franquicia'}${hayShopping ? ', ' + PE_ZONA[l.z] : ''}. ${esc(perTxt())}.${dif == null ? '' : ` Salen <b class="${cmpSigno(dif)}">${pctN(dif)} ${dif >= 0 ? 'más' : 'menos'}</b> tickets por persona que en los locales parecidos.`}</p>
      <div class="cp-k">${Object.values(PE_MED).map(o => `<div><span>${o.n}</span><strong>${o.t(o.f(z))}</strong></div>`).join('')}</div>
      <div class="pe-sem">${doble(xs)}</div>${i1 - i0 > 30 ? '<p class="pe-nota">Se muestran los últimos 31 días del período.</p>' : ''}
      ${ph.length ? `<h3>Personas a la vez, hora por hora</h3><div class="g-ley cp-ley"><span><i class="a"></i>Lunes a jueves</span><span><i class="g"></i>Viernes a domingo</span></div><div class="pe-h" style="--n:${ph.length}">${ph.map(k => `<span title="${k} a ${(k + 1) % 24} h: ${pe1(H[0][k])} personas de lunes a jueves, ${pe1(H[1][k])} de viernes a domingo"><span><i class="a" style="height:${(H[0][k] / mh * 100).toFixed(1)}%"></i><i class="g" style="height:${(H[1][k] / mh * 100).toFixed(1)}%"></i></span><small>${k}</small></span>`).join('')}</div><p class="pe-nota">Promedio de las últimas 8 semanas. El punto más alto es de ${pe1(mh)} personas a la vez.</p>` : ''}
      <p class="pe-nota">${z.X ? `${num(z.X / 60)} horas extras en el período. ` : ''}${z.S ? `${num(z.S)} ${z.S === 1 ? 'fichada' : 'fichadas'} sin salida marcada.` : 'Todas las fichadas tienen la salida marcada.'}</p>
      <div class="acciones" style="justify-content:flex-end"><a class="btn" href="#/local/${encodeURIComponent(n)}" id="cp-ir">Ver la ficha del local${ICO.arrow}</a></div></div>`, { ancho: true, foco: false, alMontar: (c, cerrar) => { $('#cp-ir', c).onclick = () => cerrar(); } });
  };
  $('#cp-pre', el).onclick = (e) => { const b = e.target.closest('[data-p]'); if (!b) return; const [d, h] = cmpPreset(b.dataset.p, u); cambiar({ preset: b.dataset.p, desde: d < R.desde ? R.desde : d, hasta: h, todos: false }); };
  $('#cp-tipo', el).onclick = (e) => { const b = e.target.closest('[data-t]'); if (b) cambiar({ tipo: b.dataset.t, todos: false }); };
  if ($('#pe-zona', el)) $('#pe-zona', el).onclick = (e) => { const b = e.target.closest('[data-z]'); if (b) cambiar({ zona: b.dataset.z, todos: false }); };
  $('#cp-lim', el).onclick = () => { const [d, h] = cmpPreset('mes', u); cambiar({ preset: 'mes', desde: d < R.desde ? R.desde : d, hasta: h, tipo: '', zona: '', todos: false }); };
  $('#cp-cards', el).onclick = (e) => { const b = e.target.closest('[data-m]'); if (b) cambiar({ met: b.dataset.m }); };
  $('#cp-q', el).oninput = (e) => { E.q = e.target.value.trim(); lista(); filtrarLocales(); };
  $('#cp-lista', el).onclick = (e) => { const t = e.target; if (t.closest('[data-todos]')) { E.todos = true; lista(); return filtrarLocales(); } if (t.closest('[data-menos]')) { E.todos = false; lista(); return filtrarLocales(); } const l = t.closest('[data-local]'); if (l) verLocal(l.dataset.local); };
  if ($('#pe-ap', el)) $('#pe-ap', el).onclick = (e) => { const l = e.target.closest('[data-local]'); if (l) verLocal(l.dataset.local); };
  $('#b-csv', el).onclick = () => {
    const c = (x, est) => [x.l.n, x.l.g, x.l.z === 'aparte' ? 'Caso aparte' : x.l.z === 'shopping' ? 'Shopping' : 'A la calle', est, x.z.V, x.z.D, x.z.T, x.z.P, csvNum(x.z.M / 60, 1), csvNum(x.z.X / 60, 1), x.z.S, csvNum(PE_MED.c.f(x.z), 1), csvNum(PE_MED.p.f(x.z), 1), csvNum(PE_MED.h.f(x.z), 1), csvNum(PE_MED.x.f(x.z), 1), x.l.z === 'aparte' || est !== 'Completas' ? '' : csvNum(difDe(x, 'p') * 100, 1)];
    bajarCSV([[`Personal, ${reg().nombre}: ${fmtF(E.desde)} al ${fmtF(E.hasta)}`], [], ['Local', 'Tipo', 'Ubicación', 'Fichadas', 'Días con venta', 'Días con fichadas', 'Tickets de esos días', 'Personas (suma de los días)', 'Horas trabajadas', 'Horas extras', 'Fichadas sin salida', 'Personas por día', 'Tickets por persona', 'Tickets por hora trabajada', 'Horas por persona', 'Tickets por persona contra los parecidos, %'],
      ...[...si.map(x => c(x, 'Completas')), ...ap.map(x => c(x, 'Completas')), ...no.map(x => c(x, 'Incompletas'))].sort((a, b) => a[0].localeCompare(b[0], 'es'))], `personal-${E.desde}-al-${E.hasta}.csv`);
  };
  pintar();
}

// ---------------------------------------------------------------------------
//  Calendario propio para los campos de fecha (el del navegador no respeta la letra ni los colores del sistema).
//  En la compu reemplaza al nativo; en el celular se deja el del teléfono, que es más cómodo.
// ---------------------------------------------------------------------------
const CAL_MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
function cerrarCalendario() { $('#cal-pop')?.remove(); document.removeEventListener('mousedown', calFuera, true); window.removeEventListener('scroll', cerrarCalendario, true); window.removeEventListener('resize', cerrarCalendario); }
function calFuera(e) { if (!e.target.closest('#cal-pop') && !e.target.closest('input[type="date"]')) cerrarCalendario(); }
function abrirCalendario(inp) {
  cerrarCalendario();
  const hoy = new Date().toLocaleDateString('sv-SE');
  const sel = /^\d{4}-\d{2}-\d{2}$/.test(inp.value) ? inp.value : '';
  let ver = new Date((sel || hoy).slice(0, 7) + '-01T12:00:00');
  const pop = document.createElement('div');
  pop.id = 'cal-pop'; pop.className = 'cal-pop'; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Elegir fecha');
  document.body.appendChild(pop);
  const fuera = (iso) => (inp.min && iso < inp.min) || (inp.max && iso > inp.max);
  const elegir = (iso) => { inp.value = iso; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); cerrarCalendario(); inp.focus(); };
  const pintar = () => {
    const y = ver.getFullYear(), m = ver.getMonth();
    const ini = new Date(y, m, 1, 12), corr = (ini.getDay() + 6) % 7;   // la semana empieza el lunes
    const dias = [];
    for (let i = 0; i < 42; i++) { const d = new Date(y, m, 1 - corr + i, 12); dias.push(d); }
    pop.innerHTML = `<div class="cal-cab"><button type="button" class="cal-nav" data-n="-1" aria-label="Mes anterior">‹</button><b>${CAL_MESES[m]} ${y}</b><button type="button" class="cal-nav" data-n="1" aria-label="Mes siguiente">›</button></div>
      <div class="cal-sem">${['lu', 'ma', 'mi', 'ju', 'vi', 'sá', 'do'].map(d => `<span>${d}</span>`).join('')}</div>
      <div class="cal-dias">${dias.map(d => { const iso = d.toLocaleDateString('sv-SE'); return `<button type="button" data-d="${iso}" class="${d.getMonth() !== m ? 'otro' : ''} ${iso === hoy ? 'hoy' : ''} ${iso === sel ? 'sel' : ''}" ${fuera(iso) ? 'disabled' : ''}>${d.getDate()}</button>`; }).join('')}</div>
      <div class="cal-pie"><button type="button" class="btn-link" data-hoy ${fuera(hoy) ? 'disabled' : ''}>Hoy</button>${inp.required ? '' : '<button type="button" class="btn-link muted" data-borrar>Borrar</button>'}</div>`;
    $$('.cal-nav', pop).forEach(b => b.onclick = () => { ver = new Date(ver.getFullYear(), ver.getMonth() + Number(b.dataset.n), 1, 12); pintar(); });
    $$('[data-d]', pop).forEach(b => b.onclick = () => elegir(b.dataset.d));
    const bh = $('[data-hoy]', pop); if (bh) bh.onclick = () => elegir(hoy);
    const bb = $('[data-borrar]', pop); if (bb) bb.onclick = () => elegir('');
  };
  pintar();
  const r = inp.getBoundingClientRect(), alto = pop.offsetHeight, ancho = pop.offsetWidth;
  const arriba = r.bottom + alto + 8 > window.innerHeight && r.top - alto - 8 > 0;
  pop.style.top = `${arriba ? r.top - alto - 6 : r.bottom + 6}px`;
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - ancho - 8))}px`;
  setTimeout(() => { document.addEventListener('mousedown', calFuera, true); window.addEventListener('scroll', cerrarCalendario, true); window.addEventListener('resize', cerrarCalendario); }, 0);
}
const CAL_PROPIO = window.matchMedia?.('(pointer: fine)').matches;
document.addEventListener('click', (e) => {
  if (!CAL_PROPIO) return;
  const inp = e.target.closest?.('input[type="date"]');
  if (!inp || inp.disabled || inp.readOnly) return;
  e.preventDefault();
  if ($('#cal-pop')) cerrarCalendario(); else abrirCalendario(inp);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#cal-pop')) { cerrarCalendario(); return; }
  if (CAL_PROPIO && e.target.matches?.('input[type="date"]') && (e.key === 'F4' || (e.altKey && e.key === 'ArrowDown'))) { e.preventDefault(); abrirCalendario(e.target); }
}, true);

// ---- App instalable (celular) ----
const esStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const esIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); S.instalar = e; $$('[data-instalar]').forEach(x => pintarInstalar(x)); });
window.addEventListener('appinstalled', () => { S.instalar = null; toast('Listo: la app quedó en tu pantalla de inicio'); });
function pintarInstalar(el) {
  if (esStandalone()) { el.innerHTML = `<p class="muted">${ICO.check} Ya la estás usando como app instalada.</p>`; return; }
  if (S.instalar) {
    el.innerHTML = `<p class="muted">Queda con el logo de Lucciano's en tu pantalla de inicio y abre directo, sin el navegador.</p><button class="btn btn-acento" data-btn-instalar>${ICO.phone}Instalar la app</button>`;
    $('[data-btn-instalar]', el).onclick = async () => { const p = S.instalar; S.instalar = null; p.prompt(); await p.userChoice.catch(() => null); pintarInstalar(el); };
    return;
  }
  el.innerHTML = esIOS()
    ? `<p class="muted">En el iPhone, abrí la app en <b>Safari</b>, tocá el botón <b>Compartir</b> (el cuadrado con la flecha para arriba) y elegí <b>“Agregar a inicio”</b>.</p>`
    : `<p class="muted">Abrí la app en <b>Chrome</b> desde el celular, tocá el menú <b>⋮</b> y elegí <b>“Instalar app”</b> o <b>“Agregar a la pantalla principal”</b>.</p>`;
}
async function vistaMiCuenta(el) {
  const u = S.user || {};
  el.innerHTML = `<div class="encabezado"><div><h1>Mi cuenta</h1><p>${u.nombre && !String(u.nombre).includes('@') ? esc(u.nombre) + ' · ' : ''}${esc(u.email || '')} · ${esc(nombreRol())}</p></div></div>
    <div class="panel panel-pad" style="max-width:560px;margin-bottom:16px"><h2 style="margin-bottom:8px">Instalar en el celular</h2><div data-instalar></div></div>
    <div class="panel panel-pad" style="max-width:560px"><h2 style="margin-bottom:12px">Usuario y contraseña</h2>
      <p class="muted">Usás el mismo usuario en todas las herramientas de Lucciano's. La contraseña y los permisos se manejan desde el portal.</p>
      <a class="btn btn-negro" href="${PORTAL}" style="text-decoration:none">Ir al portal</a></div>`;
  $$('[data-instalar]', el).forEach(x => pintarInstalar(x));
}

// ===========================================================================
//  Configuración → Salud — BLOQUE COMÚN (igual en todas las apps; copiado de Asientos)
// ===========================================================================
function cfgEstilos() {
  if (document.getElementById('cfg-comun')) return;
  document.head.insertAdjacentHTML('beforeend', `<style id="cfg-comun">
  .cfg { --c-line: var(--line, #e5e3de); --c-mut: var(--muted, var(--mute, var(--ink-soft, #6c6a62))); --c-txt: var(--text, var(--ink, #1c1b16));
    --c-ok: var(--pos, #1f7a45); --c-okbg: var(--pos-bg, #e6f2ea); --c-neg: var(--neg, #b42318);
    --c-warn: var(--warn, #a15c07); --c-warnbg: var(--warn-bg, #fdf1dc); --c-s2: var(--surface-2, var(--paper-2, #f0efeb)); --c-s: var(--surface, var(--white, #fff));
    color: var(--c-txt); }
  .cfg-t { font-size: 11.5px; font-weight: 700; letter-spacing: .6px; text-transform: uppercase; color: var(--c-mut); margin: 22px 0 6px; }
  .cfg-t:first-child { margin-top: 2px; }
  .cfg-f { display: grid; grid-template-columns: 88px minmax(0, 1fr) auto; gap: 14px; align-items: center; padding: 11px 4px; border-top: 1px solid var(--c-line); }
  .cfg-f:first-of-type { border-top: 0; }
  .cfg-f b { font-weight: 600; }
  .cfg-d { font-size: 12.5px; color: var(--c-mut); margin-top: 1px; }
  .cfg-e { font-size: 12.5px; color: var(--c-neg); margin-top: 3px; }
  .cfg-a { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
  .cfg-b { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; justify-self: start; white-space: nowrap; }
  .cfg-b::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .cfg-b.ok { color: var(--c-ok); background: var(--c-okbg); }
  .cfg-b.no { color: var(--c-warn); background: var(--c-warnbg); }
  .cfg-pie { font-size: 12px; color: var(--c-mut); margin-top: 14px; }
  .cfg-k { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
  .cfg-k > div { border: 1px solid var(--c-line); border-radius: 12px; padding: 12px 14px; background: var(--c-s); }
  .cfg-k small { display: block; font-size: 11px; font-weight: 700; letter-spacing: .5px; text-transform: uppercase; color: var(--c-mut); }
  .cfg-k strong { display: block; font-size: 22px; font-weight: 700; margin: 4px 0 2px; font-variant-numeric: tabular-nums; }
  .cfg-k span { font-size: 12px; color: var(--c-mut); }
  .cfg-tw { overflow-x: auto; border: 1px solid var(--c-line); border-radius: 12px; }
  .cfg-tb { width: 100%; border-collapse: collapse; font-size: 13px; }
  .cfg-tb th { text-align: left; font-size: 11px; font-weight: 700; letter-spacing: .4px; text-transform: uppercase; color: var(--c-mut); background: var(--c-s2); padding: 8px 10px; white-space: nowrap; }
  .cfg-tb td { padding: 9px 10px; border-top: 1px solid var(--c-line); vertical-align: top; }
  .cfg-tb .n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .cfg-tb tr.esta td { background: color-mix(in srgb, var(--c-okbg) 55%, transparent); }
  .cfg-tb tr.tot td { font-weight: 700; }
  .cfg-tb small { display: block; color: var(--c-mut); font-size: 11.5px; }
  .cfg-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .cfg-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line, #e5e3de); margin: 0 0 16px; }
  .cfg-tabs button { border: 0; background: none; padding: 9px 12px; font: inherit; font-weight: 600; font-size: 14px; color: var(--muted, var(--ink-soft, #6c6a62)); cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
  .cfg-tabs button.on { color: var(--text, var(--ink, #1c1b16)); border-bottom-color: var(--accent, #4f7a28); }
  @media (max-width: 640px) { .cfg-f { grid-template-columns: 80px minmax(0, 1fr); } .cfg-a { grid-column: 2; justify-content: flex-start; } }
  </style>`);
}
const cfgEsc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Salud: bloques cortos, una línea por conexión o dato. det/err pueden traer HTML armado por la app (ya escapado).
function saludHtml(bloques, pie = '') {
  cfgEstilos();
  return `<div class="cfg">${bloques.filter(b => b && b.filas.some(Boolean)).map(b => `<div class="cfg-t">${cfgEsc(b.titulo)}</div>
    ${b.filas.filter(Boolean).map(f => `<div class="cfg-f"><span class="cfg-b ${f.ok ? 'ok' : 'no'}">${f.ok ? 'OK' : (f.txtNo || 'Falta')}</span>
      <div><b>${cfgEsc(f.t)}</b>${f.det ? `<div class="cfg-d">${f.det}</div>` : ''}${f.err ? `<div class="cfg-e">${f.err}</div>` : ''}</div><div class="cfg-a">${f.accion || ''}</div></div>`).join('')}`).join('')}
    ${pie ? `<div class="cfg-pie">${pie}</div>` : ''}</div>`;
}

if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => null));

/* Marco común de Herramientas: botón negro "‹ Herramientas" arriba de la barra lateral y la ruta
   "Herramientas / Ventas / …" en la barra de arriba. No aparece para quien usa una sola app (operativos). */
(function marcoHerramientas() {
  try { if (localStorage.getItem('herr_portal') === '0') return; } catch (e) { /* sin storage */ }
  document.head.insertAdjacentHTML('beforeend', `<style id="herr-marco">
    .herr-volver { display: flex !important; align-items: center; gap: 9px; margin: 0 0 14px; padding: 10px 12px !important; border-radius: 12px !important; background: #15140f !important; color: #fff !important; text-decoration: none !important; font: 600 14px/1.1 'Instrument Sans', system-ui, sans-serif !important; box-shadow: none !important; }
    .herr-volver:hover { background: #2c2a22 !important; }
    .herr-volver svg { width: 16px !important; height: 16px !important; flex: none; color: #fff !important; }
    .herr-volver b { flex: 1; font-weight: 600; }
    .herr-ruta { display: inline-flex; align-items: center; gap: 8px; font-weight: 500; }
    .herr-ruta a { color: inherit; opacity: .6; text-decoration: none; }
    .herr-ruta a:hover { opacity: 1; text-decoration: underline; }
    .herr-ruta i { font-style: normal; opacity: .45; }
  </style>`);
  const FLECHA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';
  const GRILLA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
  const poner = () => {
    document.querySelectorAll('aside.side').forEach(s => {
      if (s.querySelector('.herr-volver')) return;
      const br = s.querySelector(':scope > .brand');
      (br || s).insertAdjacentHTML(br ? 'afterend' : 'afterbegin', `<a class="herr-volver" href="https://herramientas.luccianos.com.ar" title="Volver a Herramientas">${FLECHA}<b>Herramientas</b>${GRILLA}</a>`);
    });
    document.querySelectorAll('header.top .crumbs').forEach(c => {
      if (!c.querySelector('.herr-ruta')) c.insertAdjacentHTML('afterbegin', `<span class="herr-ruta"><a href="https://herramientas.luccianos.com.ar">Herramientas</a><i>/</i><span>Ventas</span><i>/</i></span> `);
    });
  };
  new MutationObserver(poner).observe(document.documentElement, { childList: true, subtree: true });
  poner();
})();

/* ---- Aviso de versión nueva (igual en todas las herramientas): si mientras la app está abierta se publica una
   versión nueva, aparece abajo "Hay una versión nueva" con el botón Actualizar. Se revisa cada 3 minutos y al volver a la pestaña (pidiendo index.html con una marca, para saltear la copia guardada de GitHub Pages). ---- */
(function avisoVersionNueva() {
  const APP = 'Ventas', MODO = 'v', BUILD = '';   // BUILD = nombre de la versión de esta copia (el mismo que CACHE en sw.js)
  let mostrado = false, base = null;
  // 2026-12-17: se saca la marca "act" de la dirección después de actualizar (queda prolija)
  try { const u = new URL(location.href); if (u.searchParams.has('act')) { u.searchParams.delete('act'); history.replaceState(history.state, '', u.pathname + u.search + u.hash); } } catch (e) { /* nada */ }
  async function hayNueva() {
    if (MODO === 'v') {
      const s = document.querySelector('script[src*="app.js"]');
      const actual = s && (s.getAttribute('src').match(/[?&]v=([^&]+)/) || [])[1];
      if (!actual) return false;
      const html = await (await fetch('index.html?_v=' + Date.now(), { cache: 'no-store' })).text();
      const nueva = (html.match(/app\.js\?v=([^"'&]+)/) || [])[1];
      return !!nueva && nueva !== actual;
    }
    if (MODO === 'sw') {
      const txt = await (await fetch('sw.js?_v=' + Date.now(), { cache: 'no-store' })).text();
      const nombre = (txt.match(/CACHE\s*=\s*["']([^"']+)["']/) || [])[1];
      // si ya se intentó actualizar a esa versión en esta pestaña, no se insiste (evita avisos repetidos)
      let ya = null; try { ya = sessionStorage.getItem('herr_v_intento'); } catch (e) { /* sin storage */ }
      return !!nombre && nombre !== BUILD && nombre !== ya;
    }
    const html = await (await fetch(location.pathname + '?_v=' + Date.now(), { cache: 'no-store' })).text();
    if (base === null) { base = html; return false; }
    return html !== base;
  }
  async function actualizar(b) {
    b.disabled = true; b.textContent = 'Actualizando…';
    if (MODO === 'sw') { try { const t = await (await fetch('sw.js?_v=' + Date.now(), { cache: 'no-store' })).text(); sessionStorage.setItem('herr_v_intento', (t.match(/CACHE\s*=\s*["']([^"']+)["']/) || [])[1] || ''); } catch (e) { /* nada */ } }
    try {
      if (navigator.serviceWorker) for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
      if ('caches' in window) for (const k of await caches.keys()) await caches.delete(k);
    } catch (e) { /* igual se recarga */ }
    // 2026-12-17: se recarga con una marca en la dirección para que GitHub Pages no devuelva la copia vieja que guarda hasta 10 min
    try { const u = new URL(location.href); u.searchParams.set('act', Date.now()); location.replace(u.toString()); } catch (e) { location.reload(); }
  }
  function mostrar() {
    if (mostrado) return; mostrado = true;
    document.head.insertAdjacentHTML('beforeend', `<style id="herr-version">
      .herr-version { position: fixed; left: 50%; bottom: calc(18px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%); z-index: 9999;
        display: flex; align-items: center; gap: 14px; padding: 10px 10px 10px 18px; border-radius: 999px; background: #15140f; color: #fff;
        font: 500 14px/1.2 'Instrument Sans', system-ui, sans-serif; box-shadow: 0 14px 34px rgba(21,20,15,.25); animation: herr-v-in .35s cubic-bezier(.16,1,.3,1); max-width: calc(100vw - 24px); }
      .herr-version b { font-weight: 600; }
      .herr-version button { border: 0; border-radius: 999px; padding: 9px 16px; background: #A8C686; color: #1d2f0d; font: 700 13.5px 'Instrument Sans', system-ui, sans-serif; cursor: pointer; white-space: nowrap; }
      .herr-version button:hover { background: #b9d59a; }
      @keyframes herr-v-in { from { opacity: 0; transform: translate(-50%, 12px); } }
      @media (max-width: 860px) { .herr-version { bottom: calc(86px + env(safe-area-inset-bottom, 0px)); } }
    </style>`);
    const d = document.createElement('div');
    d.className = 'herr-version'; d.setAttribute('role', 'status');
    d.innerHTML = `<span><b>Hay una versión nueva</b> de ${APP}</span><button type="button">Actualizar</button>`;
    d.querySelector('button').onclick = (e) => actualizar(e.currentTarget);
    document.body.appendChild(d);
  }
  // El botón de actualizar de arriba también trae la versión nueva si la hay (nadie tiene que saber Ctrl+F5)
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest && e.target.closest('#b-actualizar, #v-refrescar');
    if (b) hayNueva().then(n => { if (n) actualizar(document.createElement('button')); }).catch(() => null);
  }, true);
  const revisar = () => { if (!mostrado && navigator.onLine !== false) hayNueva().then(n => { if (n) mostrar(); }).catch(() => null); };
  setTimeout(revisar, 4000);
  setInterval(revisar, 3 * 60e3);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') revisar(); });
})();

/* ==== Celular (2026-12-09, igual en todas las apps): en el celu cada tabla pasa a tarjetas. Esto le pone a cada
   celda el nombre de su columna (data-l) para que se lea "Columna ... valor". En la compu no cambia nada. ==== */
(function () {
  const celu = window.matchMedia('(max-width: 700px)');
  function etiquetar() {
    if (!celu.matches) return;
    document.querySelectorAll('table:not(.no-tarjeta):not(.tcelu)').forEach(t => {
      if (t.closest('.no-tarjeta, svg')) return;
      if (!t.tBodies.length || !t.offsetWidth) return;
      // Solo las que no entran: una tabla angosta que ya cabe en el celu queda como tabla
      const caja = t.parentElement;
      if (t.offsetWidth <= Math.min(caja ? caja.clientWidth : innerWidth, document.documentElement.clientWidth) + 2) return;
      t.classList.add('tcelu');
    });
    document.querySelectorAll('table.tcelu').forEach(t => {
      const cab = t.tHead && t.tHead.rows.length ? t.tHead.rows[t.tHead.rows.length - 1] : null;
      if (!cab) { t.querySelectorAll('td:not([data-l])').forEach(td => td.setAttribute('data-l', '')); return; }   // sin encabezado: cada celda en su renglón, sin nombre
      const nombres = [];
      for (const th of cab.cells) { const n = (th.textContent || '').replace(/[↑↓↕▲▼]/g, '').trim(); for (let i = 0; i < (th.colSpan || 1); i++) nombres.push(n); }
      for (const tb of [...t.tBodies, ...(t.tFoot ? [t.tFoot] : [])]) for (const tr of tb.rows) {
        let i = 0;
        for (const td of tr.cells) { if (!td.hasAttribute('data-l')) td.setAttribute('data-l', td.colSpan > 1 ? '' : (nombres[i] || '')); i += td.colSpan || 1; }
      }
    });
  }
  let pend = 0;
  const mo = new MutationObserver(() => { if (!pend) pend = requestAnimationFrame(() => { pend = 0; etiquetar(); }); });
  const arrancar = () => { etiquetar(); mo.observe(document.body, { childList: true, subtree: true }); };
  if (document.body) arrancar(); else document.addEventListener('DOMContentLoaded', arrancar);
  celu.addEventListener?.('change', etiquetar);
})();
