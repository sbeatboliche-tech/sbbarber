// PDF de una Factura C / Nota de Crédito C emitida por lib/arca.js (A4, con el QR de ARCA). Se arma de nuevo cada
// vez que se pide con los datos guardados en arca_facturas: no se guardan archivos.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import QRCode from 'qrcode';
import { emisor, urlQR, facturarOrdenML, anularFacturaML, produccion, FACTURAS } from './arca.js';
import { mlFetch, subirDocumentoFiscal } from './ml.js';
import { barberDb } from './barberAdmin.js';

// Las fuentes estándar del PDF solo tienen WinAnsi (sí tildes y ñ; no emojis ni otros símbolos)
const limpiar = s => String(s ?? '').normalize('NFC').replace(/[^\x20-\x7E -ÿ]/g, '').trim();
const plata = n => '$ ' + Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fechaAR = iso => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '';
const vtoAR = s => s ? `${s.slice(6, 8)}/${s.slice(4, 6)}/${s.slice(0, 4)}` : '';
const DOC = { 80: 'CUIT', 86: 'CUIL', 96: 'DNI', 99: '' };
const COND = { 1: 'IVA Responsable Inscripto', 4: 'IVA Sujeto Exento', 5: 'Consumidor Final', 6: 'Responsable Monotributo' };

export async function facturaPdf(f, { nc = false } = {}) {
    const e = emisor();
    const c = nc ? f.nc : f;
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([595.28, 841.89]);
    const reg = await pdf.embedFont(StandardFonts.Helvetica);
    const neg = await pdf.embedFont(StandardFonts.HelveticaBold);
    const negro = rgb(0, 0, 0), gris = rgb(0.35, 0.35, 0.35), linea = rgb(0.75, 0.75, 0.75);
    const txt = (s, x, y, { size = 9, font = reg, color = negro, max } = {}) => {
        let t = limpiar(s);
        if (max) while (t && font.widthOfTextAtSize(t, size) > max) t = t.slice(0, -1);
        page.drawText(t, { x, y, size, font, color });
    };
    const der = (s, xDer, y, o = {}) => txt(s, xDer - (o.font || reg).widthOfTextAtSize(limpiar(s), o.size || 9), y, o);
    const caja = (x, y, w, h) => page.drawRectangle({ x, y, width: w, height: h, borderColor: negro, borderWidth: 0.8 });

    const M = 36, W = 595.28 - 2 * M;
    // Cabecera: emisor | letra C | comprobante
    const topY = 805, cabH = 120;
    caja(M, topY - cabH, W, cabH);
    page.drawLine({ start: { x: M + W / 2, y: topY - cabH }, end: { x: M + W / 2, y: topY - 44 }, thickness: 0.8, color: negro });
    caja(M + W / 2 - 22, topY - 44, 44, 44);
    txt('C', M + W / 2 - 8, topY - 30, { size: 24, font: neg });
    txt(`COD. ${nc ? '013' : '011'}`, M + W / 2 - 15, topY - 41, { size: 6.5, font: neg });

    txt(e.razonSocial, M + 12, topY - 30, { size: 15, font: neg, max: W / 2 - 50 });
    txt(`Domicilio: ${e.domicilio}`, M + 12, topY - 62, { max: W / 2 - 24 });
    txt('Condición frente al IVA: Responsable Monotributo', M + 12, topY - 78, { max: W / 2 - 24 });

    const xR = M + W / 2 + 30;
    txt(nc ? 'NOTA DE CRÉDITO' : 'FACTURA', xR, topY - 22, { size: 15, font: neg });
    txt(`Punto de Venta: ${String(f.ptoVta).padStart(5, '0')}    Comp. Nro: ${String(c.nro).padStart(8, '0')}`, xR, topY - 52, { font: neg });
    txt(`Fecha de Emisión: ${fechaAR(c.fecha)}`, xR, topY - 66);
    txt(`CUIT: ${e.cuit}`, xR, topY - 80);
    txt(`Ingresos Brutos: ${e.iibb}`, xR, topY - 94);
    if (e.inicioActividades) txt(`Inicio de Actividades: ${e.inicioActividades}`, xR, topY - 108);

    // Receptor
    let y = topY - cabH - 8;
    caja(M, y - 46, W, 46);
    const r = f.receptor || {};
    txt(`${DOC[r.docTipo] || 'Doc.'}: ${r.docTipo === 99 || !r.docNro ? '-' : r.docNro}`, M + 12, y - 16);
    txt(`Apellido y Nombre / Razón Social: ${r.nombre || 'Consumidor Final'}`, M + 170, y - 16, { max: W - 182 });
    txt(`Condición frente al IVA: ${COND[r.condicion] || 'Consumidor Final'}`, M + 12, y - 32);
    txt('Condición de venta: Otra (Mercado Pago)', M + 300, y - 32);
    if (nc) txt(`Comprobante asociado: Factura C ${String(f.ptoVta).padStart(5, '0')}-${String(f.nro).padStart(8, '0')}`, M + 12, y - 58, { font: neg });

    // Ítems
    y -= nc ? 76 : 62;
    page.drawRectangle({ x: M, y: y - 16, width: W, height: 16, color: rgb(0.88, 0.88, 0.88) });
    const cols = { desc: M + 8, cant: M + 300, precio: M + 410, sub: M + W - 8 }; // x = borde derecho de cada columna numérica
    txt('Producto / Servicio', cols.desc, y - 11, { font: neg, size: 8 });
    der('Cantidad', cols.cant, y - 11, { font: neg, size: 8 });
    der('Precio Unit.', cols.precio, y - 11, { font: neg, size: 8 });
    der('Subtotal', cols.sub, y - 11, { font: neg, size: 8 });
    y -= 30;
    const items = (f.items || []).length ? f.items : [{ titulo: 'Venta MercadoLibre', cantidad: 1, precio: f.total }];
    for (const it of items.slice(0, 25)) {
        txt(it.titulo, cols.desc, y, { max: 240 });
        der(String(it.cantidad), cols.cant, y);
        der(plata(it.precio), cols.precio, y);
        der(plata(it.precio * it.cantidad), cols.sub, y);
        y -= 16;
    }
    // El total que vale es el informado a ARCA (puede diferir de la suma si ML aplicó un descuento)
    page.drawLine({ start: { x: M, y: y + 4 }, end: { x: M + W, y: y + 4 }, thickness: 0.5, color: linea });

    // Totales
    const totY = 200;
    caja(M, totY - 60, W, 60);
    der('Subtotal:', M + W - 120, totY - 20, { font: neg });
    der(plata(f.total), M + W - 10, totY - 20, { font: neg });
    der('Importe Total:', M + W - 120, totY - 42, { font: neg, size: 11 });
    der(plata(f.total), M + W - 10, totY - 42, { font: neg, size: 11 });

    // QR + CAE
    const png = await QRCode.toBuffer(urlQR(f, nc), { margin: 0, width: 220, errorCorrectionLevel: 'M' });
    const qr = await pdf.embedPng(png);
    page.drawImage(qr, { x: M, y: 40, width: 88, height: 88 });
    txt('ARCA', M + 100, 112, { size: 14, font: neg });
    txt('Comprobante Autorizado', M + 100, 96, { font: neg });
    txt('Esta Administración Federal no se responsabiliza por los datos ingresados en el detalle de la operación', M + 100, 82, { size: 6.5, color: gris });
    der(`CAE N°: ${c.cae}`, M + W - 10, 112, { font: neg });
    der(`Fecha de Vto. de CAE: ${vtoAR(c.caeVto)}`, M + W - 10, 96, { font: neg });
    if (f.homologacion) txt('COMPROBANTE DE PRUEBA (HOMOLOGACIÓN) - SIN VALIDEZ FISCAL', M, 24, { size: 10, font: neg, color: rgb(0.8, 0, 0) });

    return Buffer.from(await pdf.save());
}

// ---- Venta de ML: factura en ARCA + PDF subido a la venta ----
// La llaman api/ml-webhook.js (cada notificación de la orden: reintenta sola lo que haya fallado) y el botón
// "Facturar" del panel de Facturas (api/ml.js, forzar). Nunca tira: devuelve qué pasó.
export async function facturarVentaML(order, { forzar = false } = {}) {
    const ref = barberDb().doc(`${FACTURAS}/ml-${order.id}`);
    try {
        if (order.status === 'cancelled') return await anularFacturaML(String(order.id));
        const r = await facturarOrdenML(order, { mlFetch, forzar });
        if (r.omitida || !produccion()) return r;       // en homologación no se sube nada a ML
        const f = (await ref.get()).data();
        if (f?.estado === 'emitida' && !f.mlSubida?.ok) {
            try {
                const nombre = `Factura-C-${String(f.ptoVta).padStart(5, '0')}-${String(f.nro).padStart(8, '0')}.pdf`;
                await subirDocumentoFiscal(f.packId, await facturaPdf(f), nombre);
                await ref.set({ mlSubida: { ok: true, en: new Date() } }, { merge: true });
            } catch (e) {
                // Carrito con varias órdenes: ML acepta un solo PDF por paquete y ya lo tiene. No es un error.
                const yaEstaba = /already exists for the pack/i.test(e.message);
                await ref.set({ mlSubida: yaEstaba ? { ok: true, yaEstaba, en: new Date() } : { ok: false, error: String(e.message).slice(0, 300), en: new Date() } }, { merge: true });
            }
        }
        return r;
    } catch (e) {
        console.error('ARCA factura ML:', order.id, e.message);
        return { error: e.message };
    }
}

// Sube a ML los PDF de facturas ya emitidas que no se pudieron adjuntar a su venta (NO emite facturas nuevas).
// Lo usan /api/ml?action=subir-facturas (dueños) y el cron diario de /api/uso, de a `max` por vez (cada PDF tarda).
export async function subirFacturasPendientes(max = 10) {
    const db = barberDb();
    const pend = (await db.collection(FACTURAS).where('estado', '==', 'emitida').get()).docs
        .filter(d => !d.data().mlSubida?.ok && !d.data().homologacion && d.data().packId);
    const resultados = [];
    for (const d of pend.slice(0, max)) {
        const fa = d.data();
        try {
            const nombre = `Factura-C-${String(fa.ptoVta).padStart(5, '0')}-${String(fa.nro).padStart(8, '0')}.pdf`;
            await subirDocumentoFiscal(fa.packId, await facturaPdf(fa), nombre);
            await d.ref.set({ mlSubida: { ok: true, en: new Date() } }, { merge: true });
            resultados.push({ id: d.id, ok: true });
        } catch (e) {
            // La venta ya tiene un PDF en ML (subido a mano o en un intento anterior): queda como subida.
            if (/already exists for the pack/i.test(e.message)) {
                await d.ref.set({ mlSubida: { ok: true, yaEstaba: true, en: new Date() } }, { merge: true });
                resultados.push({ id: d.id, ok: true, yaEstaba: true });
                continue;
            }
            await d.ref.set({ mlSubida: { ok: false, error: String(e.message).slice(0, 300), en: new Date() } }, { merge: true });
            resultados.push({ id: d.id, ok: false, error: String(e.message).slice(0, 200) });
            if (/UNAUTHORIZED|forbidden|403|RESOURCE_EXHAUSTED/i.test(e.message)) break;   // sin permiso o sin cuota fallan todas
        }
    }
    return { pendientes: pend.length - resultados.filter(r => r.ok).length, resultados };
}
