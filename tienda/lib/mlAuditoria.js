// Ventas pagadas de MercadoLibre que no quedaron registradas en ventas_productos (el aviso de ML se perdió o el
// proceso se cortó: pasó el 16-17/12/2026 con 5 ventas). Con reparar, las que no tienen marca en ml_ordenes
// (el webhook nunca las procesó) pasan por el mismo proceso del webhook: registra la venta, descuenta stock,
// calcula el neto y factura si falta (idempotente por ml_ordenes y arca_facturas, así que repetirlo no hace daño).
// Lo usan /api/ml?action=auditar (recepcionista/anotar mientras están abiertas, cada 20 min), el cron diario de /api/uso y
// el webhook en cada venta nueva (así, si se cortó la cuota de Firestore a la noche, la primera venta después de las
// 5:00 trae las que faltaron aunque nadie abra la app).
// Canceladas: si se perdió el aviso de una cancelación, la venta seguía contando y su stock no volvía (21/12/2026, orden
// 2000020379740514). Se buscan las canceladas de los últimos DIAS_CANCELADAS días y las que siguen 'descontado' pasan por
// el mismo proceso del webhook (devuelve stock, borra la venta y hace la nota de crédito).
// Cuota: ml_config/auditoria guarda qué órdenes ya se vieron registradas, para no releerlas en cada pasada (antes era
// una lectura por cada venta de los últimos 3 días, cada 20 min y por dispositivo). `cadaMin`: si otra pasada
// terminó bien hace menos de esos minutos, no hace nada.
import { barberDb } from './barberAdmin.js';
import { mlFetch, getAccessToken, getCuenta } from './ml.js';
import { procesarOrden } from '../api/ml-webhook.js';

const ESTADO = 'ml_config/auditoria';
const DIAS_CANCELADAS = 10;   // no más: el stock de ventas viejas ya se pudo haber recontado a mano

export async function auditarVentasML({ dias = 7, reparar = false, cadaMin = 0, tiempoMax = 35000 } = {}) {
    const inicio = Date.now();
    dias = Math.min(31, Math.max(1, Number(dias) || 7));
    const db = barberDb();
    const estado = (await db.doc(ESTADO).get()).data() || {};
    if (cadaMin && !estado.pendientes && !estado.canceladasPendientes && Date.now() - (estado.en?.toMillis?.() || 0) < cadaMin * 60000) {
        return { dias, reciente: true, faltan: [], pendientes: 0, canceladasPendientes: 0 };
    }
    const { userId } = await getAccessToken();
    const buscar = async (diasAtras, filtro = {}) => {
        const desde = new Date(Date.now() - diasAtras * 864e5).toISOString().replace('Z', '-00:00');
        const ordenes = [];
        for (let offset = 0; offset < 1000; offset += 50) {
            const q = new URLSearchParams({ seller: String(userId), 'order.date_created.from': desde, ...filtro, sort: 'date_desc', limit: '50', offset: String(offset) });
            const r = await mlFetch(`/orders/search?${q}`);
            ordenes.push(...(r.results || []));
            if ((r.results || []).length < 50) break;
        }
        return ordenes;
    };
    const ordenes = await buscar(dias);
    // Las de hace menos de 5 min las puede estar procesando el webhook ahora mismo: se miran en la próxima pasada
    const pagadas = ordenes.filter(o => o.status === 'paid' && inicio - Date.parse(o.date_closed || o.date_created) > 5 * 60000);
    const vistas = new Set(estado.registradas || []);
    const faltan = [];
    for (const o of pagadas) {
        if (vistas.has(String(o.id))) continue;
        const filas = await db.collection('ventas_productos').where('mlOrderId', '==', String(o.id)).limit(1).get();
        if (!filas.empty) { vistas.add(String(o.id)); continue; }
        const marca = await db.doc(`ml_ordenes/${o.id}`).get();
        faltan.push({ orden: String(o.id), fecha: o.date_closed || o.date_created, pack: o.pack_id || null, items: (o.order_items || []).map(i => `${i.quantity}x ${i.item?.title}`), marca: marca.exists ? marca.data() : null });
    }
    if (reparar) {
        const cuenta = await getCuenta();
        for (const f of faltan.filter(f => !f.marca)) {
            if (Date.now() - inicio > tiempoMax) break;   // lo que quede va en la próxima pasada
            try { await procesarOrden(f.orden, cuenta?.userId); f.reparada = (await db.doc(`ml_ordenes/${f.orden}`).get()).exists; }
            catch (e) { console.error('ML auditar:', f.orden, e); f.error = String(e.message).slice(0, 200); }
        }
        if (faltan.some(f => f.reparada)) console.log('ML auditar: reparadas', faltan.filter(f => f.reparada).map(f => f.orden).join(','));
    }
    // Canceladas en ML que acá siguen contando. Las ya resueltas quedan anotadas para no releerlas.
    const canceladas = (await buscar(DIAS_CANCELADAS, { 'order.status': 'cancelled' })).filter(o => o.status === 'cancelled').map(o => String(o.id));
    const resueltas = new Set(estado.canceladas || []);
    const cancelar = [];
    for (const orden of canceladas) {
        if (resueltas.has(orden)) continue;
        const marca = (await db.doc(`ml_ordenes/${orden}`).get()).data();
        if (marca?.estado !== 'descontado') { resueltas.add(orden); continue; }   // nunca entró o ya se devolvió
        const c = { orden, reparada: false };
        cancelar.push(c);
        if (!reparar || Date.now() - inicio > tiempoMax) continue;
        try {
            await procesarOrden(orden, userId);
            c.reparada = (await db.doc(`ml_ordenes/${orden}`).get()).data()?.estado === 'devuelto';
            if (c.reparada) { resueltas.add(orden); console.log('ML auditar: cancelada', orden); }
        } catch (e) { console.error('ML auditar cancelada:', orden, e); c.error = String(e.message).slice(0, 200); }
    }
    const canceladasPendientes = cancelar.filter(c => !c.reparada).length;
    // Con marca pero sin filas no se toca (ya se procesó una vez): no cuenta como pendiente
    const pendientes = faltan.filter(f => !f.marca && !f.reparada).length;
    if (reparar) {
        faltan.filter(f => f.reparada).forEach(f => vistas.add(f.orden));
        // Se guardan solo las de esta búsqueda: las más viejas ya no se vuelven a pedir
        const registradas = pagadas.map(o => String(o.id)).filter(id => vistas.has(id));
        await db.doc(ESTADO).set({ registradas, pendientes, canceladas: canceladas.filter(id => resueltas.has(id)), canceladasPendientes, en: new Date() });
    }
    return { dias, pagadas: pagadas.length, faltan, pendientes, canceladas: cancelar, canceladasPendientes };
}
