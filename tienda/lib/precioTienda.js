// Precio real de un pedido de la tienda, calculado en el servidor (checkout de MercadoPago y transferencia).
// Nunca se confía en lo que manda el navegador: ni el precio de cada producto, ni el envío, ni el total.
// Mismo criterio que tienda/index.html (getAllProducts, kitPrice, effectiveShipping, montoDescuento):
//   - producto del admin (tienda_productos_custom) pisa al base con el mismo id; los ocultos no se venden
//   - combo del admin (tienda_kits_custom) con precio
//   - base (PRODUCTS de index.html) solo si no lo pisa uno del admin y no está oculto en tienda_productos
//   - envío: retiro 0; Punto HOP precio único; a domicilio por zona (tienda_config/envios pisa ZONE_RATES);
//     gratis desde FREE_SHIP_THRESHOLD (sobre el subtotal sin descuento) o si algún producto tiene envío gratis
//   - transferencia: 10% de descuento por unidad, redondeado como en el navegador
// Si se cambia algo de esto en index.html hay que cambiarlo acá (y al revés).

// Como fetchFirestoreDoc pero sin "fallar abierto": null solo si el documento no existe (404); cualquier otro error
// corta el pedido (si no, un error de red podía hacer que se cobre el precio base en vez del del admin).
const DOCS = 'https://firestore.googleapis.com/v1/projects/sbbarbertienda/databases/(default)/documents';
async function leerDoc(ruta) {
    const r = await fetch(`${DOCS}/${ruta}`);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('No pudimos confirmar los precios. Probá de nuevo en un momento.');
    const d = await r.json();
    const dec = v => v.stringValue ?? (v.integerValue !== undefined ? Number(v.integerValue) : v.doubleValue ?? v.booleanValue
        ?? (v.mapValue ? Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, dec(x)])) : v.arrayValue ? (v.arrayValue.values || []).map(dec) : null));
    return Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, dec(v)]));
}

// Precios de PRODUCTS en tienda/index.html (hoy todos están pisados por productos del admin)
const BASE_NOMBRES = { 'polvo-texturizador': 'Polvo Texturizador 15gr', 'pomada-mate': 'Pomada Mate 90gr', 'pomada-brillante': 'Pomada Brillante 50gr', 'polvo-texturizador-black': 'Polvo Texturizador Original Black 5gr', 'capa-everest': 'Capa de Corte Everest' };

export const BASE_PRICES = {
    'polvo-texturizador': 12000,
    'pomada-mate': 12000,
    'pomada-brillante': 12000,
    'polvo-texturizador-black': 10000,
    'capa-everest': 17000
};
export const FREE_SHIP_THRESHOLD = 55000;
const ZONE_RATES = { CABA: 3500, GBA1: 4300, GBA2: 6000, GBA3: 8300, Interior: 9700 };
const HOP_RATE = 11000;
const TRANSFER_DISCOUNT = 0.10;
const CABA = 'Ciudad Autónoma de Buenos Aires';

const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);

// {precio, envioGratis, nombre} del producto o combo, o null si no se puede vender
export async function productoTienda(id) {
    id = String(id || '');
    if (!id || id.length > 200 || id.includes('/')) return null;
    const enc = encodeURIComponent(id);
    const [custom, kit, cfg] = await Promise.all([
        leerDoc(`tienda_productos_custom/${enc}`),
        leerDoc(`tienda_kits_custom/${enc}`),
        leerDoc(`tienda_productos/${enc}`)
    ]);
    if (custom) {
        if (custom.hidden || num(custom.price) == null) return null;
        return { precio: num(custom.price), envioGratis: !!custom.freeShipping, nombre: custom.name || '', variantes: Array.isArray(custom.variantes) ? custom.variantes.map(String) : null };
    }
    if (kit) {
        if (kit.hidden || num(kit.price) == null) return null;
        return { precio: num(kit.price), envioGratis: !!kit.freeShipping, nombre: kit.name || '' };
    }
    if (BASE_PRICES[id] != null && !(cfg && cfg.hidden)) return { precio: BASE_PRICES[id], envioGratis: false, nombre: cfg?.name || BASE_NOMBRES[id] };
    return null;
}

// Zona de envío a domicilio: la provincia manda (CABA / Interior); en provincia de Buenos Aires vale la zona
// que eligió el comprador por partido (GBA1-3), o Interior.
function zonaEnvio(shipping) {
    const prov = String(shipping?.provincia || '');
    if (prov === CABA) return 'CABA';
    if (prov && prov !== 'Buenos Aires') return 'Interior';
    const z = String(shipping?.zona || '');
    return ['GBA1', 'GBA2', 'GBA3', 'Interior'].includes(z) ? z : (prov === 'Buenos Aires' ? 'Interior' : null);
}

// Arma el pedido con los precios reales. items: [{id, quantity, name?, variant?}].
// Devuelve { items: [{id, nombre, precio, cantidad, variante}], subtotal, descuento, envio, envioGratis, total, modo }
// o lanza un Error con el mensaje para el comprador.
export async function calcularPedido(items, shipping, { transferencia = false } = {}) {
    if (!Array.isArray(items) || !items.length || items.length > 50) throw new Error('Faltan productos');
    const filas = [];
    for (const i of items) {
        const cantidad = Number(i?.quantity);
        if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 100) throw new Error(`Cantidad inválida para ${i?.id}`);
        const p = await productoTienda(i.id);
        if (!p) throw new Error(`Producto inválido: ${i?.id}`);
        // Nombre del servidor (no el que manda el navegador); el color solo si es uno de los del producto
        let variante = String(i.variant || '').slice(0, 60);
        if (p.variantes && p.variantes.length && !p.variantes.includes(variante)) throw new Error(`Elegí una opción válida de ${p.nombre || i.id}`);
        if (!p.variantes || !p.variantes.length) variante = '';
        const nombre = `${p.nombre || i.id}${variante ? ' ' + variante : ''}`.slice(0, 150);
        filas.push({ id: String(i.id), nombre, precio: p.precio, cantidad, variante, envioGratis: p.envioGratis });
    }
    const subtotal = filas.reduce((s, f) => s + f.precio * f.cantidad, 0);
    const descuento = transferencia
        ? filas.reduce((s, f) => s + (f.precio - Math.round(f.precio * (1 - TRANSFER_DISCOUNT))) * f.cantidad, 0)
        : 0;

    const modo = ['delivery', 'hop'].includes(shipping?.mode) ? shipping.mode : 'pickup';
    const envioGratis = filas.some(f => f.envioGratis) || subtotal >= FREE_SHIP_THRESHOLD;
    let envio = 0;
    if (modo !== 'pickup' && !envioGratis) {
        const cfg = (await leerDoc('tienda_config/envios')) || {};
        if (modo === 'hop') envio = num(cfg.HOP) > 0 ? num(cfg.HOP) : HOP_RATE;
        else {
            const zona = zonaEnvio(shipping);
            if (!zona) throw new Error('Elegí la provincia y la localidad del envío');
            envio = num(cfg[zona]) > 0 ? num(cfg[zona]) : ZONE_RATES[zona];
        }
    }
    return { items: filas, subtotal, descuento, envio, envioGratis, total: subtotal - descuento + envio, modo };
}
