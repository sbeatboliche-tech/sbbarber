// Pantalla "Facturas ARCA" de recepcionista (solo dueños de SB). Muestra las facturas que emite solo el servidor
// para cada venta de MercadoLibre (tienda/lib/arca.js), lo facturado por mes contra el tope del monotributo,
// y deja abrir el PDF, reintentar una que falló o facturar a mano una venta por su número.
// Abajo del resumen, "¿Me conviene el Convenio Multilateral?": ventas y retenciones de IIBB por provincia del mes y la
// simulación con Convenio (tienda/lib/convenio.js; el día 2 de cada mes el servidor lo analiza solo y avisa por push).
// Todo pasa por tienda/api/ml.js (action=facturas | factura-pdf | facturar | convenio), que vuelve a chequear que sea dueño.

const API = 'https://tienda.sbbarber.com.ar/api/ml';
// Tope anual de la categoría más alta del monotributo (K). Lo actualiza ARCA cada semestre: revisarlo en
// https://www.arca.gob.ar/monotributo/categorias.asp y cambiarlo acá.
const TOPE_MONOTRIBUTO = 108000000; // aproximado
let auth = null;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = id => document.getElementById(id);
const plata = n => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR');
const nroC = (pv, n) => `${String(pv).padStart(5, '0')}-${String(n).padStart(8, '0')}`;
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

export function initFacturas(c) {
    auth = c.auth;
    if ($('facturas-modal')) return;
    const m = document.createElement('div');
    m.id = 'facturas-modal';
    m.className = 'fixed inset-0 bg-black/75 backdrop-blur-md z-[80] hidden flex-col justify-end md:justify-center';
    m.innerHTML = `
      <div class="glass-modal md:rounded-3xl md:max-w-lg md:mx-auto w-full border-t md:border border-white/10 pt-3 pb-8 px-5 shadow-2xl rounded-t-3xl max-h-[90vh] flex flex-col">
        <div class="w-10 h-1 bg-white/20 rounded-full mx-auto mb-5 md:hidden flex-shrink-0"></div>
        <div class="flex justify-between items-center mb-4 flex-shrink-0">
          <div class="min-w-0">
            <h2 class="text-xl font-extrabold text-white tracking-tight">Facturas ARCA</h2>
            <p id="fa-sub" class="text-[11px] text-gray-500 mt-0.5 truncate">Ventas de MercadoLibre</p>
          </div>
          <button type="button" data-fa="cerrar" class="w-9 h-9 rounded-full bg-white/10 flex items-center justify-center text-gray-400 hover:bg-white/15 transition active:scale-90 flex-shrink-0" aria-label="Cerrar">
            <i class="fas fa-times text-sm"></i>
          </button>
        </div>
        <div id="fa-cuerpo" class="overflow-y-auto flex-1 space-y-4 -mx-1 px-1"></div>
      </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', e => {
        if (e.target === m) return cerrar();
        const b = e.target.closest('[data-fa]');
        if (!b) return;
        if (b.dataset.fa === 'cerrar') cerrar();
        else if (b.dataset.fa === 'pdf') verPdf(b.dataset.id, b.dataset.nc === '1', b);
        else if (b.dataset.fa === 'reintentar') facturar(b.dataset.orden, b);
        else if (b.dataset.fa === 'subidas') reintentarSubidas(b);
        else if (b.dataset.fa === 'convenio') cargarConvenio(b.dataset.mes);
    });
    m.addEventListener('submit', e => {
        e.preventDefault();
        if (e.target.id === 'fa-form') facturar(e.target.elements.orden.value, e.target.querySelector('button'));
    });
}

export function abrirFacturas() {
    const m = $('facturas-modal');
    m.classList.remove('hidden'); m.classList.add('flex');
    cargar();
}
function cerrar() { const m = $('facturas-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }

async function pedir(qs, opciones = {}) {
    const token = await auth.currentUser.getIdToken();
    const r = await fetch(`${API}?${qs}`, { ...opciones, headers: { Authorization: `Bearer ${token}`, ...(opciones.body ? { 'Content-Type': 'application/json' } : {}) } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Error ${r.status}`);
    return r;
}

async function cargar() {
    const cuerpo = $('fa-cuerpo');
    cuerpo.innerHTML = '<p class="text-sm text-gray-500 py-6 text-center"><i class="fas fa-circle-notch fa-spin mr-2"></i>Cargando…</p>';
    try {
        const d = await (await pedir('action=facturas')).json();
        $('fa-sub').textContent = !d.configurada ? 'Falta configurar ARCA en Vercel'
            : `${d.produccion ? 'ARCA real' : 'Homologación (pruebas)'}${d.desde ? ` · desde ${d.desde.split('-').reverse().join('/')}` : ''}`;
        const sinSubir = d.facturas.filter(f => f.estado === 'emitida' && !f.homologacion && f.mlSubida && !f.mlSubida.ok).length;
        cuerpo.innerHTML = resumen(d) + bloqueConvenio() + formulario() + (sinSubir ? botonSubidas(sinSubir) : '') + lista(d.facturas);
    } catch (e) {
        cuerpo.innerHTML = `<p class="text-sm text-red-400 py-6 text-center">${esc(e.message)}</p>`;
    }
}

// Últimos 12 meses (incluido el actual) contra el tope anual
function resumen(d) {
    const hoy = new Date();
    const meses = [];
    for (let i = 11; i >= 0; i--) {
        const f = new Date(hoy.getFullYear(), hoy.getMonth() - i, 1);
        const k = `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, '0')}`;
        meses.push({ k, nombre: MESES[f.getMonth()], total: Number(d.meses?.[k]) || 0 });
    }
    const anual = meses.reduce((t, m) => t + m.total, 0);
    const max = Math.max(1, ...meses.map(m => m.total));
    const pct = Math.min(100, anual / TOPE_MONOTRIBUTO * 100);
    const barras = meses.map(m => `
        <div class="flex-1 flex flex-col items-center gap-1 min-w-0" title="${esc(m.nombre)}: ${plata(m.total)}">
          <div class="w-full bg-white/5 rounded-sm flex items-end h-14"><div class="w-full bg-white/70 rounded-sm" style="height:${Math.round(m.total / max * 100)}%"></div></div>
          <span class="text-[9px] text-gray-500">${m.nombre}</span>
        </div>`).join('');
    return `
      <div class="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
        <div class="flex justify-between items-baseline">
          <span class="text-[11px] uppercase tracking-wider text-gray-500 font-bold">Este mes</span>
          <span class="text-lg font-extrabold text-white">${plata(meses[11].total)}</span>
        </div>
        <div class="flex gap-1 mt-3">${barras}</div>
        <div class="mt-4 flex justify-between text-[11px] text-gray-400"><span>Últimos 12 meses (solo ML automático)</span><span class="font-bold text-white">${plata(anual)}</span></div>
        <div class="mt-1.5 h-1.5 rounded-full bg-white/10 overflow-hidden"><div class="h-full rounded-full ${pct > 80 ? 'bg-red-400' : 'bg-white/70'}" style="width:${pct}%"></div></div>
        <p class="mt-1.5 text-[10px] text-gray-500">${pct.toFixed(1)}% del tope aproximado de la categoría K (~${plata(TOPE_MONOTRIBUTO)} al año, revisalo en ARCA). Sumale lo que facturás a mano (cortes) para ver el total.</p>
      </div>`;
}

function formulario() {
    return `
      <form id="fa-form" class="flex gap-2">
        <input name="orden" inputmode="numeric" autocomplete="off" placeholder="Facturar venta de ML (n° de venta)" class="flex-1 min-w-0 bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-white/30">
        <button class="px-4 rounded-xl bg-white text-black text-sm font-bold active:scale-95 transition">Facturar</button>
      </form>`;
}

function botonSubidas(n) {
    return `
      <button type="button" data-fa="subidas" class="w-full px-4 py-2.5 rounded-xl border border-yellow-500/30 bg-yellow-500/10 text-yellow-300 text-sm font-bold active:scale-95 transition">
        <i class="fas fa-cloud-arrow-up mr-2"></i>Reintentar subir ${n} ${n === 1 ? 'factura' : 'facturas'} a ML
      </button>`;
}

async function reintentarSubidas(boton) {
    boton.disabled = true;
    try {
        const r = await (await pedir('action=facturar', { method: 'POST', body: JSON.stringify({ subidas: true }) })).json();
        alert(r.fallaron ? `Se subieron ${r.subidas} y fallaron ${r.fallaron}.\n${r.error || ''}` : `Se subieron ${r.subidas} facturas a ML.`);
    } catch (e) {
        alert(e.message);
    }
    cargar();
}

function lista(facturas) {
    if (!facturas.length) return '<p class="text-sm text-gray-500 py-4 text-center">Todavía no hay facturas.</p>';
    return `<div class="space-y-2">${facturas.map(fila).join('')}</div>`;
}

function fila(f) {
    const titulo = f.items.map(i => `${i.cantidad > 1 ? i.cantidad + '× ' : ''}${i.titulo}`).join(', ') || 'Venta ML';
    const fecha = f.fecha ? f.fecha.split('-').reverse().slice(0, 2).join('/') : '';
    const chip = (txt, cls) => `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${cls}">${txt}</span>`;
    let estado, acciones = '';
    if (f.estado === 'emitida' || f.estado === 'anulada') {
        estado = chip(`C ${nroC(f.ptoVta, f.nro)}`, 'bg-white/10 text-white');
        acciones = `<button type="button" data-fa="pdf" data-id="${esc(f.id)}" class="text-xs font-bold text-gray-300 hover:text-white"><i class="fas fa-file-pdf mr-1"></i>PDF</button>`;
        if (f.estado === 'anulada') {
            estado += ' ' + chip(`NC ${nroC(f.ptoVta, f.nc?.nro)}`, 'bg-red-500/15 text-red-300');
            acciones += `<button type="button" data-fa="pdf" data-nc="1" data-id="${esc(f.id)}" class="text-xs font-bold text-gray-300 hover:text-white ml-3"><i class="fas fa-file-pdf mr-1"></i>NC</button>`;
        } else if (f.nc?.error) {
            estado += ' ' + chip('Cancelada: falta la NC', 'bg-red-500/15 text-red-300');
        }
        if (f.mlSubida && !f.mlSubida.ok) estado += ' ' + chip('No se subió a ML', 'bg-yellow-500/15 text-yellow-300');
        if (f.homologacion) estado += ' ' + chip('Prueba', 'bg-yellow-500/15 text-yellow-300');
    } else if (f.estado === 'emitiendo') {
        estado = chip('Emitiendo…', 'bg-white/10 text-gray-300');
    } else {
        estado = chip('Error', 'bg-red-500/15 text-red-300');
        acciones = `<button type="button" data-fa="reintentar" data-orden="${esc(f.orderId)}" class="text-xs font-bold text-gray-300 hover:text-white"><i class="fas fa-rotate-right mr-1"></i>Reintentar</button>`;
    }
    const error = f.estado === 'error' ? f.error : f.nc?.error || (f.mlSubida && !f.mlSubida.ok ? f.mlSubida.error : null);
    return `
      <div class="rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3">
        <div class="flex justify-between gap-3">
          <p class="text-sm text-white font-semibold truncate min-w-0">${esc(titulo)}</p>
          <p class="text-sm font-extrabold text-white flex-shrink-0">${plata(f.total)}</p>
        </div>
        <p class="text-[11px] text-gray-500 mt-0.5 truncate">${esc(fecha)} · venta ${esc(f.orderId)}${f.receptor ? ' · ' + esc(f.receptor) : ''}</p>
        <div class="flex flex-wrap items-center gap-1.5 mt-2">${estado}<span class="flex-1"></span>${acciones}</div>
        ${error ? `<p class="text-[11px] text-red-300/80 mt-1.5 break-words">${esc(error)}</p>` : ''}
      </div>`;
}

async function verPdf(id, nc, boton) {
    // Se abre la pestaña antes del fetch: si no, el navegador del celu la bloquea por no venir directo del toque
    const ventana = window.open('', '_blank');
    boton.disabled = true;
    try {
        const blob = await (await pedir(`action=factura-pdf&id=${encodeURIComponent(id)}${nc ? '&nc=1' : ''}`)).blob();
        const url = URL.createObjectURL(blob);
        if (ventana) ventana.location.href = url; else window.location.href = url;
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
        ventana?.close();
        alert(e.message);
    } finally { boton.disabled = false; }
}

async function facturar(orden, boton) {
    orden = String(orden || '').replace(/\D/g, '');
    if (!orden) return alert('Poné el número de venta de MercadoLibre');
    if (!confirm(`¿Facturar la venta ${orden} en ARCA?`)) return;
    boton.disabled = true;
    try {
        const r = await (await pedir('action=facturar', { method: 'POST', body: JSON.stringify({ orderId: orden }) })).json();
        if (r.error) alert(r.error);
        else if (r.omitida) alert(r.omitida);
        else if (r.ya) alert(r.ya === 'emitida' ? 'Esa venta ya estaba facturada' : `Esa venta está ${r.ya}`);
        cargar();
    } catch (e) {
        alert(e.message);
        boton.disabled = false;
    }
}

// ---------- Convenio Multilateral ----------
const mesClave = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const nombreMes = k => { const [a, m] = k.split('-').map(Number); return `${MESES[m - 1]} ${a}`; };
const correrMes = (k, n) => { const [a, m] = k.split('-').map(Number); return mesClave(new Date(a, m - 1 + n, 1)); };

function bloqueConvenio() {
    const hoy = new Date();
    const anterior = mesClave(new Date(hoy.getFullYear(), hoy.getMonth() - 1, 1));
    return `
      <div id="fa-convenio" class="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
        <div class="flex justify-between items-center gap-3">
          <div class="min-w-0">
            <p class="text-sm font-bold text-white">¿Me conviene el Convenio Multilateral?</p>
            <p class="text-[11px] text-gray-500 mt-0.5">Ventas de ML y retenciones de IIBB por provincia</p>
          </div>
          <button type="button" data-fa="convenio" data-mes="${anterior}" class="px-3 py-2 rounded-xl bg-white text-black text-xs font-bold active:scale-95 transition flex-shrink-0">Analizar</button>
        </div>
      </div>`;
}

async function cargarConvenio(mes) {
    const caja = $('fa-convenio');
    caja.innerHTML = `<p class="text-sm text-gray-500 py-4 text-center"><i class="fas fa-circle-notch fa-spin mr-2"></i>Analizando ${esc(nombreMes(mes))}… (la primera vez tarda)</p>`;
    try {
        const d = await (await pedir(`action=convenio&mes=${encodeURIComponent(mes)}`)).json();
        caja.innerHTML = vistaConvenio(d.reporte, d.historial);
    } catch (e) {
        caja.innerHTML = `<p class="text-sm text-red-400 py-4 text-center">${esc(e.message)}</p>
          <button type="button" data-fa="convenio" data-mes="${esc(mes)}" class="w-full text-xs font-bold text-gray-300 py-2">Reintentar</button>`;
    }
}

function vistaConvenio(r, historial) {
    const actual = mesClave(new Date());
    const nav = `
      <div class="flex items-center justify-between mb-3">
        <button type="button" data-fa="convenio" data-mes="${correrMes(r.mes, -1)}" class="w-8 h-8 rounded-full bg-white/10 text-gray-300 active:scale-90" aria-label="Mes anterior"><i class="fas fa-chevron-left text-xs"></i></button>
        <p class="text-sm font-bold text-white capitalize">${esc(nombreMes(r.mes))}${r.mes === actual ? ' <span class="text-[10px] text-gray-500 font-normal">(en curso)</span>' : ''}</p>
        <button type="button" data-fa="convenio" data-mes="${correrMes(r.mes, 1)}" ${r.mes >= actual ? 'disabled' : ''} class="w-8 h-8 rounded-full bg-white/10 text-gray-300 active:scale-90 disabled:opacity-30" aria-label="Mes siguiente"><i class="fas fa-chevron-right text-xs"></i></button>
      </div>`;
    if (!r.cantidad) return nav + '<p class="text-sm text-gray-500 py-3 text-center">No hubo ventas de ML ese mes.</p>';

    const v = {
        no: ['No conviene', 'Hoy pagás menos sin Convenio.', 'bg-white/10 text-white'],
        quizas: ['Quizás', 'Conviene solo si al inscribirte ML te retiene menos.', 'bg-yellow-500/15 text-yellow-300'],
        si: ['Conviene', 'Aun con las retenciones de hoy pagarías menos.', 'bg-green-500/15 text-green-300'],
    }[r.veredicto];
    const aviso = r.faltan || r.sinDatoPago
        ? `<p class="text-[11px] text-yellow-300/90 mb-2">Faltan datos de ${r.faltan + r.sinDatoPago} ventas: tocá el mes de nuevo para completar.</p>` : '';
    const caja = (t, n, sub = '') => `<div class="rounded-xl bg-white/5 px-3 py-2"><p class="text-[10px] uppercase tracking-wider text-gray-500 font-bold">${t}</p><p class="text-base font-extrabold text-white">${n}</p>${sub ? `<p class="text-[10px] text-gray-500">${sub}</p>` : ''}</div>`;
    const filas = r.filas.map(f => `
        <tr class="border-t border-white/5">
          <td class="py-1.5 pr-2 text-gray-200 truncate max-w-[110px]">${esc(f.provincia)}</td>
          <td class="py-1.5 px-1 text-right text-gray-300">${plata(f.ventas)}</td>
          <td class="py-1.5 px-1 text-right text-gray-300">${plata(f.retenciones)}</td>
          <td class="py-1.5 pl-1 text-right text-white">${plata(f.impuesto)}<span class="block text-[9px] text-gray-500">${(f.coef * 100).toFixed(1)}% · ${f.alicuota}%</span></td>
        </tr>`).join('');
    const hist = historial.length ? `
        <div class="mt-4">
          <p class="text-[11px] uppercase tracking-wider text-gray-500 font-bold mb-1">Meses analizados</p>
          ${historial.map(h => `
            <div class="flex justify-between text-[11px] py-1 border-t border-white/5">
              <span class="text-gray-300 capitalize">${esc(nombreMes(h.mes))}</span>
              <span class="text-gray-400">hoy ${plata(h.hoy)} · con CM ${plata(h.optimista)}–${plata(h.pesimista)}</span>
            </div>`).join('')}
        </div>` : '';
    return nav + aviso + `
      <div class="flex items-center gap-2 mb-3"><span class="text-xs font-bold px-2.5 py-1 rounded-full ${v[2]}">${v[0]}</span><span class="text-[11px] text-gray-400">${v[1]}</span></div>
      <div class="grid grid-cols-2 gap-2">
        ${caja('Vendido en ML', plata(r.total), `${r.cantidad} ventas`)}
        ${caja('Te retuvieron', plata(r.retenciones), 'hoy se pierde (CABA exento)')}
        ${caja('Con Convenio', `${plata(r.optimista)}`, `a ${plata(r.pesimista)} si ML retiene igual`)}
        ${caja('Diferencia', plata(r.hoy - r.optimista), r.hoy - r.optimista > 0 ? 'ahorrarías (mejor caso)' : 'perderías')}
      </div>
      <div class="mt-3 overflow-x-auto">
        <table class="w-full text-[11px]">
          <thead><tr class="text-gray-500 text-left"><th class="font-bold pb-1">Provincia</th><th class="font-bold pb-1 text-right">Vendido</th><th class="font-bold pb-1 text-right">Retenido</th><th class="font-bold pb-1 text-right">IIBB con CM</th></tr></thead>
          <tbody>${filas}</tbody>
        </table>
      </div>
      <p class="mt-2 text-[10px] text-gray-500 leading-relaxed">Simulación del régimen general (art. 2): la base de cada provincia es 50% por lo que le vendiste y 50% por gastos (todos en CABA), por la alícuota aproximada de comercio minorista. "Con Convenio" incluye ${plata(r.contador)}/mes de contador y perder la exención de CABA. Es una estimación para decidir: confirmala con un contador antes de inscribirte. Te llega el análisis por notificación todos los lunes (y el cierre del mes a principio del siguiente).</p>
      ${hist}`;
}
