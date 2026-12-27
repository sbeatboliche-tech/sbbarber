// "Envíos de Julia" entre dos fechas (recepcionista y anotar): todos los envíos del período, día por día, con el total por
// zona y cuánto falta cobrar. Solo para mirar: se cargan y se cobran en recepcionista → Paquetes Flex.
// Datos: flex_julia/{AAAA-MM-DD} (un doc por día). Se leen al abrir o cambiar las fechas, no se escuchan en vivo.
import { collection, query, where, orderBy, doc } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { getDocs, getDoc } from "./uso-lecturas.js?v=u2";

// Lo que cobra la logística por zona si flex_config/zonas no lo tiene (igual que FLEX_TARIFAS de recepcionista)
const TARIFAS = { caba: 3850, n1: 4730, n2: 6600, n3: 9130 };
const clave = n => {
    const t = String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    if (['caba', 'capital', 'capital federal'].includes(t)) return 'caba';
    const m = /(\d+)\s*$/.exec(t);
    return m ? 'n' + m[1] : t;
};
const COLOR = { caba: 'bg-blue-600', n1: 'bg-green-600', n2: 'bg-amber-600', n3: 'bg-red-600' };

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plata = n => '$' + Math.round(n).toLocaleString('es-AR');
const paq = n => `${n} envío${n === 1 ? '' : 's'}`;
const iso = d => d.toLocaleDateString('en-CA');
const fmtFecha = f => new Date(f + 'T12:00:00').toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'short' });
const cant = v => Math.max(0, parseInt(v) || 0);
const sumar = o => Object.values(o).reduce((a, b) => a + b, 0);
const contar = o => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).map(([z, n]) => [z, cant(n)]).filter(([, n]) => n));
const porZona = (a, b) => a[0].localeCompare(b[0], 'es', { numeric: true });

let db = null, pedido = 0;

// Períodos rápidos (semana de lunes a domingo, igual que el resto de Paquetes Flex)
function periodo(cual) {
    const d = new Date(); d.setHours(12, 0, 0, 0);
    if (cual === 'mes') return [iso(new Date(d.getFullYear(), d.getMonth(), 1, 12)), iso(new Date(d.getFullYear(), d.getMonth() + 1, 0, 12))];
    if (cual === 'mes-pasado') return [iso(new Date(d.getFullYear(), d.getMonth() - 1, 1, 12)), iso(new Date(d.getFullYear(), d.getMonth(), 0, 12))];
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - (cual === 'pasada' ? 7 : 0));
    const fin = new Date(d); fin.setDate(d.getDate() + 6);
    return [iso(d), iso(fin)];
}

function armar() {
    if ($('julia-rango-modal')) return;
    const fecha = (id, txt) => `<div class="flex-1 min-w-0"><label for="${id}" class="text-[10px] text-gray-500 uppercase tracking-widest mb-1.5 block">${txt}</label>
        <input type="date" id="${id}" class="w-full min-w-0 bg-black/30 border border-gray-700 rounded-lg px-3 py-2.5 text-sm text-white focus:border-pink-400 outline-none"></div>`;
    const m = document.createElement('div');
    m.id = 'julia-rango-modal';
    m.className = 'fixed inset-0 bg-black/75 backdrop-blur-md z-[80] hidden flex-col justify-end md:justify-center';
    m.innerHTML = `
      <div class="bg-zinc-950 md:rounded-3xl md:max-w-lg md:mx-auto w-full border-t md:border border-white/10 pt-5 pb-8 px-5 shadow-2xl rounded-t-3xl max-h-[92vh] flex flex-col">
        <div class="flex justify-between items-center mb-4 flex-shrink-0">
          <div class="min-w-0">
            <h2 class="text-xl font-extrabold text-white tracking-tight">Envíos de Julia</h2>
            <p class="text-[11px] text-gray-500 mt-0.5">Elegí desde y hasta qué día</p>
          </div>
          <button type="button" data-j="cerrar" class="w-9 h-9 rounded-full bg-white/10 flex items-center justify-center text-gray-400 hover:bg-white/15 transition active:scale-90 flex-shrink-0" aria-label="Cerrar"><i class="fas fa-times text-sm"></i></button>
        </div>
        <div class="flex gap-3 mb-3 flex-shrink-0">${fecha('julia-rango-desde', 'Desde')}${fecha('julia-rango-hasta', 'Hasta')}</div>
        <div class="grid grid-cols-4 gap-2 mb-4 flex-shrink-0">
          ${[['semana', 'Esta semana'], ['pasada', 'Semana pasada'], ['mes', 'Este mes'], ['mes-pasado', 'Mes pasado']].map(([v, t]) =>
        `<button type="button" data-j="periodo" data-v="${v}" class="text-[11px] leading-tight font-bold py-2 px-1 rounded-lg bg-white/5 border border-white/10 text-gray-300 hover:bg-white/10 transition active:scale-95">${t}</button>`).join('')}
        </div>
        <div id="julia-rango-cuerpo" class="overflow-y-auto flex-1 space-y-3 -mx-1 px-1"></div>
      </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', e => {
        const b = e.target.closest('[data-j]');
        if (e.target === m || b?.dataset.j === 'cerrar') { m.classList.add('hidden'); m.classList.remove('flex'); pedido++; }
        else if (b?.dataset.j === 'periodo') elegir(periodo(b.dataset.v));
        else if (b?.dataset.j === 'recargar') cargar();
    });
    m.addEventListener('change', e => { if (e.target.type === 'date') cargar(); });
}
function elegir([desde, hasta]) {
    $('julia-rango-desde').value = desde;
    $('julia-rango-hasta').value = hasta;
    cargar();
}

export function abrirEnviosJulia(firestoreDb) {
    db = firestoreDb;
    armar();
    const m = $('julia-rango-modal');
    m.classList.remove('hidden'); m.classList.add('flex');
    if ($('julia-rango-desde').value) cargar(); else elegir(periodo('semana'));
}

async function cargar() {
    const cuerpo = $('julia-rango-cuerpo'), desde = $('julia-rango-desde').value, hasta = $('julia-rango-hasta').value;
    const yo = ++pedido;   // si se cambian las fechas antes de que llegue la respuesta, la vieja no se pinta
    const aviso = t => { cuerpo.innerHTML = `<p class="text-sm text-gray-500 text-center py-6">${t}</p>`; };
    if (!desde || !hasta) return aviso('Elegí las dos fechas');
    if (desde > hasta) return aviso('La fecha "Desde" tiene que ser anterior a "Hasta"');
    aviso('<i class="fas fa-spinner fa-spin"></i> Buscando…');
    try {
        const [dias, conf] = await Promise.all([
            getDocs(query(collection(db, 'flex_julia'), where('fecha', '>=', desde), where('fecha', '<=', hasta), orderBy('fecha', 'desc'))),
            getDoc(doc(db, 'flex_config', 'zonas'))
        ]);
        if (yo !== pedido) return;
        pintar(cuerpo, dias.docs.map(d => d.data()), conf.exists() ? conf.data().zonas : null);
        if (dias.metadata.fromCache) cuerpo.insertAdjacentHTML('afterbegin', '<p class="text-[11px] text-amber-400 text-center">Sin conexión: puede faltar lo último que se cargó</p>');
    } catch (e) {
        if (yo !== pedido) return;
        cuerpo.innerHTML = `<p class="text-sm text-red-400 py-4 text-center">No se pudo cargar: ${esc(e.message)}</p>
          <button type="button" data-j="recargar" class="w-full py-3 rounded-xl bg-white/5 border border-white/10 text-sm font-bold text-gray-200">Reintentar</button>`;
    }
}

function pintar(cuerpo, docs, conf) {
    const precio = z => Number((Array.isArray(conf) ? conf : []).find(x => x?.nombre === z)?.precio) || TARIFAS[clave(z)] || 0;
    const valor = zonas => Object.entries(zonas).reduce((s, [z, n]) => s + n * precio(z), 0);
    const pill = (z, n) => `<span class="inline-block whitespace-nowrap text-[10px] font-bold text-white px-2 py-0.5 rounded-full ${COLOR[clave(z)] || 'bg-gray-600'}">${esc(z || 'Sin zona')}${n ? ' · ' + n : ''}</span>`;
    const zonas = {}, falta = {};
    const dias = docs.map(x => {
        const z = contar(x.zonas), cobradas = contar(x.cobradoZonas);
        const pend = Object.fromEntries(Object.entries(z).map(([k, n]) => [k, Math.max(0, n - (cobradas[k] || 0))]).filter(([, n]) => n));
        Object.entries(z).forEach(([k, n]) => { zonas[k] = (zonas[k] || 0) + n; });
        Object.entries(pend).forEach(([k, n]) => { falta[k] = (falta[k] || 0) + n; });
        const envios = Object.entries(x.envios && typeof x.envios === 'object' ? x.envios : {}).filter(([, e]) => e && typeof e === 'object');
        // Los paquetes que se cargaron solo con la cantidad, sin número de envío
        const sueltos = Object.entries(z).map(([k, n]) => [k, n - envios.filter(([, e]) => e.zona === k).length]).filter(([, n]) => n > 0);
        return { fecha: String(x.fecha), z, pend, envios, sueltos, total: sumar(z) };
    }).filter(d => d.total);
    const total = sumar(zonas), nFalta = sumar(falta);
    if (!total) { cuerpo.innerHTML = '<p class="text-sm text-gray-500 text-center py-6">No hay envíos de Julia entre esas fechas</p>'; return; }

    const fila = (izq, lugar, z, monto) => `<div class="flex items-center gap-2 py-2 border-t border-white/5">
        <div class="flex-1 min-w-0"><div class="text-xs font-bold text-white tabular-nums truncate">${izq}</div><div class="text-[11px] text-gray-500 truncate">${lugar}</div></div>
        ${pill(z)}<span class="text-xs font-bold text-gray-200 tabular-nums w-16 text-right">${plata(monto)}</span></div>`;
    cuerpo.innerHTML = `
      <div class="bg-pink-500/10 border border-pink-400/30 rounded-2xl p-4">
        <div class="flex items-baseline justify-between gap-3">
          <span class="text-2xl font-extrabold text-white tabular-nums">${paq(total)}</span>
          <span class="text-2xl font-extrabold text-pink-400 tabular-nums">${plata(valor(zonas))}</span>
        </div>
        <div class="flex flex-wrap gap-1.5 mt-3">${Object.entries(zonas).sort(porZona).map(([z, n]) => pill(z, n)).join('')}</div>
        <p class="text-xs font-bold mt-3 ${nFalta ? 'text-amber-400' : 'text-green-400'}">${nFalta ? `Falta cobrar ${plata(valor(falta))} (${paq(nFalta)})` : '<i class="fas fa-check"></i> Todo cobrado'}</p>
      </div>
      ${dias.map(d => `<div class="bg-white/5 border border-white/10 rounded-2xl px-4 pt-3 pb-1">
        <div class="flex items-baseline justify-between gap-3 pb-2">
          <span class="text-sm font-bold text-white first-letter:uppercase">${esc(fmtFecha(d.fecha))}</span>
          <span class="text-[11px] text-gray-400 whitespace-nowrap">${paq(d.total)} · ${!sumar(d.pend) ? '<b class="text-green-400">cobrado</b>' : sumar(d.pend) < d.total ? `<b class="text-amber-400">faltan ${sumar(d.pend)}</b>` : '<b class="text-amber-400">sin cobrar</b>'}</span>
        </div>
        ${d.envios.map(([id, e]) => fila(esc(id), esc([e.ciudad, e.cp ? 'CP ' + e.cp : ''].filter(Boolean).join(' · ') || 'Sin localidad'), e.zona, precio(e.zona))).join('')}
        ${d.sueltos.map(([z, n]) => fila(`${n} paquete${n === 1 ? '' : 's'}`, 'sin número cargado', z, n * precio(z))).join('')}
      </div>`).join('')}`;
}
