// Robot de precios del catálogo de MercadoLibre (cron diario de /api/uso, 7:00 AR; a mano: /api/ml?action=robot-precios).
//
// Pedido del dueño (23/12/2026): "ser el más ganador de ML" sin regalar plata. Por cada publicación de catálogo activa
// mira /items/{id}/price_to_win (la única lectura de competencia que ML le permite a nuestra app: /products/{id}/items
// responde UNAUTHORIZED). Esa respuesta dice si ganamos el primer lugar, quién gana y a qué precio, pero NO el precio
// del competidor cuando ganamos nosotros. Por eso sube de a pasos y aprende el techo:
//  - Si ganamos el primer lugar: sube un PASO (4%, mínimo $200) por día hasta `max` del item (por defecto +15% sobre el
//    precio con el que lo conoció el robot; los que aprobó el dueño tienen su `max`).
//  - Si al día siguiente de una suba perdimos el primer lugar: vuelve al precio con el que ML dice que ganamos
//    (price_to_win, si está entre el anterior y el actual) o al anterior, y ese precio queda como `max`. El ganador no se elige solo por precio: envío, Full, reputación.
//  - Si el primer lugar lo tiene otra publicación nuestra del mismo catálogo, no se toca.
//  - NUNCA baja por su cuenta. Solo baja hasta price_to_win si el dueño le puso un `min` a ese item
//    (ml_config/precios.items.{itemId}.min) y sin pasarlo. El 23/12 el dueño pidió no bajar los after shave individuales
//    para ganarle a $9.390.
//  - Si después de subir se vende mucho menos (desde la primera suba `desde`, a los DIAS_VENTAS días: menos del 40% del
//    ritmo de los 14 días anteriores, si antes vendía ≥ 0,7 por día), vuelve al precio `base` y ese queda de tope.
//    El primer lugar no lo es todo: el 24-26/12 los after shave sueltos a $10.290 seguían ganando y casi no vendían.
//  - Precio automático de ML (Kit X3 Black, aerosol Everest): no se le puede cambiar el precio, pero sí el rango
//    (/pricing-automation/items/{id}/automation). Si el item tiene `pisoAuto` y perdemos contra otro vendedor, baja el
//    mínimo del rango hasta price_to_win sin pasar `pisoAuto` (26/12: Everest perdía con NUEVAROMA373 a $7.990 y el
//    mínimo era $7.990; ganando vende ~5 por día y deja ~$800 cada uno). Sin `pisoAuto` no se toca.
// Config y estado en ml_config/precios (solo servidor): { activo, items: { [itemId]: { min?, max, base, anterior?,
// subidoEl?, puesto?, excluir? } } }. Historial en ml_config/precios/cambios/{fecha}-{itemId}. Push a los dueños.
import { mlFetch, getAccessToken, listarPublicaciones, cambiarPrecio } from './ml.js';
import { barberDb } from './barberAdmin.js';

const CONFIG = 'ml_config/precios';
const PASO = (precio) => Math.max(200, Math.round(precio * 0.04));   // cuánto sube por día mientras gane
const MAX_DEFECTO = 1.15;         // tope por defecto: +15% sobre el precio con el que lo conoció el robot
const DIAS_VENTAS = 5;            // días después de la primera suba para mirar si cayeron las ventas
const diasEntre = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400e3);
const sumarDias = (f, n) => new Date(Date.parse(f) + n * 86400e3).toISOString().slice(0, 10);

// Unidades vendidas en ML por publicación y día (filas principales de ventas_productos, una consulta por corrida)
async function ventasPorItem(db, desde) {
    const snap = await db.collection('ventas_productos').where('fecha', '>=', desde).get();
    const r = Object.create(null);
    snap.forEach(d => {
        const v = d.data();
        if (v.canal !== 'ml' || v.eliminado || !/^ml-\d+-\d+$/.test(d.id)) return;
        if (!/^MLA\d+$/.test(v.mlItemId || '') || !/^\d{4}-\d{2}-\d{2}$/.test(v.fecha || '')) return;
        const u = Number(v.mlCantidad) || Number(v.cantidad) || 1;
        if (!Number.isFinite(u) || u <= 0 || u > 100) return;
        const e = r[v.mlItemId] || (r[v.mlItemId] = Object.create(null));
        e[v.fecha] = (e[v.fecha] || 0) + u;
    });
    return r;
}
const ritmo = (dias, desde, hasta) => {   // unidades por día en [desde, hasta)
    const n = diasEntre(desde, hasta);
    if (n <= 0) return 0;
    return Object.entries(dias || {}).filter(([f]) => f >= desde && f < hasta).reduce((s, [, u]) => s + u, 0) / n;
};
const redondear = (p) => Math.floor(p / 10) * 10;
const hoyAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

// Estado del primer lugar de una publicación de catálogo.
async function competencia(itemId) {
    try {
        const d = await mlFetch(`/items/${itemId}/price_to_win?siteId=MLA&version=v2`);
        return { status: d.status, ganadorItem: d.winner?.item_id || null, ganadorPrecio: d.winner?.price ?? null, precioParaGanar: d.price_to_win ?? null, errores: [] };
    } catch (e) { return { errores: [e.message] }; }
}

// Publicación con precio automático de ML: solo se baja el mínimo del rango si perdemos contra otro vendedor.
async function planAutomatico(p, it, nuestras) {
    const base = { itemId: p.itemId, titulo: p.title, precio: p.precio, automatico: true, pisoAuto: it.pisoAuto };
    let auto;
    try { auto = await mlFetch(`/pricing-automation/items/${p.itemId}/automation`); }
    catch (e) { return { ...base, accion: 'sin datos', errores: [e.message] }; }
    if (auto.status !== 'ACTIVE') return { ...base, accion: 'automático apagado' };
    const c = await competencia(p.itemId);
    if (c.errores.length || !c.status) return { ...base, accion: 'sin datos', errores: c.errores };
    const fila = { ...base, ganamos: c.status === 'winning', estado: c.status, ganador: c.ganadorItem, ganadorPrecio: c.ganadorPrecio, precioParaGanar: c.precioParaGanar, minAuto: auto.min_price, maxAuto: auto.max_price, regla: auto.item_rule };
    if (c.status === 'listed') return { ...fila, accion: 'no compite (restringido por ML)' };
    const contraOtro = c.status !== 'winning' && !(c.ganadorItem !== p.itemId && nuestras.has(c.ganadorItem));
    if (contraOtro && c.precioParaGanar && it.minAutoEl !== hoyAR()) {
        const nuevo = Math.max(Number(it.pisoAuto), redondear(Number(c.precioParaGanar)));
        if (nuevo < Number(auto.min_price)) return { ...fila, accion: 'bajar mínimo', nuevo };
    }
    return { ...fila, accion: c.status === 'winning' ? 'ganando (automático)' : contraOtro ? 'perdiendo (en el piso)' : 'gana otra nuestra' };
}

// Arma el plan (y lo aplica si aplicar=true). Devuelve qué hizo con cada publicación.
export async function revisarPrecios({ aplicar = false } = {}) {
    const db = barberDb();
    const ref = db.doc(CONFIG);
    const conf = (await ref.get()).data() || {};
    if (aplicar && conf.activo === false) return { activo: false, cambios: [] };
    const items = conf.items || {};
    await getAccessToken();
    const pubs = (await listarPublicaciones()).filter(p => p.status === 'active' && p.catalogo && p.catalogoId && !p.variationId);
    const nuestras = new Set(pubs.map(p => p.itemId));
    const hoy = hoyAR();
    const ventas = Object.values(items).some(it => it.desde) ? await ventasPorItem(db, sumarDias(hoy, -40)) : {};
    const plan = [];
    for (const p of pubs) {
        const it = items[p.itemId] || {};
        if (it.excluir && !it.pisoAuto) { plan.push({ itemId: p.itemId, titulo: p.title, precio: p.precio, accion: 'excluido', motivo: it.excluir }); continue; }
        if (it.pisoAuto) { plan.push(await planAutomatico(p, it, nuestras)); continue; }
        const c = await competencia(p.itemId);
        if (c.errores.length || !c.status) { plan.push({ itemId: p.itemId, titulo: p.title, precio: p.precio, accion: 'sin datos', errores: c.errores }); continue; }
        const ganamos = c.status === 'winning';   // 'competing' con nosotros de ganador = ML ya avisa que otro está por pasarnos
        // Compartir el primer lugar (sharing_first_place, con nosotros de ganador) cuenta como perdido, no como "otra nuestra"
        const ganaOtraNuestra = !ganamos && c.ganadorItem !== p.itemId && nuestras.has(c.ganadorItem);
        const base = it.base || p.precio;
        const max = it.max || redondear(base * MAX_DEFECTO);
        const fila = { itemId: p.itemId, titulo: p.title, precio: p.precio, ganamos, estado: c.status, ganador: c.ganadorItem, ganadorPrecio: c.ganadorPrecio, precioParaGanar: c.precioParaGanar, max, min: it.min ?? null };
        // 'listed' = ML no la deja competir por el primer lugar (ej. "Restringido para ganar" del Programa Despegue,
        // 29/12/2026 al 3/1/2027): no se toca el precio ni se aprenden topes, porque perder o vender menos no es por el precio.
        if (c.status === 'listed') { plan.push({ ...fila, accion: 'no compite (restringido por ML)' }); continue; }
        // 0) Desde que empezó a subir se vende mucho menos: volver al precio de antes de las subas.
        if (it.desde && it.base && p.precio > it.base && diasEntre(it.desde, hoy) >= DIAS_VENTAS) {
            const antes = ritmo(ventas[p.itemId], sumarDias(it.desde, -14), it.desde);
            const despues = ritmo(ventas[p.itemId], it.desde, hoy);
            fila.ventasAntes = +antes.toFixed(2); fila.ventasDespues = +despues.toFixed(2);
            if (antes >= 0.7 && despues < antes * 0.4) { plan.push({ ...fila, accion: 'volver por ventas', nuevo: it.base }); continue; }
        }
        // 1) Subimos ayer (o antes) y perdimos el primer lugar: volver al precio anterior (y no probar más arriba).
        // Solo si el precio sigue siendo el que puso el robot (si el dueño lo cambió a mano, manda lo de él).
        if (!ganamos && !ganaOtraNuestra && it.anterior && it.subidoEl && it.subidoEl < hoy && p.precio === it.puesto && p.precio > it.anterior) {
            // Si ML dice a qué precio volvemos a ganar y es más que el anterior, ese (se pierde menos margen)
            const ptw = redondear(Number(c.precioParaGanar) || 0);
            plan.push({ ...fila, accion: 'volver', nuevo: ptw > it.anterior && ptw < p.precio ? ptw : it.anterior });
            continue;
        }
        // 2) Ganamos: un paso más arriba, sin pasar el tope. Si subió hoy, espera a mañana para ver si sigue ganando.
        if (ganamos && it.subidoEl !== hoy) {
            const objetivo = Math.min(redondear(p.precio + PASO(p.precio)), max);
            if (objetivo > p.precio) { plan.push({ ...fila, accion: 'subir', nuevo: objetivo }); continue; }
        }
        // 3) Perdemos contra otro vendedor y el dueño puso un mínimo: bajar hasta price_to_win, sin pasar el mínimo.
        if (!ganamos && !ganaOtraNuestra && it.min && c.precioParaGanar) {
            const objetivo = redondear(c.precioParaGanar);
            if (objetivo >= it.min && objetivo < p.precio) { plan.push({ ...fila, accion: 'bajar', nuevo: objetivo }); continue; }
        }
        plan.push({ ...fila, accion: ganamos ? (p.precio >= max ? 'ganando (en el tope)' : 'ganando') : ganaOtraNuestra ? 'gana otra nuestra' : 'perdiendo' });
    }
    if (!aplicar) return { aplicado: false, plan };

    const cambios = [];
    const nuevosItems = { ...items };
    for (const f of plan) {
        const it = { base: f.precio, ...(nuevosItems[f.itemId] || {}) };
        if (!it.max && f.max) it.max = f.max;
        if (f.accion === 'bajar mínimo') {
            try {
                await mlFetch(`/pricing-automation/items/${f.itemId}/automation`, { method: 'PUT', body: { item_rule: f.regla, min_price: f.nuevo, max_price: f.maxAuto } });
                it.minAutoAnterior = f.minAuto; it.minAutoEl = hoy;
                cambios.push({ ...f, ok: true });
                await db.doc(`${CONFIG}/cambios/${hoy}-${f.itemId}`).set({ ...f, fecha: hoy, creadoEn: new Date() }).catch(() => {});
            } catch (e) { cambios.push({ ...f, ok: false, error: e.message.slice(0, 200) }); }
        }
        if (['subir', 'bajar', 'volver', 'volver por ventas'].includes(f.accion)) {
            try {
                await cambiarPrecio(f.itemId, f.nuevo);
                if (f.accion === 'volver') { it.max = f.nuevo; delete it.anterior; delete it.subidoEl; delete it.puesto; }
                else if (f.accion === 'volver por ventas') { it.max = f.nuevo; for (const k of ['anterior', 'subidoEl', 'puesto', 'desde']) delete it[k]; }
                else { it.anterior = f.precio; it.subidoEl = hoy; it.puesto = f.nuevo; if (f.accion === 'subir' && !it.desde) it.desde = hoy; }
                cambios.push({ ...f, ok: true });
                await db.doc(`${CONFIG}/cambios/${hoy}-${f.itemId}`).set({ ...f, fecha: hoy, creadoEn: new Date() }).catch(() => {});
            } catch (e) {
                // Precio automático de ML u otra traba: no se insiste (se marca para no reintentar cada día)
                if (/dynamic pricing|automatic/i.test(e.message)) it.excluir = 'precio automático de ML';
                cambios.push({ ...f, ok: false, error: e.message.slice(0, 200) });
            }
        }
        nuevosItems[f.itemId] = it;
    }
    // Cada item se reemplaza entero (update por campo): con set+merge los campos borrados (anterior, subidoEl) quedaban.
    await ref.set({ ultimaRevision: new Date(), ultimoResumen: resumen(cambios) }, { merge: true });
    const porItem = Object.fromEntries(Object.entries(nuevosItems).map(([id, it]) => [`items.${id}`, it]));
    if (Object.keys(porItem).length) await ref.update(porItem);
    return { aplicado: true, plan, cambios };
}

const plata = (n) => '$' + Math.round(n).toLocaleString('es-AR');
const corto = (t) => String(t || '').replace(/\s+/g, ' ').slice(0, 28);
export function resumen(cambios) {
    const ok = cambios.filter(c => c.ok);
    if (!ok.length) return null;
    const txt = ok.map(c => c.accion === 'bajar mínimo'
        ? `↓ ${corto(c.titulo)} mínimo automático ${plata(c.minAuto)}→${plata(c.nuevo)}`
        : `${c.accion.startsWith('volver') ? '↩' : c.accion === 'bajar' ? '↓' : '↑'} ${corto(c.titulo)} ${plata(c.precio)}→${plata(c.nuevo)}${c.accion === 'volver por ventas' ? ' (bajaron las ventas)' : ''}`);
    return { titulo: `Precios ML: ${ok.length} cambio${ok.length === 1 ? '' : 's'}`, cuerpo: txt.join(' · ').slice(0, 900) };
}

// Cron: aplica el plan una vez por día y avisa por push.
export async function cronPrecios(enviarPush) {
    const db = barberDb();
    const hoy = hoyAR();
    try { await db.doc(`${CONFIG}/dias/${hoy}`).create({ creadoEn: new Date() }); }
    catch { return { yaCorrio: true }; }
    const r = await revisarPrecios({ aplicar: true });
    const msg = resumen(r.cambios || []);
    if (msg) await enviarPush({ admins: true }, { ...msg, datos: { tipo: 'ml-precios' } }).catch(e => console.error('push precios:', e));
    await seguirRestriccion(r.plan || [], hoy, enviarPush).catch(e => console.error('restriccion ML:', e));
    return r;
}

// "Restringido para ganar" (ej. Programa Despegue): se anota cuándo empieza y cuándo termina, y al terminar
// sale un push. La regla semanal de publicidad (lib/mlAds.js) no sugiere cambios con la semana restringida.
async function seguirRestriccion(plan, hoy, enviarPush) {
    const leidas = plan.filter(f => !['sin datos', 'excluido', 'automático apagado'].includes(f.accion));
    if (leidas.length < 3) return;   // sin datos suficientes no se cambia nada
    const restringidas = leidas.filter(f => f.accion === 'no compite (restringido por ML)').length;
    const ref = barberDb().doc(CONFIG);
    const prev = (await ref.get()).data()?.restriccion || {};
    if (restringidas && !prev.activa) await ref.set({ restriccion: { activa: true, desde: hoy, fin: null } }, { merge: true });
    if (!restringidas && prev.activa) {
        await ref.set({ restriccion: { activa: false, fin: hoy } }, { merge: true });
        await enviarPush({ admins: true }, {
            titulo: '✅ ML: tus publicaciones vuelven a competir',
            cuerpo: 'Se levantó la restricción para ganar. SB Rentable vuelve a gastar sola. Reactivá la campaña de seguidores (Publicidad → Atraer seguidores, pausada el 30/12).',
            datos: { tipo: 'ml-restriccion' }
        }).catch(e => console.error('push restriccion:', e));
    }
}
