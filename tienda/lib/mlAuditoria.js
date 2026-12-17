// Ventas pagadas de MercadoLibre que no quedaron registradas en ventas_productos (el aviso de ML se perdió o el
// proceso se cortó: pasó el 16-17/12/2026 con 5 ventas). Con reparar, las que no tienen marca en ml_ordenes
// (el webhook nunca las procesó) pasan por el mismo proceso del webhook: registra la venta, descuenta stock,
// calcula el neto y factura si falta (idempotente por ml_ordenes y arca_facturas, así que repetirlo no hace daño).
// Lo usan /api/ml?action=auditar (recepcionista/anotar al abrir, cada 20 min) y el cron diario de /api/uso.
import { barberDb } from './barberAdmin.js';
import { mlFetch, getAccessToken, getCuenta } from './ml.js';
import { procesarOrden } from '../api/ml-webhook.js';

export async function auditarVentasML({ dias = 7, reparar = false } = {}) {
    dias = Math.min(31, Math.max(1, Number(dias) || 7));
    const { userId } = await getAccessToken();
    const desde = new Date(Date.now() - dias * 864e5).toISOString().replace('Z', '-00:00');
    const ordenes = [];
    for (let offset = 0; offset < 1000; offset += 50) {
        const q = new URLSearchParams({ seller: String(userId), 'order.date_created.from': desde, sort: 'date_desc', limit: '50', offset: String(offset) });
        const r = await mlFetch(`/orders/search?${q}`);
        ordenes.push(...(r.results || []));
        if ((r.results || []).length < 50) break;
    }
    const pagadas = ordenes.filter(o => o.status === 'paid');
    const db = barberDb();
    const faltan = [];
    for (const o of pagadas) {
        const filas = await db.collection('ventas_productos').where('mlOrderId', '==', String(o.id)).limit(1).get();
        if (!filas.empty) continue;
        const marca = await db.doc(`ml_ordenes/${o.id}`).get();
        faltan.push({ orden: String(o.id), fecha: o.date_closed || o.date_created, pack: o.pack_id || null, items: (o.order_items || []).map(i => `${i.quantity}x ${i.item?.title}`), marca: marca.exists ? marca.data() : null });
    }
    if (reparar) {
        const cuenta = await getCuenta();
        for (const f of faltan.filter(f => !f.marca).slice(0, 10)) {
            try { await procesarOrden(f.orden, cuenta?.userId); f.reparada = (await db.doc(`ml_ordenes/${f.orden}`).get()).exists; }
            catch (e) { console.error('ML auditar:', f.orden, e); f.error = String(e.message).slice(0, 200); }
        }
        if (faltan.some(f => f.reparada)) console.log('ML auditar: reparadas', faltan.filter(f => f.reparada).map(f => f.orden).join(','));
    }
    return { dias, pagadas: pagadas.length, faltan };
}
