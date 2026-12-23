import nodemailer from 'nodemailer';
import { getAdminDb } from '../lib/firebaseAdmin.js';
import { orderLabel, emailShell, itemRows, esc } from '../lib/email.js';
import { descontarVentaTienda } from '../lib/stockTienda.js';

export default async function handler(req, res) {
    // Se responde al FINAL, no al principio: en Vercel la función se congela apenas se
    // manda la respuesta, así que todo lo que venga después (marcar el pedido pagado,
    // los mails) puede no ejecutarse nunca. MP espera varios segundos, alcanza de sobra.
    const { type, data } = req.body || {};
    if (type !== 'payment' || !data?.id) return res.status(200).end();

    let fallo = false, mandando = false, marca = null;
    try {
        const payRes = await fetch(`https://api.mercadopago.com/v1/payments/${data.id}`, {
            headers: { 'Authorization': `Bearer ${process.env.MP_ACCESS_TOKEN}` }
        });
        if (payRes.status === 404) return res.status(200).end();   // aviso de prueba o de otra cuenta
        if (!payRes.ok) throw new Error(`MercadoPago ${payRes.status}`);
        const payment = await payRes.json();
        if (payment.status !== 'approved') return res.status(200).end();

        // Débito mensual de la app a otras barberías (lib/suscripciones.js): no es una venta de la tienda
        if (payment.operation_type === 'recurring_payment') return res.status(200).end();

        // Datos del pedido: los de la preferencia que armó checkout.js. MP no siempre informa preference_id en el pago, pero
        // copia en él los mismos metadata e items.
        let pref = {};
        if (payment.preference_id) {
            const prefRes = await fetch(`https://api.mercadopago.com/checkout/preferences/${payment.preference_id}`, {
                headers: { 'Authorization': `Bearer ${process.env.MP_ACCESS_TOKEN}` }
            });
            if (prefRes.ok) pref = await prefRes.json();
        }
        const meta = { ...(payment.metadata || {}), ...(pref.metadata || {}) };
        const itemsMP = pref.items?.length ? pref.items : (payment.additional_info?.items || []);

        const buyerName = meta.buyer_name || payment.payer?.first_name || 'Cliente';
        const buyerEmail = meta.buyer_email || payment.payer?.email;
        const lineItems = itemsMP.map(i => ({ name: i.title, quantity: Number(i.quantity) || 1, price: Number(i.unit_price) || 0 }));
        const total = Number(meta.total || payment.transaction_amount || 0);
        const orderId = payment.external_reference || String(data.id);
        const shipping = { mode: meta.shipping_mode || 'pickup', address: meta.shipping_address || '', cost: Number(meta.shipping_cost || 0) };

        // Recién acá se confirma el pago: hasta este momento el pedido queda como
        // 'pendiente_pago' (creado en checkout.js) y el admin NO debe mostrarlo como
        // listo para enviar/retirar — solo la redirección a MP no significa que se pagó.
        // Las reglas de Firestore no dejan marcar "aprobado" sin auth (a propósito, para que
        // nadie se auto-apruebe un pedido) — por eso esto usa la cuenta de servicio.
        // MP manda varios avisos por pago: mailPago evita repetir los mails.
        let yaAvisado = false;
        try {
            const db = getAdminDb(), ref = db.doc(`tienda_pedidos/${orderId}`);
            yaAvisado = await db.runTransaction(async tx => {
                const antes = (await tx.get(ref)).data();
                tx.set(ref, { aprobado: true, status: 'pagado', mailPago: String(payment.id) }, { merge: true });
                return antes?.mailPago === String(payment.id);
            });
            marca = ref;
        } catch (e) {
            fallo = true;
            console.error('No se pudo marcar el pedido como pagado en Firestore:', e);
        }

        // Stock único con el local y MercadoLibre: los productos enlazados se descuentan una sola vez por pago.
        // Cantidades e ids de la preferencia (la armó el servidor); el color, de metadata.stock_items (checkout.js).
        try {
            let variantes = [];
            try { variantes = JSON.parse(meta.stock_items || '[]'); } catch {}
            const items = itemsMP.map((it, k) => ({ id: it.id, cantidad: Number(it.quantity) || 0, variante: variantes[k]?.id === it.id ? variantes[k].v : '' }));
            await descontarVentaTienda(`mp-${payment.id}`, orderId, items);
        } catch (e) {
            fallo = true;
            console.error('No se pudo descontar el stock de la venta de la tienda:', orderId, e);
        }

        if (yaAvisado) return res.status(fallo ? 500 : 200).end();
        mandando = true;
        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: { user: 'sbbaarber@gmail.com', pass: process.env.GMAIL_APP_PASSWORD }
        });

        await transporter.sendMail({
            from: '"SB Barber Tienda" <sbbaarber@gmail.com>',
            to: 'sbbaarber@gmail.com',
            subject: `🛒 ¡Vendiste un producto! — ${orderLabel(orderId)}`,
            html: sellerHtml(buyerName, buyerEmail, lineItems, total, orderId, shipping)
        });

        mandando = false;   // el aviso a la barbería salió: si falla el del comprador no se repite todo
        if (buyerEmail && marca) {
            await transporter.sendMail({
                from: '"SB Barber Tienda" <sbbaarber@gmail.com>',
                to: buyerEmail,
                subject: `✅ Compra confirmada — ${orderLabel(orderId)}`,
                html: buyerHtml(buyerName, lineItems, total, orderId, shipping)
            });
        }
    } catch (e) {
        console.error('Webhook error:', e);
        if (mandando) { fallo = true; await marca?.update({ mailPago: null }).catch(() => {}); }
        else if (!marca) fallo = true;
    }
    // Con 500 MercadoPago vuelve a avisar más tarde (todo lo de arriba se puede repetir sin duplicar)
    res.status(fallo ? 500 : 200).end();
}

function sellerHtml(name, email, items, total, orderId, shipping) {
    const entrega = (shipping.mode === 'delivery' || shipping.mode === 'hop') ? `Envío — ${esc(shipping.address)}` : 'Retiro en local';
    const body = `
    <table style="width:100%;border-collapse:collapse;">
      <tr><td style="padding:5px 0;color:#71717a;font-size:12px;width:38%;">Cliente</td><td style="padding:5px 0;color:#18181b;font-weight:700;text-align:right;">${esc(name)}</td></tr>
      <tr><td style="padding:5px 0;color:#71717a;font-size:12px;">Email</td><td style="padding:5px 0;color:#18181b;text-align:right;">${esc(email) || '—'}</td></tr>
      ${itemRows(items)}
      <tr><td style="padding:5px 0;color:#71717a;font-size:12px;">Entrega</td><td style="padding:5px 0;color:#18181b;text-align:right;">${entrega}</td></tr>
    </table>
    <div style="display:flex;justify-content:space-between;border-top:2px solid #18181b;padding-top:12px;margin-top:12px;">
      <span style="color:#18181b;font-weight:800;">Total</span>
      <span style="color:#16a34a;font-size:20px;font-weight:900;">$${total.toLocaleString('es-AR')}</span>
    </div>
    <p style="text-align:center;color:#a1a1aa;font-size:11px;margin:16px 0 0;">Pedido ${orderLabel(orderId)}</p>`;
    return emailShell(body, { eyebrow: 'NUEVA VENTA · MERCADOPAGO', title: '🛒 Venta nueva' });
}

function buyerHtml(name, items, total, orderId, shipping) {
    const entrega = (shipping.mode === 'delivery' || shipping.mode === 'hop')
        ? `Envío a: ${esc(shipping.address)}`
        : 'Retiro en local · Dávila 951, CABA · Lun–Sáb 12–19:30';
    const body = `
    <p style="color:#18181b;margin:0 0 16px;font-size:15px;font-weight:700;">¡Listo, ${esc(name)}! Pago confirmado.</p>
    <table style="width:100%;border-collapse:collapse;">${itemRows(items)}</table>
    <div style="display:flex;justify-content:space-between;border-top:2px solid #18181b;padding-top:12px;margin-top:12px;">
      <span style="color:#18181b;font-weight:800;">Total pagado</span>
      <span style="color:#18181b;font-size:20px;font-weight:900;">$${total.toLocaleString('es-AR')}</span>
    </div>
    <p style="color:#52525b;font-size:13px;margin:16px 0 0;">${entrega}</p>
    <p style="text-align:center;color:#a1a1aa;font-size:11px;margin:16px 0 0;">Pedido ${orderLabel(orderId)}</p>`;
    return emailShell(body, { title: '¡Gracias por tu compra! 🖤' });
}
