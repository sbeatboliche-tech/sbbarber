// Devoluciones y contracargos de Mercado Pago (ML + tienda web, misma cuenta): cuánta plata se perdió.
// Solo lectura: GET /api/ml?action=devoluciones&dias=90 (dueños).
// Por cada pago con algo devuelto: cobrado, devuelto, cargos que MP/ML NO devolvieron (comisión, envío, impuestos)
// y lo que quedó = cobrado − cargos no devueltos − devuelto. Negativo = plata perdida (sin contar el producto,
// que puede haber vuelto o no, ni lo que se le pagó a la logística Flex por el envío de ida).
import { getAccessToken, mlFetch } from './ml.js';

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

export async function reporteDevoluciones(dias = 90, { tiempoMax = 45000 } = {}) {
    const t0 = Date.now();
    const { token, userId } = await getAccessToken();
    const desde = new Date(Date.now() - dias * 864e5).toISOString();
    const hasta = new Date().toISOString();
    const pagos = [];
    let offset = 0, total = Infinity, cortado = false;
    while (offset < total && offset < 5000) {
        if (Date.now() - t0 > tiempoMax) { cortado = true; break; }
        const j = await mp(`/v1/payments/search?sort=date_created&criteria=desc&range=date_created&begin_date=${desde}&end_date=${hasta}&limit=100&offset=${offset}`, token);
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
