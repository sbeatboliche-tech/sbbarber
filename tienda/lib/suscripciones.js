// Cobro de la app a las otras barberías (SB Barber no paga). Va por /api/uso (límite de 12 funciones de Vercel):
//   POST /api/uso?action=suscripcion        { barberia? }  → estado (cualquiera del equipo; dueños: la que pidan)
//   POST /api/uso?action=suscripcion-pagar  { email? }     → link de MercadoPago para suscribirse (admin de la barbería)
//   POST /api/uso?action=suscripcion-config { barberia, monto?, sinCargo?, diasExtra? } → solo dueños
//
// Reglas (decididas por el usuario el 2026-11-28):
//   - 2 meses gratis desde que se crea la barbería.
//   - Después, débito automático mensual por MercadoPago (Suscripciones / preapproval) a la cuenta de MP de la
//     tienda (MP_ACCESS_TOKEN), por 2 cortes de ESA barbería (precio "Corte" de su config_precios/servicios),
//     salvo que los dueños fijen otro monto.
//   - Aviso desde 7 días antes; si no paga, 5 días de gracia y después la app queda bloqueada (no se borra nada).
// Lo que guarda: barberias/{id}.suscripcion = { pruebaHasta, monto?, sinCargo?, preapprovalId?, payerEmail?,
//   mpEstado?, ultimoCobro?, chequeado? }. Lo escribe solo el servidor (las reglas dejan escribir barberias/{id}
//   solo a los dueños).
import { FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { barberApp, barberDb, OWNERS } from './barberAdmin.js';

const SB_ID = 'sb-barber';
const ID_RE = /^[a-z0-9-]{2,40}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const DIA = 864e5;
export const PRUEBA_DIAS = 60;
export const AVISO_DIAS = 7;
export const GRACIA_DIAS = 5;
const RECHEQUEO = 6 * 3600e3;          // cada cuánto se le vuelve a preguntar a MP por la suscripción
const APP_URL = 'https://sbbarber.com.ar/recepcionista/';

const err = (status, msg) => Object.assign(new Error(msg), { status });
const esDueno = c => OWNERS.includes(c?.email);
const ms = v => v?.toMillis?.() ?? (v instanceof Date ? v.getTime() : (typeof v === 'number' ? v : (v ? new Date(v).getTime() : null)));

// Barbería sobre la que pregunta quien llama: la de su claim; los dueños, la que pidan.
function barberiaDe(caller, pedida) {
    if (esDueno(caller)) {
        const id = String(pedida || caller.barberia || '').trim();
        if (!ID_RE.test(id)) throw err(400, 'Barbería inválida');
        return id;
    }
    if (typeof caller?.barberia === 'string' && ID_RE.test(caller.barberia)) return caller.barberia;
    throw err(403, 'Esta cuenta no es de otra barbería');
}

async function mp(path, opciones = {}) {
    if (!process.env.MP_ACCESS_TOKEN) throw err(500, 'Falta MP_ACCESS_TOKEN en Vercel');
    const r = await fetch(`https://api.mercadopago.com${path}`, {
        ...opciones,
        headers: { Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}`, 'Content-Type': 'application/json', ...(opciones.headers || {}) }
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw err(502, `MercadoPago: ${j.message || j.error || r.status}`);
    return j;
}

// Estado a partir de la config (función pura: la usa también el cliente vía la respuesta)
export function calcularEstado(cfg, ahora = Date.now()) {
    const s = cfg?.suscripcion || {};
    if (s.sinCargo) return { estado: 'sinCargo' };
    const pruebaHasta = ms(s.pruebaHasta) || ((ms(cfg?.creado) || ahora) + PRUEBA_DIAS * DIA);
    const pagando = s.mpEstado === 'authorized';
    const ultimo = ms(s.ultimoCobro);
    // Pagado hasta: un mes (31 días) después del último cobro; nunca antes de que termine la prueba
    const vence = Math.max(pruebaHasta, ultimo ? ultimo + 31 * DIA : 0);
    const bloqueaEl = vence + GRACIA_DIAS * DIA;
    let estado;
    if (ahora < vence) estado = pagando ? 'activa' : (vence - ahora <= AVISO_DIAS * DIA ? 'aviso' : (ultimo ? 'activa' : 'prueba'));
    // Con débito automático activo, MP cobra el día del vencimiento (o reintenta): esos días no se avisa nada
    else if (ahora < bloqueaEl) estado = pagando ? 'activa' : 'gracia';
    else estado = 'bloqueada';
    return { estado, pruebaHasta, vence, bloqueaEl, pagando, dias: Math.ceil((vence - ahora) / DIA) };
}

// Piso del monto: el precio del Corte lo pone la misma barbería, así que podría bajarlo a $1 justo antes de
// suscribirse. Por debajo de esto se cobra el mínimo (los dueños pueden fijar cualquier monto con suscripcion.monto).
export const MONTO_MINIMO = 20000;

// 2 cortes de la barbería (o el monto que fijaron los dueños)
async function montoDe(id, cfg) {
    const fijo = Number(cfg?.suscripcion?.monto);
    if (fijo > 0) return Math.round(fijo);
    const precios = (await barberDb().doc(`barberias/${id}/config_precios/servicios`).get()).data() || {};
    const corte = Number(precios['Corte']) || 0;
    return corte > 0 ? Math.max(MONTO_MINIMO, Math.round(corte * 2)) : 0;
}

// Le pregunta a MP cómo está la suscripción (como mucho cada 6 h, o forzado al volver de pagar)
async function refrescarMP(ref, cfg, forzar) {
    const s = cfg.suscripcion || {};
    if (!s.preapprovalId) return cfg;
    if (!forzar && Date.now() - (ms(s.chequeado) || 0) < RECHEQUEO) return cfg;
    try {
        const p = await mp(`/preapproval/${encodeURIComponent(s.preapprovalId)}`);
        // Solo cuenta si es la suscripción que creamos para ESTA barbería (el id lo guarda solo el servidor,
        // pero se verifica igual)
        const propia = p.external_reference === `barberia:${ref.id}`;
        const ultimo = propia && p.summarized?.last_charged_date ? new Date(p.summarized.last_charged_date) : null;
        const nuevo = {
            mpEstado: propia ? (p.status || null) : 'ajena', chequeado: new Date(),
            montoMP: Number(p.auto_recurring?.transaction_amount) || null, ...(ultimo ? { ultimoCobro: ultimo } : {})
        };
        await ref.set({ suscripcion: nuevo }, { merge: true });
        return { ...cfg, suscripcion: { ...s, ...nuevo } };
    } catch (e) {
        console.warn('suscripcion MP:', s.preapprovalId, e.message);
        return cfg;
    }
}

export async function consultarSuscripcion(body, caller) {
    const id = barberiaDe(caller, body?.barberia);
    if (id === SB_ID) return { estado: 'sinCargo', barberia: id };
    const ref = barberDb().doc(`barberias/${id}`);
    let cfg = (await ref.get()).data();
    if (!cfg) throw err(404, 'No existe esa barbería');
    // Barbería vieja sin fecha de alta: la prueba arranca hoy (una sola vez)
    if (!cfg.creado && !cfg.suscripcion?.pruebaHasta) {
        const pruebaHasta = new Date(Date.now() + PRUEBA_DIAS * DIA);
        await ref.set({ suscripcion: { pruebaHasta } }, { merge: true });
        cfg = { ...cfg, suscripcion: { ...(cfg.suscripcion || {}), pruebaHasta } };
    }
    cfg = await refrescarMP(ref, cfg, !!body?.refrescar);
    const s = cfg.suscripcion || {};
    const est = calcularEstado(cfg);
    // El bloqueo de verdad es la marca en el login (sincronizarBloqueo); acá se pone o se saca al momento
    // (ej. apenas paga), sin esperar a la revisión diaria.
    const cambio = await sincronizarBloqueo(ref, cfg, est.estado === 'bloqueada').catch(e => { console.error('bloqueo:', id, e.message); return false; });
    return {
        barberia: id, nombre: cfg.nombre || id, ...est,
        monto: await montoDe(id, cfg), montoFijo: Number(s.monto) > 0,
        mpEstado: s.mpEstado || null, ultimoCobro: ms(s.ultimoCobro), payerEmail: s.payerEmail || null,
        refrescarToken: cambio
    };
}

// ---- Bloqueo del lado del servidor ----
// La pantalla de bloqueo del cliente se puede sacar desde el navegador; lo que no se puede saltear es el custom
// claim `bloqueada` en el login de cada usuario de la barbería: firestore.rules rechaza toda escritura en
// barberias/{id}/... con esa marca, sin gastar lecturas (va en el token). suscripcion.bloqueada guarda el estado
// para no tocar los usuarios si no cambió. Devuelve true si cambió algo (el cliente renueva su token).
export async function sincronizarBloqueo(ref, cfg, bloquear) {
    if (!!cfg?.suscripcion?.bloqueada === bloquear) return false;
    const auth = getAuth(barberApp());
    // Se eligen por el claim y no por la lista de la config: así no se escapa una cuenta que tenga el claim de la
    // barbería pero no figure en config (ej. un alta que falló a mitad). Listar Auth no gasta lecturas de Firestore.
    let pagina;
    do {
        const r = await auth.listUsers(1000, pagina);
        for (const u of r.users) {
            if (u.customClaims?.barberia !== ref.id || OWNERS.includes(u.email)) continue;
            const { bloqueada: _, ...resto } = u.customClaims;
            if (!!u.customClaims.bloqueada === bloquear) continue;
            await auth.setCustomUserClaims(u.uid, bloquear ? { ...resto, bloqueada: true } : resto);
        }
        pagina = r.pageToken;
    } while (pagina);
    await ref.set({ suscripcion: { bloqueada: bloquear, bloqueadaCambio: new Date() } }, { merge: true });
    return true;
}

// Revisión diaria (cron de vercel.json → /api/uso?action=suscripciones-cron): pone o saca el bloqueo a todas
// las barberías aunque nadie abra la app normal. Lee solo los docs de barberias (unas pocas lecturas por día).
export async function revisarTodas() {
    const snap = await barberDb().collection('barberias').get();
    const res = [];
    for (const d of snap.docs) {
        if (d.id === SB_ID) continue;
        let cfg = d.data();
        cfg = await refrescarMP(d.ref, cfg, false);
        const estado = calcularEstado(cfg).estado;
        const cambio = await sincronizarBloqueo(d.ref, cfg, estado === 'bloqueada').catch(e => { console.error('bloqueo:', d.id, e.message); return null; });
        res.push({ id: d.id, estado, cambio });
    }
    return res;
}

export async function iniciarPago(body, caller) {
    if (esDueno(caller) || caller?.rol !== 'admin') throw err(403, 'La suscripción la paga el admin de la barbería');
    const id = barberiaDe(caller);
    const email = String(body?.email || caller.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw err(400, 'Poné el mail de tu cuenta de MercadoPago');
    const ref = barberDb().doc(`barberias/${id}`);
    const cfg = (await ref.get()).data();
    if (!cfg) throw err(404, 'No existe esa barbería');
    const est = calcularEstado(cfg);
    if (est.estado === 'sinCargo') throw err(400, 'Tu barbería no tiene que pagar');
    if (cfg.suscripcion?.mpEstado === 'authorized') throw err(409, 'La suscripción ya está activa');
    const monto = await montoDe(id, cfg);
    if (!(monto > 0)) throw err(400, 'Cargá primero el precio del "Corte" en Precios: la suscripción son 2 cortes por mes');

    // Si todavía está en la prueba, el primer cobro es el día que termina; si no, ya.
    const inicio = est.pruebaHasta > Date.now() + 60e3 ? new Date(est.pruebaHasta) : null;
    const p = await mp('/preapproval', {
        method: 'POST',
        body: JSON.stringify({
            reason: `SB BARBER · ${String(cfg.nombre || id).slice(0, 60)}`,
            external_reference: `barberia:${id}`,
            payer_email: email,
            back_url: `${APP_URL}?barberia=${encodeURIComponent(id)}&suscripcion=volver`,
            status: 'pending',
            auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: monto, currency_id: 'ARS', ...(inicio ? { start_date: inicio.toISOString() } : {}) }
        })
    });
    if (!p.init_point || !p.id) throw err(502, 'MercadoPago no devolvió el link de pago');
    await ref.set({ suscripcion: { preapprovalId: p.id, payerEmail: email, mpEstado: p.status || 'pending', chequeado: new Date(), pedidoPor: caller.email, pedidoEn: FieldValue.serverTimestamp() } }, { merge: true });
    return { url: p.init_point, monto };
}

export async function configurarSuscripcion(body, caller) {
    if (!esDueno(caller)) throw err(403, 'Solo los dueños de SB');
    const id = barberiaDe(caller, body?.barberia);
    if (id === SB_ID) throw err(400, 'SB Barber no paga');
    const ref = barberDb().doc(`barberias/${id}`);
    const cfg = (await ref.get()).data();
    if (!cfg) throw err(404, 'No existe esa barbería');
    const cambios = {};
    if (body?.monto !== undefined) {
        const m = Math.round(Number(body.monto) || 0);
        if (m < 0 || m > 5000000) throw err(400, 'Monto inválido');
        cambios.monto = m > 0 ? m : FieldValue.delete();      // 0 = volver a "2 cortes"
        // Si ya paga por débito automático, MP tiene que cobrar el monto nuevo desde el próximo mes
        if (m > 0 && cfg.suscripcion?.preapprovalId && cfg.suscripcion?.mpEstado === 'authorized') {
            await mp(`/preapproval/${encodeURIComponent(cfg.suscripcion.preapprovalId)}`, {
                method: 'PUT', body: JSON.stringify({ auto_recurring: { transaction_amount: m, currency_id: 'ARS' } })
            });
        }
    }
    if (typeof body?.sinCargo === 'boolean') cambios.sinCargo = body.sinCargo;
    const extra = Math.round(Number(body?.diasExtra) || 0);
    if (extra) {
        if (Math.abs(extra) > 366) throw err(400, 'Días inválidos');
        const base = calcularEstado({ ...cfg, suscripcion: { ...(cfg.suscripcion || {}), sinCargo: false } }).pruebaHasta;
        cambios.pruebaHasta = new Date(Math.max(Date.now(), base) + extra * DIA);
    }
    if (!Object.keys(cambios).length) throw err(400, 'Nada para cambiar');
    await ref.set({ suscripcion: cambios }, { merge: true });
    return consultarSuscripcion({ barberia: id }, caller);
}
