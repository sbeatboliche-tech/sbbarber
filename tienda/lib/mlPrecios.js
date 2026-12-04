// Precio en MercadoLibre de los productos de la tienda que también se venden allá, para mostrar en la web
// "En MercadoLibre $X (tachado) · N% menos". Se toma la publicación ACTIVA más barata de cada producto
// (hay productos publicados varias veces a distintos precios: comparar contra la más barata es lo honesto).
// Si cambia un precio en ML, la tienda lo refleja sola (caché de 10 min acá + la del catálogo).
// Para sumar un producto: id de la tienda → ids de sus publicaciones en ML (recepcionista → ⋮ → MercadoLibre).
import { mlFetch } from './ml.js';

export const ML_EQUIVALENTES = {
    'alfombra-engomada-antideslizante-1789200523254': ['MLA2063555047'],
    'alfombra-everest-profesional-30-cm-45-cm-negro-1785876303879': ['MLA2172955909'],
    'navaja-profesional-everest-negro-1785876371776': ['MLA3726359132'],
    'polvo-texturizador-original-black-5g-1785876908861': ['MLA1957324511', 'MLA2063540795', 'MLA4245847226'],
    'pack-5-rollos-cuellos-barberia-1785366158583': ['MLA2020423199'],
    'desinfectante-everest-5-en-1-1788563040800': ['MLA1938314463', 'MLA2083781515', 'MLA2123990523', 'MLA2325651991'],
    'aftershave-original-black-1785530263418': ['MLA3708608542', 'MLA3708031176', 'MLA2116989473', 'MLA2325858425', 'MLA2325691613'],
    'pomada-cera-original-black-matte-50ml-1789199331644': ['MLA2063613139'],
};

let _cache = null; // { t, precios }
const VIDA = 10 * 60 * 1000;

// { idTienda: precioMasBaratoEnML } (solo publicaciones activas; si ML falla, lo último que se tuvo o {})
export async function preciosML() {
    if (_cache && Date.now() - _cache.t < VIDA) return _cache.precios;
    const ids = [...new Set(Object.values(ML_EQUIVALENTES).flat())];
    const precioDe = {};
    for (let i = 0; i < ids.length; i += 8) {
        await Promise.all(ids.slice(i, i + 8).map(id => mlFetch(`/items/${id}?attributes=id,price,status`)
            .then(it => { if (it?.status === 'active' && Number(it.price) > 0) precioDe[id] = Number(it.price); })
            .catch(e => console.warn('ML precio:', id, e.message))));
    }
    const precios = {};
    for (const [prod, items] of Object.entries(ML_EQUIVALENTES)) {
        const ps = items.map(id => precioDe[id]).filter(Boolean);
        if (ps.length) precios[prod] = Math.min(...ps);
    }
    if (Object.keys(precios).length || !_cache) _cache = { t: Date.now(), precios };
    return _cache.precios;
}
