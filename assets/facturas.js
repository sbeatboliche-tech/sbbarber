// Pantalla "Facturas ARCA" de recepcionista (solo dueños de SB). Muestra las facturas que emite solo el servidor
// para cada venta de MercadoLibre (tienda/lib/arca.js), lo facturado por mes contra el tope del monotributo,
// y deja abrir el PDF, reintentar una que falló o facturar a mano una venta por su número.
// Todo pasa por tienda/api/ml.js (action=facturas | factura-pdf | facturar), que vuelve a chequear que sea dueño.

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
        cuerpo.innerHTML = resumen(d) + formulario() + (sinSubir ? botonSubidas(sinSubir) : '') + lista(d.facturas);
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
