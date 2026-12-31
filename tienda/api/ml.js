// MercadoLibre ↔ stock de la barbería (productos_barber en sb-barber-6dc16).
// Lo llaman recepcionista y anotar (otro dominio: GitHub Pages / Electron), con el ID token de Firebase.
//   GET  /api/ml?action=status            → si hay cuenta conectada y cuál
//   POST /api/ml?action=connect           → (solo dueños) devuelve la URL para autorizar en ML
//   GET  /api/ml?code=...&state=...       → vuelta de la autorización de ML (redirect URI registrada)
//   GET  /api/ml?action=items             → publicaciones del vendedor para enlazar productos
//   POST /api/ml?action=sync {ids?: []}   → copia a ML el stock de la app (todos si no hay ids)
//   POST /api/ml?action=precio {itemId, precio} → (solo dueños) cambia el precio de la publicación en ML
//   POST /api/ml?action=flex            → anota en Paquetes Flex los envíos Flex despachados de los últimos días
//   GET  /api/ml?action=facturas        → (solo dueños) facturas de ARCA de las ventas de ML + total por mes
//   GET  /api/ml?action=factura-pdf&id=ml-{orden}[&nc=1] → (solo dueños) PDF de la factura o de su nota de crédito
//   POST /api/ml?action=facturar {orderId} → (solo dueños) factura ya una venta (reintento, o una de antes de ARCA_DESDE)
//   GET  /api/ml?action=convenio&mes=2026-11 → (solo dueños) ventas y retenciones de IIBB por provincia y simulación
//   GET  /api/ml?action=ganancias&mes=2026-12 → (solo dueños) facturado, neto de MP y ganancia por producto (lib/gananciasML.js)
//   POST /api/ml?action=costo {productoId, costo} → (solo dueños) costo de compra del producto (null lo borra)
//   POST /api/ml?action=neto {ordenes: []} → (solo dueños) calcula ya lo que dejó cada venta (la pide Ventas del día)
//   GET  /api/ml?action=ads[&hoy=YYYY-MM-DD] → (solo dueños) revisión de la publicidad (lib/mlAds.js), sin mandar avisos
//   POST /api/ml?action=ads-campania {id, budget?, roas_target?, status?} → (solo dueños) cambia una campaña de publicidad
//        del Convenio Multilateral (lib/convenio.js) + los meses ya analizados
import crypto from 'node:crypto';
import { barberDb, verifyBarberUser, OWNERS } from '../lib/barberAdmin.js';
import { revisarFlex } from '../lib/mlFlex.js';
import { arcaConfigurada, produccion, FACTURAS, anularFacturaML } from '../lib/arca.js';
import { facturaPdf, facturarVentaML, subirFacturasPendientes } from '../lib/facturaPdf.js';
import { reporteConvenio, historialConvenio, diagnosticoVenta } from '../lib/convenio.js';
import { reporteDevoluciones } from '../lib/devoluciones.js';
import { procesarOrden } from './ml-webhook.js';
import { auditarVentasML } from '../lib/mlAuditoria.js';
import { reporteGanancias, guardarCosto, guardarCostoPublicacion, guardarNetoOrden } from '../lib/gananciasML.js';
import { revisionPublicidad, actualizarCampania } from '../lib/mlAds.js';
import { revisarPrecios } from '../lib/mlRobotPrecios.js';
import { revisarStock } from '../lib/stockAviso.js';
import { informeML, textoInforme } from '../lib/mlInforme.js';

export const config = { maxDuration: 60 }; // el análisis del Convenio pide datos de muchas ventas
import { ML_AUTH_URL, CONFIG_DOC, redirectUri, exchangeCode, saveTokens, mlFetch, getCuenta, getAccessToken, listarPublicaciones, sincronizarStock, cambiarPrecio, cambiarTipo, subirDocumentoFiscal } from '../lib/ml.js';

const APP_URL = 'https://sbbarber.com.ar/recepcionista/';

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') return res.status(204).end();

    // Vuelta de ML después de autorizar: no trae token de Firebase, la valida el "state" de un solo uso.
    if (req.method === 'GET' && (req.query.code || req.query.error)) return callback(req, res);

    if (!process.env.ML_CLIENT_ID || !process.env.ML_CLIENT_SECRET) {
        return res.status(500).json({ error: 'Faltan ML_CLIENT_ID / ML_CLIENT_SECRET en Vercel' });
    }
    const user = await verifyBarberUser(req);
    if (!user) return res.status(401).json({ error: 'Sesión inválida' });

    try {
        switch (req.query.action) {
            case 'status': {
                const cuenta = await getCuenta();
                // Dueños: a qué avisos de ML está suscripta la app (sin "items" no llegan los cambios de stock hechos en ML)
                let avisos;
                if (cuenta && OWNERS.includes(user.email)) {
                    try {
                        const app = await mlFetch(`/applications/${encodeURIComponent(process.env.ML_CLIENT_ID)}`);
                        avisos = Object.fromEntries(Object.entries(app).filter(([k]) => /notification|topic|scope|permission|feature/i.test(k)));
                    } catch (e) { avisos = { error: String(e.message).slice(0, 200) }; }
                }
                return res.json({ conectado: !!cuenta, nickname: cuenta?.nickname || null, ...(avisos ? { avisos } : {}) });
            }
            case 'connect': {
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo los dueños pueden conectar la cuenta' });
                const state = firmarState(user.email);
                const url = `${ML_AUTH_URL}?${new URLSearchParams({ response_type: 'code', client_id: process.env.ML_CLIENT_ID, redirect_uri: redirectUri(), state })}`;
                return res.json({ url });
            }
            case 'items':
                // Enlazar productos: dueños o la sesión de recepción (anónima con la clave del local), no barberos.
                if (!OWNERS.includes(user.email) && user.firebase?.sign_in_provider !== 'anonymous') {
                    return res.status(403).json({ error: 'Solo recepción o los dueños pueden enlazar productos' });
                }
                return res.json({ items: await listarPublicaciones() });
            case 'sync': {
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : null;
                return res.json({ resultados: await sincronizarStock(ids) });
            }
            case 'precio':
                // Precio de la publicación en ML (no el del local). Solo dueños: cambia lo que cobra la cuenta.
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo los dueños pueden cambiar precios de ML' });
                return res.json(await cambiarPrecio(req.body?.itemId, req.body?.precio));
            case 'tipo':
                // Clásica / Premium de una publicación ({itemId} consulta, {itemId, tipo} cambia). Solo dueños.
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo los dueños pueden cambiar publicaciones de ML' });
                return res.json(await cambiarTipo(req.body?.itemId, req.body?.tipo));
            case 'flex':
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                // {dias} para traer envíos más viejos a pedido (botón del panel); por defecto los últimos 10 días
                // (la búsqueda larga solo recepción o dueños, con su propia espera)
                const dias = Math.min(60, Math.max(1, parseInt(req.body?.dias) || 10));
                const historial = dias > 10;
                if (historial && !OWNERS.includes(user.email) && user.firebase?.sign_in_provider !== 'anonymous') {
                    return res.status(403).json({ error: 'Solo recepción o los dueños' });
                }
                return res.json(await revisarFlex(historial ? dias : 10, { historial }));
            case 'facturas': {
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const db = barberDb();
                // ?cae= busca una factura (o su NC) por el CAE, sin traer la lista entera
                const cae = String(req.query.cae || '').replace(/\D/g, '');
                const porCae = async () => {
                    const [a, b] = await Promise.all([
                        db.collection(FACTURAS).where('cae', '==', cae).limit(5).get(),
                        db.collection(FACTURAS).where('nc.cae', '==', cae).limit(5).get()
                    ]);
                    return { docs: [...a.docs, ...b.docs] };
                };
                const [lista, tot] = await Promise.all([
                    cae ? porCae() : db.collection(FACTURAS).orderBy('creadoEn', 'desc').limit(Math.min(300, parseInt(req.query.limite) || 60)).get(),
                    db.doc('arca_config/totales').get()
                ]);
                const ms = v => v?.toMillis?.() ?? null;
                return res.json({
                    configurada: arcaConfigurada(), produccion: produccion(), desde: process.env.ARCA_DESDE || null,
                    meses: tot.data()?.meses || {},
                    facturas: lista.docs.map(d => {
                        const f = d.data();
                        return {
                            id: d.id, orderId: f.orderId, estado: f.estado, error: f.error || null, fecha: f.fecha || f.fechaVenta, total: f.total,
                            ptoVta: f.ptoVta, nro: f.nro || null, cae: f.cae || null, receptor: f.receptor?.nombre || null, items: f.items || [],
                            homologacion: !!f.homologacion, mlSubida: f.mlSubida || null,
                            nc: f.nc ? { nro: f.nc.nro || null, cae: f.nc.cae || null, error: f.nc.error || null } : null, creadoEn: ms(f.creadoEn)
                        };
                    })
                });
            }
            case 'factura-pdf': {
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const id = String(req.query.id || '');
                if (!/^ml-\d+$/.test(id)) return res.status(400).json({ error: 'Factura inválida' });
                const f = (await barberDb().doc(`${FACTURAS}/${id}`).get()).data();
                const nc = req.query.nc === '1';
                if (!f?.cae || (nc && !f.nc?.cae)) return res.status(404).json({ error: 'Esa factura no está emitida' });
                const pdf = await facturaPdf(f, { nc });
                const nombre = `${nc ? 'NC' : 'Factura'}-C-${String(f.ptoVta).padStart(5, '0')}-${String(nc ? f.nc.nro : f.nro).padStart(8, '0')}.pdf`;
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', `inline; filename="${nombre}"`);
                return res.send(pdf);
            }
            case 'facturar': {
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                // {subidas: true}: reintenta subir a ML las facturas ya emitidas que quedaron sin subir (no emite nada nuevo)
                if (req.body?.subidas) {
                    const emitidas = await barberDb().collection(FACTURAS).where('estado', '==', 'emitida').limit(100).get();
                    const pendientes = emitidas.docs.map(d => d.data()).filter(f => f.orderId && f.origen === 'ml' && !f.homologacion && !f.mlSubida?.ok).slice(0, 25);
                    let subidas = 0, fallaron = 0, error = null;
                    for (const f of pendientes) {
                        const order = await mlFetch(`/orders/${f.orderId}`);
                        const r = await facturarVentaML(order, { forzar: true });
                        const sub = (await barberDb().doc(`${FACTURAS}/ml-${f.orderId}`).get()).data()?.mlSubida;
                        if (sub?.ok) subidas++; else { fallaron++; error = sub?.error || r?.error || error; }
                        // Si ML rechaza por permisos, no tiene sentido repetirlo con las demás
                        if (fallaron >= 2 && !subidas) break;
                    }
                    return res.json({ pendientes: pendientes.length, subidas, fallaron, error });
                }
                const orderId = String(req.body?.orderId || '').replace(/\D/g, '').slice(0, 20);
                if (!orderId) return res.status(400).json({ error: 'Falta el número de venta' });
                const order = await mlFetch(`/orders/${orderId}`);
                return res.json(await facturarVentaML(order, { forzar: true }));
            }
            case 'nota-credito': {
                // (solo dueños) POST {orderId, confirmar: true} → Nota de Crédito C por el total de la factura de esa venta,
                // aunque la venta no esté cancelada en ML (ej. devolución arreglada por fuera). Una sola por factura:
                // anularFacturaML no hace nada si ya tiene NC o no está emitida.
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const orderId = String(req.body?.orderId || '').replace(/\D/g, '').slice(0, 20);
                if (!orderId || req.body?.confirmar !== true) return res.status(400).json({ error: 'Falta el número de venta o la confirmación' });
                return res.json(await anularFacturaML(orderId));
            }
            case 'devoluciones': {
                // (solo dueños, solo lectura) Pagos de MP con devolución o contracargo y cuánto se perdió en cada uno
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                return res.json(await reporteDevoluciones(Math.min(365, Math.max(1, parseInt(req.query.dias) || 90)), { rango: req.query.rango === 'actualizado' ? 'date_last_updated' : 'date_created' }));
            }
            case 'convenio': {
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                if (req.query.orden) return res.json(await diagnosticoVenta(String(req.query.orden).replace(/\D/g, '').slice(0, 20)));
                const [reporte, historial] = await Promise.all([reporteConvenio(String(req.query.mes || ''), { tiempoMax: 40000 }), historialConvenio(12)]);
                return res.json({ reporte, historial });
            }
            case 'ganancias':
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                return res.json(await reporteGanancias(String(req.query.mes || '')));
            case 'costo':
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                // {productoId, costo} = producto del local; {itemId, costo} = publicación de ML sin enlazar
                if (req.body?.itemId && !req.body?.productoId) return res.json(await guardarCostoPublicacion(req.body.itemId, req.body.costo));
                return res.json(await guardarCosto(req.body?.productoId, req.body?.costo));
            case 'control-envio': {
                // Antes de darle el paquete al de Flex: ¿la venta sigue en pie? (lector o cámara sobre el QR de la etiqueta)
                // Recepción (sesión anónima del local) o dueños. Solo envíos de nuestra cuenta.
                if (!OWNERS.includes(user.email) && user.firebase?.sign_in_provider !== 'anonymous') return res.status(403).json({ error: 'Solo recepción o los dueños' });
                const id = String(req.query.id || '').replace(/\D/g, '');
                if (!id) return res.status(400).json({ error: 'Falta el número de envío' });
                const cuenta = await getCuenta();
                let sh;
                try { sh = await mlFetch(`/shipments/${id}`); }
                catch (e) {
                    // Envío de otra cuenta (ej. Julia): ML responde Forbidden/No encontrado. Cualquier otro error = no verificado (nunca verde)
                    if (/forbidden|403|not_found|404/i.test(e.message)) return res.json({ id, ajeno: true });
                    return res.status(502).json({ error: 'ML no respondió: ' + e.message.slice(0, 100) });
                }
                if (String(sh.sender_id) !== String(cuenta?.userId)) return res.json({ id, ajeno: true });
                let o = null;
                if (sh.status !== 'cancelled') {
                    if (!sh.order_id) return res.status(502).json({ error: 'El envío no trae la venta' });
                    try { o = await mlFetch(`/orders/${sh.order_id}`); }
                    catch (e) { return res.status(502).json({ error: 'No se pudo leer la venta: ' + e.message.slice(0, 100) }); }
                }
                // Cancelado: la venta se lee solo para mostrar qué producto era (si falla igual es rojo)
                else if (sh.order_id) o = await mlFetch(`/orders/${sh.order_id}`).catch(() => null);
                return res.json({
                    verificado: true,
                    id, orden: sh.order_id || null, estado: sh.status, sub: sh.substatus || null, tipo: sh.logistic_type || null,
                    cancelada: sh.status === 'cancelled' || o?.status === 'cancelled',
                    yaSalio: !!sh.status_history?.date_shipped, entregado: !!sh.status_history?.date_delivered,
                    items: (o?.order_items || []).map(x => `${x.quantity > 1 ? x.quantity + '× ' : ''}${x.item?.title || ''}`).join(', ').slice(0, 160)
                });
            }
            case 'envio': {
                // Diagnóstico (solo dueños): el envío de una orden tal como lo devuelve ML, con sus costos
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const orden = String(req.query.orden || '').replace(/\D/g, '');
                if (!orden) return res.status(400).json({ error: 'Falta la orden' });
                const o = await mlFetch(`/orders/${orden}`);
                const id = o.shipping?.id;
                if (!id) return res.json({ orden, sinEnvio: true });
                const [envio, costos, costosNuevo] = await Promise.all([
                    mlFetch(`/shipments/${id}`).catch(e => ({ error: e.message })),
                    mlFetch(`/shipments/${id}/costs`).catch(e => ({ error: e.message })),
                    mlFetch(`/shipments/${id}/costs?x-format-new=true`).catch(e => ({ error: e.message }))
                ]);
                return res.json({ orden, envioId: id, pack: o.pack_id || null, tags: o.tags, envio: { logistic_type: envio.logistic_type, status: envio.status, mode: envio.mode, shipping_option: envio.shipping_option, base_cost: envio.base_cost, cost_components: envio.cost_components, order_cost: envio.order_cost }, costos, costosNuevo });
            }
            case 'auditar':
                // (solo dueños) Ventas pagadas de ML de los últimos días que no quedaron en ventas_productos (lib/mlAuditoria.js).
                // POST con reparar=1: las procesa. Lo pide recepcionista/anotar al abrir (assets/ganancias-ml.js).
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                return res.json(await auditarVentasML({ dias: req.query.dias, reparar: req.method === 'POST' && !!req.query.reparar, cadaMin: req.method === 'POST' ? 10 : 0 }));
            case 'subir-facturas': {
                // (solo dueños) Sube a ML los PDF de facturas ya emitidas que faltan adjuntar (de a 10). Devuelve cuántas quedan.
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                return res.json(await subirFacturasPendientes(10));
            }
            case 'reprocesar': {
                // (solo dueños) Vuelve a pasar ventas por el mismo proceso del webhook (registra la venta, descuenta stock,
                // factura si falta; todo idempotente por ml_ordenes y arca_facturas). Para las que no entraron (ver auditar).
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const ordenes = [...new Set((Array.isArray(req.body?.ordenes) ? req.body.ordenes : []).map(o => String(o).replace(/\D/g, '')).filter(Boolean))].slice(0, 10);
                const cuenta = await getCuenta();
                const resultados = [];
                for (const orden of ordenes) {
                    try { await procesarOrden(orden, cuenta?.userId); resultados.push({ orden, ok: (await barberDb().doc(`ml_ordenes/${orden}`).get()).exists }); }
                    catch (e) { console.error('ML reprocesar:', orden, e); resultados.push({ orden, ok: false, error: String(e.message).slice(0, 300) }); }
                }
                return res.json({ resultados });
            }
            case 'neto': {
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const ordenes = [...new Set((Array.isArray(req.body?.ordenes) ? req.body.ordenes : []).map(o => String(o).replace(/\D/g, '')).filter(Boolean))].slice(0, 20);
                const resultados = [];
                for (let i = 0; i < ordenes.length; i += 5) {
                    resultados.push(...await Promise.all(ordenes.slice(i, i + 5).map(async orden => {
                        try { return { orden, ok: await guardarNetoOrden(orden) }; }
                        catch (e) { console.warn('ML neto:', orden, e.message); return { orden, ok: false, error: String(e.message).slice(0, 200) }; }
                    })));
                }
                return res.json({ resultados });
            }
            case 'ads-campania': {
                // (solo dueños) POST {id, budget?, roas_target?, status?} → cambia la campaña de publicidad en ML
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const { id, ...cambios } = req.body || {};
                return res.json(await actualizarCampania(id, cambios));
            }
            case 'robot-precios': {
                // (solo dueños) Robot de precios del catálogo (lib/mlRobotPrecios.js): GET = qué haría; POST aplicar=1 = lo hace ya.
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                if (req.method === 'POST' && req.body?.items) {
                    // Configurar items: {items: {MLA..: {max?, min?, excluir?, base?, anterior?, puesto?, subidoEl?}}} (null borra el campo)
                    const { FieldValue } = await import('firebase-admin/firestore');
                    const cambios = {};
                    for (const [id, cfg] of Object.entries(req.body.items)) {
                        if (!/^MLA\d+$/.test(id) || !cfg || typeof cfg !== 'object') continue;
                        for (const k of ['max', 'min', 'base', 'anterior', 'puesto', 'pisoAuto']) if (k in cfg) cambios[`items.${id}.${k}`] = cfg[k] === null ? FieldValue.delete() : Math.round(Number(cfg[k])) || FieldValue.delete();
                        if ('excluir' in cfg) cambios[`items.${id}.excluir`] = cfg.excluir ? String(cfg.excluir).slice(0, 100) : FieldValue.delete();
                        for (const k of ['subidoEl', 'desde']) if (k in cfg) cambios[`items.${id}.${k}`] = /^\d{4}-\d{2}-\d{2}$/.test(cfg[k] || '') ? cfg[k] : FieldValue.delete();
                    }
                    const ref = barberDb().doc('ml_config/precios');
                    await ref.set({ configuradoEn: new Date() }, { merge: true });
                    if (Object.keys(cambios).length) await ref.update(cambios);
                    return res.json({ ok: true, campos: Object.keys(cambios).length, items: (await ref.get()).data()?.items || {} });
                }
                if (req.query.auto && /^MLA\d+$/.test(req.query.auto)) {   // diagnóstico: precio automático de ML de una publicación
                    const id = req.query.auto, leer = u => mlFetch(u).catch(e => ({ error: e.message }));
                    const [automation, rules] = await Promise.all([leer(`/pricing-automation/items/${id}/automation`), leer(`/pricing-automation/items/${id}/rules`)]);
                    return res.json({ automation, rules });
                }
                return res.json(await revisarPrecios({ aplicar: req.method === 'POST' && !!req.query.aplicar }));
            }
            case 'ml-get': {
                // (solo dueños) Diagnóstico: GET de solo lectura a la API de ML, solo rutas de publicaciones/visitas/calidad
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const ruta = String(req.query.path || '');
                if (!/^\/(items|item|visits|user-products|user-product|products|highlights|trends|advertising|shipments|sites\/MLA\/search)[\/?][\w\-\/?=&,.%]*$/.test(ruta) || ruta.includes('..')) return res.status(400).json({ error: 'Ruta no permitida' });
                return res.json(await mlFetch(ruta, req.query.v ? { headers: { 'api-version': String(Number(req.query.v) || 1) } } : {}).catch(e => ({ error: e.message })));
            }
            case 'item-fotos': {
                // (solo dueños) POST {itemId, fotos: [{id} | {source}]} → reemplaza las fotos de la publicación (en ese orden).
                // id = foto ya subida a ML (se puede reusar la de otra publicación nuestra); source solo de sbbarber.com.ar
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const { itemId, fotos } = req.body || {};
                if (!/^MLA\d+$/.test(itemId || '') || !Array.isArray(fotos) || !fotos.length || fotos.length > 12) return res.status(400).json({ error: 'Datos inválidos' });
                const pictures = fotos.map(f => f?.id && /^[\w-]{5,60}$/.test(f.id) ? { id: f.id }
                    : f?.source && /^https:\/\/(sbbarber\.com\.ar|tienda\.sbbarber\.com\.ar)\/[\w\-\/.%]+\.(jpg|jpeg|png|webp)$/i.test(f.source) ? { source: f.source } : null);
                if (pictures.some(x => !x)) return res.status(400).json({ error: 'Foto inválida' });
                const r = await mlFetch(`/items/${itemId}`, { method: 'PUT', body: { pictures } });
                return res.json({ ok: true, fotos: (r.pictures || []).map(x => x.id) });
            }
            case 'item-descripcion': {
                // (solo dueños) POST {itemId, buscar, reemplazar} → cambia ese texto en la descripción de la publicación
                // (el resto queda igual). Para sacar palabras que ML revisa, ej. "Desinfecta" en los kits del Everest.
                if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const { itemId, buscar, reemplazar } = req.body || {};
                if (!/^MLA\d+$/.test(itemId || '') || typeof buscar !== 'string' || !buscar || buscar.length > 200
                    || typeof reemplazar !== 'string' || reemplazar.length > 200) return res.status(400).json({ error: 'Datos inválidos' });
                const actual = (await mlFetch(`/items/${itemId}/description`)).plain_text || '';
                const veces = actual.split(buscar).length - 1;
                if (!veces) return res.json({ ok: false, error: 'No está ese texto en la descripción', veces: 0 });
                const plain_text = actual.split(buscar).join(reemplazar);
                await mlFetch(`/items/${itemId}/description?api_version=2`, { method: 'PUT', body: { plain_text } });
                const nueva = (await mlFetch(`/items/${itemId}/description`)).plain_text || '';
                return res.json({ ok: nueva === plain_text, veces });
            }
            case 'vistas': {
                // (solo dueños) Visitas de los últimos `dias` (30) y calidad de cada publicación activa, para el plan de vistas
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const dias = Math.min(90, Math.max(7, Number(req.query.dias) || 30));
                const pubs = [...new Map((await listarPublicaciones()).filter(p => p.status === 'active').map(p => [p.itemId, p])).values()];
                const visitas = {}, calidad = {};
                for (let i = 0; i < pubs.length; i += 6) {
                    await Promise.all(pubs.slice(i, i + 6).map(async p => {
                        const v = await mlFetch(`/items/${p.itemId}/visits/time_window?last=${dias}&unit=day`).catch(() => null);
                        if (v) visitas[p.itemId] = v.total_visits ?? null;
                        if (p.catalogo) return;   // en catálogo la calidad es la de la ficha del producto (ML no la da por publicación)
                        try {
                            const q = await mlFetch(`/item/${p.itemId}/performance`);
                            const pendientes = [];
                            const juntar = n => { (n.variables || []).forEach(juntar); (n.rules || []).forEach(juntar); if (n.status === 'PENDING' && n.wordings?.title) pendientes.push(n.wordings.title); };
                            (q.buckets || []).forEach(juntar);
                            calidad[p.itemId] = { puntaje: q.score ?? null, nivel: q.level ?? null, pendientes: [...new Set(pendientes)].slice(0, 8) };
                        } catch (e) { calidad[p.itemId] = { error: e.message.slice(0, 120) }; }
                    }));
                }
                return res.json({ dias, publicaciones: pubs.map(p => ({
                    itemId: p.itemId, titulo: p.title, precio: p.precio, stock: p.stock, catalogo: !!p.catalogo, tipo: p.tipo || p.listing_type_id || null,
                    vendidas: p.vendidas ?? p.sold_quantity ?? null, visitas: visitas[p.itemId] ?? null, ...calidad[p.itemId]
                })) });
            }
            case 'informe': {
                // (solo dueños) Informe de ML por publicación: visitas, ventas, ganancia y publicidad (lib/mlInforme.js)
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                const r = await informeML({ dias: req.query.dias });
                return res.json({ ...r, texto: textoInforme(r) });
            }
            case 'stock-aviso':
                // (solo dueños) Productos que se quedan sin stock al ritmo de venta actual (lib/stockAviso.js)
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                return res.json({ alertas: await revisarStock() });
            case 'ads': {
                if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
                return res.json(await revisionPublicidad(/^\d{4}-\d\d-\d\d$/.test(req.query.hoy || '') ? req.query.hoy : undefined));
            }
            default:
                return res.status(400).json({ error: 'Acción desconocida' });
        }
    } catch (e) {
        console.error('ML api:', e);
        return res.status(500).json({ error: e.message });
    }
}

async function callback(req, res) {
    const volver = (msg) => res.status(302).setHeader('Location', `${APP_URL}#ml=${encodeURIComponent(msg)}`).end();
    const { code, state, error } = req.query;
    if (error) return volver('cancelado');
    try {
        const st = verificarState(state);
        if (!st) return volver('vencido');
        const email = st.email;
        // Un solo uso: create() falla si ese state ya se usó (ml_config solo lo escribe el servidor).
        try { await barberDb().doc(`ml_config/state-${st.n}`).create({ usadoEn: new Date(), email }); }
        catch { return volver('vencido'); }
        const t = await exchangeCode(code);
        await saveTokens(t, { conectadoPor: email, conectadoEn: new Date() });
        try {
            const me = await mlFetch('/users/me');
            await barberDb().doc(CONFIG_DOC).set({ nickname: me.nickname || null }, { merge: true });
        } catch (e) { console.error('ML users/me:', e); }
        return volver('ok');
    } catch (e) {
        console.error('ML callback:', e);
        return volver('error');
    }
}

// El "state" de OAuth va firmado con HMAC (clave derivada de ML_CLIENT_SECRET) en vez de guardarse en
// Firestore: las reglas dejan crear docs a cualquier logueado, así que alguien podía fabricarse un state
// válido y conectar SU cuenta de ML en lugar de la del local.
function hmac(txt) {
    return crypto.createHmac('sha256', 'sb-ml-state:' + process.env.ML_CLIENT_SECRET).update(txt).digest('base64url');
}
function firmarState(email) {
    const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 10 * 60 * 1000, n: crypto.randomBytes(8).toString('hex') })).toString('base64url');
    return `${payload}.${hmac(payload)}`;
}
function verificarState(state) {
    const [payload, firma] = String(state || '').split('.');
    if (!payload || !firma) return null;
    const esperada = hmac(payload);
    if (firma.length !== esperada.length || !crypto.timingSafeEqual(Buffer.from(firma), Buffer.from(esperada))) return null;
    try {
        const { email, exp, n } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return exp > Date.now() && OWNERS.includes(email) && /^[0-9a-f]{16}$/.test(n || '') ? { email, n } : null;
    } catch { return null; }
}
