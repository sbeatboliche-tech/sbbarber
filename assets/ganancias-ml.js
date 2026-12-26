// Pantalla "Ganancias ML" de recepcionista y anotar (solo dueños de SB): de cada venta de MercadoLibre, cuánto se
// facturó, cuánto se llevó ML (comisión, envío, impuestos/retenciones) y cuánto quedó de verdad (lo que deposita
// MercadoPago); con el costo de compra de cada producto, la ganancia. Arriba el desglose del total del mes.
// Datos: tienda/lib/gananciasML.js vía /api/ml?action=ganancias|costo (el servidor vuelve a chequear que sea dueño).

const API = 'https://tienda.sbbarber.com.ar/api/ml';
let auth = null;
let mes = null;          // 'YYYY-MM'
let datos = null;
let vista = 'ventas';    // 'ventas' | 'productos'

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = id => document.getElementById(id);
const plata = n => (n < 0 ? '−' : '') + '$' + Math.round(Math.abs(Number(n) || 0)).toLocaleString('es-AR');
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const mesActual = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit' }).format(new Date());
const nombreMes = m => { const [a, n] = m.split('-').map(Number); return `${MESES[n - 1]} ${a}`; };
const moverMes = (m, d) => { let [a, n] = m.split('-').map(Number); n += d; if (n < 1) { n = 12; a--; } if (n > 12) { n = 1; a++; } return `${a}-${String(n).padStart(2, '0')}`; };
const fechaCorta = f => f ? f.split('-').slice(1).reverse().join('/') : '';
const pct = (a, b) => b ? Math.round(a / b * 100) : 0;

export function initGananciasML(c) {
    auth = c.auth;
    revisarVentasPerdidas();
    if ($('gml-modal')) return;
    const m = document.createElement('div');
    m.id = 'gml-modal';
    m.className = 'fixed inset-0 bg-black/75 backdrop-blur-md z-[80] hidden flex-col justify-end md:justify-center';
    m.innerHTML = `
      <div class="bg-zinc-950 md:rounded-3xl md:max-w-lg md:mx-auto w-full border-t md:border border-white/10 pt-3 pb-8 px-5 shadow-2xl rounded-t-3xl max-h-[92vh] flex flex-col">
        <div class="w-10 h-1 bg-white/20 rounded-full mx-auto mb-5 md:hidden flex-shrink-0"></div>
        <div class="flex justify-between items-center mb-3 flex-shrink-0">
          <div class="min-w-0">
            <h2 class="text-xl font-extrabold text-white tracking-tight">Ganancias MercadoLibre</h2>
            <p class="text-[11px] text-gray-500 mt-0.5">Lo que facturaste y lo que realmente te quedó</p>
          </div>
          <button type="button" data-g="cerrar" class="w-9 h-9 rounded-full bg-white/10 flex items-center justify-center text-gray-400 hover:bg-white/15 transition active:scale-90 flex-shrink-0" aria-label="Cerrar">
            <i class="fas fa-times text-sm"></i>
          </button>
        </div>
        <div class="flex items-center justify-between mb-3 flex-shrink-0">
          <button type="button" data-g="mes" data-d="-1" class="w-9 h-9 rounded-xl bg-white/5 border border-white/10 text-gray-300 active:scale-90"><i class="fas fa-chevron-left text-xs"></i></button>
          <span id="gml-mes" class="text-sm font-bold text-white capitalize"></span>
          <button type="button" data-g="mes" data-d="1" class="w-9 h-9 rounded-xl bg-white/5 border border-white/10 text-gray-300 active:scale-90 disabled:opacity-30"><i class="fas fa-chevron-right text-xs"></i></button>
        </div>
        <div id="gml-cuerpo" class="overflow-y-auto flex-1 space-y-4 -mx-1 px-1"></div>
      </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', e => {
        if (e.target === m) return cerrar();
        const b = e.target.closest('[data-g]');
        if (!b) return;
        const a = b.dataset.g;
        if (a === 'cerrar') cerrar();
        else if (a === 'mes') { mes = moverMes(mes, Number(b.dataset.d)); cargar(); }
        else if (a === 'vista') { vista = b.dataset.v; pintar(); }
        else if (a === 'recargar') cargar();
        else if (a === 'costo') editarCosto(b);
    });
    m.addEventListener('submit', e => {
        e.preventDefault();
        if (e.target.dataset.costo) guardarCosto(e.target);
    });
}

export function abrirGananciasML() {
    mes = mes || mesActual();
    const m = $('gml-modal');
    m.classList.remove('hidden'); m.classList.add('flex');
    cargar();
}
function cerrar() { const m = $('gml-modal'); m.classList.add('hidden'); m.classList.remove('flex'); }

// Si el aviso de ML de una venta se perdió (o se cortó), la venta no entra a ventas_productos ni descuenta stock.
// Con la app abierta (cada 20 min; si falló, cada 5) el servidor busca las ventas pagadas de los últimos 3 días sin registrar y
// las pasa por el mismo proceso del webhook (/api/ml?action=auditar&reparar=1; idempotente). El listener trae las filas.
// Si no se puede revisar, o quedan ventas sin registrar, se avisa en pantalla: antes fallaba en silencio (22/12/2026).
let revisionTimer = null;
function avisoVentasML(texto) {
    let a = $('gml-aviso');
    if (!texto) { a?.remove(); return; }
    if (!a) {
        a = document.createElement('div');
        a.id = 'gml-aviso';
        a.setAttribute('role', 'alert');
        a.className = 'fixed left-3 right-3 bottom-3 md:left-auto md:max-w-sm z-[90] bg-red-950 border border-red-500/60 text-red-100 text-xs font-semibold rounded-2xl px-4 py-3 shadow-2xl flex gap-3 items-start';
        a.innerHTML = '<i class="fas fa-triangle-exclamation text-red-400 mt-0.5"></i><span class="flex-1"></span><button type="button" aria-label="Cerrar aviso" class="text-red-300 px-1"><i class="fas fa-times"></i></button>';
        a.querySelector('button').onclick = () => a.remove();
        document.body.appendChild(a);
    }
    a.querySelector('span').textContent = texto;
}
async function revisarVentasPerdidas() {
    if (!revisionTimer) revisionTimer = setInterval(revisarVentasPerdidas, 5 * 60 * 1000);
    try {
        const ultima = Number(localStorage.getItem('sb_ml_auditar') || 0);
        if (Date.now() - ultima < 20 * 60 * 1000) return;
        localStorage.setItem('sb_ml_auditar', String(Date.now()));
        for (let i = 0; i < 20 && !auth?.currentUser; i++) await new Promise(r => setTimeout(r, 500));
        if (!auth?.currentUser) return;
        const r = await pedir('action=auditar&reparar=1&dias=3', {});
        const n = (r.faltan || []).filter(f => f.reparada).length;
        if (n) console.log('Ventas de ML recuperadas:', n);
        avisoVentasML(r.pendientes ? `Hay ${r.pendientes} venta${r.pendientes > 1 ? 's' : ''} de MercadoLibre sin registrar. Se reintenta solo en unos minutos.` : '');
        if (!r.pendientes && r.canceladasPendientes) avisoVentasML(`Hay ${r.canceladasPendientes} venta${r.canceladasPendientes > 1 ? 's canceladas' : ' cancelada'} en MercadoLibre que acá todavía cuenta${r.canceladasPendientes > 1 ? 'n' : ''}. Se reintenta solo en unos minutos.`);
        if (r.pendientes || r.canceladasPendientes) localStorage.setItem('sb_ml_auditar', String(Date.now() - 15 * 60 * 1000));
    } catch (e) {
        console.warn('Revisar ventas ML:', e.message);
        localStorage.setItem('sb_ml_auditar', String(Date.now() - 15 * 60 * 1000));   // reintenta en 5 min, no en 20
        avisoVentasML(/RESOURCE_EXHAUSTED|quota/i.test(e.message)
            ? 'Firebase llegó al límite de lecturas de hoy: las ventas de MercadoLibre pueden no estar contándose. El límite se reinicia a la madrugada y las que falten se cargan solas.'
            : 'No se pudo revisar si faltan ventas de MercadoLibre. Se reintenta en 5 minutos.');
    }
}

async function pedir(qs, body) {
    const token = await auth.currentUser.getIdToken();
    const r = await fetch(`${API}?${qs}`, body
        ? { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Error ${r.status}`);
    return r.json();
}

async function cargar() {
    $('gml-mes').textContent = nombreMes(mes);
    $('gml-modal').querySelector('[data-d="1"]').disabled = mes >= mesActual();
    const cuerpo = $('gml-cuerpo');
    cuerpo.innerHTML = '<p class="text-sm text-gray-500 py-6 text-center"><i class="fas fa-circle-notch fa-spin mr-2"></i>Calculando… (la primera vez de cada mes tarda un poco: se consulta cada venta en MercadoPago)</p>';
    const pedido = mes;
    try {
        const d = await pedir(`action=ganancias&mes=${mes}`);
        if (pedido !== mes) return;
        datos = d;
        pintar();
    } catch (e) {
        cuerpo.innerHTML = `<p class="text-sm text-red-400 py-6 text-center">No se pudo cargar: ${esc(e.message)}</p>
          <button type="button" data-g="recargar" class="w-full p-3 rounded-xl bg-white/5 border border-white/10 text-sm font-bold text-white">Reintentar</button>`;
    }
}

// Renglón del desglose: etiqueta a la izquierda, monto a la derecha
const renglon = (txt, monto, clase = 'text-gray-300', extra = '') =>
    `<div class="flex justify-between items-baseline gap-3 ${extra}"><span class="${clase}">${txt}</span><span class="${clase} tabular-nums">${monto}</span></div>`;

function desgloseTotal(t) {
    const c = t.cargos;
    const descontado = c.comision + c.envio + c.impuestos + c.otros;
    const conNeto = t.facturado - (t.sinNetoFacturado || 0);
    return `<div class="rounded-2xl border border-white/10 bg-white/[.03] p-4 text-sm space-y-1.5">
        <div class="flex justify-between items-center mb-2">
          <span class="text-[11px] font-bold uppercase tracking-wider text-gray-500">Desglose del total</span>
          <span class="text-[11px] text-gray-500">${t.ventas} venta${t.ventas === 1 ? '' : 's'} · ${t.unidades} u.</span>
        </div>
        ${renglon('Facturado', plata(t.facturado), 'text-white font-bold')}
        ${renglon('Comisión de MercadoLibre', '−' + plata(c.comision), 'text-red-300')}
        ${c.envio ? renglon('Envíos a tu cargo', '−' + plata(c.envio), 'text-red-300') : ''}
        ${renglon('Impuestos y retenciones', '−' + plata(c.impuestos), 'text-red-300')}
        ${c.otros ? renglon('Otros cargos de MP', '−' + plata(c.otros), 'text-red-300') : ''}
        ${renglon('Te quedó (lo que deposita MP)', plata(t.neto), 'text-emerald-300 font-extrabold text-base', 'pt-2 mt-1 border-t border-white/10')}
        <p class="text-[11px] text-gray-500">ML se llevó ${plata(descontado)}: te quedás con el ${pct(t.neto, conNeto)}% de lo facturado.</p>
        ${t.flex?.envios ? `
          <div class="pt-2 mt-1 border-t border-white/10 text-[11px] font-bold uppercase tracking-wider text-gray-500">Envíos Flex (${t.flex.envios})</div>
          ${renglon('ML te pagó por los envíos', plata(t.flex.pagaML), 'text-gray-300')}
          ${renglon('Le pagás a la logística', '−' + plata(t.flex.logistica), 'text-red-300')}
          ${renglon('Ganancia de los envíos', plata(t.flex.diferencia), (t.flex.diferencia >= 0 ? 'text-emerald-300' : 'text-red-400') + ' font-bold')}
          ${t.flex.sinTarifa ? `<p class="text-[11px] text-amber-400/80">${t.flex.sinTarifa} envío${t.flex.sinTarifa === 1 ? '' : 's'} en "Sin zona": no suman (asignales zona en Paquetes Flex).</p>` : ''}` : ''}
        ${t.despacho?.paquetes ? `
          <div class="pt-2 mt-1 border-t border-white/10 text-[11px] font-bold uppercase tracking-wider text-gray-500">Despachos (${t.despacho.paquetes})</div>
          ${renglon('Embalaje (etiqueta + bolsa)', '−' + plata(t.despacho.empaque), 'text-red-300')}
          ${t.despacho.puntos ? renglon(`Punto de despacho (${t.despacho.puntos} × ${plata(PUNTO_DESPACHO)})`, '+' + plata(t.despacho.punto), 'text-emerald-300') : ''}` : ''}
        ${t.costo || t.ganancia ? `
          ${renglon('Costo de los productos', '−' + plata(t.costo), 'text-amber-300', 'pt-2 mt-1 border-t border-white/10')}
          ${t.flex?.diferencia && t.gananciaProductos != null ? `
            ${renglon('Ganancia de los productos', plata(t.gananciaProductos), 'text-gray-300')}
            ${renglon('+ Ganancia de los envíos Flex', plata(t.flex.diferencia), 'text-gray-300')}
            ${t.despacho?.paquetes ? renglon('+ Punto de despacho − embalaje', plata((t.despacho.punto || 0) - (t.despacho.empaque || 0)), 'text-gray-300') : ''}` : ''}
          ${renglon(t.flex?.diferencia ? 'Ganancia total (productos + Flex)' : 'Ganancia', plata(t.ganancia), (t.ganancia >= 0 ? 'text-emerald-300' : 'text-red-400') + ' font-extrabold text-base')}` : ''}
        ${t.sinCosto ? `<p class="text-[11px] text-amber-400/80">${t.sinCosto} venta${t.sinCosto === 1 ? '' : 's'} sin costo cargado: no entran en la ganancia. Cargalo en "Por producto".</p>` : ''}
        ${t.sinNeto ? `<p class="text-[11px] text-gray-500">${t.sinNeto} venta${t.sinNeto === 1 ? '' : 's'} todavía sin datos de MercadoPago (no suman en lo que te quedó).</p>` : ''}
    </div>`;
}

function tarjetaVenta(v) {
    const c = v.cargos;
    const items = v.items.map(i => `${i.cantidad > 1 ? i.cantidad + '× ' : ''}${esc(i.nombre)}`).join(' + ');
    const cargos = v.neto == null ? '' : [
        c.comision ? `Comisión ML −${plata(c.comision)}` : '',
        c.envio ? `Envío −${plata(c.envio)}` : '',
        c.impuestos ? `Impuestos −${plata(c.impuestos)}` : '',
        c.otros ? `Otros −${plata(c.otros)}` : ''
    ].filter(Boolean);
    return `<div class="rounded-xl border border-white/10 bg-black/30 p-3">
        <div class="flex justify-between gap-3">
          <div class="min-w-0">
            <div class="text-xs font-bold text-white">${items}</div>
            <div class="text-[10px] text-gray-500">${fechaCorta(v.fecha)}${v.orden ? ` · #${esc(v.orden)}` : ''}</div>
          </div>
          <div class="text-right flex-shrink-0">
            <div class="text-[10px] text-gray-500">Facturado</div>
            <div class="text-sm font-bold text-white tabular-nums">${plata(v.facturado)}</div>
          </div>
        </div>
        ${v.neto == null ? '<p class="text-[11px] text-gray-500 mt-2">Sin datos de MercadoPago todavía</p>' : `
        <div class="mt-2 pt-2 border-t border-white/5 text-[11px] space-y-0.5">
          ${cargos.map(t => `<div class="text-red-300/90">${t}</div>`).join('')}
          ${renglon('Recibiste', `${plata(v.neto)} <span class="text-gray-500 font-normal">(${pct(v.neto, v.facturado)}%)</span>`, 'text-emerald-300 font-bold text-xs')}
          ${v.flex ? (v.flex.diferencia == null
            ? `<div class="text-amber-400/80">Flex ${esc(v.flex.zona)}: sin tarifa</div>`
            : renglon(v.flex.gratis ? `Flex ${esc(v.flex.zona)} con envío gratis: bonificación ML ${plata(v.flex.pagaML)} − moto ${plata(v.flex.logistica)}` : `Flex ${esc(v.flex.zona)}: ML ${plata(v.flex.pagaML)} − logística ${plata(v.flex.logistica)}`, (v.flex.diferencia >= 0 ? '+' : '') + plata(v.flex.diferencia), v.flex.diferencia >= 0 ? 'text-emerald-300' : 'text-red-400')) : ''}
          ${v.despacho ? renglon('Embalaje', '−' + plata(v.despacho.empaque), 'text-red-300/90') : ''}
          ${v.despacho?.punto ? renglon('Punto de despacho', '+' + plata(v.despacho.punto), 'text-emerald-300') : ''}
          ${v.costo ? renglon('Costo de los productos', '−' + plata(v.costo), 'text-amber-300') : ''}
          ${v.ganancia != null && (v.costo || v.flex) ? renglon('Ganancia', plata(v.ganancia), (v.ganancia >= 0 ? 'text-emerald-300' : 'text-red-400') + ' font-bold text-xs') : ''}
        </div>`}
    </div>`;
}

function tarjetaProducto(p) {
    const costoBtn = p.productoId
        ? `<button type="button" data-g="costo" data-id="${esc(p.productoId)}" data-costo="${p.costoActual ?? ''}" class="text-[11px] font-bold px-2 py-1 rounded-md border ${p.costoActual == null ? 'border-amber-500/40 text-amber-300' : 'border-white/15 text-gray-300'}">${p.costoActual == null ? '+ Cargar costo' : `Costo c/u ${plata(p.costoActual)}`}</button>`
        : '<span class="text-[10px] text-gray-500">Enlazá la publicación a un producto para cargarle el costo</span>';
    return `<div class="rounded-xl border border-white/10 bg-black/30 p-3 text-[11px]">
        <div class="flex justify-between gap-3 mb-1.5">
          <div class="text-xs font-bold text-white min-w-0">${esc(p.nombre)} <span class="text-gray-500 font-normal">× ${p.unidades}</span></div>
          <div data-caja-costo class="flex-shrink-0">${costoBtn}</div>
        </div>
        ${renglon('Facturado', plata(p.facturado))}
        ${renglon('Te quedó (MP)', plata(p.neto), 'text-emerald-300')}
        ${p.costo ? renglon('Costo', '−' + plata(p.costo), 'text-amber-300') : ''}
        ${p.costo ? renglon('Ganancia', plata(p.ganancia), (p.ganancia >= 0 ? 'text-emerald-300' : 'text-red-400') + ' font-bold') : ''}
        ${p.sinNeto ? `<div class="text-gray-500">${p.sinNeto} sin datos de MP</div>` : ''}
    </div>`;
}

function pintar() {
    const d = datos;
    const cuerpo = $('gml-cuerpo');
    if (!d.ventas.length) {
        cuerpo.innerHTML = '<p class="text-sm text-gray-500 py-8 text-center">No hubo ventas de MercadoLibre este mes.</p>';
        return;
    }
    d.totales.sinNetoFacturado = d.ventas.filter(v => v.neto == null).reduce((t, v) => t + v.facturado, 0);
    const tab = (v, txt) => `<button type="button" data-g="vista" data-v="${v}" class="flex-1 py-2 rounded-lg text-xs font-bold transition ${vista === v ? 'bg-white text-black' : 'text-gray-400'}">${txt}</button>`;
    cuerpo.innerHTML = `
        ${d.faltan ? `<div class="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200 flex justify-between items-center gap-3">
            <span>Faltan consultar ${d.faltan} venta${d.faltan === 1 ? '' : 's'} en MercadoPago.</span>
            <button type="button" data-g="recargar" class="font-bold underline flex-shrink-0">Seguir</button></div>` : ''}
        ${desgloseTotal(d.totales)}
        <div class="flex gap-1 p-1 rounded-xl bg-white/5 border border-white/10">${tab('ventas', 'Por venta')}${tab('productos', 'Por producto')}</div>
        <div class="space-y-2">${vista === 'ventas' ? d.ventas.map(tarjetaVenta).join('') : d.filas.map(tarjetaProducto).join('')}</div>
        <p class="text-[10px] text-gray-600 text-center">"Te quedó" es lo que MercadoPago deposita por la venta. Las retenciones de IIBB se pueden recuperar solo si estás en Convenio Multilateral (ver Facturas ARCA).</p>`;
}

function editarCosto(b) {
    const caja = b.closest('[data-caja-costo]');
    caja.innerHTML = `<form data-costo="${esc(b.dataset.id)}" class="flex items-center gap-1">
        <input name="costo" type="number" inputmode="decimal" min="0" step="any" value="${esc(b.dataset.costo)}" placeholder="Costo c/u" data-scan="nativo"
          class="w-24 px-2 py-1 rounded-md bg-black/60 border border-white/20 text-white text-xs outline-none focus:border-white/50">
        <button class="px-2 py-1 rounded-md bg-white text-black text-xs font-bold"><i class="fas fa-check"></i></button>
    </form>`;
    caja.querySelector('input').focus();
}

async function guardarCosto(form) {
    const btn = form.querySelector('button');
    const valor = form.elements.costo.value.trim();
    btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
    try {
        await pedir('action=costo', { productoId: form.dataset.costo, costo: valor === '' ? null : Number(valor) });
        await cargar();
    } catch (e) {
        alert('No se pudo guardar el costo: ' + e.message);
        btn.disabled = false; btn.innerHTML = '<i class="fas fa-check"></i>';
    }
}

// ---- Ganancia en "Ventas del día" (recepcionista y anotar; cada app decide si es dueño) ----
// Va EN LUGAR del precio: ganancia = lo que deposita MP (mlNeto) + diferencia del envío Flex (mlFlex) − costo del producto.
// costoDe(productoId) → costo de compra actual (productos_barber.costo); la venta usa su costoUnit si lo tiene.
// Si la venta todavía no tiene mlNeto (entró antes de esto, o el webhook no pudo), se le pide al servidor que la
// calcule ya (/api/ml?action=neto); el listener de ventas trae el resultado. Si no se puede, queda "sin datos" con el
// motivo y se reintenta cada 5 min ("esperando ganancia", la venta se ve y se cuenta igual). Tocar la ganancia abre la pantalla con el desglose completo.
const netoPedido = new Map();   // orden → cuándo se pidió (se vuelve a pedir cada 5 min mientras falte)
const netoError = {};           // orden → motivo
const NETO_REINTENTO = 5 * 60 * 1000;
let netoCola = new Set(), netoTimer = null, netoEnviando = false, onNetoCambio = null;

export function alCambiarNetos(fn) { onNetoCambio = fn; }

function pedirNeto(orden) {
    if (!orden || !auth?.currentUser) return;
    if (netoPedido.has(orden) && Date.now() - netoPedido.get(orden) < NETO_REINTENTO) return;
    netoPedido.set(orden, Date.now()); netoCola.add(orden);
    clearTimeout(netoTimer);
    netoTimer = setTimeout(enviarNetos, 300);
}
async function enviarNetos() {
    if (netoEnviando || !netoCola.size) return;
    netoEnviando = true;
    const ordenes = [...netoCola].slice(0, 20);
    ordenes.forEach(o => netoCola.delete(o));
    try {
        const { resultados } = await pedir('action=neto', { ordenes });
        resultados.forEach(r => { if (r.ok) delete netoError[r.orden]; else netoError[r.orden] = r.error || 'Sin datos de MercadoPago'; });
    } catch (e) {
        ordenes.forEach(o => { netoError[o] = e.message; });
    }
    netoEnviando = false;
    onNetoCambio?.();
    if (netoCola.size) enviarNetos();
}

const CALCULO = 5;   // = CALCULO de tienda/lib/gananciasML.js: las ventas calculadas con otra versión se recalculan
// Fila de ML sin ganancia confiable: sin neto, de otra versión, o reciente sin comisión de ML (todavía no la informó).
// DIAS_COMISION = el de tienda/lib/gananciasML.js
const DIAS_COMISION = 4;
const faltaNeto = f => f.mlNeto == null || f.mlCalc !== CALCULO || (!(Number(f.mlCargos?.comision) > 0)
    && f.fecha >= new Date(Date.now() - DIAS_COMISION * 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }));

// Diferencia del envío Flex (igual que flexDe del servidor): lo que entró por el envío − la logística
function flexDe(v) {
    const f = v.mlFlex;
    if (!f || f.logistica == null || v.mlEnvioDe) return null;   // mlEnvioDe: el envío del carrito está en otra orden
    // envío gratis a nuestro cargo: ML no paga la tarifa Flex, solo una bonificación chica (lib/gananciasML.js)
    const paga = v.mlEnvioGratis ? (Number(v.mlEnvioCobrado) || 0) : Number(v.mlEnvioCobrado) > 0 ? Number(v.mlEnvioCobrado) : f.pagaML;
    return paga == null ? null : { zona: f.zona, pagaML: paga, logistica: f.logistica, diferencia: paga - f.logistica, gratis: !!v.mlEnvioGratis };
}
// Envío de la venta, una vez por orden (primera fila): embalaje (etiqueta $50 + bolsa $70) en todo lo que se despacha y
// $180 que ML paga por paquete despachado en nuestro punto de despacho (envíos de ML, no Flex). Datos del dueño (12/2026).
// Igual que envioDe de tienda/lib/gananciasML.js: cambiar en los dos.
const EMPAQUE = 120, PUNTO_DESPACHO = 180;
const SE_DESPACHA = ['self_service', 'xd_drop_off', 'cross_docking', 'drop_off'];
function envioDe(v) {
    if (!/^ml-\d+-0$/.test(v.id || '') || !SE_DESPACHA.includes(v.mlLogistica) || v.mlEnvioDe) return null;
    const punto = v.mlLogistica === 'self_service' ? 0 : PUNTO_DESPACHO;
    return { empaque: EMPAQUE, punto, neto: punto - EMPAQUE };
}
// Costo de compra de referencia por nombre (lo que dijo el dueño, 12/2026), para productos sin costo cargado a mano.
// Igual que COSTOS_REFERENCIA de tienda/lib/gananciasML.js: cambiar en los dos.
const COSTOS_REFERENCIA = [
    [/^(?=.*after\s*shave).*\blevel\b/i, 3350],   // Original Level (dueño, 23/12/2026); va antes: los Original Black salen 4.500
    [/after\s*shave/i, 4500],
    [/alfombra/i, 9500],
    [/spray/i, 4250],
    [/^(?!.*papel).*\bcapas?\b/i, 11900]   // capas de corte (no el "Papel cuello 5 capas")
];
// Costo de un producto del local para costoDe de recepcionista y anotar: el cargado a mano o, si no tiene, el de
// referencia por el nombre DEL PRODUCTO (como el servidor), no por el de la venta: las ventas viejas de ML se guardaron
// con el título de la publicación ("Desinfectante Everest", "After shave Original Celeste") y no coincidían.
export function costoDeProductoLocal(prod, nombreBase) {
    const c = prod?.costo;
    if (c != null && c !== '' && !isNaN(Number(c))) return Number(c);
    const nombre = String(prod?.name || nombreBase || '');
    return nombre ? COSTOS_REFERENCIA.find(([re]) => re.test(nombre))?.[1] ?? null : null;
}
// Costo fijo de un kit por el título de la publicación (dueño, 21/12/2026): Kit x3 aftershave = $13.500 en total,
// tengan el costo que tengan sus productos. Igual que COSTOS_KIT de tienda/lib/gananciasML.js: cambiar en los dos.
const COSTOS_KIT = [
    [/^(?=.*after\s*shave).*\blevel\b/i, 3, 10050],   // Level: 3 × 3.350
    [/after\s*shave/i, 3, 13500]
];
function costoFijoKit(titulo) {
    const t = String(titulo || ''), u = unidadesKit(t);
    return COSTOS_KIT.find(([re, n]) => n === u && re.test(t))?.[2] ?? null;
}
const costoRecien = {};   // productoId → costo recién cargado acá (hasta que llegue por el listener de productos)
function costoUnitDe(v, costoDe) {
    const fijo = v.canal === 'ml' ? costoFijoKit(v.mlTitulo) : null;   // enlazada: fila en unidades; sin enlazar: en kits
    if (fijo != null) return v.productoId ? fijo / unidadesKit(v.mlTitulo) : fijo;
    if (v.costoUnit != null) return Number(v.costoUnit);
    const c = v.productoId ? (costoRecien[v.productoId] ?? costoDe?.(v.productoId)) : null;
    if (c != null && c !== '' && !isNaN(Number(c))) return Number(c);
    const nombre = v.productoId ? (v.producto || '') : (v.mlTitulo || v.producto || '');   // enlazada: el nombre del producto del local
    const ref = COSTOS_REFERENCIA.find(([re]) => re.test(nombre))?.[1] ?? null;
    // Sin enlazar, el costo sale del título de la publicación: un "Kit x3 Aftershave" cuesta 3 aftershaves, no uno
    return ref == null ? null : ref * (v.productoId ? 1 : unidadesKit(nombre));
}

// Unidades que trae una publicación según su título ("Kit x3", "x 3 unidades", "Pack 3"); 1 si no dice.
// Igual que unidadesKit de tienda/lib/gananciasML.js: cambiar en los dos.
const MEDIDA = String.raw`(?!\s*(?:ml|cc|gr?|kg|lts?|l|cm|mm|m)\b)`;
export function unidadesKit(titulo) {
    const t = String(titulo || '');
    const m = t.match(new RegExp(String.raw`\b(?:x|por)\s*(\d{1,2})\b` + MEDIDA, 'i'))
        || t.match(/\b(\d{1,2})\s*(?:u|un|unid|unidades)\b/i)
        || t.match(new RegExp(String.raw`\b(?:kit|pack|combo)\s*(?:de\s*)?(\d{1,2})\b` + MEDIDA, 'i'));
    const n = m ? Number(m[1]) : 1;
    return n >= 2 && n <= 24 ? n : 1;
}

// Una venta de un kit de ML queda guardada como una fila por producto descontado (ml-{orden}-{i}, ml-{orden}-{i}-1…):
// en las listas se junta en UNA venta de la publicación, con su título, los kits vendidos, la ganancia de todo el kit
// y un solo envío Flex (que va en la primera fila). Las demás ventas pasan igual. Los totales dan lo mismo.
export function agruparKitsML(ventas) {
    const salida = [], grupos = {};
    for (const v of ventas) {
        const m = v.canal === 'ml' && String(v.id || '').match(/^(ml-\d+-\d+)(?:-\d+)?$/);
        if (!m) { salida.push(v); continue; }
        if (!grupos[m[1]]) salida.push(grupos[m[1]] = { __linea: m[1], filas: [] });
        grupos[m[1]].filas.push(v);
    }
    return agruparEnvios(salida.map(x => x.__linea ? unirKit(x.__linea, x.filas) : x));
}
// Carrito de ML: el comprador lleva varios productos, ML arma una orden por cada uno pero sale UN solo envío
// (mismo mlEnvioId). En las listas va como una sola venta: "3 productos · 1 envío: A + B + C", con un solo Flex.
function agruparEnvios(items) {
    const salida = [], grupos = {};
    for (const v of items) {
        const id = v.canal === 'ml' && (v.mlEnvioId || v.filasKit?.[0]?.mlEnvioId);
        if (!id) { salida.push(v); continue; }
        if (!grupos[id]) salida.push(grupos[id] = { __envio: id, items: [] });
        grupos[id].items.push(v);
    }
    return salida.map(x => x.__envio ? unirEnvio(x.items) : x);
}
function unirEnvio(items) {
    if (items.length < 2) return items[0];
    const lider = items.find(v => !v.mlEnvioDe && /^ml-\d+-0$/.test(v.id || '')) || items[0];
    const suma = c => items.reduce((t, v) => t + (Number(v[c]) || 0), 0);
    return {
        ...lider,
        producto: `${items.length} productos · 1 envío: ${items.map(v => v.producto).join(' + ')}`,
        cantidad: suma('cantidad'),
        total: suma('total'),
        mlNeto: items.every(v => v.mlNeto != null) ? suma('mlNeto') : null,
        mlCalc: items.every(v => v.mlCalc === CALCULO) ? CALCULO : null,
        mlFlex: lider.mlFlex || null,
        mlKit: false,
        mlEnvioGrupo: true,
        filasKit: items.flatMap(v => v.filasKit || [v])
    };
}
// Nombre corto del kit: "Kit x3 Aftershave" (unidades por kit + la palabra que comparten sus productos).
// Si los productos no comparten nombre (ej. aftershave + spray), queda el título de la publicación.
function nombreKit(filas, kits) {
    if (!filas.every(f => f.productoId)) return null;
    const unidades = Math.round(filas.reduce((t, f) => t + (Number(f.cantidad) || 0), 0) / (kits || 1));
    const palabras = filas.map(f => String(f.producto || '').trim().split(/\s+/)[0] || '');
    if (unidades < 2 || !palabras[0] || palabras.some(w => w.toLowerCase() !== palabras[0].toLowerCase())) return null;
    return `Kit x${unidades} ${palabras[0]}`;
}
function unirKit(linea, filas) {
    const base = filas.find(f => f.id === linea) || filas[0];
    const esKit = filas.length > 1 || base.mlKit || unidadesKit(base.mlTitulo) > 1;
    if (!esKit) return base;
    const suma = c => filas.reduce((t, f) => t + (Number(f[c]) || 0), 0);
    const u = unidadesKit(base.mlTitulo), c = Number(base.cantidad) || 1;
    const kits = base.mlCantidad != null ? Number(base.mlCantidad)
        : filas.length > 1 ? Math.min(...filas.map(f => Number(f.cantidad) || 1))
        : base.productoId && c % u === 0 ? c / u : c;
    return {
        ...base,
        producto: nombreKit(filas, kits) || base.mlTitulo || base.producto,
        cantidad: kits,
        total: suma('total'),
        mlNeto: filas.every(f => f.mlNeto != null) ? suma('mlNeto') : null,
        mlCalc: filas.every(f => f.mlCalc === CALCULO) ? CALCULO : null,
        mlFlex: filas.find(f => f.mlFlex)?.mlFlex || null,
        mlKit: true,
        filasKit: filas
    };
}

// Ganancia de la venta (número) o null si todavía no se puede saber (falta calcular o falta el costo)
export function gananciaValor(v, { costoDe } = {}) {
    if (v.filasKit) {   // kit agrupado: la suma de sus filas (cada producto con su costo; el Flex está en una sola)
        const gs = v.filasKit.map(f => gananciaValor(f, { costoDe }));
        return gs.some(g => g == null) ? null : gs.reduce((t, g) => t + g, 0);
    }
    if (v.canal !== 'ml' || faltaNeto(v)) return null;
    const cu = costoUnitDe(v, costoDe);
    if (cu == null) return null;
    return v.mlNeto - cu * (Number(v.cantidad) || 0) + (flexDe(v)?.diferencia || 0) + (envioDe(v)?.neto || 0);
}

// Ganancia de cualquier venta (para totales): ML como arriba; del local = lo cobrado − costo × cantidad.
// null si no se puede saber (sin costo, bebida, regalo, o ML todavía calculando).
export function gananciaVenta(v, { costoDe } = {}) {
    if (v.canal === 'ml') return gananciaValor(v, { costoDe });
    if (v.esRegalo || v.tipo === 'bebida') return null;
    const cu = costoUnitDe(v, costoDe);
    return cu == null ? null : (Number(v.total) || 0) - cu * (Number(v.cantidad) || 0);
}

// Venta del local (dueños): la ganancia chica al lado del precio, o "cargar costo" si el producto no tiene costo
export function gananciaLocal(v, { costoDe } = {}) {
    if (v.canal === 'ml' || v.esRegalo || v.tipo === 'bebida') return '';
    const g = gananciaVenta(v, { costoDe });
    if (g != null) return `<span class="text-[10px] font-bold ${g >= 0 ? 'text-emerald-400' : 'text-red-400'} tabular-nums" title="Ganancia (cobrado − costo)">${g >= 0 ? '+' : '−'}${plata(Math.abs(g))}</span>`;
    return v.productoId ? `<button type="button" data-cargar-costo data-id="${esc(v.productoId)}" data-nombre="${esc(v.producto || '')}" class="leading-tight">
        <span class="block text-[10px] font-bold text-amber-300 border border-amber-500/40 rounded-md px-1.5 py-0.5">cargar costo</span></button>` : '';
}

// Etiqueta FLEX (solo si el envío es Flex)
// Un envío por orden: va en la fila que tiene el Flex (o, si todavía no se anotó, en la primera de la orden)
// Flex de ML sin anotar todavía: la diferencia del envío se anota cuando el paquete sale, y eso solo lo revisa el
// servidor al abrir Paquetes Flex (ML no nos avisa de los envíos). Si en la lista hay una venta Flex sin su envío,
// se le pide al servidor que revise (él ya espera 3 min entre revisiones; acá, como mucho una cada 4 min).
let flexRevisadoEn = 0;
function revisarFlexPendiente() {
    if (!auth?.currentUser || Date.now() - flexRevisadoEn < 4 * 60 * 1000) return;
    flexRevisadoEn = Date.now();
    pedir('action=flex', {}).catch(e => console.warn('ML flex:', e.message));   // lo nuevo llega por el listener de ventas
}

export function etiquetaFlex(v) {
    if (v.mlEnvioDe) return '';   // carrito: el Flex va en la venta que lleva el envío
    if (v.canal === 'ml' && !v.mlFlex && v.mlLogistica === 'self_service' && /^ml-\d+-0$/.test(v.id || '')) revisarFlexPendiente();
    if (v.canal !== 'ml' || !(v.mlFlex || (v.mlLogistica === 'self_service' && /^ml-\d+-0$/.test(v.id || '')))) return '';
    const fx = flexDe(v);
    const titulo = !fx ? 'Envío Flex'
        : fx.gratis ? `Envío Flex ${fx.zona} con envío gratis a tu cargo: bonificación de ML ${plata(fx.pagaML)} − moto ${plata(fx.logistica)} = ${plata(fx.diferencia)}`
        : `Envío Flex ${fx.zona}: entra ${plata(fx.pagaML)} − logística ${plata(fx.logistica)} = ${plata(fx.diferencia)}`;
    return ` <span class="text-[9px] font-extrabold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 align-middle" title="${esc(titulo)}">FLEX${fx?.gratis ? ' GRATIS' : ''}${fx ? ` ${fx.diferencia >= 0 ? '+' : ''}${plata(fx.diferencia)}` : ''}</span>`;
}

// Costo de compra cargado desde la venta misma (sin ir a otra pantalla)
// itemId (sin productoId): publicación de ML sin enlazar; el costo es por cada una vendida (kit entero)
window.__cargarCostoML = (productoId, nombre, itemId) => {
    const viejo = document.getElementById('gml-costo'); if (viejo) viejo.remove();
    const f = document.createElement('div');
    f.id = 'gml-costo';
    f.className = 'fixed inset-0 z-[120] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4';
    f.innerHTML = `<form class="w-full sm:max-w-sm bg-zinc-950 border border-white/15 rounded-t-2xl sm:rounded-2xl p-5 space-y-3">
        <div><h3 class="text-base font-bold text-white">¿Cuánto te cuesta?</h3>
        <p class="text-xs text-gray-400">${esc(nombre)} — ${productoId ? 'lo que pagás por cada unidad' : 'lo que te cuesta cada una de esta publicación (si es un kit, el kit entero). Queda guardado para las próximas ventas'}. Con esto se calcula la ganancia de cada venta.</p></div>
        <input name="costo" type="number" inputmode="decimal" min="0" step="any" required placeholder="Costo por unidad" data-scan="nativo"
          class="w-full px-3 py-3 rounded-xl bg-black/60 border border-white/20 text-white text-lg outline-none focus:border-white/50">
        <p data-err class="text-xs text-red-400 hidden"></p>
        <div class="flex gap-2"><button type="button" data-cancelar class="flex-1 p-3 rounded-xl bg-white/5 border border-white/10 text-sm font-bold text-gray-300">Cancelar</button>
        <button class="flex-1 p-3 rounded-xl bg-white text-black text-sm font-bold">Guardar</button></div>
    </form>`;
    document.body.append(f);
    f.querySelector('input').focus();
    f.addEventListener('click', e => { if (e.target === f || e.target.closest('[data-cancelar]')) f.remove(); });
    f.querySelector('form').addEventListener('submit', async e => {
        e.preventDefault();
        const btn = e.target.querySelector('button:not([data-cancelar])');
        btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
        try {
            const costo = Number(e.target.elements.costo.value);
            const r = await pedir('action=costo', productoId ? { productoId, costo } : { itemId, costo });
            if (productoId) costoRecien[productoId] = r.costo;
            f.remove();
            onNetoCambio?.();
        } catch (err) {
            const p = f.querySelector('[data-err]'); p.textContent = 'No se pudo guardar: ' + err.message; p.classList.remove('hidden');
            btn.disabled = false; btn.textContent = 'Guardar';
        }
    });
};

// "cargar costo": id y nombre van en data-* (no armados dentro de un onclick, donde una comilla en el dato
// cerraría el string y correría como código). Un solo listener en captura: corta el clic antes de que llegue
// a la fila de la venta (lo que hacía el stopPropagation del onclick).
document.addEventListener('click', e => {
    const b = e.target.closest?.('[data-cargar-costo]');
    if (!b) return;
    e.stopPropagation(); e.preventDefault();
    const id = b.dataset.id || '', item = b.dataset.item || '';
    if (item && !id) { if (/^MLA\d+$/.test(item)) window.__cargarCostoML('', b.dataset.nombre || '', item); return; }
    if (!/^[\w-]{1,150}$/.test(id)) return;
    window.__cargarCostoML(id, b.dataset.nombre || '');
}, true);

// Venta de ML que todavía no tiene lo que cobra ML (mlNeto) o lo calculó otra versión: se muestra "calculando"
export function esperandoGanancia(v) {
    return v?.canal === 'ml' && (v.filasKit || [v]).some(faltaNeto);
}

// Pie de "Ventas del día" para los dueños: cuántas ventas hay y cuáles todavía no suman a "Total ganancias".
// ventas = ya agrupadas (agruparKitsML); gan = gananciaVenta de cada una, en el mismo orden.
export function notaVentasDia(ventas, gan) {
    const n = ventas.length, ml = ventas.filter(v => v.canal === 'ml').length;
    const esperando = ventas.filter(esperandoGanancia).length;
    const sinCosto = ventas.filter((v, i) => gan[i] == null && !esperandoGanancia(v) && !v.esRegalo && v.tipo !== 'bebida').length;
    const partes = [`${n} venta${n === 1 ? '' : 's'}${ml ? ` (${ml} de ML)` : ''}`];
    if (esperando) partes.push(`${esperando} calculando ganancia de ML`);
    if (sinCosto) partes.push(`${sinCosto} sin costo cargado`);
    return partes.join(' · ') + (esperando || sinCosto ? ' — todavía no suma' + (esperando + sinCosto === 1 ? '' : 'n') : '');
}

// Va EN LUGAR del precio en "Ventas del día": ganancia = lo que te quedó − costo + diferencia Flex
export function gananciaML(v, { costoDe } = {}) {
    if (v.canal !== 'ml') return '';
    const abrir = `onclick="event.stopPropagation(); window.abrirGananciasML && window.abrirGananciasML()"`;
    if (esperandoGanancia(v)) {
        // ML a veces tarda en informar lo que cobra (detalle del cobro): la venta se muestra igual, con lo cobrado,
        // y "calculando" hasta que llega. Se vuelve a pedir cada 5 min (kit o carrito: todas sus órdenes).
        const motivo = v.mlOrderId ? netoError[v.mlOrderId] : 'Venta sin número de orden de ML';
        new Set((v.filasKit || [v]).filter(faltaNeto).map(f => f.mlOrderId)).forEach(o => o && pedirNeto(o));
        const titulo = 'ML todavía no informó cuánto cobra por esta venta' + (motivo ? ` (${motivo})` : '') + '. La ganancia aparece sola cuando llega.';
        return `<button type="button" ${abrir} class="text-right leading-tight" title="${esc(titulo)}">
            <span class="block text-sm font-bold text-gray-300 tabular-nums">${Number(v.total) > 0 ? plata(v.total) : ''}</span>
            <span class="block text-[9px] font-bold text-amber-300/90 whitespace-nowrap"><i class="fas fa-circle-notch fa-spin text-[8px]"></i> calculando</span></button>`;
    }
    const g = gananciaValor(v, { costoDe });
    if (g == null) {
        // Sin costo no hay ganancia: lo que quedó después de ML NO es ganancia (falta lo que pagaste el producto).
        // En un kit, se pide el del primer producto que no lo tiene.
        const falta = (v.filasKit || [v]).find(f => costoUnitDe(f, costoDe) == null) || v;
        return falta.productoId
            ? `<button type="button" data-cargar-costo data-id="${esc(falta.productoId)}" data-nombre="${esc(falta.producto || '')}" class="text-right leading-tight">
                <span class="block text-[11px] font-bold text-amber-300 border border-amber-500/40 rounded-md px-2 py-1">cargar costo</span></button>`
            : falta.mlItemId ? `<button type="button" data-cargar-costo data-item="${esc(falta.mlItemId)}" data-nombre="${esc(falta.mlTitulo || falta.producto || '')}" class="text-right leading-tight" title="Esta publicación no está enlazada a un producto del local: el costo queda guardado para esta publicación">
                <span class="block text-[11px] font-bold text-amber-300 border border-amber-500/40 rounded-md px-2 py-1">cargar costo</span></button>`
            : `<button type="button" ${abrir} class="text-right leading-tight" title="Esta publicación no está enlazada a un producto del local: enlazala en Stock de productos para poder cargarle el costo">
                <span class="block text-[11px] font-bold text-gray-400">sin producto</span><span class="block text-[9px] text-gray-600">ganancia</span></button>`;
    }
    // Con Flex: abajo se separa lo que dejó la publicación y lo que dejó el envío (uno solo por venta, aunque sea un kit)
    const fxd = flexDe(v), fx = fxd?.diferencia;
    // Flex: cuánto queda del envío según la zona (CABA, Z1, Z2, Z3), desde que entra la venta
    const zona = String(fxd?.zona || '').replace(/^zona\s*/i, 'Z');
    const flexPendiente = !v.mlFlex && v.mlLogistica === 'self_service';   // venta vieja sin zona calculada
    // "producto" ya tiene restado el embalaje; el punto de despacho (envíos de ML) va aparte como el Flex
    const env = (v.filasKit || [v]).map(envioDe).find(Boolean);
    const punto = env?.punto || 0;
    const detalle = fx ? `${v.mlEnvioGrupo ? 'productos' : v.mlKit ? 'kit' : 'producto'} ${plata(g - fx)} · flex ${esc(zona)}${fxd.gratis ? ' gratis' : ''} ${fx >= 0 ? '+' : ''}${plata(fx)}`
        : punto ? `${v.mlEnvioGrupo ? 'productos' : v.mlKit ? 'kit' : 'producto'} ${plata(g - punto)} · punto +${plata(punto)}`
        : flexPendiente ? '+ flex al despachar' : 'ganancia';
    return `<button type="button" ${abrir} class="text-right leading-tight" title="Ver el desglose">
        <span class="block text-sm font-extrabold ${g >= 0 ? 'text-emerald-400' : 'text-red-400'} tabular-nums">${g >= 0 ? '+' : ''}${plata(g)}</span>
        <span class="block text-[9px] text-gray-500 whitespace-nowrap">${detalle}</span>
    </button>`;
}
