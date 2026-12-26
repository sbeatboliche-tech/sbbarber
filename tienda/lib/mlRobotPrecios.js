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
//  - Las publicaciones con precio automático de ML (Kit X3 Black) no se tocan: ML no deja cambiarles el precio.
// Config y estado en ml_config/precios (solo servidor): { activo, items: { [itemId]: { min?, max, base, anterior?,
// subidoEl?, puesto?, excluir? } } }. Historial en ml_config/precios/cambios/{fecha}-{itemId}. Push a los dueños.
import { mlFetch, getAccessToken, listarPublicaciones, cambiarPrecio } from './ml.js';
import { barberDb } from './barberAdmin.js';

const CONFIG = 'ml_config/precios';
const PASO = (precio) => Math.max(200, Math.round(precio * 0.04));   // cuánto sube por día mientras gane
const MAX_DEFECTO = 1.15;         // tope por defecto: +15% sobre el precio con el que lo conoció el robot
const redondear = (p) => Math.floor(p / 10) * 10;
const hoyAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

// Estado del primer lugar de una publicación de catálogo.
async function competencia(itemId) {
    try {
        const d = await mlFetch(`/items/${itemId}/price_to_win?siteId=MLA&version=v2`);
        return { status: d.status, ganadorItem: d.winner?.item_id || null, ganadorPrecio: d.winner?.price ?? null, precioParaGanar: d.price_to_win ?? null, errores: [] };
    } catch (e) { return { errores: [e.message] }; }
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
    const plan = [];
    for (const p of pubs) {
        const it = items[p.itemId] || {};
        if (it.excluir) { plan.push({ itemId: p.itemId, titulo: p.title, precio: p.precio, accion: 'excluido', motivo: it.excluir }); continue; }
        const c = await competencia(p.itemId);
        if (c.errores.length || !c.status) { plan.push({ itemId: p.itemId, titulo: p.title, precio: p.precio, accion: 'sin datos', errores: c.errores }); continue; }
        const ganamos = c.status === 'winning';   // 'competing' con nosotros de ganador = ML ya avisa que otro está por pasarnos
        // Compartir el primer lugar (sharing_first_place, con nosotros de ganador) cuenta como perdido, no como "otra nuestra"
        const ganaOtraNuestra = !ganamos && c.ganadorItem !== p.itemId && nuestras.has(c.ganadorItem);
        const base = it.base || p.precio;
        const max = it.max || redondear(base * MAX_DEFECTO);
        const fila = { itemId: p.itemId, titulo: p.title, precio: p.precio, ganamos, estado: c.status, ganador: c.ganadorItem, ganadorPrecio: c.ganadorPrecio, precioParaGanar: c.precioParaGanar, max, min: it.min ?? null };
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
        if (['subir', 'bajar', 'volver'].includes(f.accion)) {
            try {
                await cambiarPrecio(f.itemId, f.nuevo);
                if (f.accion === 'volver') { it.max = f.nuevo; delete it.anterior; delete it.subidoEl; delete it.puesto; }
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
