// Gasto de Firestore de hoy en sb-barber-6dc16 (lib/gasto.js) y otras acciones.
//   GET  /api/uso (solo dueños, con el ID token de Firebase) → uso, costo en USD y límite diario; avisa al celu si se pasa
//   POST /api/uso?action=limite {usd} (solo dueños) → cambia el límite diario
//   POST /api/uso?action=suscripcion / suscripcion-pagar / suscripcion-config → cobro a otras barberías (lib/suscripciones.js)
//   GET /api/uso?action=backup → copia de seguridad semanal (cron de vercel.json, ver lib/backup.js). Va acá
// adentro porque el plan Hobby de Vercel no deja más de 12 funciones en api/.
import { verifyBarberUser, OWNERS } from '../lib/barberAdmin.js';
import { enviarPush } from '../lib/push.js';
import backupHandler from '../lib/backup.js';
import { altaUsuario, bajaUsuario, crearBarberia, eliminarMiCuenta } from '../lib/usuarios.js';
import { consultarSuscripcion, iniciarPago, configurarSuscripcion, revisarTodas } from '../lib/suscripciones.js';
import { analisisMensual, analisisSemanal } from '../lib/convenio.js';
import { auditarVentasML } from '../lib/mlAuditoria.js';
import { revisarPublicidad } from '../lib/mlAds.js';
import { cronPrecios } from '../lib/mlRobotPrecios.js';
import { cronStock } from '../lib/stockAviso.js';
import { cronInforme } from '../lib/mlInforme.js';
import { cronDevoluciones } from '../lib/devoluciones.js';
import { revisarCorteFlex } from '../lib/mlFlexCorte.js';
import { subirFacturasPendientes } from '../lib/facturaPdf.js';
import { medirGasto, avisarGasto, revisarGasto, guardarLimite } from '../lib/gasto.js';

export const config = { maxDuration: 300 }; // lo necesita la copia de seguridad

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
    if (action === 'limite') {
        if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
        try { const limiteUsd = await guardarLimite(req.body?.usd); _cache = null; return res.json({ limiteUsd }); }
        catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
    }
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

    try {
        if (!_cache || Date.now() - _cache.t > 2 * 60 * 1000) {
            _cache = { t: Date.now(), datos: await medirGasto() };
            await avisarGasto(_cache.datos).catch(e => console.warn('uso aviso:', e.message));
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
        // Cambios programados del horario de corte de Flex (lib/mlFlexCorte.js). Va primero: es corto y tiene fecha.
        try { const f = await revisarCorteFlex(enviarPush); if (f.length) console.log('cron corte flex:', JSON.stringify(f)); }
        catch (e) { console.error('cron corte flex:', e); }
        // Ventas de ML de los últimos 3 días que no entraron (aviso de ML perdido): se registran igual aunque nadie abra la app
        try {
            const a = await auditarVentasML({ dias: 3, reparar: true, tiempoMax: 120000 });
            console.log('cron ML auditar:', a.pagadas, 'pagadas,', a.faltan.length, 'sin registrar,', a.faltan.filter(f => f.reparada).length, 'reparadas');
        } catch (e) { console.error('cron ML auditar:', e); }
        try { const g = await revisarGasto(); console.log('cron gasto: USD', g.usd.toFixed(3), 'de', g.limiteUsd, g.estimado ? '(estimado)' : ''); }
        catch (e) { console.error('cron gasto:', e.message); }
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
        // Robot de precios del catálogo de ML: sube donde ganamos con margen, vuelve atrás si perdimos (lib/mlRobotPrecios.js)
        try {
            const pr = await cronPrecios(enviarPush);
            console.log('cron precios ML:', pr.yaCorrio ? 'ya corrió hoy' : (pr.cambios || []).map(c => `${c.accion} ${c.itemId} ${c.precio}->${c.nuevo}${c.ok ? '' : ' ERROR ' + c.error}`).join(' | ') || 'sin cambios');
        } catch (e) { console.error('cron precios ML:', e); }
        // Stock de los que más se venden: aviso antes de quedarse sin (lib/stockAviso.js)
        try { const st = await cronStock(enviarPush); console.log('cron stock:', st.alertas.length, 'en alerta,', st.avisadas, 'avisadas'); }
        catch (e) { console.error('cron stock:', e); }
        // Lunes: informe semanal de ML (visitas, ventas, ganancia − publicidad por publicación; lib/mlInforme.js)
        try { const inf = await cronInforme(enviarPush); console.log('cron informe ML:', inf.noEsLunes ? 'no es lunes' : inf.yaCorrio ? 'ya corrió' : JSON.stringify(inf.totales)); }
        catch (e) { console.error('cron informe ML:', e); }
        // Devoluciones y contracargos de Mercado Pago de los últimos 3 días que todavía no se avisaron
        try { const dv = await cronDevoluciones(enviarPush); console.log('cron devoluciones:', JSON.stringify(dv)); }
        catch (e) { console.error('cron devoluciones:', e); }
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
