// Publicidad de MercadoLibre: revisión automática diaria (cron de /api/uso, 7:00 AR) y aviso push a los dueños.
//
// Hoy la app de ML NO tiene el permiso de Publicidad (la API de Ads responde UNAUTHORIZED), así que la revisión
// mira lo que sí se ve: las ventas de ML de cada día (ventas_productos, canal 'ml') y el stock de las publicaciones.
// Con el permiso activado, `estadoAds()` pasa a dar las métricas de las campañas (gasto, clics, ROAS).
//
// PRUEBA: el plan de Navidad 2026 que aprobó el dueño (SB Rentable a $4.000/día desde la noche del 19/12). Con ROAS 5x
// el presupuesto se iba entero a la madrugada (~$310 por clic, sin anuncios de día): el 20/12 se volvió el ROAS a 8x
// dejando los $4.000, y la prueba cuenta desde el 21/12.
// 22/12: se cortó antes (aprobado por el dueño). Con $4.000 las ventas totales de ML no subieron (≈10/día), los kits
// bajaron de ~3,4 a 1 por día, todas las ventas atribuidas eran indirectas y el presupuesto se agotaba a las 9:27.
// Se volvió a mano a $2.500 / 8x desde el panel: la API de Ads responde "User does not have permission to write"
// (la app tiene Publicidad solo en lectura), así que `aplicar` no anda hasta darle escritura.
// 23/12: el dueño pidió que no haya horas sin anuncios: ROAS objetivo 12x (el real venía en 13x; con 8x los $2.500 se iban
// entre las 0 y las 4, ~$156 por clic), kit Original Level sumado a la campaña, $6.000 solo hasta el 24/12 a las 10 y después $3.000.
// Se compara cuántos kits por día se venden desde ese día contra los 14 días anteriores; el día `evaluar`
// avisa si conviene seguir o volver atrás, y el día `volver` recuerda dejarla como estaba.
import { mlFetch, listarPublicaciones } from './ml.js';
import { barberDb } from './barberAdmin.js';

const SITE = 'MLA';
const METRICAS = 'clicks,prints,cost,cpc,acos,roas,units_quantity,direct_amount,indirect_amount,total_amount';
const ADVERTISER = 3322018; // el de la cuenta (sale en la URL del panel de Publicidad)
const v = (n) => ({ headers: { 'api-version': String(n) } });

export const PRUEBA = {
    campania: 'SB Rentable - Kits y AS',
    campaniaId: 8199449,
    volverA: { budget: 2500, roas_target: 8 },   // lo que se aplica solo si no mejora (día evaluar) y el día volver
    desde: '2026-12-21',          // primer día completo con $4.000 y ROAS 8x (el 19 y 20 con ROAS 5x no cuentan)
    evaluar: '2026-12-22',        // era el 24/12; la prueba se cortó el 22/12 (ver arriba): ya no manda avisos de la prueba
    volver: '2026-12-22',
    antes: 'presupuesto $2.500/día y ROAS objetivo 8x',
    kit: /kit\s*x3\s*after/i,          // título de la publicación que se publicita (Kit X3 aftershave)
    kitItems: ['MLA2083780309', 'MLA4245689716', 'MLA2391028335'],
    stockMinimo: 8
};

const DIA = 864e5;
const fechaAR = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
const masDias = (f, n) => fechaAR(new Date(Date.parse(f + 'T15:00:00Z') + n * DIA));
const diasEntre = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DIA);
const esLunesAR = (f) => new Date(f + 'T15:00:00Z').getUTCDay() === 1;
const pesos = (n) => '$' + Math.round(n).toLocaleString('es-AR');

// ¿Responde la API de Ads con este token? Si sí, métricas de las campañas de los últimos `dias` días.
export async function estadoAds(dias = 7, hasta = fechaAR()) {
    const desde = masDias(hasta, -dias);
    try {
        const r = await mlFetch(`/advertising/${SITE}/advertisers/${ADVERTISER}/product_ads/campaigns/search?limit=50&date_from=${desde}&date_to=${hasta}&metrics=${METRICAS}`, v(2));
        return { autorizado: true, campanias: (r.results || []).map(c => ({ id: c.id, nombre: c.name, estado: c.status, presupuesto: c.budget, roasObjetivo: c.roas_target, metricas: c.metrics })) };
    } catch (e) {
        return { autorizado: false, error: /UNAUTHORIZED/i.test(e.message) ? 'La app de ML no tiene el permiso de Publicidad' : String(e.message).slice(0, 200) };
    }
}

// Cambia presupuesto / ROAS objetivo / estado de una campaña (necesita el permiso de Publicidad en lectura y escritura).
export async function actualizarCampania(id, cambios) {
    const body = {};
    if (cambios.budget != null) body.budget = Number(cambios.budget);
    if (cambios.roas_target != null) body.roas_target = Number(cambios.roas_target);
    if (cambios.status) body.status = String(cambios.status);
    if (!Object.keys(body).length) throw new Error('Nada para cambiar');
    return mlFetch(`/advertising/${SITE}/product_ads/campaigns/${Number(id)}`, { method: 'PUT', body, ...v(2) });
}

// ---- Regla semanal del presupuesto (aprobada por el dueño el 23/12/2026) ----
// Los lunes, solo la campaña PRUEBA.campaniaId, con los 7 días anteriores completos y si hace 7 días o más que nadie la
// toca (ni a mano): de a $500, nunca más de $6.000 ni menos de $1.500 (tope subido el 26/12/2026: con $3.000 gastaba todo con ROAS 10-18x). El ROAS para no perder con los kits es ~4,5x
// (queda ~22-24% de lo cobrado), por eso sube recién con 10x y baja con menos de 6x.
// Pausada el 30/12/2026 (gastó $33.043 por 49 seguidores) hasta que se levante la restricción para ganar:
// el aviso de mlRobotPrecios.js (seguirRestriccion) recuerda reactivarla. Sin aviso del 2/1.
export const SEGUIDORES = { desde: '2026-12-26', revisar: null, presupuesto: 7000, pausadaEn: '2026-12-30' };
export const REGLA = { paso: 500, tope: 6000, piso: 1500, roasSube: 10, roasBaja: 6, usoMinimo: 0.85, diasQuieta: 7 };

// Decide sin tocar nada. c = campaña de estadoAds; null si no corresponde cambiar.
export function decidirPresupuesto(c, quietaDias) {
    if (!c || c.estado !== 'active' || quietaDias < REGLA.diasQuieta) return null;
    const pres = Number(c.presupuesto), gasto = Number(c.metricas?.cost), roas = Number(c.metricas?.roas);
    if (!(pres > 0) || !(gasto > 0) || !Number.isFinite(roas)) return null;
    const uso = gasto / (pres * 7);
    if (roas >= REGLA.roasSube && uso >= REGLA.usoMinimo && pres < REGLA.tope) return { budget: Math.min(REGLA.tope, pres + REGLA.paso), roas, gasto };
    if (roas < REGLA.roasBaja && pres > REGLA.piso) return { budget: Math.max(REGLA.piso, pres - REGLA.paso), roas, gasto };
    return null;
}

// Cron diario: anota desde cuándo la campaña está igual y, los lunes, aplica la regla. Devuelve el aviso para mandar (o null).
async function reglaSemanal(hoy, esLunes) {
    const db = barberDb();
    const ads = await estadoAds(6, masDias(hoy, -1));   // 7 días completos, sin contar hoy
    const c = ads.autorizado && ads.campanias.find(x => Number(x.id) === PRUEBA.campaniaId);
    if (!c) return null;
    const ref = db.doc('ml_config/publicidad');
    const visto = (await ref.get()).data()?.visto;
    const igual = visto && visto.presupuesto === c.presupuesto && visto.roasObjetivo === c.roasObjetivo && visto.estado === c.estado;
    if (!igual) {
        await ref.set({ visto: { presupuesto: c.presupuesto ?? null, roasObjetivo: c.roasObjetivo ?? null, estado: c.estado ?? null, desde: hoy } }, { merge: true });
        return null;
    }
    // Semana con las publicaciones restringidas para ganar (lib/mlRobotPrecios.js): gastó poco por eso, no por la campaña
    const rs = esLunes && (await db.doc('ml_config/precios').get()).data()?.restriccion;
    if (rs && (rs.activa || (rs.fin && rs.fin > masDias(hoy, -7)))) return null;
    const d = esLunes && decidirPresupuesto(c, diasEntre(visto.desde, hoy));
    if (!d) return null;
    const sube = d.budget > c.presupuesto;
    return {
        tipo: 'presupuesto',
        titulo: `${sube ? '📈' : '📉'} Publicidad: ${sube ? 'subir' : 'bajar'} a ${pesos(d.budget)} por día`,
        cuerpo: `En 7 días gastó ${pesos(d.gasto)} y vendió ${d.roas.toFixed(1)} veces eso.`,
        aplicar: { budget: d.budget },
        hecho: `Ya la pasé de ${pesos(c.presupuesto)} a ${pesos(d.budget)}.`,
        aMano: `ML no me deja cambiarla: en Publicidad, "${c.nombre}", poné ${pesos(d.budget)} de presupuesto diario (hoy ${pesos(c.presupuesto)}).`
    };
}

// Ventas de ML por día desde `desde` (inclusive): órdenes totales y órdenes del kit publicitado.
async function ventasPorDia(desde) {
    const snap = await barberDb().collection('ventas_productos').where('fecha', '>=', desde).get();
    const ordenes = new Map();   // orden → { fecha, kit }
    snap.forEach(d => {
        const x = d.data();
        if (x.canal !== 'ml' || !x.mlOrderId) return;
        const o = ordenes.get(x.mlOrderId) || { fecha: x.fecha, kit: false };
        if (PRUEBA.kit.test(x.mlTitulo || '')) o.kit = true;
        ordenes.set(x.mlOrderId, o);
    });
    const dias = {};
    for (const o of ordenes.values()) {
        const d = dias[o.fecha] || (dias[o.fecha] = { ordenes: 0, kits: 0 });
        d.ordenes++;
        if (o.kit) d.kits++;
    }
    return dias;
}

function promedio(dias, desde, hasta) {          // [desde, hasta) por día
    const n = Math.max(1, diasEntre(desde, hasta));
    let ordenes = 0, kits = 0;
    for (const [f, d] of Object.entries(dias)) if (f >= desde && f < hasta) { ordenes += d.ordenes; kits += d.kits; }
    return { dias: n, ordenes, kits, kitsDia: kits / n, ordenesDia: ordenes / n };
}

// Arma la revisión de hoy (no manda nada). `hoy` = fecha AR (YYYY-MM-DD).
export async function revisionPublicidad(hoy = fechaAR()) {
    const ayer = masDias(hoy, -1);
    const baseDesde = masDias(PRUEBA.desde, -14);
    const dias = await ventasPorDia(baseDesde);
    const antes = promedio(dias, baseDesde, PRUEBA.desde);
    const durante = hoy > PRUEBA.desde ? promedio(dias, PRUEBA.desde, hoy) : null;   // días completos de la prueba
    const deAyer = dias[ayer] || { ordenes: 0, kits: 0 };

    let stockKit = null;
    try {
        const pubs = await listarPublicaciones();
        const kits = pubs.filter(p => PRUEBA.kitItems.includes(p.itemId) && p.status === 'active');
        if (kits.length) stockKit = Math.max(...kits.map(p => Number(p.stock) || 0));   // comparten el stock del local
    } catch (e) { console.warn('revisión publicidad: stock', e.message); }

    const ads = await estadoAds(7);
    const avisos = [];
    const enPrueba = hoy > PRUEBA.desde && hoy <= PRUEBA.volver;

    if (enPrueba && durante) {
        const subio = antes.kitsDia > 0 ? durante.kitsDia / antes.kitsDia : (durante.kitsDia > 0 ? 9 : 1);
        avisos.push({
            tipo: 'diario',
            titulo: `📣 Publicidad kits: ayer ${deAyer.kits} kit${deAyer.kits === 1 ? '' : 's'}`,
            cuerpo: `Desde la suba: ${durante.kitsDia.toFixed(1)} kits/día (antes ${antes.kitsDia.toFixed(1)}). Ventas ML ayer: ${deAyer.ordenes}.` +
                (stockKit != null ? ` Stock kit: ${stockKit}.` : '')
        });
        if (hoy === PRUEBA.evaluar) {
            const funciona = subio >= 1.2;
            avisos.push({
                tipo: 'evaluar',
                titulo: funciona ? '✅ La publicidad de los kits está funcionando' : '⚠️ La publicidad de los kits no mejoró',
                cuerpo: funciona
                    ? `${durante.kitsDia.toFixed(1)} kits/día contra ${antes.kitsDia.toFixed(1)} antes (+${Math.round((subio - 1) * 100)}%). Dejala así hasta el 24/12.`
                    : `${durante.kitsDia.toFixed(1)} kits/día contra ${antes.kitsDia.toFixed(1)} antes.`,
                ...(funciona ? {} : { aplicar: PRUEBA.volverA })
            });
        }
    }
    if (hoy === PRUEBA.volver) {
        avisos.push({ tipo: 'volver', titulo: '🎄 Terminó la prueba de Navidad', cuerpo: '', aplicar: PRUEBA.volverA });
    }
    if (stockKit != null && stockKit <= PRUEBA.stockMinimo && hoy <= PRUEBA.volver) {
        avisos.push({ tipo: 'stock', titulo: `📦 Quedan ${stockKit} Kit X3 aftershave`, cuerpo: 'Con la publicidad subida se pueden terminar. Reponé aftershave o bajá la campaña.' });
    }
    // Campaña de ML para sumar seguidores (Mi página, $7.000/día, mínimo de ML), prueba de 7 días aprobada por el dueño
    // el 26/12/2026: el 2/1 recordar mirar seguidores nuevos y ventas a seguidores (Mi página) y pausarla si no rinde.
    if (hoy === SEGUIDORES.revisar) {
        avisos.push({ tipo: 'seguidores', titulo: '👥 Terminó la semana de prueba de seguidores en ML', cuerpo: 'Gastó ~$49.000. Mirá en Mi página cuántos seguidores nuevos trajo y cuántos compraron; si no rinde, pausala en Publicidad → Atraer seguidores.' });
    }
    // Lunes: resumen de la semana (lunes a domingo) contra la anterior.
    if (esLunesAR(hoy) && !enPrueba) {
        const sem = promedio(dias, masDias(hoy, -7), hoy);
        const ant = promedio(dias, masDias(hoy, -14), masDias(hoy, -7));
        avisos.push({ tipo: 'semanal', titulo: `📊 ML la semana pasada: ${sem.ordenes} ventas`, cuerpo: `La anterior: ${ant.ordenes}. Kits X3: ${sem.kits} (antes ${ant.kits}).` + (stockKit != null ? ` Stock kit: ${stockKit}.` : '') });
    }
    if (ads.autorizado) {
        const c = ads.campanias.find(x => x.nombre === PRUEBA.campania);
        if (c?.metricas) avisos.forEach(a => { if (a.tipo === 'diario' || a.tipo === 'semanal') a.cuerpo += ` Publicidad 7 días: ${pesos(c.metricas.cost || 0)}, ROAS ${Number(c.metricas.roas || 0).toFixed(1)}x.`; });
    }
    return { hoy, antes, durante, ayer: deAyer, stockKit, ads, avisos };
}

// Cron: manda los avisos de hoy una sola vez (ml_config/publicidad/avisos/{fecha}-{tipo}).
export async function revisarPublicidad(enviarPush) {
    const r = await revisionPublicidad();
    const db = barberDb();
    try { const a = await reglaSemanal(r.hoy, esLunesAR(r.hoy)); if (a) r.avisos.push(a); }
    catch (e) { console.error('publicidad regla:', e); }
    for (const a of r.avisos) {
        try { await db.doc(`ml_config/publicidad/avisos/${r.hoy}-${a.tipo}`).create({ ...a, creadoEn: new Date() }); }
        catch { continue; }   // ya se mandó hoy
        // Cambios del plan aprobado por el dueño (volver la campaña a como estaba): se aplican solos si hay permiso.
        if (a.aplicar) {
            try {
                if (!r.ads.autorizado) throw new Error(r.ads.error);
                await actualizarCampania(PRUEBA.campaniaId, a.aplicar);
                a.cuerpo = `${a.cuerpo} ${a.hecho || `Ya volví "${PRUEBA.campania}" a ${PRUEBA.antes}.`}`.trim();
            } catch (e) {
                console.error('publicidad aplicar:', e);
                a.cuerpo = `${a.cuerpo} ${a.aMano || `No la pude cambiar sola: volvé "${PRUEBA.campania}" a ${PRUEBA.antes} en Publicidad de ML.`}`.trim();
            }
            await db.doc(`ml_config/publicidad/avisos/${r.hoy}-${a.tipo}`).set({ cuerpo: a.cuerpo }, { merge: true }).catch(() => {});
        }
        await enviarPush({ admins: true }, { titulo: a.titulo, cuerpo: a.cuerpo, datos: { tipo: 'ml-ads' } }).catch(e => console.error('push publicidad:', e));
    }
    return r;
}
