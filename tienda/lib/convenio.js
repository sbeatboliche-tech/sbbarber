// Análisis de Ingresos Brutos de las ventas de MercadoLibre: "¿me conviene inscribirme al Convenio Multilateral?"
// Hoy (monotributo, IIBB CABA exento, no inscripto en otras provincias) ML retiene IIBB "no inscripto" en cada
// provincia del comprador y esa plata se pierde. Con Convenio se pagaría IIBB en todas (CABA incluida) y las
// retenciones pasan a ser pago a cuenta. Acá se arma, mes por mes, lo vendido y lo retenido por provincia y se
// simula cuánto se pagaría con Convenio. Es una ESTIMACIÓN para decidir: alícuotas aproximadas, sin multas,
// sin SIRCREB ni el costo de salir del régimen simplificado de CABA. Confirmar con un contador antes de inscribirse.
//
// Datos: /orders/search (ventas pagas del mes) + /shipments/{id} (provincia de entrega) + el pago de MercadoPago
// (charges_details de tipo "tax": las retenciones). Lo de cada venta se guarda en arca_config/impuestos/ordenes/{orden}
// (solo servidor por las reglas) para no volver a pedirlo; el resumen de cada mes en arca_config/impuestos/meses/{mes}.
// Lo usan /api/ml?action=convenio (panel Facturas ARCA) y el cron diario de /api/uso (el día 2 analiza el mes anterior
// y avisa a los dueños por push).
import { FieldValue } from 'firebase-admin/firestore';
import { barberDb } from './barberAdmin.js';
import { mlFetch, getAccessToken } from './ml.js';

const BASE = 'arca_config/impuestos';

// Alícuota general de comercio minorista por provincia (aproximada, 2026). Sobreescribible desde
// arca_config/impuestos { alicuotas: { 'Buenos Aires': 4, ... }, contador: 60000 }.
export const ALICUOTAS = {
    'Capital Federal': 3, 'Buenos Aires': 4, 'Córdoba': 4.75, 'Santa Fe': 4.5, 'Mendoza': 3.5, 'Tucumán': 3.5,
    'Entre Ríos': 4, 'Salta': 3.6, 'Misiones': 3.5, 'Chaco': 4, 'Corrientes': 3, 'Santiago del Estero': 4,
    'San Juan': 3, 'Jujuy': 4, 'Río Negro': 3.5, 'Neuquén': 4, 'Formosa': 3.5, 'Chubut': 3, 'San Luis': 3.5,
    'Catamarca': 3, 'La Rioja': 3, 'La Pampa': 3, 'Santa Cruz': 3, 'Tierra del Fuego': 3
};
const ALICUOTA_DEFAULT = 3.5;
const CONTADOR_MES = 60000;     // honorarios estimados de un contador por llevar el Convenio (CM03 mensual + CM05)
const PROVINCIA_PROPIA = 'Capital Federal';   // donde está el local: ahí van todos los gastos

// ML y MercadoPago nombran distinto a CABA
const normalizar = n => {
    const s = String(n || '').trim();
    if (/capital|c\.?a\.?b\.?a|ciudad aut/i.test(s)) return 'Capital Federal';
    if (/^buenos aires/i.test(s)) return 'Buenos Aires';
    if (/tierra del fuego/i.test(s)) return 'Tierra del Fuego';
    return s || 'Sin dato';
};

// Rango del mes en hora de Argentina, en el formato que acepta /orders/search
function rangoMes(mes) {
    const [a, m] = mes.split('-').map(Number);
    const sig = m === 12 ? `${a + 1}-01` : `${a}-${String(m + 1).padStart(2, '0')}`;
    return { desde: `${mes}-01T00:00:00.000-03:00`, hasta: `${sig}-01T00:00:00.000-03:00` };
}

export function mesAnterior(hoy = new Date()) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit' }).format(hoy);
    const [a, m] = p.split('-').map(Number);
    return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`;
}
const mesActual = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit' }).format(new Date());

// Pago de MercadoPago de la venta (el token de ML sirve para la API de MP del mismo vendedor)
export async function pagoMP(id) {
    const { token } = await getAccessToken();
    const r = await fetch(`https://api.mercadopago.com/v1/payments/${id}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`MP pago ${id}: ${r.status}`);
    return r.json();
}

// Provincia y retenciones de una venta. Si no se pudo leer el pago, retencion queda null (no se guarda: se reintenta).
async function datosVenta(o) {
    let provincia = 'Sin dato';
    if (o.shipping?.id) {
        const s = await mlFetch(`/shipments/${o.shipping.id}`).catch(() => null);
        const dir = s?.receiver_address || s?.destination?.shipping_address || {};
        provincia = normalizar(dir.state?.name);
    }
    let retencion = 0, conceptos = [], okPago = true;
    for (const p of (o.payments || []).filter(p => p.status === 'approved')) {
        try {
            const pago = await pagoMP(p.id);
            for (const c of pago.charges_details || []) {
                if (c.type !== 'tax') continue;
                if (c.accounts?.from && c.accounts.from !== 'collector') continue;   // lo que paga el comprador no es nuestro
                const monto = (Number(c.amounts?.original) || 0) - (Number(c.amounts?.refunded) || 0);
                if (!monto) continue;
                retencion += monto;
                conceptos.push(String(c.name || 'tax').slice(0, 60));
            }
        } catch (e) {
            console.warn('convenio pago:', o.id, e.message);
            okPago = false;
        }
    }
    return {
        orden: String(o.id), fecha: String(o.date_created || '').slice(0, 10), total: Number(o.total_amount) || 0,
        provincia, retencion: okPago ? Math.round(retencion * 100) / 100 : null, conceptos
    };
}

// Ventas del mes con su provincia y retención. tiempoMax: deja de pedir datos nuevos a ML/MP pasado ese tiempo
// (lo ya pedido queda guardado y la próxima vez sigue desde ahí).
async function ventasDelMes(mes, { tiempoMax = 45000 } = {}) {
    const inicio = Date.now();
    const { userId } = await getAccessToken();
    const { desde, hasta } = rangoMes(mes);
    const ordenes = [];
    for (let offset = 0; offset < 2000; offset += 50) {
        const q = new URLSearchParams({ seller: String(userId), 'order.status': 'paid', 'order.date_created.from': desde, 'order.date_created.to': hasta, sort: 'date_asc', limit: '50', offset: String(offset) });
        const r = await mlFetch(`/orders/search?${q}`);
        ordenes.push(...(r.results || []));
        if ((r.results || []).length < 50) break;
    }
    if (!ordenes.length) return { ventas: [], faltan: 0 };

    const db = barberDb();
    const refs = ordenes.map(o => db.doc(`${BASE}/ordenes/${o.id}`));
    const guardadas = await db.getAll(...refs);
    const ventas = [], pendientes = [];
    ordenes.forEach((o, i) => guardadas[i].exists ? ventas.push(guardadas[i].data()) : pendientes.push(o));

    let faltan = 0;
    for (let i = 0; i < pendientes.length; i += 5) {
        if (Date.now() - inicio > tiempoMax) { faltan = pendientes.length - i; break; }
        const lote = await Promise.all(pendientes.slice(i, i + 5).map(o => datosVenta(o).catch(e => { console.warn('convenio venta:', o.id, e.message); return null; })));
        for (const v of lote) {
            if (!v) { faltan++; continue; }
            ventas.push(v);
            if (v.retencion !== null) await db.doc(`${BASE}/ordenes/${v.orden}`).set({ ...v, mes, guardadoEn: FieldValue.serverTimestamp() });
        }
    }
    return { ventas, faltan };
}

// Simulación: con Convenio (régimen general, art. 2) la base de cada provincia es
// total × (50% × su parte de los ingresos + 50% × su parte de los gastos); los gastos son todos de CABA.
function simular(porProv, total, { alicuotas, contador }) {
    const filas = Object.entries(porProv).map(([provincia, p]) => {
        const coef = total ? 0.5 * (p.ventas / total) + (provincia === PROVINCIA_PROPIA ? 0.5 : 0) : 0;
        const alicuota = alicuotas[provincia] ?? ALICUOTA_DEFAULT;
        const impuesto = total * coef * alicuota / 100;
        return { provincia, ...p, coef, alicuota, impuesto, saldoAFavor: Math.max(0, p.retenciones - impuesto) };
    });
    // Si no hubo ventas a CABA igual le toca la mitad de la base por los gastos
    if (total && !porProv[PROVINCIA_PROPIA]) {
        const alicuota = alicuotas[PROVINCIA_PROPIA] ?? ALICUOTA_DEFAULT;
        filas.push({ provincia: PROVINCIA_PROPIA, ventas: 0, retenciones: 0, n: 0, coef: 0.5, alicuota, impuesto: total * 0.5 * alicuota / 100, saldoAFavor: 0 });
    }
    filas.sort((a, b) => b.ventas - a.ventas);
    const suma = k => filas.reduce((t, f) => t + (f[k] || 0), 0);
    const retenciones = suma('retenciones'), impuesto = suma('impuesto');
    // Hoy: todo lo retenido se pierde (CABA exento → $0).
    const hoy = retenciones;
    // Con Convenio, pesimista: ML sigue reteniendo igual y en cada provincia se paga lo que sea mayor
    // (lo retenido de más queda como saldo a favor que no se recupera fácil). Optimista: inscripto, las
    // retenciones bajan y se paga solo el impuesto. A los dos se les suma el contador.
    const pesimista = filas.reduce((t, f) => t + Math.max(f.impuesto, f.retenciones), 0) + contador;
    const optimista = impuesto + contador;
    const veredicto = optimista >= hoy ? 'no' : pesimista < hoy ? 'si' : 'quizas';
    return { filas, retenciones, impuesto, hoy, pesimista, optimista, contador, veredicto };
}

async function parametros() {
    const d = (await barberDb().doc(BASE).get()).data() || {};
    return { alicuotas: { ...ALICUOTAS, ...(d.alicuotas || {}) }, contador: Number.isFinite(Number(d.contador)) && d.contador !== undefined ? Number(d.contador) : CONTADOR_MES };
}

// Reporte de un mes (YYYY-MM). Si el mes ya cerró y están todas las ventas, queda guardado.
export async function reporteConvenio(mes, opciones = {}) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes || '')) throw Object.assign(new Error('Mes inválido'), { status: 400 });
    const [{ ventas, faltan }, params] = await Promise.all([ventasDelMes(mes, opciones), parametros()]);
    const porProv = {};
    let sinDatoPago = 0;
    for (const v of ventas) {
        const p = porProv[v.provincia] ||= { ventas: 0, retenciones: 0, n: 0 };
        p.ventas += v.total; p.n++;
        if (v.retencion === null) sinDatoPago++; else p.retenciones += v.retencion;
    }
    const total = ventas.reduce((t, v) => t + v.total, 0);
    const conceptos = [...new Set(ventas.flatMap(v => v.conceptos || []))].slice(0, 20);
    const r = { mes, total, cantidad: ventas.length, faltan, sinDatoPago, conceptos, ...simular(porProv, total, params) };
    const completo = !faltan && !sinDatoPago && mes < mesActual();
    if (completo) {
        await barberDb().doc(`${BASE}/meses/${mes}`).set({
            mes, total, cantidad: r.cantidad, retenciones: r.retenciones, impuesto: r.impuesto,
            hoy: r.hoy, pesimista: r.pesimista, optimista: r.optimista, veredicto: r.veredicto, guardadoEn: FieldValue.serverTimestamp()
        }, { merge: true });   // merge: no pisa la marca "avisado" del cron
    }
    return { ...r, completo };
}

// Meses ya analizados (para ver la tendencia)
export async function historialConvenio(n = 12) {
    const s = await barberDb().collection(`${BASE}/meses`).orderBy('mes', 'desc').limit(n).get();
    return s.docs.map(d => { const x = d.data(); delete x.guardadoEn; return x; });
}

const plata = n => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR');

// Cron (día 2 de cada mes): analiza el mes anterior y arma el aviso para los dueños, con el promedio de los
// últimos 3 meses analizados. Devuelve null si ya se avisó ese mes.
export async function analisisMensual() {
    const mes = mesAnterior();
    const db = barberDb();
    const avisoRef = db.doc(`${BASE}/meses/${mes}`);
    if ((await avisoRef.get()).data()?.avisado) return null;
    const r = await reporteConvenio(mes, { tiempoMax: 200000 });
    if (!r.completo) return { mes, incompleto: true, faltan: r.faltan, sinDatoPago: r.sinDatoPago };
    const hist = (await historialConvenio(3));
    const prom = k => hist.reduce((t, h) => t + (h[k] || 0), 0) / Math.max(1, hist.length);
    const ahorro = prom('hoy') - prom('optimista');
    const veredicto = hist.every(h => h.veredicto === 'si') && hist.length >= 3 ? 'CONVIENE inscribirse'
        : ahorro > 0 ? 'todavía no (podría convenir: miralo)' : 'no conviene';
    const nombreMes = new Date(`${mes}-15T12:00:00Z`).toLocaleDateString('es-AR', { month: 'long', timeZone: 'UTC' });
    await avisoRef.set({ avisado: true }, { merge: true });
    return {
        mes,
        aviso: {
            titulo: `📊 Convenio Multilateral: ${veredicto}`,
            cuerpo: `${nombreMes}: vendiste ${plata(r.total)} en ML y te retuvieron ${plata(r.retenciones)}. Con Convenio pagarías ~${plata(r.optimista)}–${plata(r.pesimista)} (con contador). Detalle en Facturas ARCA.`,
            datos: { tipo: 'convenio', mes }
        }
    };
}

// Cron de los lunes (desde el día 8; antes avisa el cierre del mes anterior): cómo viene el mes en curso.
// El contador se prorratea por los días que pasaron, para comparar parejo. Una vez por semana (marca en BASE).
export async function analisisSemanal() {
    const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
    const db = barberDb();
    const ref = db.doc(BASE);
    if ((await ref.get()).data()?.semanal === hoy) return null;
    const mes = hoy.slice(0, 7);
    const r = await reporteConvenio(mes, { tiempoMax: 200000 });
    await ref.set({ semanal: hoy }, { merge: true });
    if (!r.cantidad) return { mes, sinVentas: true };
    const [a, m, d] = hoy.split('-').map(Number);
    const factor = d / new Date(Date.UTC(a, m, 0)).getUTCDate();
    const ajuste = r.contador * (1 - factor);
    const optimista = r.optimista - ajuste, pesimista = r.pesimista - ajuste;
    const veredicto = optimista >= r.hoy ? 'no conviene' : pesimista < r.hoy ? 'CONVIENE (miralo)' : 'podría convenir';
    return {
        mes,
        aviso: {
            titulo: `📊 Convenio Multilateral: ${veredicto}`,
            cuerpo: `En lo que va del mes: ${plata(r.total)} en ML (${r.cantidad} ventas), te retuvieron ${plata(r.retenciones)}. Con Convenio serían ~${plata(optimista)}–${plata(pesimista)} con contador. Detalle en Facturas ARCA.`,
            datos: { tipo: 'convenio', mes }
        }
    };
}

// Diagnóstico (solo dueños): qué trae el pago de MP y la orden de una venta, para ver dónde aparecen las retenciones.
export async function diagnosticoVenta(orderId) {
    const o = await mlFetch(`/orders/${orderId}`);
    const pagos = [];
    for (const p of o.payments || []) {
        const pago = await pagoMP(p.id).catch(e => ({ error: e.message }));
        pagos.push({
            ml: { id: p.id, status: p.status, taxes_amount: p.taxes_amount, total_paid_amount: p.total_paid_amount, transaction_amount: p.transaction_amount, marketplace_fee: p.marketplace_fee },
            charges_details: (pago.charges_details || []).map(c => ({ name: c.name, type: c.type, accounts: c.accounts, amounts: c.amounts })),
            fee_details: pago.fee_details, taxes: pago.taxes, net: pago.transaction_details?.net_received_amount, error: pago.error
        });
    }
    return { orden: o.id, total: o.total_amount, taxes: o.taxes, pagos };
}
