// Lecturas de Firestore de hoy en sb-barber-6dc16 (plan Spark: 50.000 por día; la cuota se reinicia a la
// medianoche de California = 4 o 5 de la mañana en Argentina).
//   GET /api/uso (solo dueños, con el ID token de Firebase) → { lecturas, limites, porHora, dispositivos, reinicio }
// El número exacto (Cloud Monitoring) exige facturación, así que es un ESTIMADO: recepcionista, anotar y
// estadísticas cuentan lo que reciben y lo suman en uso_lecturas/{día} (assets/uso-lecturas.js).
// Si pasa el 70% / 85%, avisa una vez por día a los celus de los dueños (más temprano que el límite
// real porque el estimado puede quedarse corto).
//   POST /api/uso?action=suscripcion / suscripcion-pagar / suscripcion-config → cobro a otras barberías (lib/suscripciones.js)
//   GET /api/uso?action=backup → copia de seguridad semanal (cron de vercel.json, ver lib/backup.js). Va acá
// adentro porque el plan Hobby de Vercel no deja más de 12 funciones en api/.
import { barberDb, verifyBarberUser, OWNERS } from '../lib/barberAdmin.js';
import { enviarPush } from '../lib/push.js';
import backupHandler from '../lib/backup.js';
import { altaUsuario, bajaUsuario, crearBarberia, eliminarMiCuenta } from '../lib/usuarios.js';
import { consultarSuscripcion, iniciarPago, configurarSuscripcion, revisarTodas } from '../lib/suscripciones.js';
import { analisisMensual, analisisSemanal } from '../lib/convenio.js';
import { auditarVentasML } from '../lib/mlAuditoria.js';
import { revisarPublicidad } from '../lib/mlAds.js';
import { subirFacturasPendientes } from '../lib/facturaPdf.js';

export const config = { maxDuration: 300 }; // lo necesita la copia de seguridad

const LIMITES = { lecturas: 50000 };
const AVISOS = [0.85, 0.7];   // de mayor a menor: se manda el más alto alcanzado que no se haya mandado
let _cache = null;            // { t, datos }: la función queda tibia entre pedidos, así no se lee de más

export default async function handler(req, res) {
    if (req.query?.action === 'backup') return backupHandler(req, res); // tiene su propia autorización (cron)
    if (req.query?.action === 'suscripciones-cron') return cronSuscripciones(req, res);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') return res.status(204).end();

    const action = req.query?.action;
    const EQUIPO = {
        usuario: altaUsuario, 'usuario-baja': bajaUsuario, barberia: crearBarberia, 'cuenta-baja': eliminarMiCuenta,
        // Cobro de la app a las otras barberías (lib/suscripciones.js)
        suscripcion: consultarSuscripcion, 'suscripcion-pagar': iniciarPago, 'suscripcion-config': configurarSuscripcion
    };
    // Cambios de equipo: también se rechaza una sesión dada de baja aunque su token todavía no haya vencido.
    const user = await verifyBarberUser(req, { checkRevoked: !!EQUIPO[action] });
    if (!user) return res.status(401).json({ error: 'Sesión inválida' });

    // Equipo de cada barbería (lib/usuarios.js): dueños y admins de otras barberías (cada uno la suya;
    // los permisos se chequean adentro con el custom claim del token).
    if (EQUIPO[action]) {
        if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
        try {
            const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
            return res.json(await EQUIPO[action](body, user));
        } catch (e) {
            if (!e.status) console.error('usuarios:', e);
            return res.status(e.status || 500).json({ error: e.status ? e.message : 'Error del servidor' });
        }
    }

    if (!OWNERS.includes(user.email)) return res.status(403).json({ error: 'Solo dueños' });
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    try {
        if (!_cache || Date.now() - _cache.t > 2 * 60 * 1000) {
            _cache = { t: Date.now(), datos: await medirUso() };
            await avisarSiHaceFalta(_cache.datos).catch(e => console.warn('uso aviso:', e.message));
        }
        return res.json(_cache.datos);
    } catch (e) {
        console.error('uso:', e);
        return res.status(500).json({ error: e.message });
    }
}

// Revisión diaria de las suscripciones (cron de vercel.json, 10:00 UTC): bloquea / desbloquea en el login.
// Como el backup: con CRON_SECRET, solo con ese header; sin él, solo en la ventana del cron (10 a 11 UTC).
// Es idempotente y lee solo los docs de barberias, así que llamarla de más no hace daño.
async function cronSuscripciones(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const autorizado = process.env.CRON_SECRET
        ? req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`
        : new Date().getUTCHours() === 10;
    if (!autorizado) return res.status(403).json({ error: 'No autorizado' });
    try {
        const r = await revisarTodas();
        console.log('cron suscripciones:', JSON.stringify(r));   // el detalle queda en los logs de Vercel, no en la respuesta
        // Ventas de ML de los últimos 3 días que no entraron (aviso de ML perdido): se registran igual aunque nadie abra la app
        try {
            const a = await auditarVentasML({ dias: 3, reparar: true, tiempoMax: 120000 });
            console.log('cron ML auditar:', a.pagadas, 'pagadas,', a.faltan.length, 'sin registrar,', a.faltan.filter(f => f.reparada).length, 'reparadas');
        } catch (e) { console.error('cron ML auditar:', e); }
        // Facturas ya emitidas que faltan adjuntar a su venta en ML (de a 30 por día: esta función tiene 300 s; no emite nada nuevo).
        try {
            const f = await subirFacturasPendientes(30);
            console.log('cron facturas ML:', f.resultados.filter(x => x.ok).length, 'subidas,', f.pendientes, 'pendientes');
        } catch (e) { console.error('cron facturas ML:', e); }
        // Publicidad de ML: ventas del kit publicitado, stock y recordatorios del plan (lib/mlAds.js); avisa por push.
        try {
            const p = await revisarPublicidad(enviarPush);
            console.log('cron publicidad:', p.avisos.map(a => a.tipo).join(',') || 'sin avisos', '| ads API:', p.ads.autorizado ? 'ok' : p.ads.error);
        } catch (e) { console.error('cron publicidad:', e); }
        // Del 2 al 7 de cada mes: cierre (análisis del Convenio Multilateral del mes anterior y aviso a los dueños (una vez:
        // si el mes quedó incompleto, lo reintenta al día siguiente). Ver lib/convenio.js.
        const diaAR = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit' }).format(new Date()));
        // Y los lunes desde el 8: cómo viene el mes en curso (el usuario lo pidió semanal).
        const lunes = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires', weekday: 'short' }).format(new Date()) === 'Mon';
        if ((diaAR >= 2 && diaAR <= 7) || (lunes && diaAR >= 8)) {
            try {
                const c = diaAR <= 7 ? await analisisMensual() : await analisisSemanal();
                console.log('cron convenio:', JSON.stringify(c && { mes: c.mes, incompleto: c.incompleto, faltan: c.faltan, aviso: c.aviso?.titulo }));
                if (c?.aviso) await enviarPush({ admins: true }, c.aviso).catch(e => console.error('cron convenio push:', e));
            } catch (e) { console.error('cron convenio:', e); }
        }
        return res.json({ ok: true, revisadas: r.length, cambios: r.filter(x => x.cambio).length });
    } catch (e) { console.error('cron suscripciones:', e); return res.status(500).json({ error: 'Error' }); }
}

// Medianoche de hoy en California (America/Los_Angeles) y la fecha de ese día (YYYY-MM-DD).
function diaCuota(ahora = new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(ahora).map(x => [x.type, x.value]));
    const ms = ((+p.hour * 60 + +p.minute) * 60 + +p.second) * 1000 + ahora.getMilliseconds();
    return { dia: `${p.year}-${p.month}-${p.day}`, desde: new Date(ahora.getTime() - ms) };
}

async function medirUso() {
    const ahora = new Date();
    const { dia, desde } = diaCuota(ahora);
    const s = await barberDb().doc(`uso_lecturas/${dia}`).get();
    const d = s.exists ? s.data() : {};
    const horas = d.horas || {};
    // "HH" en hora de California → fin de esa hora como fecha
    const porHora = Object.keys(horas).sort().map(h => ({
        hora: new Date(desde.getTime() + (Number(h) + 1) * 3600e3).toISOString(),
        n: Number(horas[h]) || 0
    }));
    const dispositivos = Object.entries(d.dispositivos || {})
        .map(([quien, n]) => ({ quien, n: Number(n) || 0 })).sort((a, b) => b.n - a.n);
    return {
        estimado: true, dia, limites: LIMITES,
        lecturas: Number(d.total) || 0, porHora, dispositivos,
        desde: desde.toISOString(), reinicio: new Date(desde.getTime() + 864e5).toISOString(), actualizado: ahora.toISOString()
    };
}

// Un aviso por umbral y por día de cuota: uso_avisos/{día} guarda el último umbral avisado.
// Solo se toca Firestore cuando ya se pasó el primer umbral, así en un día normal no gasta nada.
async function avisarSiHaceFalta(datos) {
    const frac = datos.lecturas / LIMITES.lecturas;
    const umbral = AVISOS.find(u => frac >= u);
    if (!umbral) return;
    const db = barberDb();
    const ref = db.doc(`uso_avisos/${datos.dia}`);
    const mandar = await db.runTransaction(async tx => {
        const s = await tx.get(ref);
        if ((s.data()?.umbral || 0) >= umbral) return false;
        tx.set(ref, { umbral, lecturas: datos.lecturas, fecha: new Date() }, { merge: true });
        return true;
    });
    if (!mandar) return;
    const n = datos.lecturas.toLocaleString('es-AR');
    await enviarPush({ admins: true }, {
        titulo: umbral >= 0.85 ? '🚨 Firebase cerca del límite de lecturas' : '⚠️ Firebase al 70% de lecturas',
        cuerpo: `Van unas ${n} de 50.000 lecturas de hoy. Se reinicia a la madrugada.`,
        datos: { tipo: 'uso' }
    });
}
