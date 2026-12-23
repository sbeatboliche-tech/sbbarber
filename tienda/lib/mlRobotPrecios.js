// Robot de precios del catálogo de MercadoLibre (cron diario de /api/uso, 7:00 AR; a mano: /api/ml?action=robot-precios).
//
// Pedido del dueño (23/12/2026): "ser el más ganador de ML" sin regalar plata. Por cada publicación de catálogo activa:
//  - Si ganamos el primer lugar (buy box) y el competidor más barato está bastante más arriba, se sube hasta quedar un
//    poco por debajo de él (MARGEN): misma venta, más ganancia. Tope: MAX_SUBA_DIA por día y `max` del item
//    (por defecto 25% sobre el precio que tenía la primera vez que lo vio el robot).
//  - Si después de una suba perdemos el primer lugar, al día siguiente vuelve al precio anterior (el ganador no se
//    elige solo por precio: envío, Full y reputación también cuentan; ej. MARFIL gana el After Shave Rojo más caro).
//  - NUNCA baja por su cuenta. Solo baja para pelear el primer lugar si el dueño le puso un `min` a ese item
//    (ml_config/precios.items.{itemId}.min) y aun así no baja de ese mínimo. El 23/12 el dueño pidió no bajar los
//    after shave individuales para ganarle a $9.390.
//  - Las publicaciones con precio automático de ML (Kit X3 Black) no se tocan: ML no deja cambiarles el precio.
// Config y estado en ml_config/precios (solo servidor): { activo, items: { [itemId]: { min?, max, base, anterior?,
// subidoEl?, excluir? } } }. Historial en ml_config/precios/cambios/{fecha}-{itemId}. Push a los dueños con el resumen.
import { mlFetch, getAccessToken, listarPublicaciones, cambiarPrecio } from './ml.js';
import { barberDb } from './barberAdmin.js';

const CONFIG = 'ml_config/precios';
const MARGEN = (rival) => Math.max(150, Math.round(rival * 0.02));   // cuánto por debajo del competidor quedarse
const SUBA_MINIMA = 300;          // si la suba posible es menor, no vale la pena tocar
const MAX_SUBA_DIA = 0.15;        // como mucho +15% por día
const MAX_DEFECTO = 1.25;         // tope por defecto: +25% sobre el precio con el que lo conoció el robot
const redondear = (p) => Math.floor(p / 10) * 10;
const hoyAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

// Estado de un catálogo: quién gana y el competidor (otro vendedor) más barato.
async function competencia(catalogoId, sellerId) {
    const errores = [];
    const [prod, items] = await Promise.all([
        mlFetch(`/products/${catalogoId}`).catch(e => { errores.push(e.message); return null; }),
        mlFetch(`/products/${catalogoId}/items?limit=50`).catch(e => { errores.push(e.message); return null; })
    ]);
    const otros = (items?.results || []).filter(i => String(i.seller_id) !== String(sellerId) && Number(i.price) > 0);
    const rival = otros.length ? Math.min(...otros.map(i => Number(i.price))) : null;
    const ganador = prod?.buy_box_winner || null;
    return { ganadorItem: ganador?.item_id || null, ganadorPrecio: ganador?.price ?? null, ganadorSeller: ganador?.seller_id ?? null, rival, competidores: otros.length, errores };
}

// Arma el plan (y lo aplica si aplicar=true). Devuelve qué hizo con cada publicación.
export async function revisarPrecios({ aplicar = false } = {}) {
    const db = barberDb();
    const ref = db.doc(CONFIG);
    const conf = (await ref.get()).data() || {};
    if (aplicar && conf.activo === false) return { activo: false, cambios: [] };
    const items = conf.items || {};
    const { userId } = await getAccessToken();
    const pubs = (await listarPublicaciones()).filter(p => p.status === 'active' && p.catalogo && p.catalogoId && !p.variationId);
    const hoy = hoyAR();
    const plan = [];
    for (const p of pubs) {
        const it = items[p.itemId] || {};
        if (it.excluir) { plan.push({ itemId: p.itemId, titulo: p.title, accion: 'excluido' }); continue; }
        let c;
        try { c = await competencia(p.catalogoId, userId); } catch (e) { plan.push({ itemId: p.itemId, titulo: p.title, accion: 'error', error: e.message }); continue; }
        if (c.errores.length) { plan.push({ itemId: p.itemId, titulo: p.title, precio: p.precio, accion: 'sin datos', errores: c.errores }); continue; }
        const ganamos = c.ganadorItem === p.itemId || String(c.ganadorSeller) === String(userId);
        const base = it.base || p.precio;
        const max = it.max || redondear(base * MAX_DEFECTO);
        const fila = { itemId: p.itemId, titulo: p.title, precio: p.precio, ganamos, rival: c.rival, competidores: c.competidores, max, min: it.min ?? null, ...(c.errores.length ? { errores: c.errores } : {}) };
        // 1) Subimos ayer (o antes) y perdimos el primer lugar: volver al precio anterior.
        // Solo si el precio sigue siendo el que puso el robot (si el dueño lo cambió a mano, manda lo de él).
        if (!ganamos && it.anterior && it.subidoEl && it.subidoEl < hoy && p.precio === it.puesto && p.precio > it.anterior) {
            plan.push({ ...fila, accion: 'volver', nuevo: it.anterior });
            continue;
        }
        // 2) Ganamos y el competidor más barato está lejos: subir hasta quedar un poco por debajo.
        if (ganamos && c.rival) {
            const objetivo = Math.min(redondear(c.rival - MARGEN(c.rival)), max, redondear(p.precio * (1 + MAX_SUBA_DIA)));
            if (objetivo - p.precio >= SUBA_MINIMA) { plan.push({ ...fila, accion: 'subir', nuevo: objetivo }); continue; }
        }
        // 3) Perdemos y el dueño puso un mínimo: bajar para pelear el primer lugar, sin pasar el mínimo.
        if (!ganamos && it.min && c.rival) {
            const objetivo = redondear(c.rival - MARGEN(c.rival));
            if (objetivo >= it.min && objetivo < p.precio) { plan.push({ ...fila, accion: 'bajar', nuevo: objetivo }); continue; }
        }
        plan.push({ ...fila, accion: ganamos ? (c.rival ? 'ganando' : 'sin competencia') : 'perdiendo' });
    }
    if (!aplicar) return { aplicado: false, plan };

    const cambios = [];
    const nuevosItems = { ...items };
    for (const f of plan) {
        const it = { base: f.precio, ...(nuevosItems[f.itemId] || {}) };
        if (!it.max && f.max) it.max = f.max;
        if (['subir', 'bajar', 'volver'].includes(f.accion)) {
            try {
                await cambiarPrecio(f.itemId, f.nuevo);
                if (f.accion === 'volver') { delete it.anterior; delete it.subidoEl; delete it.puesto; }
                else { it.anterior = f.precio; it.subidoEl = hoy; it.puesto = f.nuevo; }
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
    const txt = ok.map(c => `${c.accion === 'volver' ? '↩' : c.accion === 'bajar' ? '↓' : '↑'} ${corto(c.titulo)} ${plata(c.precio)}→${plata(c.nuevo)}`);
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
    return r;
}
