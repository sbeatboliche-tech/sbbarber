import fs from 'fs';
import path from 'path';
import { conLinks } from '../lib/fotos.js';
import { fetchFirestoreDoc, listFirestoreCollection } from '../lib/firestore.js';

// Páginas de producto y lo que lee Google (va todo acá por el límite de 12 funciones de Vercel Hobby):
//   /p/:id        → la tienda (index.html) con título, descripción, foto y datos de producto (JSON-LD) de ese
//                   producto. Es la misma página para todos: la tienda abre sola el producto (deep link /p/).
//                   Antes redirigía a /?p=id y Google no tenía una página por producto para mostrar.
//   /sitemap.xml  → ?sitemap=1: inicio + /p/ de cada producto visible
//   /feed.xml     → ?feed=1: listado para Google Merchant Center (aparecer gratis en Google Shopping)
//   ?lista=1      → [{id, name, variantes}] de los productos de la tienda, para enlazarlos al stock del local (recepcionista)

const SITE_URL = 'https://tienda.sbbarber.com.ar';
const FALLBACK_IMAGE = 'https://i.imgur.com/PzcD4W2.jpeg';

export default async function handler(req, res) {
    await cargarIndex();
    try {
        if (req.query.sitemap) return await sitemap(res);
        if (req.query.feed) return await feed(res);
        if (req.query.lista) {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=60');
            return res.json((await todosLosProductos()).map(p => ({ id: p.id, name: p.name, variantes: p.variantes })));
        }
    } catch (e) {
        console.error('producto.js sitemap/feed:', e);
        return res.status(500).send('error');
    }

    const id = String(req.query.id || '').trim();
    if (!id) return res.redirect(302, '/');

    try {
        const product = await getProduct(id);
        if (!product) return res.redirect(302, '/');

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=60');
        res.status(200).send(renderHtml(product, id));
    } catch (e) {
        console.error('producto.js error:', e);
        res.redirect(302, '/');
    }
}

// index.html se lee una vez por instancia: de ahí salen los productos base (PRODUCTS, para no duplicar esa
// lista acá) y la página que se devuelve en /p/:id. Va en la función por includeFiles (vercel.json); si
// igual no está, se baja la página publicada (la raíz no pasa por esta función).
let _html = null, _baseCache = null;
async function cargarIndex() {
    if (_html) return;
    try { _html = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8'); }
    catch (e) {
        try { _html = await (await fetch(`${SITE_URL}/`)).text(); }
        catch (e2) { console.error('No se pudo leer index.html:', e.message, e2.message); _html = ''; }
    }
    if (!/const PRODUCTS = /.test(_html)) _html = '';
}
function getIndexHtml() { return _html || ''; }
function getBaseProducts() {
    if (_baseCache) return _baseCache;
    try {
        const match = getIndexHtml().match(/const PRODUCTS = (\[[\s\S]*?\n\]);/);
        _baseCache = match ? new Function('return ' + match[1])() : [];
    } catch (e) {
        console.error('No se pudo leer PRODUCTS de index.html:', e);
        _baseCache = [];
    }
    return _baseCache;
}

// Mismo criterio que la tienda (getAllProducts): un producto del admin pisa al base con el mismo id,
// los ocultos no van, y el stock es el del producto o, si no tiene, el de tienda_productos.
function armar(p, cfg = {}, custom = false) {
    const stock = p.stock != null ? p.stock : cfg.stock;
    return {
        id: p.id,
        name: cfg.name || p.name || '',
        description: cfg.description || p.description || '',
        price: Number(p.price) || 0,
        image: (custom ? conLinks('tienda_productos_custom', p).image : p.image) || '',
        imagenes: ((custom ? conLinks('tienda_productos_custom', p).images : p.images) || []).filter(u => typeof u === 'string' && /^https?:/.test(u)),
        agotado: stock === 0 || stock === '0',
        variantes: Array.isArray(p.variantes) ? p.variantes.map(String) : [],
        categoria: p.categoria || ''
    };
}

// Combos del admin (tienda_kits_custom): se muestran si tienen precio (como en la tienda) y no tienen stock propio.
function armarKit(k) {
    return {
        id: k.id,
        name: k.name || '',
        description: [k.subtitle, k.desc].filter(Boolean).join('. ') || (k.items || []).map(it => it.name).filter(Boolean).join(' + '),
        price: Number(k.price) || 0,
        image: conLinks('tienda_kits_custom', k).image || '',
        agotado: false,
        categoria: 'combos'
    };
}
const kitVisible = k => k && !k.hidden && k.price != null;

async function getProduct(id) {
    const [custom, cfg, kit] = await Promise.all([
        fetchFirestoreDoc(`tienda_productos_custom/${encodeURIComponent(id)}`),
        fetchFirestoreDoc(`tienda_productos/${encodeURIComponent(id)}`),
        fetchFirestoreDoc(`tienda_kits_custom/${encodeURIComponent(id)}`)
    ]);
    if (kitVisible(kit)) return armarKit({ ...kit, id });
    if (custom && !custom.hidden) return armar({ ...custom, id }, cfg || {}, true);
    if (custom || (cfg && cfg.hidden)) return null;
    const base = getBaseProducts().find(x => x.id === id);
    return base ? armar(base, cfg || {}) : null;
}

async function todosLosProductos() {
    // Solo productos sueltos: los combos no van al sitemap ni al catálogo de Meta/Google (decisión del dueño)
    const [over, custom] = await Promise.all([
        listFirestoreCollection('tienda_productos'),
        listFirestoreCollection('tienda_productos_custom')
    ]);
    const cfg = Object.fromEntries(over.map(d => [d.id, d]));
    const customIds = new Set(custom.map(p => p.id));
    return [
        ...getBaseProducts().filter(p => !customIds.has(p.id) && !(cfg[p.id] || {}).hidden).map(p => armar(p, cfg[p.id])),
        ...custom.filter(p => !p.hidden).map(p => armar(p, cfg[p.id], true))
    ].filter(p => p.name && p.price > 0);
}

function esc(s = '') {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const urlDe = id => `${SITE_URL}/p/${encodeURIComponent(id)}`;
const recorte = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

// Cambia el content="..." de un <meta> de index.html (si no está, no hace nada)
function ponerMeta(html, attr, nombre, valor) {
    const re = new RegExp(`(<meta ${attr}="${nombre}" content=")[^"]*(")`);
    return html.replace(re, (_, a, b) => a + esc(valor) + b);
}

function renderHtml(p, id) {
    const html = getIndexHtml();
    const url = urlDe(id);
    // Sin la página de la tienda, al menos que el link lleve al producto
    if (!html) return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>${esc(p.name)} | SB Barber Tienda</title>`
        + `<link rel="canonical" href="${esc(url)}"><meta http-equiv="refresh" content="0; url=/?p=${encodeURIComponent(id)}"></head>`
        + `<body><a href="/?p=${encodeURIComponent(id)}">${esc(p.name)}</a></body></html>`;
    const precio = p.price ? `$${Number(p.price).toLocaleString('es-AR')}` : '';
    const title = `${p.name}${precio ? ' — ' + precio : ''} | SB Barber Tienda`;
    const desc = recorte(`${p.description || 'Producto profesional de barbería.'} ${precio ? precio + '. ' : ''}10% off por transferencia. Envío a todo el país.`, 300);
    const image = p.image || FALLBACK_IMAGE;
    const ld = {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: p.name,
        description: p.description || undefined,
        image: [image],
        sku: id,
        url,
        ...(p.categoria ? { category: p.categoria } : {}),
        offers: {
            '@type': 'Offer',
            url,
            priceCurrency: 'ARS',
            price: p.price,
            availability: p.agotado ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock',
            itemCondition: 'https://schema.org/NewCondition',
            seller: { '@type': 'Organization', name: 'SB Barber' }
        }
    };
    const extra = [
        p.price ? `<meta property="product:price:amount" content="${p.price}">\n<meta property="product:price:currency" content="ARS">` : '',
        `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`
    ].join('\n');

    let out = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`);
    out = ponerMeta(out, 'name', 'description', desc);
    out = ponerMeta(out, 'property', 'og:type', 'product');
    out = ponerMeta(out, 'property', 'og:title', title);
    out = ponerMeta(out, 'property', 'og:description', desc);
    out = ponerMeta(out, 'property', 'og:url', url);
    out = ponerMeta(out, 'property', 'og:image', image);
    out = ponerMeta(out, 'name', 'twitter:title', title);
    out = ponerMeta(out, 'name', 'twitter:description', desc);
    out = ponerMeta(out, 'name', 'twitter:image', image);
    out = out.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${esc(url)}">`);
    return out.replace('</head>', extra + '\n</head>');
}

async function sitemap(res) {
    const productos = await todosLosProductos();
    const urls = [`${SITE_URL}/`, ...productos.map(p => urlDe(p.id))];
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        + urls.map(u => `  <url><loc>${esc(u)}</loc></url>`).join('\n') + '\n</urlset>\n';
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    return res.status(200).send(xml);
}

// Formato RSS 2.0 de Google Merchant Center. Sin código de barras: identifier_exists = no.
// Prioridad en la publicidad (Meta arma con custom_label_0 un "conjunto de productos" que el anuncio muestra
// primero; el orden del feed también va así). Pedido del dueño (18/12/2026): spray y aftershaves primero,
// después los de foto más linda (estudio sobre el cuero), el resto al final.
const PRIORIDAD_1 = /desinfectante|clipper spray|after ?shave/i;
const PRIORIDAD_2 = /tru barber|everest profesional|everest 30|tijera|navaja profesional|cepillo de cuello|cepillo andis|quita pelo|pomada cera original/i;
// La alfombra Tru Barber va en el grupo 1 (apuesta del dueño), después del spray y los aftershaves.
const prioridad = p => PRIORIDAD_1.test(p.name) || PRIORIDAD_1.test(p.id) ? 1 : /tru barber/i.test(p.name) ? 1.5 : (PRIORIDAD_2.test(p.name) ? 2 : 3);
const ETIQUETA = { 1: 'prioridad-1-spray-aftershave', 1.5: 'prioridad-1-spray-aftershave', 2: 'prioridad-2-destacados', 3: 'prioridad-3-resto' };

async function feed(res) {
    const productos = (await todosLosProductos()).sort((a, b) => prioridad(a) - prioridad(b));
    const item = p => [
        '  <item>',
        `    <g:id>${esc(p.id)}</g:id>`,
        `    <title>${esc(recorte(p.name, 150))}</title>`,
        `    <description>${esc(recorte(p.description || p.name, 5000))}</description>`,
        `    <link>${esc(urlDe(p.id))}</link>`,
        `    <g:image_link>${esc(p.image || FALLBACK_IMAGE)}</g:image_link>`,
        ...(p.imagenes || []).slice(1).filter(u => u !== p.image).slice(0, 10).map(u => `    <g:additional_image_link>${esc(u)}</g:additional_image_link>`),
        `    <g:custom_label_0>${ETIQUETA[prioridad(p)]}</g:custom_label_0>`,
        `    <g:availability>${p.agotado ? 'out_of_stock' : 'in_stock'}</g:availability>`,
        `    <g:price>${p.price.toFixed(2)} ARS</g:price>`,
        '    <g:condition>new</g:condition>',
        '    <g:identifier_exists>no</g:identifier_exists>',
        '    <g:google_product_category>486</g:google_product_category>',
        '  </item>'
    ].join('\n');
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n<channel>\n'
        + `  <title>SB Barber Tienda</title>\n  <link>${SITE_URL}</link>\n  <description>Productos profesionales de barbería</description>\n`
        + productos.map(item).join('\n') + '\n</channel>\n</rss>\n';
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    return res.status(200).send(xml);
}
