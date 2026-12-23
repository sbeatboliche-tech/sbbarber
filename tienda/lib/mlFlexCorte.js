// Horario de corte de Envíos Flex (lunes a viernes): cambios programados que aplica solo el cron diario de /api/uso
// (7:00 AR). El corte es hasta qué hora una compra Flex se entrega en el día.
//
// Regla: ante cualquier cosa que no sea exactamente lo esperado (ML cambió el formato, hay corte por zona, el corte
// actual no es `de`), NO se toca nada y sale un push para hacerlo a mano. Los dos días anteriores se hace la misma lectura sin
// escribir, así un problema se sabe antes de la fecha.
import { mlFetch, getAccessToken } from './ml.js';
import { barberDb } from './barberAdmin.js';

const SITE = 'MLA';
// fecha: desde qué día (AR) se aplica; se reintenta hasta 2 días después. Aprobados por el dueño.
export const CORTES = [
    { fecha: '2026-12-26', de: 10, a: 11 }   // el 24/12 también cerró a las 10:00; después de Navidad vuelve a las 11:00
];
const DIAS_AVISO = 2, DIAS_REINTENTO = 2;
const A_MANO = 'Cambialo a mano: Mercado Libre → Preferencias de venta → Envíos Flex.';

const fechaAR = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
const diasEntre = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const hhmm = h => `${String(h).padStart(2, '0')}:00`;

// La hora del corte en cualquiera de los formatos posibles (11, "11", "11:00", "11:00:00"); null si no se entiende.
export function horaDe(c) {
    if (typeof c === 'number') return Number.isInteger(c) && c >= 0 && c <= 23 ? c : null;
    const m = typeof c === 'string' && c.match(/^(\d{1,2})(:00){0,2}$/);
    return m && Number(m[1]) <= 23 ? Number(m[1]) : null;
}
// La misma forma que vino, con otra hora
const conHora = (c, h) => typeof c === 'number' ? h : c.replace(/^\d{1,2}/, String(h).padStart(c.match(/^\d+/)[0].length, '0'));

const adentro = s => String(s?.id ?? s ?? '').toLowerCase() === 'in';

async function leerServicio() {
    const { userId } = await getAccessToken();
    let r, error;
    for (const base of ['/shipping/flex', '/flex']) {
        try { r = await mlFetch(`${base}/sites/${SITE}/users/${userId}/subscriptions/v1`); break; }
        catch (e) { error = e; }
    }
    if (!r) throw error;
    const lista = Array.isArray(r) ? r : (r.subscriptions || r.results || []);
    const flex = lista.filter(s => String(s.mode || '').toUpperCase() === 'FLEX' && adentro(s.status) && s.service_id);
    if (flex.length !== 1) throw new Error(`Se esperaba una suscripción Flex activa y hay ${flex.length}`);
    return `/flex/sites/${SITE}/users/${userId}/services/${flex[0].service_id}/configurations/delivery-ranges/v1`;
}

// Corte actual de lunes a viernes. Tira error si no se puede saber con certeza.
export function corteDe(conf) {
    const semana = conf?.delivery_ranges?.week;
    if (!Array.isArray(semana) || !semana.length) throw new Error('ML no devolvió los horarios de lunes a viernes');
    if (conf.has_extended_range === true) throw new Error('Está activo el rango extendido');
    const horas = [...new Set(semana.map(r => horaDe(r.cutoff)))];
    if (horas.length !== 1 || horas[0] == null) throw new Error('ML no informa un único horario de corte (¿corte por zona?)');
    return horas[0];
}

export async function leerCorte() {
    const ruta = await leerServicio();
    const conf = await mlFetch(ruta);
    return { ruta, conf, hora: corteDe(conf) };
}

export async function cambiarCorte({ de, a }) {
    const { ruta, conf, hora } = await leerCorte();
    if (hora === a) return { hora, cambiado: false };
    if (hora !== de) throw new Error(`El corte está a las ${hhmm(hora)} y se esperaba ${hhmm(de)}`);
    const body = {
        delivery_window: conf.delivery_window,
        delivery_ranges: { ...conf.delivery_ranges, week: conf.delivery_ranges.week.map(r => ({ ...r, cutoff: conHora(r.cutoff, a) })) }
    };
    await mlFetch(ruta, { method: 'PUT', body });
    // Que ML responda bien no alcanza: se relee
    const queda = corteDe(await mlFetch(ruta));
    if (queda !== a) throw new Error(`ML aceptó el cambio pero el corte sigue a las ${hhmm(queda)}`);
    return { hora: queda, cambiado: true };
}

// Cron. Cada resultado se avisa una sola vez (ml_config/flexCorte/avisos/...); una vez hecho no se vuelve a tocar,
// así un cambio a mano posterior del dueño se respeta.
export async function revisarCorteFlex(enviarPush, hoy = fechaAR()) {
    const db = barberDb();
    const salida = [];
    const avisar = async (clave, titulo, cuerpo) => {
        try { await db.doc(`ml_config/flexCorte/avisos/${clave}`).create({ titulo, cuerpo, creadoEn: new Date() }); }
        catch { return; }   // ya avisado
        await enviarPush({ admins: true }, { titulo, cuerpo, datos: { tipo: 'ml-flex-corte' } }).catch(e => console.error('push corte flex:', e));
    };
    for (const c of CORTES) {
        const faltan = diasEntre(hoy, c.fecha);
        if (faltan > DIAS_AVISO || faltan < -DIAS_REINTENTO) continue;
        const ref = db.doc(`ml_config/flexCorte/hechos/${c.fecha}`);
        if ((await ref.get()).exists) continue;
        try {
            if (faltan > 0) { salida.push({ ...c, prueba: true, hora: (await leerCorte()).hora }); continue; }
            const r = await cambiarCorte(c);
            await ref.set({ ...c, ...r, en: new Date() });
            await avisar(`${c.fecha}-ok`, `🛵 Corte de Flex a las ${hhmm(c.a)}`, r.cambiado ? `Lo cambié solo: de lunes a viernes pasó de ${hhmm(c.de)} a ${hhmm(c.a)}.` : `Ya estaba en ${hhmm(c.a)}, no toqué nada.`);
            salida.push({ ...c, ...r });
        } catch (e) {
            console.error('corte flex:', c.fecha, e);
            const motivo = String(e.message).slice(0, 160);
            if (faltan > 0) await avisar(`${c.fecha}-previo`, '⚠️ El corte de Flex no se va a poder cambiar solo', `El ${c.fecha.slice(8)}/${c.fecha.slice(5, 7)} tiene que pasar a las ${hhmm(c.a)}. ${A_MANO} (${motivo})`);
            else await avisar(`${c.fecha}-error-${hoy}`, `⚠️ Poné el corte de Flex a las ${hhmm(c.a)}`, `No lo pude cambiar solo. ${A_MANO} (${motivo})`);
            salida.push({ ...c, error: motivo });
        }
    }
    return salida;
}
