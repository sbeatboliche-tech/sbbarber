// Informe semanal de MercadoLibre (pedido del dueño 26/12/2026: "más vistas", "tené en cuenta la ganancia con el costo
// de la publicidad"). Por cada publicación activa, últimos `dias` días contra los `dias` anteriores:
//   visitas (/items/{id}/visits/time_window), ventas (ventas_productos canal ml, filas principales), lo que dejó
//   (mlNeto − costo; sin Flex ni embalaje, que van en Ganancias ML) y lo que costó la publicidad de esa publicación
//   (/advertising/.../product_ads/ads/search) → ganancia después de publicidad.
// Cron: los lunes en el cron de las 7:00 de /api/uso, push a los dueños una vez (ml_config/informes/{fecha}).
// A mano: GET /api/ml?action=informe&dias=7 (dueños).
import { mlFetch, listarPublicaciones } from './ml.js';
import { barberDb } from './barberAdmin.js';
import { costoUnitVenta } from './gananciasML.js';

const ADVERTISER = 3322018;   // el mismo de lib/mlAds.js
const DIA = 864e5;
const hoyAR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const sumar = (f, n) => new Date(Date.parse(f) + n * DIA).toISOString().slice(0, 10);
const plata = (n) => (n < 0 ? '−' : '') + '$' + Math.round(Math.abs(n)).toLocaleString('es-AR');
const pct = (a, b) => b > 0 ? Math.round((a - b) / b * 100) : null;
const corto = (t) => String(t || '').replace(/\s+/g, ' ').slice(0, 26);

// Gasto y ventas por publicidad de cada publicación en [desde, hasta]
async function publicidadPorItem(desde, hasta) {
    const r = Object.create(null);
    for (let offset = 0; offset < 300; offset += 50) {
        const pag = await mlFetch(`/advertising/MLA/advertisers/${ADVERTISER}/product_ads/ads/search?limit=50&offset=${offset}&date_from=${desde}&date_to=${hasta}&metrics=cost,clicks,units_quantity,total_amount`,
            { headers: { 'api-version': '2' } });
        (pag.results || []).forEach(a => {
            if (!/^MLA\d+$/.test(a.item_id || '')) return;
            const m = a.metrics || {};
            r[a.item_id] = { costo: Number(m.cost) || 0, clics: Number(m.clicks) || 0, unidades: Number(m.units_quantity) || 0, vendido: Number(m.total_amount) || 0 };
        });
        if ((pag.results || []).length < 50) break;
    }
    return r;
}

export async function informeML({ dias = 7, hasta = hoyAR() } = {}) {
    dias = Math.min(30, Math.max(3, Number(dias) || 7));
    const ini = sumar(hasta, -dias), iniAntes = sumar(hasta, -2 * dias);   // [ini, hasta) y [iniAntes, ini)
    const db = barberDb();
    const pubs = [...new Map((await listarPublicaciones()).filter(p => p.status === 'active').map(p => [p.itemId, p])).values()];

    // Visitas por día de cada publicación
    const visitas = Object.create(null);
    for (let i = 0; i < pubs.length; i += 6) {
        await Promise.all(pubs.slice(i, i + 6).map(async p => {
            const v = await mlFetch(`/items/${p.itemId}/visits/time_window?last=${2 * dias + 1}&unit=day`).catch(() => null);
            const e = { ahora: 0, antes: 0 };
            (v?.results || []).forEach(d => {
                const f = String(d.date || '').slice(0, 10);
                if (f >= ini && f < hasta) e.ahora += Number(d.total) || 0;
                else if (f >= iniAntes && f < ini) e.antes += Number(d.total) || 0;
            });
            visitas[p.itemId] = e;
        }));
    }

    // Ventas (y lo que dejaron) por publicación
    const ventas = Object.create(null);
    const productos = new Map();
    const snap = await db.collection('ventas_productos').where('fecha', '>=', iniAntes).get();
    const filas = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(v => v.canal === 'ml' && !v.eliminado && /^MLA\d+$/.test(v.mlItemId || '') && v.fecha < hasta);
    const ids = [...new Set(filas.map(v => v.productoId).filter(Boolean))];
    if (ids.length) (await db.getAll(...ids.map(id => db.doc(`productos_barber/${id}`)))).forEach(s => s.exists && productos.set(s.id, s.data()));
    for (const v of filas) {
        const e = ventas[v.mlItemId] || (ventas[v.mlItemId] = { ahora: 0, antes: 0, facturado: 0, ganancia: 0, sinCosto: 0 });
        const ahora = v.fecha >= ini;
        if (/^ml-\d+-\d+$/.test(v.id)) e[ahora ? 'ahora' : 'antes'] += Number(v.mlCantidad) || Number(v.cantidad) || 1;
        if (!ahora) continue;
        e.facturado += Number(v.total) || 0;
        const p = v.productoId ? productos.get(v.productoId) : null;
        const cu = costoUnitVenta(v, p?.costo != null && p.costo !== '' ? Number(p.costo) : null);
        if (v.mlNeto == null || cu == null) { e.sinCosto++; continue; }
        e.ganancia += Number(v.mlNeto) - cu * (Number(v.cantidad) || 0);
    }

    let ads = Object.create(null), adsError = null;
    try { ads = await publicidadPorItem(ini, sumar(hasta, -1)); } catch (e) { adsError = e.message.slice(0, 150); }

    const items = pubs.map(p => {
        const vi = visitas[p.itemId] || { ahora: 0, antes: 0 };
        const ve = ventas[p.itemId] || { ahora: 0, antes: 0, facturado: 0, ganancia: 0, sinCosto: 0 };
        const pu = ads[p.itemId] || { costo: 0, clics: 0, unidades: 0, vendido: 0 };
        return {
            itemId: p.itemId, titulo: p.title, precio: p.precio, stock: p.stock,
            visitas: vi.ahora, visitasAntes: vi.antes, ventas: ve.ahora, ventasAntes: ve.antes,
            conversion: vi.ahora ? +(ve.ahora / vi.ahora * 100).toFixed(1) : null,
            facturado: Math.round(ve.facturado), ganancia: Math.round(ve.ganancia), sinCosto: ve.sinCosto,
            publicidad: Math.round(pu.costo), ventasPublicidad: pu.unidades,
            gananciaNeta: Math.round(ve.ganancia - pu.costo)
        };
    }).sort((a, b) => b.visitas - a.visitas);
    const t = k => items.reduce((s, x) => s + (x[k] || 0), 0);
    return {
        desde: ini, hasta: sumar(hasta, -1), dias, adsError,
        totales: { visitas: t('visitas'), visitasAntes: t('visitasAntes'), ventas: t('ventas'), ventasAntes: t('ventasAntes'),
            facturado: t('facturado'), ganancia: t('ganancia'), publicidad: t('publicidad'), gananciaNeta: t('gananciaNeta'), sinCosto: t('sinCosto') },
        items
    };
}

export function textoInforme(r) {
    const T = r.totales;
    const cambio = (a, b) => { const p = pct(a, b); return p == null ? '' : ` (${p >= 0 ? '+' : ''}${p}%)`; };
    const movidas = r.items.filter(x => x.visitasAntes >= 15 || x.visitas >= 15).map(x => ({ ...x, d: pct(x.visitas, x.visitasAntes) ?? 100 }));
    const sube = movidas.sort((a, b) => b.d - a.d)[0], baja = movidas.sort((a, b) => a.d - b.d)[0];
    const caras = r.items.filter(x => x.publicidad > 0 && x.gananciaNeta < 0).map(x => corto(x.titulo));
    const partes = [
        `${T.visitas} visitas${cambio(T.visitas, T.visitasAntes)}, ${T.ventas} vendidas${cambio(T.ventas, T.ventasAntes)}`,
        `ganancia ${plata(T.ganancia)} − publicidad ${plata(T.publicidad)} = ${plata(T.gananciaNeta)}`
    ];
    if (sube && sube.d > 0) partes.push(`sube ${corto(sube.titulo)} ${sube.visitas} visitas (+${sube.d}%)`);
    if (baja && baja.d < 0) partes.push(`baja ${corto(baja.titulo)} ${baja.visitas} (${baja.d}%)`);
    if (caras.length) partes.push(`publicidad que no se paga: ${caras.slice(0, 3).join(', ')}`);
    return { titulo: `ML semana ${r.desde.slice(8)}/${r.desde.slice(5, 7)} al ${r.hasta.slice(8)}/${r.hasta.slice(5, 7)}`, cuerpo: partes.join(' · ').slice(0, 900) };
}

// Cron: los lunes, una vez
export async function cronInforme(enviarPush) {
    const hoy = hoyAR();
    if (new Date(hoy + 'T15:00:00Z').getUTCDay() !== 1) return { noEsLunes: true };
    const db = barberDb();
    try { await db.doc(`ml_config/informes/semanas/${hoy}`).create({ creadoEn: new Date() }); }
    catch { return { yaCorrio: true }; }
    const r = await informeML({ dias: 7, hasta: hoy });
    await db.doc(`ml_config/informes/semanas/${hoy}`).set({ totales: r.totales, desde: r.desde, hasta: r.hasta }, { merge: true });
    await enviarPush({ admins: true }, { ...textoInforme(r), datos: { tipo: 'ml-informe' } }).catch(e => console.error('push informe ML:', e));
    return r;
}
