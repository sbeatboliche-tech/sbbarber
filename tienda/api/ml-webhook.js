// Notificaciones de MercadoLibre (topics orders_v2, shipments e items). Se configura en la app de developers.mercadolibre.com.ar
// como "URL de retorno de notificaciones": https://tienda.sbbarber.com.ar/api/ml-webhook
//
// Venta pagada  → se registra SIEMPRE en ventas_productos con canal 'ml' (sin enlace: sinEnlazar, no toca stock);
//                 si la publicación está enlazada (mlEnlaces, ver enlacesDe en lib/ml.js) descuenta unidades × cantidad
//                 y copia el stock nuevo a las otras publicaciones del producto
//                 (el cierre de caja ya excluye ese canal: esa plata no pasa por la caja).
// Venta cancelada después de descontar → devuelve el stock y borra la venta registrada.
// ML reintenta las notificaciones, así que todo es idempotente: ml_ordenes/{orderId} guarda qué se hizo.
//
// Publicación modificada (topic items): si el dueño cambió el stock a mano en ML, se pasa al local y de ahí a la
// tienda web y a las otras publicaciones del producto (lib/ml.js stockCambiadoEnML; las ventas no cuentan, esas
// las descuenta la orden).
//
// Envíos Flex (topic shipments, logistic_type self_service): cuando el envío pasa a despachado se suma 1 paquete
// en flex_despachos/{día de despacho} en la zona según la localidad (lib/flexZonas.js: CABA / Zona 1 / 2 / 3, con
// prioridad para las localidades cargadas en flex_config/zonas; si no se reconoce, "Sin zona"). Idempotente con ml_flex/{envío}.
//
// Factura (lib/arca.js + lib/facturaPdf.js): venta pagada → Factura C en ARCA y el PDF subido a la venta;
// cancelada → Nota de Crédito C. Cada notificación de la orden (ML manda varias: pago, envío, etc.) reintenta lo
// que haya quedado pendiente. Sin las env vars ARCA_* no hace nada.
//
// Ganancias (lib/gananciasML.js): venta pagada → se anota en cada fila lo que deposita MercadoPago (mlNeto) y el costo
// de compra del producto en ese momento (costoUnit), para la pantalla Ganancias ML. Si falla, se reintenta en la
// próxima notificación (o lo completa la pantalla al abrirla).
//
// ML pide responder 200 en menos de 500 ms: se responde enseguida y el trabajo sigue con waitUntil
// (si no, Vercel congela la función apenas se manda la respuesta).
import { waitUntil } from '@vercel/functions';
import { FieldValue } from 'firebase-admin/firestore';
import { barberDb } from '../lib/barberAdmin.js';
import { mlFetch, getCuenta, PRODUCTOS, enlacesDe, sincronizarStock, stockCambiadoEnML } from '../lib/ml.js';
import { enviarPush } from '../lib/push.js';
import { anotarFlex } from '../lib/mlFlex.js';
import { facturarVentaML } from '../lib/facturaPdf.js';
import { auditarVentasML } from '../lib/mlAuditoria.js';
import { revisarGasto } from '../lib/gasto.js';
import { guardarNetoOrden, costoDeProducto, COSTOS_PUBLICACION } from '../lib/gananciasML.js';
import { AVISOS_DEVOLUCION, estadoEnvioTexto } from '../lib/devoluciones.js';

const PATH_VENTAS = 'ventas_productos';

export default async function handler(req, res) {
    const { topic, resource, user_id } = req.body || {};
    const orderId = topic === 'orders_v2' && /^\/orders\/(\d+)$/.exec(resource || '')?.[1];
    const envioId = topic === 'shipments' && /^\/shipments\/(\d+)$/.exec(resource || '')?.[1];
    const itemId = topic === 'items' && /^\/items\/(ML[A-Z]{1,2}\d+)$/.exec(resource || '')?.[1];
    if (orderId) waitUntil(procesarOrden(orderId, user_id)
        .catch(e => console.error('ML webhook:', orderId, e))
        // Ya se respondió 200, así que ML no reintenta una venta que falló: se buscan las que hayan quedado sin registrar
        .then(() => auditarVentasML({ dias: 3, reparar: true, cadaMin: 15 }))
        .then(a => a.reciente ? null : revisarGasto())   // de paso, cada 15 min como mucho: aviso si Firebase pasó el límite del día
        .catch(e => console.error('ML webhook auditar:', e.message)));
    if (envioId) waitUntil(procesarEnvio(envioId, user_id).catch(e => console.error('ML webhook envío:', envioId, e)));
    if (itemId) waitUntil(procesarItem(itemId, user_id).catch(e => console.error('ML webhook publicación:', itemId, e)));
    res.status(200).end();
}

const fechaHoyAR = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });

export async function procesarOrden(orderId, userId) {
    const cuenta = await getCuenta();
    if (!cuenta || String(cuenta.userId) !== String(userId)) return; // notificación de otra cuenta

    const order = await mlFetch(`/orders/${orderId}`);
    // Por si la notificación del envío no llegó: si la orden ya figura despachada, se anota igual (es idempotente)
    if (order.shipping?.id) await anotarFlex(String(order.shipping.id)).catch(e => console.error('ML flex:', order.shipping.id, e));
    const pagada = order.status === 'paid';
    const cancelada = order.status === 'cancelled';
    if (!pagada && !cancelada) return;

    const db = barberDb();
    const lineas = (order.order_items || []).map(oi => ({
        itemId: oi.item?.id,
        variationId: oi.item?.variation_id ? String(oi.item.variation_id) : null,
        cantidad: Number(oi.quantity) || 0,
        precio: Number(oi.unit_price) || 0,
        titulo: oi.item?.title || ''
    })).filter(l => l.itemId && l.cantidad > 0);
    if (!lineas.length) return;

    // La factura va aparte del stock: si ARCA falla, la venta y el descuento quedan igual (y se reintenta en la próxima notificación)
    const factura = facturarVentaML(order);

    // Productos de cada línea: todos los que tengan un enlace a esa publicación (y variante, si el enlace la fija).
    // Normalmente es uno; un kit armado (ej. Kit x3 = 1 celeste + 1 verde + 1 violeta) descuenta de varios.
    // Se leen todos (~55), pero solo la primera vez que entra la venta: ML manda varios avisos por orden (pago, envío...).
    const marcaRef = db.doc(`ml_ordenes/${orderId}`);
    const yaEntro = !!(await marcaRef.get()).data()?.estado;
    const prods = !pagada || yaEntro ? [] : (await db.collection(PRODUCTOS).get()).docs.map(d => ({ id: d.id, ...d.data() })).filter(p => !p.oculto);
    const componentesDe = l => prods.flatMap(p => {
        const e = enlacesDe(p).find(e => e.itemId === l.itemId && (!e.variationId || e.variationId === l.variationId));
        return e ? [{ prod: p, unidades: e.unidades }] : [];
    });

    const fechaAR = new Date(order.date_closed || order.date_created || Date.now())
        .toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });

    let ventaNueva = false, cancelNueva = false;
    let tocados = [];
    await db.runTransaction(async tx => {
        ventaNueva = false; cancelNueva = false; tocados = []; // la transacción se puede reintentar: vale lo de la última pasada
        const marca = await tx.get(marcaRef);
        const estado = marca.exists ? marca.data().estado : null;

        if (pagada && !estado) {
            ventaNueva = true;
            const todas = lineas.map((l, i) => ({ ...l, i, comps: componentesDe(l) }));
            // Una fila por producto descontado (o una sin producto si la publicación no está enlazada).
            // La primera conserva el id de siempre (ml-{orden}-{i}); las otras del kit suman -{k}.
            const filas = todas.flatMap(l => {
                if (!l.comps.length) return [{ l, sufijo: `${l.i}`, comp: null, parte: 1 }];
                const totalU = l.comps.reduce((t, c) => t + c.unidades, 0);
                return l.comps.map((c, k) => ({ l, sufijo: k ? `${l.i}-${k}` : `${l.i}`, comp: c, parte: c.unidades / totalU }));
            });
            const enlazadas = filas.filter(f => f.comp);
            // En una transacción todas las lecturas van antes que las escrituras.
            const ids = [...new Set(enlazadas.map(f => f.comp.prod.id))];
            const snaps = await Promise.all(ids.map(id => tx.get(db.doc(`${PRODUCTOS}/${id}`))));
            // Sin enlazar: el costo que el dueño le cargó a esa publicación (una lectura, solo si hay alguna así)
            const costosPub = filas.some(f => !f.comp) ? ((await tx.get(db.doc(COSTOS_PUBLICACION))).data() || {}) : {};
            const stockNuevo = Object.fromEntries(ids.map((id, k) => [id, Number(snaps[k].data()?.stock) || 0]));
            enlazadas.forEach(f => { stockNuevo[f.comp.prod.id] = Math.max(0, stockNuevo[f.comp.prod.id] - f.l.cantidad * f.comp.unidades); });
            Object.entries(stockNuevo).forEach(([id, stock]) => tx.update(db.doc(`${PRODUCTOS}/${id}`), { stock }));
            tocados = ids;
            // Toda venta de ML queda registrada, esté enlazada o no (sin enlace no descuenta stock).
            // Se anota en unidades de cada producto; la plata del kit se reparte según las unidades de cada uno.
            filas.forEach(({ l, sufijo, comp, parte }) => {
                const u = comp?.unidades || 1;
                const total = l.precio * l.cantidad * parte;
                tx.set(db.doc(`${PATH_VENTAS}/ml-${orderId}-${sufijo}`), {
                    producto: comp ? (comp.prod.name || l.titulo) : l.titulo,
                    precio: total / (l.cantidad * u),
                    cantidad: l.cantidad * u,
                    total,
                    tipo: 'producto',
                    canal: 'ml',
                    barbero: 'MercadoLibre',
                    userEmail: null,
                    fecha: fechaAR,
                    grupoVenta: `ml-${orderId}`,
                    origen: 'ml_auto',
                    mlOrderId: String(orderId),
                    mlItemId: l.itemId,
                    mlTitulo: l.titulo,
                    // Publicación vendida: cuántas (mlCantidad) y si es un kit (varias filas o varias unidades por venta),
                    // para mostrarla como una sola venta con su título y un solo envío (assets/ganancias-ml.js agruparKitsML)
                    mlCantidad: l.cantidad,
                    ...(comp && (l.comps.length > 1 || u > 1) ? { mlKit: true, mlUnidades: u } : {}),
                    ...(comp ? { productoId: comp.prod.id } : { sinEnlazar: true }),
                    ...(comp && costoDeProducto(comp.prod, l.titulo) != null ? { costoUnit: costoDeProducto(comp.prod, l.titulo) } : {}),
                    ...(!comp && costosPub[l.itemId] != null ? { costoUnit: Number(costosPub[l.itemId]) } : {}),
                    creadoEn: FieldValue.serverTimestamp()
                });
            });
            tx.set(marcaRef, {
                estado: 'descontado',
                lineas: enlazadas.map(f => ({ i: f.l.i, productoId: f.comp.prod.id, cantidad: f.l.cantidad * f.comp.unidades })),
                ventas: filas.map(f => f.sufijo),
                sinEnlazar: todas.filter(l => !l.comps.length).map(l => ({ itemId: l.itemId, titulo: l.titulo, cantidad: l.cantidad })),
                procesadoEn: FieldValue.serverTimestamp()
            });
        } else if (cancelada && estado === 'descontado') {
            const m = marca.data();
            const lineasMarca = m.lineas || [];
            const refs = lineasMarca.map(l => db.doc(`${PRODUCTOS}/${l.productoId}`));
            await Promise.all(refs.map(r => tx.get(r)));
            lineasMarca.forEach(l => tx.update(db.doc(`${PRODUCTOS}/${l.productoId}`), { stock: FieldValue.increment(l.cantidad) }));
            // Las marcas viejas no tienen `ventas`: ahí solo se registraban las enlazadas.
            (m.ventas || lineasMarca.map(l => l.i)).forEach(i => tx.delete(db.doc(`${PATH_VENTAS}/ml-${orderId}-${i}`)));
            tocados = [...new Set(lineasMarca.map(l => l.productoId))];
            tx.update(marcaRef, { estado: 'devuelto', devueltoEn: FieldValue.serverTimestamp() });
            cancelNueva = true;
        }
    });

    // El producto puede estar en otras publicaciones (o en un kit): se les copia el stock nuevo.
    if (tocados.length) await sincronizarStock(tocados).catch(e => console.error('ML webhook sync:', orderId, e));

    // Aviso a los dueños en la app (solo la primera vez que entra la venta). Si falla, la venta ya quedó guardada.
    if (ventaNueva) {
        const total = lineas.reduce((t, l) => t + l.precio * l.cantidad, 0);
        const cuerpo = lineas.map(l => `${l.cantidad > 1 ? l.cantidad + '× ' : ''}${l.titulo}`).join(', ')
            + ` · $${total.toLocaleString('es-AR')}`;
        await enviarPush({ admins: true }, { titulo: '🛒 Venta en MercadoLibre', cuerpo, datos: { tipo: 'ml', orderId } })
            .catch(e => console.error('ML webhook push:', orderId, e));
    }
    // Venta cancelada (una sola vez, la transacción que la pasó a 'devuelto'): aviso con si ya se había despachado.
    // Queda anotada en ml_config/devoluciones para que el cron diario de devoluciones no la avise de nuevo.
    if (cancelNueva) {
        try {
            const sh = order.shipping?.id ? await mlFetch(`/shipments/${order.shipping.id}`).catch(() => null) : null;
            const envio = sh && { tipo: sh.logistic_type, despachado: !!sh.status_history?.date_shipped, entregado: !!sh.status_history?.date_delivered, devuelto: sh.status === 'returned' || /return/.test(sh.substatus || '') };
            const total = lineas.reduce((t, l) => t + l.precio * l.cantidad, 0);
            const cuerpo = lineas.map(l => `${l.cantidad > 1 ? l.cantidad + '× ' : ''}${l.titulo}`).join(', ')
                + ` · $${total.toLocaleString('es-AR')}` + (envio ? ` · ${estadoEnvioTexto(envio)}` : '') + '. El stock ya se devolvió.';
            await enviarPush({ admins: true }, { titulo: '↩️ Se canceló una venta de MercadoLibre', cuerpo, datos: { tipo: 'devolucion', orderId } });
            await db.doc(AVISOS_DEVOLUCION).set({ avisados: { [`ml-${orderId}`]: fechaHoyAR() } }, { merge: true });
        } catch (e) { console.error('ML webhook aviso cancelación:', orderId, e); }
    }
    // Neto de MercadoPago para Ganancias ML (cada notificación lo reintenta hasta que quede)
    if (pagada) {
        const m = (await marcaRef.get()).data();
        if (m?.estado === 'descontado' && !(m.neto?.cargos?.comision > 0)) await guardarNetoOrden(orderId, order).catch(e => console.error('ML webhook neto:', orderId, e));
    }
    await factura;
}

// ---- Publicación modificada (topic items): stock cambiado a mano en ML → local, tienda y las otras publicaciones ----
async function procesarItem(itemId, userId) {
    const cuenta = await getCuenta();
    if (!cuenta || String(cuenta.userId) !== String(userId)) return;
    const cambios = await stockCambiadoEnML(itemId);
    if (cambios.length) console.log('ML stock a mano:', itemId, JSON.stringify(cambios));
}

// ---- Paquetes Flex ----
async function procesarEnvio(envioId, userId) {
    const cuenta = await getCuenta();
    if (!cuenta || String(cuenta.userId) !== String(userId)) return;
    await anotarFlex(envioId);
}
