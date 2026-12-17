import { writeFirestoreDoc } from '../lib/firestore.js';
import { calcularPedido } from '../lib/precioTienda.js';

// Precio, envío y total se calculan en el servidor (lib/precioTienda.js): antes el checkout leía los precios de
// otro proyecto de Firebase (sb-barber-6dc16, el de la barbería) y MercadoPago cobraba más que lo que mostraba la tienda,
// y el costo del envío lo mandaba el navegador.
export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { items, buyer, orderId, shipping } = req.body;
    if (!items?.length || !buyer?.name || !buyer?.email) {
        return res.status(400).json({ error: 'Faltan datos' });
    }

    const baseUrl = process.env.STORE_URL || 'https://tienda.sbbarber.com.ar';

    if (!/^[\w-]{1,80}$/.test(String(orderId || ''))) return res.status(400).json({ error: 'Pedido inválido' });
    let pedido;
    try { pedido = await calcularPedido(items, shipping); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    const mpItems = pedido.items.map(f => ({ id: f.id, title: f.nombre, quantity: f.cantidad, unit_price: f.precio, currency_id: 'ARS' }));
    const shippingCost = pedido.envio;
    if (shippingCost > 0) {
        mpItems.push({
            id: 'envio',
            title: pedido.modo === 'hop' ? 'Envío Andreani a Punto HOP' : 'Envío a domicilio',
            quantity: 1,
            unit_price: shippingCost,
            currency_id: 'ARS'
        });
    }
    const envioGuardado = shipping ? { ...shipping, cost: shippingCost } : null;

    const orderTotal = mpItems.reduce((s, i) => s + i.unit_price * i.quantity, 0);

    const preference = {
        items: mpItems,
        payer: {
            name: buyer.name,
            email: buyer.email,
            ...(buyer.phone && { phone: { area_code: '54', number: buyer.phone.replace(/\D/g, '') } })
        },
        back_urls: {
            success: `${baseUrl}/gracias.html?order=${orderId}&status=success&shipping=${shipping?.mode||'pickup'}&total=${orderTotal}`,
            failure: `${baseUrl}/?error=1`,
            pending: `${baseUrl}/gracias.html?order=${orderId}&status=pending&shipping=${shipping?.mode||'pickup'}`
        },
        auto_return: 'approved',
        notification_url: `${baseUrl}/api/webhook`,
        external_reference: orderId,
        statement_descriptor: 'SB BARBER',
        metadata: {
            buyer_name: buyer.name,
            buyer_email: buyer.email,
            buyer_phone: buyer.phone || '',
            items_summary: pedido.items.map(f => `${f.cantidad}x ${f.nombre}`).join(', '),
            total: String(mpItems.reduce((s, i) => s + i.unit_price * i.quantity, 0)),
            shipping_mode: shipping?.mode || 'pickup',
            shipping_address: shipping?.address || '',
            shipping_cost: String(shippingCost),
            // Color/opción de cada item, en el mismo orden que items: el webhook descuenta el stock de esa variante
            stock_items: JSON.stringify(pedido.items.map(f => ({ id: f.id, v: f.variante })))
        }
    };

    // Registrar el pedido acá (servidor), antes de mandar al comprador a MercadoPago: si se
    // guardara solo desde el navegador, la redirección a MercadoPago puede cortar ese fetch
    // a mitad de camino y el pedido queda sin registrar (ver saveOrder en index.html).
    const itemsPedido = pedido.items.map(f => ({ id: f.id, name: f.nombre, price: f.precio, quantity: f.cantidad, variant: f.variante }));
    const total = mpItems.reduce((s, i) => s + i.unit_price * i.quantity, 0);
    await writeFirestoreDoc(`tienda_pedidos/${orderId}`, {
        buyer,
        shipping: envioGuardado,
        items: itemsPedido,
        total,
        status: 'pendiente_pago',
        metodoPago: 'mercadopago',
        creadoEn: new Date()
    });

    try {
        const mpRes = await fetch('https://api.mercadopago.com/checkout/preferences', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${process.env.MP_ACCESS_TOKEN}`
            },
            body: JSON.stringify(preference)
        });
        const data = await mpRes.json();
        if (!mpRes.ok) return res.status(500).json({ error: 'Error MercadoPago', detail: data });
        res.json({ init_point: data.init_point, id: data.id, total, envio: shippingCost, items: itemsPedido });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: 'Error del servidor' });
    }
}
