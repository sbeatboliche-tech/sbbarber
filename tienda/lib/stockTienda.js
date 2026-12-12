// Venta de la tienda web pagada → descuenta del stock único de la barbería (productos_barber, el mismo de
// recepcionista, anotar y MercadoLibre) los productos enlazados (productos_barber/{id}.tiendaId, y
// tiendaVariante si en la tienda es un producto con colores) y copia el stock nuevo a ML y a la tienda.
// Lo llama api/webhook.js cuando MercadoPago aprueba el pago.
// También lo llama api/notify-transfer.js?action=aprobada cuando un dueño aprueba una transferencia en el admin.
// Idempotente: MercadoPago repite la notificación, así que cada pago deja su marca en tienda_ventas_stock/{clave}:
// mp-{pago} (el número de pedido no sirve de llave para MP: lo inventa el navegador) o tr-{pedido} para las
// transferencias (esas las aprueba un dueño a mano). Solo el servidor escribe esa colección.
import { FieldValue } from 'firebase-admin/firestore';
import { barberDb } from './barberAdmin.js';
import { PRODUCTOS, sincronizarStock, tiendaIdDe, tiendaVarianteDe } from './ml.js';

const MARCAS = 'tienda_ventas_stock';
const norm = v => String(v || '').trim().toLowerCase();

// items: [{id, variante, cantidad}] (los arma webhook.js con la preferencia de MercadoPago).
export async function descontarVentaTienda(clave, pedidoId, items) {
    clave = String(clave || '');
    if (!/^(mp-\d{1,30}|tr-[\w-]{1,120})$/.test(clave)) return [];
    const porId = {}; // tiendaId → { total, porVariante: {variante: cant} }
    for (const it of items || []) {
        const id = String(it?.id || ''), cant = Math.floor(Number(it?.cantidad) || 0);
        if (!/^[\w-]{1,100}$/.test(id) || cant <= 0) continue;
        const e = (porId[id] ||= { total: 0, porVariante: {} });
        e.total += cant;
        const v = norm(it.variante);
        if (v) e.porVariante[v] = (e.porVariante[v] || 0) + cant;
    }
    const ids = Object.keys(porId).slice(0, 30); // límite del filtro "in" de Firestore
    if (!ids.length) return [];

    const db = barberDb();
    const marca = db.doc(`${MARCAS}/${clave}`);
    let tocados = [];
    await db.runTransaction(async tx => {
        tocados = [];
        if ((await tx.get(marca)).exists) return; // ya se descontó
        const enlazados = await tx.get(db.collection(PRODUCTOS).where('tiendaId', 'in', ids));
        const lineas = [];
        enlazados.docs.forEach(d => {
            const p = { id: d.id, ...d.data() };
            const e = porId[tiendaIdDe(p)];
            if (!e || p.oculto) return;
            // Enlazado a una variante: solo lo que se vendió de ese color. Si no, todo lo de ese producto.
            const cant = tiendaVarianteDe(p) ? (e.porVariante[norm(tiendaVarianteDe(p))] || 0) : e.total;
            if (!cant) return;
            tx.update(d.ref, { stock: FieldValue.increment(-cant) });
            lineas.push({ productoId: d.id, tiendaId: p.tiendaId, variante: tiendaVarianteDe(p) || null, cantidad: cant });
        });
        tx.set(marca, { pedido: String(pedidoId || '').slice(0, 120), lineas, procesadoEn: FieldValue.serverTimestamp() });
        tocados = lineas.map(l => l.productoId);
    });
    if (tocados.length) await sincronizarStock(tocados);
    return tocados;
}
