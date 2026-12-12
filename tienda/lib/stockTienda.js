// Venta de la tienda web pagada → descuenta del stock único de la barbería (productos_barber, el mismo de
// recepcionista, anotar y MercadoLibre) los productos enlazados (productos_barber/{id}.tiendaId) y copia el
// stock nuevo a ML y a la tienda. Lo llama api/webhook.js cuando MercadoPago aprueba el pago.
// Idempotente: MercadoPago repite la notificación, así que cada pedido deja su marca en tienda_ventas_stock/{pedido}
// (solo el servidor la escribe: las reglas de la barbería la dejan fuera del alcance de los clientes).
import { FieldValue } from 'firebase-admin/firestore';
import { barberDb } from './barberAdmin.js';
import { PRODUCTOS, sincronizarStock } from './ml.js';

const MARCAS = 'tienda_ventas_stock';

// items: [{id, quantity}] de la preferencia de MercadoPago (la armó checkout.js con precios del servidor).
export async function descontarVentaTienda(pedidoId, items) {
    pedidoId = String(pedidoId || '');
    if (!/^[\w-]{1,120}$/.test(pedidoId)) return [];
    const cantidades = {};
    for (const it of items || []) {
        const id = String(it?.id || ''), cant = Math.floor(Number(it?.quantity) || 0);
        if (/^[\w-]{1,100}$/.test(id) && cant > 0 && cant <= 1000) cantidades[id] = (cantidades[id] || 0) + cant;
    }
    const ids = Object.keys(cantidades).slice(0, 30); // límite del filtro "in" de Firestore
    if (!ids.length) return [];

    const db = barberDb();
    const marca = db.doc(`${MARCAS}/${pedidoId}`);
    let tocados = [];
    await db.runTransaction(async tx => {
        tocados = [];
        if ((await tx.get(marca)).exists) return; // ya se descontó
        const enlazados = await tx.get(db.collection(PRODUCTOS).where('tiendaId', 'in', ids));
        const lineas = [];
        enlazados.docs.forEach(d => {
            const p = d.data(), cant = cantidades[p.tiendaId];
            if (!cant || p.oculto) return;
            tx.update(d.ref, { stock: FieldValue.increment(-cant) });
            lineas.push({ productoId: d.id, tiendaId: p.tiendaId, cantidad: cant });
        });
        tx.set(marca, { lineas, procesadoEn: FieldValue.serverTimestamp() });
        tocados = lineas.map(l => l.productoId);
    });
    if (tocados.length) await sincronizarStock(tocados);
    return tocados;
}
