// Gasto de Firestore de hoy en sb-barber-6dc16 (plan Blaze desde el 22/12/2026) contra el límite diario del dueño.
// Lo usan /api/uso (pantalla "Uso de Firebase" de recepcionista), el webhook de ML y el cron diario: si pasa la mitad o
// el total del límite, avisa al celu de los dueños (una vez por día y umbral). NO corta nada: cortar la base dejaría
// ventas y cortes sin anotar. El límite se cambia desde la misma pantalla (ml_config/gasto.limiteUsd, solo servidor).
// Uso: el real de Cloud Monitoring (la cuenta de servicio necesita el rol "Lector de Monitoring"); si no se puede leer,
// el estimado que suman las apps en uso_lecturas/{día}, que no incluye lo que lee el servidor.
// Solo Firestore: el almacenamiento y la transferencia los cubre el presupuesto mensual de Google Cloud.
import { barberApp, barberDb } from './barberAdmin.js';
import { enviarPush } from './push.js';

const PROYECTO = 'sb-barber-6dc16';
const CONFIG = 'ml_config/gasto';
export const LIMITE_DEFECTO = 0.5;
const GRATIS = { lecturas: 50000, escrituras: 20000, borrados: 20000 };
// USD cada 100.000 pasado lo gratis. Base en nam5; precios tomados por arriba para que el aviso llegue antes y no después.
const PRECIO = { lecturas: 0.06, escrituras: 0.18, borrados: 0.02 };
const METRICA = { lecturas: 'read_count', escrituras: 'write_count', borrados: 'delete_count' };
const UMBRALES = [1, 0.5];

export const costoUsd = uso => Object.keys(GRATIS).reduce((t, k) => t + Math.max(0, (uso[k] || 0) - GRATIS[k]) / 100000 * PRECIO[k], 0);

// Medianoche de hoy en California (ahí se reinicia lo gratis) y la fecha de ese día (YYYY-MM-DD).
export function diaCuota(ahora = new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(ahora).map(x => [x.type, x.value]));
    const ms = ((+p.hour * 60 + +p.minute) * 60 + +p.second) * 1000 + ahora.getMilliseconds();
    return { dia: `${p.year}-${p.month}-${p.day}`, desde: new Date(ahora.getTime() - ms) };
}

async function serie(metrica, desde, hasta, token) {
    const q = new URLSearchParams({
        filter: `metric.type="firestore.googleapis.com/document/${metrica}"`,
        'interval.startTime': desde.toISOString(), 'interval.endTime': hasta.toISOString(),
        'aggregation.alignmentPeriod': '3600s', 'aggregation.perSeriesAligner': 'ALIGN_SUM', 'aggregation.crossSeriesReducer': 'REDUCE_SUM'
    });
    const r = await fetch(`https://monitoring.googleapis.com/v3/projects/${PROYECTO}/timeSeries?${q}`, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || `Monitoring ${r.status}`);
    return (j.timeSeries?.[0]?.points || []).map(p => ({ hora: p.interval.endTime, n: Number(p.value?.int64Value ?? p.value?.doubleValue) || 0 }))
        .sort((a, b) => a.hora.localeCompare(b.hora));
}

async function usoReal(desde, hasta) {
    const { access_token } = await barberApp().options.credential.getAccessToken();
    const claves = Object.keys(METRICA);
    const series = await Promise.all(claves.map(k => serie(METRICA[k], desde, hasta, access_token)));
    const uso = Object.fromEntries(claves.map((k, i) => [k, series[i].reduce((t, p) => t + p.n, 0)]));
    return { ...uso, porHora: series[claves.indexOf('lecturas')] };
}

export async function medirGasto(ahora = new Date()) {
    const { dia, desde } = diaCuota(ahora);
    const db = barberDb();
    const [s, cfg] = await Promise.all([db.doc(`uso_lecturas/${dia}`).get(), db.doc(CONFIG).get()]);
    const d = s.data() || {};
    let uso = null, motivo = null;
    try { uso = await usoReal(desde, ahora); }
    catch (e) { motivo = String(e.message).slice(0, 200); console.warn('gasto, sin uso real:', motivo); }
    if (!uso) {
        const horas = d.horas || {};   // "HH" en hora de California → fin de esa hora
        uso = {
            lecturas: Number(d.total) || 0, escrituras: null, borrados: null,
            porHora: Object.keys(horas).sort().map(h => ({ hora: new Date(desde.getTime() + (Number(h) + 1) * 3600e3).toISOString(), n: Number(horas[h]) || 0 }))
        };
    }
    const limite = Number(cfg.data()?.limiteUsd);
    return {
        ...uso, estimado: !!motivo, motivo, dia, limites: GRATIS,
        usd: costoUsd(uso), limiteUsd: limite > 0 ? limite : LIMITE_DEFECTO,
        dispositivos: Object.entries(d.dispositivos || {}).map(([quien, n]) => ({ quien, n: Number(n) || 0 })).sort((a, b) => b.n - a.n),
        desde: desde.toISOString(), reinicio: new Date(desde.getTime() + 864e5).toISOString(), actualizado: ahora.toISOString()
    };
}

export const umbralDe = (usd, limite) => UMBRALES.find(u => usd >= limite * u) || 0;

// Un aviso por umbral, día y límite (si se sube el límite, vuelve a avisar con el nuevo).
export async function avisarGasto(g) {
    const umbral = umbralDe(g.usd, g.limiteUsd);
    if (!umbral) return false;
    const ref = barberDb().doc(`uso_avisos/${g.dia}-usd`);
    const mandar = await barberDb().runTransaction(async tx => {
        const a = (await tx.get(ref)).data();
        if (a && a.limite === g.limiteUsd && a.umbral >= umbral) return false;
        tx.set(ref, { umbral, limite: g.limiteUsd, usd: g.usd, fecha: new Date() });
        return true;
    });
    if (!mandar) return false;
    const usd = n => 'USD ' + n.toFixed(2).replace('.', ',');
    await enviarPush({ admins: true }, {
        titulo: umbral >= 1 ? '🚨 Firebase pasó tu límite de hoy' : '⚠️ Firebase va por la mitad del límite de hoy',
        cuerpo: `Van unos ${usd(g.usd)} de ${usd(g.limiteUsd)}. ${umbral >= 1 ? 'Nada se corta: ' : ''}Mirá qué gasta o subí el límite en Recepción → ⋮ → Uso de Firebase.`,
        datos: { tipo: 'uso' }
    });
    return true;
}

export async function revisarGasto() { const g = await medirGasto(); await avisarGasto(g); return g; }

export async function guardarLimite(usd) {
    const n = Math.round(Number(usd) * 100) / 100;
    if (!(n >= 0.05 && n <= 20)) throw Object.assign(new Error('El límite tiene que estar entre USD 0,05 y USD 20 por día'), { status: 400 });
    await barberDb().doc(CONFIG).set({ limiteUsd: n, en: new Date() }, { merge: true });
    return n;
}
