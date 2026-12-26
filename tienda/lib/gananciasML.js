// "Ganancias ML": cuánto quedó de cada venta de MercadoLibre (pantalla Ganancias ML de recepcionista y anotar, solo dueños).
//
// Facturado = lo que pagó el comprador por el producto (ventas_productos.total, lo anota ml-webhook.js).
// Neto      = lo que deposita MercadoPago por la venta: transaction_details.net_received_amount del pago (ya descontados
//             comisión de ML, costo de envío a cargo nuestro y retenciones), menos lo devuelto. El detalle sale de
//             charges_details del pago (solo los cargos "from: collector", los del comprador no son nuestros).
// Ganancia  = neto − costo de compra (productos_barber/{id}.costo, lo cargan los dueños en la pantalla; la venta guarda
//             costoUnit al entrar, así cambiar el costo después no toca las ventas viejas que ya lo tenían).
// Flex      = en los envíos Flex, lo que paga ML por la zona − lo que cobra la logística (mlFlex en la primera fila de
//             la orden, ml-{orden}-0; va desde que entra la venta según la dirección del comprador —estimado— y
//             lib/mlFlex.js lo confirma al despacharse; tarifas en lib/flexZonas.js tarifaFlex).
//             La ganancia de la venta la suma: neto + diferencia del Flex − costo.
//
// El neto es de la orden entera: se reparte entre sus filas de ventas_productos según el total de cada una
// (kits y órdenes con varios productos). Se guarda en cada fila (mlNeto, mlCargos) y en ml_ordenes/{orden}.neto.
// ml-webhook.js lo calcula apenas entra la venta; reporteGanancias completa las que falten (las de antes de esto).
import { FieldValue } from 'firebase-admin/firestore';
import { barberDb } from './barberAdmin.js';
import { mlFetch, PRODUCTOS } from './ml.js';
import { pagoMP } from './convenio.js';
import { tarifaFlex, zonaDe } from './flexZonas.js';

const VENTAS = 'ventas_productos';
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

// Tipo de cargo de MP → columna del detalle
const columna = c => {
    const t = String(c.type || '').toLowerCase(), n = String(c.name || '').toLowerCase();
    if (t === 'tax') return 'impuestos';
    if (t === 'shipping' || /shp|envio|shipping/.test(n)) return 'envio';
    if (t === 'fee') return 'comision';
    return 'otros';
};

// Costo de compra de referencia por nombre (lo que dijo el dueño, 12/2026), para los productos sin costo cargado a mano
// (productos_barber.costo manda). Repetido en assets/ganancias-ml.js: cambiar en los dos.
export const COSTOS_REFERENCIA = [
    [/^(?=.*after\s*shave).*\blevel\b/i, 3350],   // Original Level (dueño, 23/12/2026); va antes: los Original Black salen 4.500
    [/after\s*shave/i, 4500],
    [/alfombra/i, 9500],
    [/spray/i, 4250],
    [/^(?!.*papel).*\bcapas?\b/i, 11900]   // capas de corte (no el "Papel cuello 5 capas")
];
// Costo fijo de un kit por el título de la publicación (dueño, 21/12/2026): el Kit x3 aftershave cuesta $13.500 en
// total, tengan el costo que tengan sus productos o lo que guardó la venta (costoUnit). [título, unidades, costo del kit]
// Repetido en assets/ganancias-ml.js: cambiar en los dos.
export const COSTOS_KIT = [
    [/^(?=.*after\s*shave).*\blevel\b/i, 3, 10050],   // Level: 3 × 3.350
    [/after\s*shave/i, 3, 13500]
];
export function costoFijoKit(titulo) {
    const t = String(titulo || ''), u = unidadesKit(t);
    return COSTOS_KIT.find(([re, n]) => n === u && re.test(t))?.[2] ?? null;
}
// Costo por unidad de una fila de venta: kit con costo fijo (enlazada: la fila va en unidades de producto, así que el
// kit se reparte entre sus unidades; sin enlazar: la fila va en kits) → si no, el que guardó la venta → el actual.
export function costoUnitVenta(v, costoActual) {
    const fijo = costoFijoKit(v.mlTitulo);
    if (fijo != null) return v.productoId ? fijo / unidadesKit(v.mlTitulo) : fijo;
    return v.costoUnit != null ? Number(v.costoUnit) : costoActual;
}
const numero = c => c === null || c === undefined || c === '' || isNaN(Number(c)) ? null : Number(c);
// Sin producto del local (publicación sin enlazar) el costo de referencia sale del título de la publicación: si es un
// kit ("Kit x3 Aftershave") cuesta las unidades del kit, no un aftershave suelto.
export function costoDeProducto(prod, nombre) {
    const manual = numero(prod?.costo);
    if (manual != null) return manual;
    const n = String(prod?.name || nombre || '');
    const ref = COSTOS_REFERENCIA.find(([re]) => re.test(n))?.[1] ?? null;
    return ref == null ? null : ref * (prod ? 1 : unidadesKit(n));
}

// Unidades que trae una publicación según su título ("Kit x3", "x 3 unidades", "Pack 3"); 1 si no dice.
// Repetido en assets/ganancias-ml.js: cambiar en los dos.
const MEDIDA = String.raw`(?!\s*(?:ml|cc|gr?|kg|lts?|l|cm|mm|m)\b)`;
export function unidadesKit(titulo) {
    const t = String(titulo || '');
    const m = t.match(new RegExp(String.raw`\b(?:x|por)\s*(\d{1,2})\b` + MEDIDA, 'i'))
        || t.match(/\b(\d{1,2})\s*(?:u|un|unid|unidades)\b/i)
        || t.match(new RegExp(String.raw`\b(?:kit|pack|combo)\s*(?:de\s*)?(\d{1,2})\b` + MEDIDA, 'i'));
    const n = m ? Number(m[1]) : 1;
    return n >= 2 && n <= 24 ? n : 1;
}

// Las filas de un kit (ml-{orden}-{i} y ml-{orden}-{i}-{k}: una por producto descontado) son UNA venta de la
// publicación: un solo nombre (el título), las unidades del kit vendidas y un solo envío.
export const lineaDeFila = id => (String(id || '').match(/^(ml-\d+-\d+)(?:-\d+)?$/) || [])[1] || null;
export function esKitML(filas) {
    return filas.length > 1 || !!filas[0]?.mlKit || unidadesKit(filas[0]?.mlTitulo) > 1;
}
// "Kit x3 Aftershave": unidades por kit + la palabra que comparten sus productos (igual que en assets/ganancias-ml.js)
export function nombreKit(filas) {
    if (!filas.every(f => f.productoId)) return null;
    const unidades = Math.round(filas.reduce((t, f) => t + (Number(f.cantidad) || 0), 0) / (kitsVendidos(filas) || 1));
    const palabras = filas.map(f => String(f.producto || '').trim().split(/\s+/)[0] || '');
    if (unidades < 2 || !palabras[0] || palabras.some(w => w.toLowerCase() !== palabras[0].toLowerCase())) return null;
    return `Kit x${unidades} ${palabras[0]}`;
}
export function kitsVendidos(filas) {
    const f = filas[0];
    if (f?.mlCantidad != null) return Number(f.mlCantidad);
    if (filas.length > 1) return Math.min(...filas.map(x => Number(x.cantidad) || 1));
    const u = unidadesKit(f?.mlTitulo), c = Number(f?.cantidad) || 1;
    return f?.productoId && c % u === 0 ? c / u : c;
}

// Versión del cálculo: las ventas con otra se recalculan (la app lo pide sola).
export const CALCULO = 5;   // 3: carrito (varias órdenes, un solo envío) → Flex/embalaje una sola vez; 4: Flex pagado por ML dentro del depósito; 5: Flex con envío gratis a nuestro cargo

// Días en los que una venta sin comisión de ML se considera "todavía no informada" (repetido en assets/ganancias-ml.js).
export const DIAS_COMISION = 4;
const sinComision = v => !(Number(v.mlCargos?.comision) > 0);

// Neto y cargos de una orden de ML. null si algún pago no se pudo leer (se reintenta la próxima vez).
// En Flex, si el comprador pagó el envío, esa plata viene adentro del depósito de MP: se separa (envioCobrado) para que
// el neto sea solo lo del producto y el envío se cuente una sola vez, en la diferencia con la logística.
export async function netoDeOrden(order) {
    const pagos = (order.payments || []).filter(p => p.status === 'approved');
    if (!pagos.length) return null;
    const cargos = { comision: 0, envio: 0, impuestos: 0, otros: 0 };
    const mp = { cobrado: 0, depositado: 0, envioComprador: 0, extra: 0 };
    let neto = 0;
    for (const p of pagos) {
        const pago = await pagoMP(p.id);
        let suma = 0;
        for (const c of pago.charges_details || []) {
            if (c.accounts?.from && c.accounts.from !== 'collector') continue;
            const monto = (Number(c.amounts?.original) || 0) - (Number(c.amounts?.refunded) || 0);
            if (!monto) continue;
            cargos[columna(c)] += monto;
            suma += monto;
        }
        const recibido = pago.transaction_details?.net_received_amount;
        const devuelto = Number(pago.transaction_amount_refunded) || 0;
        const items = Number(p.transaction_amount ?? pago.transaction_amount) || 0;
        const dep = (recibido != null ? Number(recibido) : items - suma) - devuelto;
        neto += dep;
        mp.depositado += dep;
        mp.cobrado += Number(pago.transaction_details?.total_paid_amount ?? p.total_paid_amount ?? pago.transaction_amount) || 0;
        mp.envioComprador += Number(p.shipping_cost ?? pago.shipping_amount) || 0;
        mp.extra += Math.max(0, dep - (items - suma - devuelto));   // lo depositado de más sobre el producto (envío pagado por el comprador)
    }
    // Recién pagada, MP a veces todavía no le descontó al pago la comisión de ML (pasó el 16/12/2026 con la orden
    // 2000020253055422: "te quedó" el 97% y la ganancia salió el doble). Si el pago no trae ningún cargo de comisión
    // pero la orden sí tiene costo por venta (sale_fee), no se estima (pedido del dueño, 21/12/2026): queda sin neto y la
    // app muestra "calculando" y lo vuelve a pedir hasta que ML informe lo que cobró.
    // El 22 y 23/12/2026 pasó también con sale_fee vacío (órdenes 2000020406658334 y 2000020410361160: "te quedó" el 96%):
    // en los primeros días una venta sin comisión siempre se toma como no informada. Después, sin sale_fee, es que no cobró.
    if (!(cargos.comision > 0)) {
        const reciente = Date.now() - Date.parse(order.date_closed || order.date_created) < DIAS_COMISION * 864e5;
        const comisionOrden = (order.order_items || []).reduce((t, oi) => t + (Number(oi.sale_fee) || 0) * (Number(oi.quantity) || 0), 0);
        if (comisionOrden > 0 || reciente) throw new Error('ML todavía no informó cuánto cobró por esta venta');
    }
    const envio = order.shipping?.id ? await mlFetch(`/shipments/${order.shipping.id}`).catch(() => null) : null;
    const tipoEnvio = envio ? (envio.logistic_type || envio.logistic?.type || null) : null;
    // Flex: lo que entró por el envío dentro del depósito se saca del neto del producto (después flexDe lo cuenta una
    // sola vez, menos la logística). Puede ser lo que pagó el comprador o lo que ML paga por el Flex: en el detalle de
    // la venta figura como "Descuentos y bonificaciones" y en el pago de MP NO viene como shipping_cost (21/12/2026,
    // alfombra 2000016791886657: $21.700 − $5.995 + $4.990 = $20.695 depositados, y se contaban como del producto
    // además de los $4.990 de la tarifa Flex). Por eso se toma lo depositado de más sobre el producto (extra).
    let envioCobrado = 0, envioGratis = false;
    if (tipoEnvio === 'self_service') {
        envioCobrado = mp.extra > 0 ? mp.extra : mp.envioComprador;
        neto -= envioCobrado;
        // Envío gratis ofrecido por nosotros (publicaciones desde el umbral de envío gratis): el comprador no paga envío
        // y ML NO paga la tarifa Flex de la zona; solo da una bonificación chica (el descuento sobre nuestro costo de
        // envío, "Descuentos y bonificaciones" en el detalle de la venta) y la moto la pagamos igual.
        // 23/12/2026, Kit X3 Black 2000020418624776 (Zona 3): receiver.cost 0, senders.cost 9.441, bonificación $1.049
        // → entra $1.049, no $10.490. La bonificación no viene en el pago de MP: no se resta del neto.
        if (!(envioCobrado > 0)) {
            const costos = await mlFetch(`/shipments/${order.shipping.id}/costs`).catch(() => null);
            const nuestro = (costos?.senders || []).reduce((t, s) => t + (Number(s.cost) || 0), 0);
            if (costos && Number(costos.receiver?.cost) === 0 && nuestro > 0) {
                envioGratis = true;
                envioCobrado = (costos.senders || []).reduce((t, s) => t + (s.discounts || []).reduce((u, d) => u + (Number(d.promoted_amount) || 0), 0), 0);
            }
        }
    }
    // Si el envío a nuestro cargo no vino descontado en el pago, ML lo cobra aparte (factura de ML): se resta igual.
    // En Flex el envío lo hace nuestra logística: eso va aparte (mlFlex), no se resta acá.
    if (!cargos.envio && order.shipping?.id && tipoEnvio !== 'self_service') {
        const costos = await mlFetch(`/shipments/${order.shipping.id}/costs`).catch(() => null);
        const envio = (costos?.senders || []).reduce((t, s) => t + (Number(s.cost) || 0), 0);
        if (envio > 0) { cargos.envio += envio; neto -= envio; }
    }
    return {
        neto: r2(neto), cargos: Object.fromEntries(Object.entries(cargos).map(([k, v]) => [k, r2(v)])),
        logistica: tipoEnvio, envioCobrado: r2(envioCobrado), envioGratis,
        // Carrito: ML arma una orden por producto pero un solo envío; el envío "es" de la orden que figura en él
        envioId: order.shipping?.id ? String(order.shipping.id) : null, envioOrden: envio?.order_id ? String(envio.order_id) : null,
        mp: Object.fromEntries(Object.entries(mp).map(([k, v]) => [k, r2(v)]))
    };
}

// Diferencia del envío Flex de una fila: lo que entró por el envío (lo que pagó el comprador y vino en el depósito, o
// si no, la tarifa de ML de la zona; con envío gratis a nuestro cargo, solo la bonificación) − lo que cobra la
// logística. null si no es Flex o falta la tarifa. Repetido en assets/ganancias-ml.js.
export function flexDe(v) {
    const f = v.mlFlex;
    if (!f || f.logistica == null || v.mlEnvioDe) return null;   // mlEnvioDe: el envío del carrito está en otra orden
    const paga = v.mlEnvioGratis ? (Number(v.mlEnvioCobrado) || 0) : Number(v.mlEnvioCobrado) > 0 ? Number(v.mlEnvioCobrado) : f.pagaML;
    if (paga == null) return null;
    return { zona: f.zona, pagaML: paga, logistica: f.logistica, diferencia: paga - f.logistica, gratis: !!v.mlEnvioGratis };
}

// Envío de la orden, una vez por venta (en la primera fila, ml-{orden}-0): embalaje (etiqueta $50 + bolsa $70) en todo
// lo que se despacha, y lo que ML paga por paquete despachado en nuestro punto de despacho (envíos de ML, no Flex).
// Datos del dueño (12/2026). Repetido en assets/ganancias-ml.js: cambiar en los dos.
export const EMPAQUE = 120, PUNTO_DESPACHO = 180;
const SE_DESPACHA = ['self_service', 'xd_drop_off', 'cross_docking', 'drop_off'];
export function envioDe(v) {
    if (!/^ml-\d+-0$/.test(v.id || '') || !SE_DESPACHA.includes(v.mlLogistica) || v.mlEnvioDe) return null;
    const punto = v.mlLogistica === 'self_service' ? 0 : PUNTO_DESPACHO;
    return { empaque: EMPAQUE, punto, neto: punto - EMPAQUE };
}

// Calcula el neto de la orden y lo reparte en sus filas de ventas_productos. Devuelve true o tira el motivo.
export async function guardarNetoOrden(orderId, order = null) {
    const db = barberDb();
    const filas = await db.collection(VENTAS).where('mlOrderId', '==', String(orderId)).get();
    if (filas.empty) throw new Error('La venta no está registrada');
    order = order || await mlFetch(`/orders/${orderId}`);
    if (order.status !== 'paid') throw new Error(`La venta está "${order.status}" en ML`);
    const r = await netoDeOrden(order);
    if (!r) throw new Error('La venta no tiene un pago aprobado en MercadoPago');
    const total = filas.docs.reduce((t, d) => t + (Number(d.data().total) || 0), 0);
    // Carrito: si el envío figura a nombre de otra orden, el Flex, el embalaje y el punto de despacho van solo en esa
    const envioDe = r.envioOrden && r.envioOrden !== String(orderId) ? r.envioOrden : null;
    const batch = db.batch();
    filas.docs.forEach(d => {
        const parte = total ? (Number(d.data().total) || 0) / total : 1 / filas.size;
        const primeraFila = d.id === `ml-${orderId}-0`;
        batch.update(d.ref, {
            mlNeto: r2(r.neto * parte),
            mlCargos: Object.fromEntries(Object.entries(r.cargos).map(([k, v]) => [k, r2(v * parte)])),
            mlLogistica: r.logistica || null,
            mlCalc: CALCULO,
            mlEnvioId: r.envioId || null,
            mlEnvioDe: envioDe,
            ...(envioDe ? { mlFlex: FieldValue.delete() } : {}),
            // el envío es de la orden: va solo en la primera fila (como mlFlex)
            ...(primeraFila ? { mlEnvioCobrado: r.envioCobrado, mlEnvioGratis: r.envioGratis, mlPago: r.mp } : {})
        });
    });
    // Flex: la ganancia del envío (según la zona) va desde que entra la venta, sin esperar al despacho.
    // Si ya salió, la zona sale de la marca del envío; si no, de la dirección del comprador (estimado: true hasta que
    // lib/mlFlex.js lo anota al despacharse con la misma cuenta).
    const primera = filas.docs.find(d => d.id === `ml-${orderId}-0`);
    if (primera && !envioDe && !primera.data().mlFlex && order.shipping?.id) {
        const zonasDoc = (await db.doc('flex_config/zonas').get()).data()?.zonas;
        const zonas = Array.isArray(zonasDoc) ? zonasDoc : [];
        const marca = (await db.doc(`ml_flex/${order.shipping.id}`).get()).data();
        if (marca?.zona) {
            batch.update(primera.ref, { mlFlex: tarifaFlex(marca.zona, zonas) });
        } else if (r.logistica === 'self_service' && !marca?.noFlex) {
            const s = await mlFetch(`/shipments/${order.shipping.id}`).catch(() => null);
            const dir = s?.receiver_address || s?.destination?.shipping_address;
            if (dir) batch.update(primera.ref, { mlFlex: { ...tarifaFlex(zonaDe(dir, zonas), zonas), estimado: true } });
        }
    }
    batch.set(db.doc(`ml_ordenes/${orderId}`), { neto: { ...r, calculadoEn: FieldValue.serverTimestamp() } }, { merge: true });
    await batch.commit();
    return true;
}

// Rango [desde, hasta) de fechas 'YYYY-MM-DD' del mes
function rangoMes(mes) {
    const [a, m] = mes.split('-').map(Number);
    const sig = m === 12 ? `${a + 1}-01` : `${a}-${String(m + 1).padStart(2, '0')}`;
    return { desde: `${mes}-01`, hasta: `${sig}-01` };
}

// Resumen del mes por producto. tiempoMax: deja de completar netos pasado ese tiempo (faltan > 0 → volver a pedir).
export async function reporteGanancias(mes, { tiempoMax = 25000 } = {}) {
    if (!/^\d{4}-\d{2}$/.test(mes || '')) {
        mes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit' }).format(new Date());
    }
    const inicio = Date.now();
    const db = barberDb();
    const { desde, hasta } = rangoMes(mes);
    // Solo por fecha (sin índice compuesto); las del local se descartan acá
    const [snap, prodsSnap] = await Promise.all([
        db.collection(VENTAS).where('fecha', '>=', desde).where('fecha', '<', hasta).get(),
        db.collection(PRODUCTOS).get()
    ]);
    let ventas = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(v => v.canal === 'ml' && !v.eliminado);

    // Completar el neto de las órdenes que no lo tienen
    const sinNeto = [...new Set(ventas.filter(v => (v.mlNeto == null || v.mlCalc !== CALCULO || sinComision(v)) && v.mlOrderId).map(v => v.mlOrderId))];
    let faltan = 0, completadas = 0;
    for (let i = 0; i < sinNeto.length; i += 4) {
        if (Date.now() - inicio > tiempoMax) { faltan = sinNeto.length - i; break; }
        const lote = await Promise.all(sinNeto.slice(i, i + 4).map(id =>
            guardarNetoOrden(id).catch(e => { console.warn('ganancias ML neto:', id, e.message); return false; })));
        lote.forEach(ok => ok ? completadas++ : faltan++);
    }
    if (completadas) {
        const again = await db.collection(VENTAS).where('fecha', '>=', desde).where('fecha', '<', hasta).get();
        ventas = again.docs.map(d => ({ id: d.id, ...d.data() })).filter(v => v.canal === 'ml' && !v.eliminado);
    }

    // Neto guardado sin la comisión de ML en una venta reciente: no es lo que queda, no suma hasta que ML la informe
    const limite = new Date(Date.now() - DIAS_COMISION * 864e5).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    ventas.forEach(v => { if (v.mlNeto != null && sinComision(v) && v.fecha >= limite) v.mlNeto = null; });

    // Flex de ventas viejas (despachadas antes de que se anotara en la venta): el día de despacho guarda la orden
    const sinFlex = ventas.filter(v => v.mlOrderId && v.id === `ml-${v.mlOrderId}-0` && !v.mlFlex);
    if (sinFlex.length) {
        const fin = new Date(hasta + 'T12:00:00Z'); fin.setUTCDate(fin.getUTCDate() + 20);
        const [dias, cfg] = await Promise.all([
            db.collection('flex_despachos').where('fecha', '>=', desde).where('fecha', '<', fin.toISOString().slice(0, 10)).get(),
            db.doc('flex_config/zonas').get()
        ]);
        const zonas = Array.isArray(cfg.data()?.zonas) ? cfg.data().zonas : [];
        const zonaDeOrden = {};
        dias.docs.forEach(d => Object.values(d.data().envios || {}).forEach(e => { if (e?.orden) zonaDeOrden[e.orden] = e.zona; }));
        const batch = db.batch();
        let n = 0;
        for (const v of sinFlex) {
            const zona = zonaDeOrden[v.mlOrderId];
            if (!zona) continue;
            v.mlFlex = tarifaFlex(zona, zonas);
            batch.update(db.doc(`${VENTAS}/${v.id}`), { mlFlex: v.mlFlex });
            n++;
        }
        if (n) await batch.commit();
    }

    const prods = Object.fromEntries(prodsSnap.docs.map(d => [d.id, d.data()]));
    const costoActual = (id, nombre) => costoDeProducto(id ? prods[id] : null, nombre);

    const grupos = {};
    const totales = { facturado: 0, neto: 0, costo: 0, ganancia: 0, unidades: 0, ventas: new Set(), sinNeto: 0, sinCosto: 0,
        cargos: { comision: 0, envio: 0, impuestos: 0, otros: 0 }, flex: { envios: 0, pagaML: 0, logistica: 0, diferencia: 0, sinTarifa: 0 },
        despacho: { paquetes: 0, empaque: 0, puntos: 0, punto: 0 } };
    for (const v of ventas) {
        const clave = v.productoId || `ml:${v.mlItemId || v.producto}`;
        const g = grupos[clave] ||= {
            clave, productoId: v.productoId || null, nombre: v.productoId ? (prods[v.productoId]?.name || v.producto) : (v.mlTitulo || v.producto),
            costoActual: costoActual(v.productoId, v.productoId ? (prods[v.productoId]?.name || v.producto) : (v.mlTitulo || v.producto)),
            unidades: 0, facturado: 0, neto: 0, costo: 0, ganancia: 0, ventas: 0, sinNeto: 0, sinCosto: 0
        };
        const cant = Number(v.cantidad) || 0, facturado = Number(v.total) || 0;
        const cu = costoUnitVenta(v, g.costoActual);
        if (v.mlFlex) {
            const fx = flexDe(v);
            totales.flex.envios++;
            if (!fx) totales.flex.sinTarifa++;
            else { totales.flex.pagaML += fx.pagaML; totales.flex.logistica += fx.logistica; totales.flex.diferencia += fx.diferencia; }
        }
        const env = envioDe(v);
        if (env) {
            totales.despacho.paquetes++; totales.despacho.empaque += env.empaque;
            if (env.punto) { totales.despacho.puntos++; totales.despacho.punto += env.punto; }
        }
        g.unidades += cant; g.facturado += facturado; g.ventas++;
        totales.unidades += cant; totales.facturado += facturado; totales.ventas.add(v.mlOrderId || v.id);
        if (v.mlNeto == null) { g.sinNeto++; totales.sinNeto++; continue; }
        g.neto += v.mlNeto; totales.neto += v.mlNeto;
        Object.keys(totales.cargos).forEach(k => { totales.cargos[k] += Number(v.mlCargos?.[k]) || 0; });
        if (cu == null) { g.sinCosto++; totales.sinCosto++; continue; }
        g.costo += cu * cant; g.ganancia += v.mlNeto - cu * cant;
        totales.costo += cu * cant; totales.ganancia += v.mlNeto - cu * cant;
    }
    // Una fila por venta (orden de ML) con su desglose, la más nueva primero
    const porOrden = {};
    for (const v of ventas) {
        const k = v.mlOrderId || v.id;
        const o = porOrden[k] ||= { orden: v.mlOrderId || null, fecha: v.fecha, hora: v.creadoEn?.toMillis?.() || 0, lineas: {},
            facturado: 0, neto: null, cargos: { comision: 0, envio: 0, impuestos: 0, otros: 0 }, costo: 0, sinCosto: false, flex: null, despacho: null };
        if (v.mlFlex) o.flex = flexDe(v) || { zona: v.mlFlex.zona, diferencia: null };
        if (envioDe(v)) o.despacho = envioDe(v);
        const cant = Number(v.cantidad) || 0;
        const cu = costoUnitVenta(v, costoActual(v.productoId, v.mlTitulo || v.producto));
        (o.lineas[lineaDeFila(v.id) || v.id] ||= []).push(v);
        o.facturado += Number(v.total) || 0;
        if (v.mlNeto != null) {
            o.neto = (o.neto || 0) + v.mlNeto;
            Object.keys(o.cargos).forEach(c => { o.cargos[c] += Number(v.mlCargos?.[c]) || 0; });
        }
        if (cu == null) o.sinCosto = true; else o.costo += cu * cant;
    }
    // Un renglón por publicación vendida: un kit va con su título y la cantidad de kits, no producto por producto
    const itemsDe = o => Object.values(o.lineas).map(filas => esKitML(filas)
        ? { nombre: nombreKit(filas) || filas[0].mlTitulo || filas[0].producto, cantidad: kitsVendidos(filas), kit: true }
        : { nombre: filas[0].productoId ? (prods[filas[0].productoId]?.name || filas[0].producto) : (filas[0].mlTitulo || filas[0].producto), cantidad: Number(filas[0].cantidad) || 0 });
    const detalle = Object.values(porOrden).map(({ lineas, ...o }) => ({
        ...o, items: itemsDe({ lineas }), facturado: r2(o.facturado), neto: o.neto == null ? null : r2(o.neto), costo: r2(o.costo),
        cargos: Object.fromEntries(Object.entries(o.cargos).map(([k, v]) => [k, r2(v)])),
        ganancia: o.neto == null || o.sinCosto ? null : r2(o.neto + (o.flex?.diferencia || 0) + (o.despacho?.neto || 0) - o.costo)
    })).sort((a, b) => b.fecha.localeCompare(a.fecha) || b.hora - a.hora);

    const filas = Object.values(grupos).map(g => ({ ...g, facturado: r2(g.facturado), neto: r2(g.neto), costo: r2(g.costo), ganancia: r2(g.ganancia) }))
        .sort((a, b) => b.facturado - a.facturado);
    return {
        mes, faltan, filas, ventas: detalle,
        totales: { ...totales, ventas: totales.ventas.size, facturado: r2(totales.facturado), neto: r2(totales.neto), costo: r2(totales.costo),
            ganancia: r2(totales.ganancia + totales.flex.diferencia + totales.despacho.punto - totales.despacho.empaque), gananciaProductos: r2(totales.ganancia), cargos: Object.fromEntries(Object.entries(totales.cargos).map(([k, v]) => [k, r2(v)])) }
    };
}

// Costo de compra de un producto del local (null lo borra)
// Costo de una publicación de ML que no está enlazada a un producto del local (ej. Shampoo Kit X3 Silver):
// queda en ml_config/costosPublicacion (lo usa el webhook en las ventas nuevas) y se anota como costoUnit en las
// ventas sin enlazar que ya entraron de esa publicación. Costo por cada una vendida (si es un kit, el kit entero).
export const COSTOS_PUBLICACION = 'ml_config/costosPublicacion';
export async function guardarCostoPublicacion(itemId, costo) {
    const id = String(itemId || '');
    if (!/^MLA\d+$/.test(id)) throw new Error('Publicación inválida');
    const valor = Math.round(Number(costo) * 100) / 100;
    if (!isFinite(valor) || valor < 0) throw new Error('Costo inválido');
    const db = barberDb();
    await db.doc(COSTOS_PUBLICACION).set({ [id]: valor }, { merge: true });
    const snap = await db.collection(VENTAS).where('mlItemId', '==', id).limit(300).get();
    const sinEnlazar = snap.docs.filter(d => d.data().sinEnlazar && !d.data().productoId);
    for (let i = 0; i < sinEnlazar.length; i += 400) {
        const b = db.batch();
        sinEnlazar.slice(i, i + 400).forEach(d => b.update(d.ref, { costoUnit: valor }));
        await b.commit();
    }
    return { itemId: id, costo: valor, ventas: sinEnlazar.length };
}

export async function guardarCosto(productoId, costo) {
    const id = String(productoId || '');
    if (!id || id.includes('/')) throw new Error('Producto inválido');
    const valor = costo === null || costo === '' ? null : Math.round(Number(costo) * 100) / 100;
    if (valor !== null && (!isFinite(valor) || valor < 0)) throw new Error('Costo inválido');
    const ref = barberDb().doc(`${PRODUCTOS}/${id}`);
    if (!(await ref.get()).exists) throw new Error('Ese producto no existe');
    await ref.update({ costo: valor });
    return { productoId: id, costo: valor };
}
