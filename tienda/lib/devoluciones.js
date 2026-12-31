// Devoluciones y contracargos de Mercado Pago (ML + tienda web, misma cuenta): cuánta plata se perdió.
// Solo lectura: GET /api/ml?action=devoluciones&dias=90 (dueños).
// Por cada pago con algo devuelto: cobrado, devuelto, cargos que MP/ML NO devolvieron (comisión, envío, impuestos)
// y lo que quedó = cobrado − cargos no devueltos − devuelto. Negativo = plata perdida (sin contar el producto,
// que puede haber vuelto o no, ni lo que se le pagó a la logística Flex por el envío de ida).
import { getAccessToken, mlFetch } from './ml.js';
import { barberDb } from './barberAdmin.js';

const columna = c => {
    const t = `${c.type || ''} ${c.name || ''}`.toLowerCase();
    if (/ml_sale_fee|meli|mercadolibre|fee|comision/.test(t) && !/ship|env/.test(t)) return 'comision';
    if (/ship|env/.test(t)) return 'envio';
    if (c.type === 'tax' || /tax|imp|iibb|reten/.test(t)) return 'impuestos';
    return 'otros';
};

async function mp(path, token) {
    const r = await fetch(`https://api.mercadopago.com${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`MP ${path.split('?')[0]}: ${r.status} ${j.message || ''}`.trim());
    return j;
}

// rango: 'date_created' (ventas de esos días) o 'date_last_updated' (pagos tocados esos días: agarra la devolución
// de una venta vieja, ej. devuelta después de entregada). reclamos: false saltea la API de reclamos (hoy da error).
export async function reporteDevoluciones(dias = 90, { tiempoMax = 45000, rango = 'date_created', reclamos = true } = {}) {
    const t0 = Date.now();
    const { token, userId } = await getAccessToken();
    const desde = new Date(Date.now() - dias * 864e5).toISOString();
    const hasta = new Date().toISOString();
    const pagos = [];
    let offset = 0, total = Infinity, cortado = false;
    while (offset < total && offset < 5000) {
        if (Date.now() - t0 > tiempoMax) { cortado = true; break; }
        const j = await mp(`/v1/payments/search?sort=date_created&criteria=desc&range=${rango}&begin_date=${desde}&end_date=${hasta}&limit=100&offset=${offset}`, token);
        total = j.paging?.total ?? 0;
        pagos.push(...(j.results || []));
        if (!(j.results || []).length) break;
        offset += 100;
    }

    const conDevolucion = pagos.filter(p => Number(p.transaction_amount_refunded) > 0 || ['refunded', 'charged_back'].includes(p.status));
    const filas = conDevolucion.map(p => {
        const cargos = { comision: 0, envio: 0, impuestos: 0, otros: 0 };
        for (const c of p.charges_details || []) {
            if (c.accounts?.from && c.accounts.from !== 'collector') continue;
            const noDevuelto = (Number(c.amounts?.original) || 0) - (Number(c.amounts?.refunded) || 0);
            if (noDevuelto) cargos[columna(c)] += noDevuelto;
        }
        // Lo que pagó el comprador incluye el envío si lo pagó él (Flex): MP le devuelve todo junto
        const cobrado = Number(p.transaction_details?.total_paid_amount ?? p.transaction_amount) || 0;
        const devuelto = p.status === 'charged_back' ? cobrado : Number(p.transaction_amount_refunded) || 0;
        // Quién puso la plata de la devolución: 'collector' = nosotros; bpp/mediación = ML (Compra Protegida)
        const refunds = (p.refunds || []).map(r => ({ monto: Number(r.amount) || 0, fuente: r.source?.type || r.source?.name || null, modo: r.funding_mode || null, fecha: (r.date_created || '').slice(0, 10) }));
        const cargosNoDevueltos = Object.values(cargos).reduce((a, b) => a + b, 0);
        const quedo = Math.round((cobrado - cargosNoDevueltos - devuelto) * 100) / 100;
        return {
            pago: p.id, orden: p.order?.id || null, nuestro: String(p.collector_id ?? '') === String(userId), compraNuestra: String(p.payer?.id ?? '') === String(userId), fecha: (p.date_created || '').slice(0, 10), estado: p.status, detalle: p.status_detail,
            origen: p.order?.type === 'mercadolibre' ? 'ml' : (p.external_reference || '').startsWith('SB') || /tienda/i.test(p.description || '') ? 'tienda' : (p.order?.type || 'otro'),
            descripcion: String(p.description || p.additional_info?.items?.[0]?.title || '').slice(0, 80),
            envio: Number(p.shipping_amount) || 0, neto: Number(p.transaction_details?.net_received_amount) || 0, refunds,
            cobrado, devuelto, parcial: devuelto > 0 && devuelto < cobrado, cargos, cargosNoDevueltos: Math.round(cargosNoDevueltos * 100) / 100, quedo
        };
    });
    // Venta de ML: ¿se despachó? ¿volvió el producto? ¿hubo reclamo? (para saber si además se perdió el producto o el envío)
    const conOrden = filas.filter(f => f.origen === 'ml' && f.orden && f.nuestro);
    for (let i = 0; i < conOrden.length; i += 6) {
        if (Date.now() - t0 > tiempoMax + 8000) break;
        await Promise.all(conOrden.slice(i, i + 6).map(async f => {
            try {
                const o = await mlFetch(`/orders/${f.orden}`);
                f.venta = { estado: o.status, motivo: o.cancel_detail?.description || o.cancel_detail?.code || null, tags: o.tags || [], cantidad: (o.order_items || []).reduce((a, x) => a + (Number(x.quantity) || 0), 0), titulo: o.order_items?.[0]?.item?.title?.slice(0, 60) || null };
                if (o.shipping?.id) {
                    const sh = await mlFetch(`/shipments/${o.shipping.id}`).catch(() => null);
                    if (sh) f.envioML = { estado: sh.status, sub: sh.substatus, tipo: sh.logistic_type, despachado: !!(sh.status_history?.date_shipped), entregado: !!(sh.status_history?.date_delivered), devuelto: sh.status === 'returned' || /return/.test(sh.substatus || '') };
                }
                if (!reclamos) return;
                const cl = await mlFetch(`/post-purchase/v1/claims/search?resource=order&resource_id=${f.orden}`).catch(e => ({ error: e.message.slice(0, 80) }));
                f.reclamo = cl.error ? { error: cl.error } : (cl.data || []).map(c => ({ id: c.id, tipo: c.type, estado: c.status, motivo: c.reason_id, etapa: c.stage, resolucion: c.resolution?.reason || null, beneficiado: c.resolution?.benefited || null }));
            } catch (e) { f.venta = { error: e.message.slice(0, 100) }; }
        }));
    }
    const suma = k => Math.round(filas.reduce((a, f) => a + (typeof k === 'function' ? k(f) : f[k]), 0) * 100) / 100;
    const aprobados = pagos.filter(p => ['approved', 'refunded', 'charged_back'].includes(p.status) || Number(p.transaction_amount_refunded) > 0);
    return {
        dias, pagosLeidos: pagos.length, pagosTotal: total === Infinity ? null : total, cortado,
        cobrados: aprobados.length, conDevolucion: filas.length,
        resumen: {
            devuelto: suma('devuelto'),
            perdido: suma(f => Math.min(0, f.quedo)),          // lo que se fue de nuestra plata
            quedoDeParciales: suma(f => Math.max(0, f.quedo)), // devoluciones parciales: lo que igual quedó
            cargosNoDevueltos: suma('cargosNoDevueltos'),
            contracargos: filas.filter(f => f.estado === 'charged_back').length
        },
        filas: filas.sort((a, b) => a.quedo - b.quedo)
    };
}

// ---- Aviso de devoluciones (cron diario de /api/uso, 7:00 AR) ----
// Las cancelaciones de ML ya avisan en el momento desde api/ml-webhook.js (marcan `ml-{orden}` en el mismo doc);
// esto agarra lo demás: devoluciones de la tienda web, de ventas ya entregadas y contracargos. Un aviso por pago.
export const AVISOS_DEVOLUCION = 'ml_config/devoluciones';
const pesos = n => '$' + Math.round(Math.abs(n)).toLocaleString('es-AR');

export function estadoEnvioTexto(envio) {
    if (!envio) return '';
    if (envio.devuelto) return 'el producto está volviendo/volvió';
    if (envio.entregado) return 'ya se había entregado: el producto tiene que volver';
    if (envio.despachado) return envio.tipo === 'self_service'
        ? 'el de Flex ya lo había escaneado: pedile a la logística que te lo devuelva'
        : 'ya se había despachado: fijate que vuelva el producto';
    // En Flex ML no se entera de que salió hasta que el repartidor escanea: puede estar en la moto igual
    if (envio.tipo === 'self_service') return 'Flex sin escanear: si ya se lo diste al de la moto, que te lo devuelva; si no, no lo despaches';
    return 'no se había despachado: no lo despaches';
}

export function textoDevolucion(f) {
    const que = f.venta?.titulo || f.descripcion || (f.origen === 'tienda' ? 'Pedido de la tienda web' : 'Venta');
    const partes = [`${que} · ${f.estado === 'charged_back' ? 'contracargo' : 'devolvieron'} ${pesos(f.devuelto)}`];
    const bpp = f.refunds?.length && f.refunds.every(r => /bpp|admin/.test(r.fuente || ''));
    if (bpp) partes.push('la puso ML (Compra Protegida)');
    const env = estadoEnvioTexto(f.envioML);
    if (env) partes.push(env);
    if (f.quedo < -1 && !bpp) partes.push(`perdiste ${pesos(f.quedo)} en comisiones/envío`);
    return partes.join(' · ');
}

export async function cronDevoluciones(enviarPush) {
    const r = await reporteDevoluciones(3, { tiempoMax: 25000, rango: 'date_last_updated', reclamos: false });
    const db = barberDb();
    const ref = db.doc(AVISOS_DEVOLUCION);
    const previo = (await ref.get()).data() || {};
    const avisados = previo.avisados || {};
    const primeraVez = !previo.revisado; // la primera vez solo marca las que ya había (no manda un aviso con las viejas)
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    // Solo ventas nuestras (no compras ni las bonificaciones/envíos que ML nos paga y después revierte)
    const nuevas = r.filas.filter(f => f.nuestro && !f.compraNuestra
        && (f.estado === 'charged_back' || (f.origen === 'ml' && f.orden) || f.origen === 'tienda')
        && !avisados[f.orden ? `ml-${f.orden}` : `mp-${f.pago}`] && !avisados[`mp-${f.pago}`]);
    if (nuevas.length && !primeraVez) {
        const aviso = nuevas.length === 1
            ? { titulo: nuevas[0].estado === 'charged_back' ? '⚠️ Contracargo en Mercado Pago' : '↩️ Devolución', cuerpo: textoDevolucion(nuevas[0]) }
            : { titulo: `↩️ ${nuevas.length} devoluciones`, cuerpo: nuevas.map(textoDevolucion).join('\n') };
        await enviarPush({ admins: true }, { ...aviso, datos: { tipo: 'devolucion' } });
    }
    if (nuevas.length) {
        nuevas.forEach(f => { avisados[f.orden ? `ml-${f.orden}` : `mp-${f.pago}`] = hoy; avisados[`mp-${f.pago}`] = hoy; });
    }
    // Se guardan 60 días (las devoluciones de más atrás ya no entran en el rango de 3 días)
    const limite = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
    const quedan = Object.fromEntries(Object.entries(avisados).filter(([, f]) => f >= limite));
    await ref.set({ avisados: quedan, revisado: hoy }, { mergeFields: ['avisados', 'revisado'] });
    return { leidos: r.pagosLeidos, conDevolucion: r.conDevolucion, avisadas: primeraVez ? 0 : nuevas.length, primeraVez };
}
