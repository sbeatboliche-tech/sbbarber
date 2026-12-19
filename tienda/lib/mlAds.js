// Publicidad de MercadoLibre (Product Ads): métricas de campañas y anuncios, y cambios de presupuesto / ROAS.
// Usa el mismo token de la cuenta conectada (lib/ml.js). La API de Ads pide el header api-version.
import { mlFetch } from './ml.js';

const SITE = 'MLA';
const METRICAS = 'clicks,prints,cost,cpc,acos,roas,cvr,units_quantity,direct_units_quantity,indirect_units_quantity,direct_amount,indirect_amount,total_amount,organic_units_quantity';

const v = (n) => ({ headers: { 'api-version': String(n) } });

export async function anunciante() {
    const r = await mlFetch('/advertising/advertisers?product_id=PADS', v(1));
    const a = (r.advertisers || [])[0];
    if (!a) throw new Error('La cuenta de ML no tiene anunciante de Product Ads');
    return a;
}

// Prueba de qué endpoints responde la API con este token (para armar el revisor automático).
export async function probarAds() {
    const out = {};
    const intento = async (k, fn) => { try { out[k] = await fn(); } catch (e) { out[k] = { error: String(e.message).slice(0, 300) }; } };
    let adv;
    await intento('anunciante', async () => (adv = await anunciante()));
    const id = adv?.advertiser_id || 3322018; // el de la cuenta (URL del panel de Publicidad) si el listado no responde
    const hoy = new Date().toISOString().slice(0, 10);
    const desde = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
    if (id) {
        await intento('campanias_v2_site', () => mlFetch(`/advertising/${SITE}/advertisers/${id}/product_ads/campaigns/search?limit=10&date_from=${desde}&date_to=${hoy}&metrics=${METRICAS}`, v(2)));
        await intento('campanias_v2', () => mlFetch(`/advertising/advertisers/${id}/product_ads/campaigns?limit=10&date_from=${desde}&date_to=${hoy}&metrics=${METRICAS}&metrics_summary=true`, v(2)));
        await intento('campania_detalle', () => mlFetch(`/advertising/${SITE}/product_ads/campaigns/8199449?date_from=${desde}&date_to=${hoy}&metrics=${METRICAS}`, v(2)));
        await intento('anuncios_v2_site', () => mlFetch(`/advertising/${SITE}/advertisers/${id}/product_ads/ads/search?limit=10&date_from=${desde}&date_to=${hoy}&metrics=${METRICAS}`, v(2)));
    }
    return out;
}
