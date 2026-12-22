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
const pesos = (n) => '$' + Math.round(n).toLocaleString('es-AR');

// ¿Responde la API de Ads con este token? Si sí, métricas de las campañas de los últimos `dias` días.
export async function estadoAds(dias = 7) {
    const hasta = fechaAR();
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
    // Lunes: resumen de la semana (lunes a domingo) contra la anterior.
    const lunes = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires', weekday: 'short' }).format(new Date(Date.parse(hoy + 'T15:00:00Z'))) === 'Mon';
    if (lunes && !enPrueba) {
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
    for (const a of r.avisos) {
        try { await db.doc(`ml_config/publicidad/avisos/${r.hoy}-${a.tipo}`).create({ ...a, creadoEn: new Date() }); }
        catch { continue; }   // ya se mandó hoy
        // Cambios del plan aprobado por el dueño (volver la campaña a como estaba): se aplican solos si hay permiso.
        if (a.aplicar) {
            try {
                if (!r.ads.autorizado) throw new Error(r.ads.error);
                await actualizarCampania(PRUEBA.campaniaId, a.aplicar);
                a.cuerpo = `${a.cuerpo} Ya volví "${PRUEBA.campania}" a ${PRUEBA.antes}.`.trim();
            } catch (e) {
                console.error('publicidad aplicar:', e);
                a.cuerpo = `${a.cuerpo} No la pude cambiar sola: volvé "${PRUEBA.campania}" a ${PRUEBA.antes} en Publicidad de ML.`.trim();
            }
            await db.doc(`ml_config/publicidad/avisos/${r.hoy}-${a.tipo}`).set({ cuerpo: a.cuerpo }, { merge: true }).catch(() => {});
        }
        await enviarPush({ admins: true }, { titulo: a.titulo, cuerpo: a.cuerpo, datos: { tipo: 'ml-ads' } }).catch(e => console.error('push publicidad:', e));
    }
    return r;
}
