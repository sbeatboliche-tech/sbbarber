// Facturación electrónica en ARCA (ex AFIP) para las ventas de MercadoLibre: Factura C (monotributo) a cada venta
// pagada y Nota de Crédito C si después se cancela. La llama api/ml-webhook.js; la guía para activarla está en
// docs/arca-facturacion.md.
//
// Env vars en Vercel (sin ellas no factura nada):
//   ARCA_CUIT          CUIT del emisor, solo números
//   ARCA_CERT          certificado .crt (PEM) que da ARCA para el web service
//   ARCA_KEY           clave privada .key (PEM) con la que se pidió el certificado
//   ARCA_PTO_VTA       punto de venta de tipo "Web Services" (número)
//   ARCA_DESDE         YYYY-MM-DD: solo se facturan ventas cerradas desde ese día (las de antes ya se facturaron a mano)
//   ARCA_PRODUCCION    '1' = ARCA real. Si no, homologación (pruebas: los comprobantes no valen y no se suben a ML)
//   ARCA_RAZON_SOCIAL, ARCA_DOMICILIO, ARCA_INICIO_ACTIVIDADES (dd/mm/aaaa), ARCA_IIBB (opcional): para el PDF
//
// Firestore (sb-barber-6dc16, solo lo escribe el servidor; ver firestore.rules):
//   arca_facturas/ml-{orden}   una por venta: estado 'emitiendo' | 'emitida' | 'error' | 'anulada'
//   arca_config/ta-{entorno}   ticket de acceso de ARCA (dura 12 h) CIFRADO: ARCA no da otro mientras ese siga vigente
//   arca_config/totales        lo facturado por mes (para seguir el tope del monotributo sin leer todas las facturas)
import crypto from 'node:crypto';
import https from 'node:https';
import forge from 'node-forge';
import { FieldValue } from 'firebase-admin/firestore';
import { barberDb } from './barberAdmin.js';

export const FACTURAS = 'arca_facturas';
const TIPO_FACTURA_C = 11;
const TIPO_NC_C = 13;

const env = n => String(process.env[n] || '').trim();
const pem = n => env(n).replace(/\\n/g, '\n');
export const produccion = () => env('ARCA_PRODUCCION') === '1';
const entorno = () => (produccion() ? 'prod' : 'homo');
const URL_WSAA = () => produccion() ? 'https://wsaa.afip.gov.ar/ws/services/LoginCms' : 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms';
const URL_WSFE = () => produccion() ? 'https://servicios1.afip.gov.ar/wsfev1/service.asmx' : 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx';

export function arcaConfigurada() {
    return /^\d{11}$/.test(env('ARCA_CUIT')) && pem('ARCA_CERT').includes('BEGIN CERTIFICATE')
        && pem('ARCA_KEY').includes('PRIVATE KEY') && /^\d{1,5}$/.test(env('ARCA_PTO_VTA'));
}

export function emisor() {
    return {
        cuit: env('ARCA_CUIT'),
        ptoVta: Number(env('ARCA_PTO_VTA')),
        razonSocial: env('ARCA_RAZON_SOCIAL') || 'SB Barber',
        domicilio: env('ARCA_DOMICILIO') || '',
        inicioActividades: env('ARCA_INICIO_ACTIVIDADES') || '',
        iibb: env('ARCA_IIBB') || env('ARCA_CUIT'),
        produccion: produccion()
    };
}

const err = (msg, extra = {}) => Object.assign(new Error(msg), extra);

// ---------- XML mínimo (las respuestas de ARCA son chicas y fijas) ----------
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
function tag(xml, nombre) {
    const m = new RegExp(`<(?:[\\w]+:)?${nombre}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w]+:)?${nombre}>`).exec(xml || '');
    return m ? m[1] : null;
}
function tags(xml, nombre) {
    const re = new RegExp(`<(?:[\\w]+:)?${nombre}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w]+:)?${nombre}>`, 'g');
    return [...String(xml || '').matchAll(re)].map(m => m[1]);
}

// El servidor de facturación de ARCA (servicios1.afip.gov.ar) negocia una clave DH de 1024 bits que OpenSSL 3
// rechaza por defecto ("dh key too small"): solo para ARCA se baja el nivel de seguridad de los cifrados a 1.
const agenteARCA = new https.Agent({ keepAlive: true, ciphers: 'DEFAULT@SECLEVEL=1' });

function soap(url, action, body) {
    return new Promise((resolve, reject) => {
        const req = https.request(url, {
            method: 'POST', agent: agenteARCA, timeout: 25000,
            headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: action, 'Content-Length': Buffer.byteLength(body) }
        }, res => {
            const partes = [];
            res.on('data', c => partes.push(c));
            res.on('end', () => {
                const txt = Buffer.concat(partes).toString('utf8');
                const falla = tag(txt, 'faultstring');
                if (falla) return reject(err(`ARCA: ${unesc(falla)}`, { fault: unesc(falla) }));
                if (res.statusCode >= 400) return reject(err(`ARCA HTTP ${res.statusCode}`));
                resolve(txt);
            });
        });
        req.on('timeout', () => req.destroy(err('ARCA no respondió a tiempo')));
        req.on('error', e => reject(err(`ARCA: no se pudo conectar (${e.code || e.message})`)));
        req.end(body);
    });
}

// ---------- WSAA: ticket de acceso ----------
function clave() {
    return crypto.createHash('sha256').update('sb-arca-ta:' + pem('ARCA_KEY')).digest();
}
function cifrar(obj) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', clave(), iv);
    const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function descifrar(enc) {
    const d = crypto.createDecipheriv('aes-256-gcm', clave(), Buffer.from(enc.iv, 'base64'));
    d.setAuthTag(Buffer.from(enc.tag, 'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]).toString('utf8'));
}

// Hora con el huso de Argentina (-03:00), como la espera el WSAA
function isoAR(fecha) {
    const ar = new Date(fecha.getTime() - 3 * 3600e3);
    return ar.toISOString().replace(/\.\d{3}Z$/, '-03:00');
}

function firmarTRA(servicio) {
    const ahora = new Date();
    const tra = `<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header>`
        + `<uniqueId>${Math.floor(ahora.getTime() / 1000)}</uniqueId>`
        + `<generationTime>${isoAR(new Date(ahora.getTime() - 10 * 60e3))}</generationTime>`
        + `<expirationTime>${isoAR(new Date(ahora.getTime() + 10 * 60e3))}</expirationTime>`
        + `</header><service>${servicio}</service></loginTicketRequest>`;
    const cert = forge.pki.certificateFromPem(pem('ARCA_CERT'));
    const key = forge.pki.privateKeyFromPem(pem('ARCA_KEY'));
    const p7 = forge.pkcs7.createSignedData();
    p7.content = forge.util.createBuffer(tra, 'utf8');
    p7.addCertificate(cert);
    p7.addSigner({
        key, certificate: cert, digestAlgorithm: forge.pki.oids.sha256,
        authenticatedAttributes: [
            { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
            { type: forge.pki.oids.messageDigest },
            { type: forge.pki.oids.signingTime, value: ahora }
        ]
    });
    p7.sign();
    return forge.util.encode64(forge.asn1.toDer(p7.toAsn1()).getBytes());
}

let _ta = null; // la función queda tibia entre pedidos: se evita releer Firestore
async function ticket() {
    const vigente = t => t && t.cuit === env('ARCA_CUIT') && t.vence - Date.now() > 10 * 60e3;
    if (vigente(_ta)) return _ta;
    const ref = barberDb().doc(`arca_config/ta-${entorno()}`);
    const snap = await ref.get();
    if (snap.exists) {
        try { const t = descifrar(snap.data().ta); if (vigente(t)) return (_ta = t); } catch { /* otra clave: se pide uno nuevo */ }
    }
    const cms = firmarTRA('wsfe');
    let xml;
    try {
        xml = await soap(URL_WSAA(), '', `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"><soapenv:Header/><soapenv:Body><wsaa:loginCms><wsaa:in0>${cms}</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>`);
    } catch (e) {
        // Pasa si se perdió el ticket guardado: ARCA no da otro hasta que venza el anterior (máx. 12 h)
        if (/ya posee un TA valido/i.test(e.fault || '')) throw err('ARCA todavía tiene un ticket anterior vigente: se reintenta solo más tarde', { reintentable: true });
        throw e;
    }
    const ret = unesc(tag(xml, 'loginCmsReturn') || '');
    const t = { token: tag(ret, 'token'), sign: tag(ret, 'sign'), vence: new Date(tag(ret, 'expirationTime')).getTime(), cuit: env('ARCA_CUIT') };
    if (!t.token || !t.sign || !t.vence) throw err('ARCA: respuesta del WSAA sin ticket');
    await ref.set({ ta: cifrar(t), vence: new Date(t.vence), actualizado: new Date() });
    return (_ta = t);
}

// ---------- WSFEv1 ----------
async function wsfe(metodo, cuerpo) {
    const t = await ticket();
    const auth = `<ar:Auth><ar:Token>${esc(t.token)}</ar:Token><ar:Sign>${esc(t.sign)}</ar:Sign><ar:Cuit>${env('ARCA_CUIT')}</ar:Cuit></ar:Auth>`;
    const xml = await soap(URL_WSFE(), `http://ar.gov.afip.dif.FEV1/${metodo}`,
        `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/"><soap:Body><ar:${metodo}>${auth}${cuerpo}</ar:${metodo}></soap:Body></soap:Envelope>`);
    return xml;
}
const erroresDe = xml => tags(tag(xml, 'Errors') || '', 'Err').map(e => ({ code: Number(tag(e, 'Code')), msg: unesc(tag(e, 'Msg') || '') }));
const obsDe = xml => tags(tag(xml, 'Observaciones') || '', 'Obs').map(e => ({ code: Number(tag(e, 'Code')), msg: unesc(tag(e, 'Msg') || '') }));

async function ultimoAutorizado(tipo) {
    const xml = await wsfe('FECompUltimoAutorizado', `<ar:PtoVta>${emisor().ptoVta}</ar:PtoVta><ar:CbteTipo>${tipo}</ar:CbteTipo>`);
    const errs = erroresDe(xml);
    if (errs.length) throw err(`ARCA: ${errs.map(e => `${e.code} ${e.msg}`).join('; ')}`);
    return Number(tag(xml, 'CbteNro')) || 0;
}

// Un comprobante ya emitido (para recuperar uno que ARCA autorizó pero que no se llegó a guardar)
async function consultar(tipo, nro) {
    const xml = await wsfe('FECompConsultar', `<ar:FeCompConsReq><ar:CbteTipo>${tipo}</ar:CbteTipo><ar:CbteNro>${nro}</ar:CbteNro><ar:PtoVta>${emisor().ptoVta}</ar:PtoVta></ar:FeCompConsReq>`);
    const r = tag(xml, 'ResultGet');
    if (!r) {
        // 602 = ese número no existe en ARCA. Cualquier otra respuesta es dudosa: se tira error para no emitir otro encima
        const errs = erroresDe(xml);
        if (errs.length && errs.every(e => e.code === 602)) return null;
        throw err(`ARCA: no se pudo consultar el comprobante ${nro}: ${errs.map(e => `${e.code} ${e.msg}`).join('; ') || 'respuesta vacía'}`);
    }
    const asociados = tags(tag(r, 'CbtesAsoc') || '', 'CbteAsoc').map(a => ({ tipo: Number(tag(a, 'Tipo')), ptoVta: Number(tag(a, 'PtoVta')), nro: Number(tag(a, 'Nro')) }));
    return { cae: tag(r, 'CodAutorizacion'), caeVto: tag(r, 'FchVto'), total: Number(tag(r, 'ImpTotal')), docNro: tag(r, 'DocNro'), fecha: tag(r, 'CbteFch'), asociados };
}

const hoyAR = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }); // YYYY-MM-DD
const monto = n => (Math.round(Number(n) * 100) / 100).toFixed(2);

// Pide el CAE de un comprobante C. Devuelve { nro, cae, caeVto, fecha }.
// alNumerar(nro) se llama antes de pedir el CAE: así, si la función se corta, se sabe qué número consultar.
async function solicitarCAE({ tipo, total, receptor, asociado }, alNumerar) {
    const e = emisor();
    const fecha = hoyAR();
    for (let intento = 0; intento < 3; intento++) {
        const nro = (await ultimoAutorizado(tipo)) + 1;
        await alNumerar?.(nro);
        const asoc = asociado
            ? `<ar:CbtesAsoc><ar:CbteAsoc><ar:Tipo>${asociado.tipo}</ar:Tipo><ar:PtoVta>${asociado.ptoVta}</ar:PtoVta><ar:Nro>${asociado.nro}</ar:Nro><ar:Cuit>${e.cuit}</ar:Cuit><ar:CbteFch>${asociado.fecha.replace(/-/g, '')}</ar:CbteFch></ar:CbteAsoc></ar:CbtesAsoc>`
            : '';
        // El orden de los campos lo fija el esquema de ARCA
        const det = `<ar:FECAEDetRequest><ar:Concepto>1</ar:Concepto><ar:DocTipo>${receptor.docTipo}</ar:DocTipo><ar:DocNro>${receptor.docNro}</ar:DocNro>`
            + `<ar:CbteDesde>${nro}</ar:CbteDesde><ar:CbteHasta>${nro}</ar:CbteHasta><ar:CbteFch>${fecha.replace(/-/g, '')}</ar:CbteFch>`
            + `<ar:ImpTotal>${monto(total)}</ar:ImpTotal><ar:ImpTotConc>0</ar:ImpTotConc><ar:ImpNeto>${monto(total)}</ar:ImpNeto>`
            + `<ar:ImpOpEx>0</ar:ImpOpEx><ar:ImpTrib>0</ar:ImpTrib><ar:ImpIVA>0</ar:ImpIVA><ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz>`
            + `<ar:CondicionIVAReceptorId>${receptor.condicion}</ar:CondicionIVAReceptorId>${asoc}</ar:FECAEDetRequest>`;
        const xml = await wsfe('FECAESolicitar', `<ar:FeCAEReq><ar:FeCabReq><ar:CantReg>1</ar:CantReg><ar:PtoVta>${e.ptoVta}</ar:PtoVta><ar:CbteTipo>${tipo}</ar:CbteTipo></ar:FeCabReq><ar:FeDetReq>${det}</ar:FeDetReq></ar:FeCAEReq>`);
        const detResp = tag(xml, 'FECAEDetResponse') || '';
        const errs = erroresDe(xml);
        // 10016: el número ya lo tomó otra venta que se facturó al mismo tiempo → se pide el siguiente
        if (errs.some(x => x.code === 10016) && intento < 2) continue;
        if (tag(detResp, 'Resultado') === 'A' && tag(detResp, 'CAE')) {
            return { nro, cae: tag(detResp, 'CAE'), caeVto: tag(detResp, 'CAEFchVto'), fecha };
        }
        const motivos = [...errs, ...obsDe(detResp)].map(x => `${x.code} ${x.msg}`).join('; ');
        // rechazo: true solo si ARCA dijo que no (Resultado R); si la respuesta es rara puede haberlo autorizado igual
        throw err(`ARCA rechazó el comprobante: ${motivos || 'sin motivo'}`, { rechazo: tag(detResp, 'Resultado') === 'R' });
    }
    throw err('ARCA: no se pudo numerar el comprobante');
}

// ---------- Receptor (comprador de ML) ----------
// Condición frente al IVA del receptor (RG 5616): 1 RI, 4 exento, 5 consumidor final, 6 monotributo
function condicionDe(txt) {
    const s = String(txt || '').toLowerCase();
    if (s.includes('inscripto')) return 1;
    if (s.includes('monotrib')) return 6;
    if (s.includes('exento')) return 4;
    return 5;
}

// Datos de facturación que cargó el comprador en ML. Si no hay (o no se pueden leer), consumidor final sin identificar.
export async function receptorML(mlFetch, orderId) {
    const anonimo = { docTipo: 99, docNro: 0, nombre: 'Consumidor Final', condicion: 5 };
    try {
        const r = await mlFetch(`/orders/${orderId}/billing_info`);
        const b = r?.billing_info || r || {};
        const extra = Object.fromEntries((b.additional_info || []).map(a => [a.type, a.value]));
        const tipo = String(b.doc_type || '').toUpperCase();
        const nro = String(b.doc_number || '').replace(/\D/g, '');
        const nombre = (extra.BUSINESS_NAME || [extra.FIRST_NAME, extra.LAST_NAME].filter(Boolean).join(' ') || '').trim().slice(0, 80);
        const condicion = condicionDe(extra.TAXPAYER_TYPE_ID);
        if ((tipo === 'CUIT' || tipo === 'CUIL') && /^\d{11}$/.test(nro)) return { docTipo: tipo === 'CUIT' ? 80 : 86, docNro: Number(nro), nombre: nombre || 'Consumidor Final', condicion };
        if (tipo === 'DNI' && /^\d{7,8}$/.test(nro)) return { docTipo: 96, docNro: Number(nro), nombre: nombre || 'Consumidor Final', condicion: 5 };
        return anonimo;
    } catch (e) {
        console.warn('ARCA receptor ML:', orderId, e.message);
        return anonimo;
    }
}

// ---------- Totales por mes ----------
async function sumarAlMes(fecha, importe) {
    await barberDb().doc('arca_config/totales').set({ meses: { [fecha.slice(0, 7)]: FieldValue.increment(importe) }, actualizado: new Date() }, { merge: true });
}

// ---------- Factura de una venta de ML ----------
// order: la orden completa de ML. Idempotente: arca_facturas/ml-{orden} dice qué se hizo.
// forzar: facturar aunque la venta sea de antes de ARCA_DESDE (botón "Facturar" del panel).
export async function facturarOrdenML(order, { mlFetch, forzar = false } = {}) {
    if (!arcaConfigurada()) return { omitida: 'ARCA no está configurado' };
    if (order?.status !== 'paid') return { omitida: 'La venta no está pagada' };
    const orderId = String(order.id);
    const cierre = new Date(order.date_closed || order.date_created || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    const desde = env('ARCA_DESDE');
    if (!forzar && (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || cierre < desde)) return { omitida: 'Venta anterior a ARCA_DESDE' };

    const items = (order.order_items || []).map(oi => ({
        titulo: String(oi.item?.title || 'Producto').slice(0, 120),
        cantidad: Number(oi.quantity) || 0,
        precio: Number(oi.unit_price) || 0
    })).filter(i => i.cantidad > 0);
    // Se factura lo que pagó el comprador por los productos (sin el envío, que cobra Mercado Envíos)
    const total = Math.round((Number(order.total_amount) || items.reduce((t, i) => t + i.precio * i.cantidad, 0)) * 100) / 100;
    if (!(total > 0)) return { omitida: 'Venta sin importe' };

    const db = barberDb();
    const ref = db.doc(`${FACTURAS}/ml-${orderId}`);
    // Toma la venta (o sale si ya está hecha / en curso)
    const previa = await db.runTransaction(async tx => {
        const s = await tx.get(ref);
        const d = s.exists ? s.data() : null;
        if (d?.estado === 'emitida' || d?.estado === 'anulada') return { listo: d };
        const enCurso = d?.estado === 'emitiendo' && Date.now() - (d.tomadaEn?.toMillis?.() || 0) < 3 * 60e3;
        if (enCurso) return { listo: d };
        if (d?.estado === 'error' && !forzar && (d.intentos || 0) >= 6) return { listo: d };
        tx.set(ref, {
            origen: 'ml', orderId, packId: String(order.pack_id || order.id), fechaVenta: cierre, items, total,
            tipo: TIPO_FACTURA_C, ptoVta: emisor().ptoVta, homologacion: !produccion(),
            estado: 'emitiendo', tomadaEn: FieldValue.serverTimestamp(), intentos: FieldValue.increment(1),
            ...(s.exists ? {} : { creadoEn: FieldValue.serverTimestamp() })
        }, { merge: true });
        return { previa: d };
    });
    if (previa.listo) return { ya: previa.listo.estado, factura: previa.listo };

    try {
        // Se cortó una vez después de numerar: si ARCA ya lo autorizó, se usa ese y no se emite otro
        const p = previa.previa;
        // (solo si quedó 'emitiendo': un rechazo explícito ya borró nroIntento). Se descarta si ese número ya es de otra venta.
        if (p?.estado === 'emitiendo' && p.nroIntento && p.ptoVta === emisor().ptoVta) {
            const c = await consultar(TIPO_FACTURA_C, p.nroIntento).catch(() => null);
            const otra = c?.cae && !(await db.collection(FACTURAS).where('nro', '==', p.nroIntento).where('ptoVta', '==', p.ptoVta).limit(1).get()).empty;
            if (c?.cae && !otra && Math.abs(c.total - total) < 0.01 && String(c.docNro) === String(p.receptor?.docNro ?? '')) {
                const fecha = `${c.fecha.slice(0, 4)}-${c.fecha.slice(4, 6)}-${c.fecha.slice(6, 8)}`;
                const datos = { estado: 'emitida', nro: p.nroIntento, cae: c.cae, caeVto: c.caeVto, fecha, error: FieldValue.delete(), emitidaEn: FieldValue.serverTimestamp() };
                await ref.set(datos, { merge: true });
                await sumarAlMes(fecha, total);
                return { emitida: true, recuperada: true };
            }
        }
        const receptor = await receptorML(mlFetch, orderId);
        await ref.set({ receptor }, { merge: true });
        const r = await solicitarCAE({ tipo: TIPO_FACTURA_C, total, receptor }, nro => ref.set({ nroIntento: nro }, { merge: true }));
        await ref.set({ estado: 'emitida', ...r, error: FieldValue.delete(), emitidaEn: FieldValue.serverTimestamp() }, { merge: true });
        await sumarAlMes(r.fecha, total);
        return { emitida: true, ...r };
    } catch (e) {
        await ref.set({ estado: 'error', nroIntento: FieldValue.delete(), error: String(e.message).slice(0, 500), errorEn: FieldValue.serverTimestamp() }, { merge: true });
        throw e;
    }
}

// Venta cancelada en ML con la factura ya emitida → Nota de Crédito C por el total.
export async function anularFacturaML(orderId) {
    if (!arcaConfigurada()) return { omitida: 'ARCA no está configurado' };
    const db = barberDb();
    const ref = db.doc(`${FACTURAS}/ml-${orderId}`);
    const tomada = await db.runTransaction(async tx => {
        const s = await tx.get(ref);
        const d = s.data();
        if (!d || d.estado !== 'emitida' || d.nc?.cae) return null;
        if (d.nc?.tomadaEn && Date.now() - d.nc.tomadaEn.toMillis() < 3 * 60e3) return null;
        tx.set(ref, { nc: { ...(d.nc || {}), tomadaEn: new Date() } }, { merge: true });
        return d;
    });
    if (!tomada) return { omitida: 'Nada que anular' };
    if (tomada.ptoVta !== emisor().ptoVta || tomada.homologacion !== !produccion()) {
        await ref.set({ nc: { error: 'La factura es de otro punto de venta o entorno: hacé la nota de crédito a mano' } }, { merge: true });
        return { omitida: 'Otro punto de venta' };
    }
    try {
        // Se cortó una vez después de numerar la NC: si ARCA ya la autorizó, se usa esa y no se emite otra.
        // Si no se puede consultar, no se arriesga una NC doble: queda el error y se reintenta después.
        const n = tomada.nc?.nroIntento;
        if (n) {
            const c = await consultar(TIPO_NC_C, n);
            if (c?.cae) {
                const otra = (await db.collection(FACTURAS).where('nc.nro', '==', n).where('ptoVta', '==', tomada.ptoVta).limit(1).get()).docs.some(x => x.id !== ref.id);
                const deEsta = c.asociados.some(a => a.tipo === TIPO_FACTURA_C && a.ptoVta === Number(tomada.ptoVta) && a.nro === Number(tomada.nro));
                if (!otra && deEsta && Math.abs(c.total - tomada.total) < 0.01 && String(c.docNro) === String(tomada.receptor?.docNro ?? '')) {
                    const fecha = `${c.fecha.slice(0, 4)}-${c.fecha.slice(4, 6)}-${c.fecha.slice(6, 8)}`;
                    const r = { nro: n, cae: c.cae, caeVto: c.caeVto, fecha };
                    await ref.set({ estado: 'anulada', nc: { tipo: TIPO_NC_C, ...r, nroIntento: FieldValue.delete(), error: FieldValue.delete() } }, { merge: true });
                    await sumarAlMes(fecha, -tomada.total);
                    return { anulada: true, recuperada: true, ...r };
                }
            }
        }
        const r = await solicitarCAE({
            tipo: TIPO_NC_C, total: tomada.total, receptor: tomada.receptor,
            asociado: { tipo: TIPO_FACTURA_C, ptoVta: tomada.ptoVta, nro: tomada.nro, fecha: tomada.fecha }
        }, nro => ref.set({ nc: { nroIntento: nro } }, { merge: true }));
        await ref.set({ estado: 'anulada', nc: { tipo: TIPO_NC_C, ...r, nroIntento: FieldValue.delete(), error: FieldValue.delete() } }, { merge: true });
        await sumarAlMes(r.fecha, -tomada.total);
        return { anulada: true, ...r };
    } catch (e) {
        // Solo un rechazo explícito de ARCA libera el número; si se cortó la conexión se consulta en el reintento
        const rechazo = e.rechazo === true;
        await ref.set({ nc: { error: String(e.message).slice(0, 500), ...(rechazo ? { nroIntento: FieldValue.delete() } : {}) } }, { merge: true });
        throw e;
    }
}

// Datos del QR que exige ARCA en el comprobante impreso (RG 4291)
export function urlQR(f, nc = false) {
    const c = nc ? f.nc : f;
    const datos = {
        ver: 1, fecha: c.fecha, cuit: Number(emisor().cuit), ptoVta: f.ptoVta, tipoCmp: nc ? TIPO_NC_C : TIPO_FACTURA_C, nroCmp: c.nro,
        importe: f.total, moneda: 'PES', ctz: 1, tipoDocRec: f.receptor?.docTipo ?? 99, nroDocRec: f.receptor?.docNro ?? 0,
        tipoCodAut: 'E', codAut: Number(c.cae)
    };
    return `https://www.afip.gob.ar/fe/qr/?p=${Buffer.from(JSON.stringify(datos)).toString('base64')}`;
}
