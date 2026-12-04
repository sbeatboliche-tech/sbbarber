// Fotos de productos y kits cargadas desde el admin. Se guardan en Firestore como data URL (base64) y antes
// viajaban adentro de /api/catalogo: 37 fotos = ~5,9 MB que el celu tenía que bajar antes de ver un solo
// producto (y otra vez cada 3 minutos). Ahora el catálogo manda un link por foto y la foto se sirve aparte:
//   GET /api/catalogo?foto=tienda_productos_custom/{id}/images/0&h={hash}
// El hash cambia si cambia la foto, así que se cachea un año (navegador + borde de Vercel) sin quedar vieja,
// y la tienda la pasa por wsrv.nl (imgOpt) que la achica a 400/700 px en webp.
import crypto from 'node:crypto';
import { fetchFirestoreDoc } from './firestore.js';

const STORE_URL = 'https://tienda.sbbarber.com.ar';
const COLECCIONES = ['tienda_productos_custom', 'tienda_kits_custom'];
const CAMPOS = ['image', 'images'];

const esDataUrl = v => typeof v === 'string' && v.startsWith('data:image/');
const hash = v => crypto.createHash('sha1').update(v).digest('hex').slice(0, 10);

export function urlFoto(coleccion, id, campo, i, dataUrl) {
    const ruta = [coleccion, id, campo, ...(i == null ? [] : [i])].map(encodeURIComponent).join('/');
    return `${STORE_URL}/api/catalogo?foto=${ruta}&h=${hash(dataUrl)}`;
}

// Cambia las fotos en base64 de un doc ({id, image, images, ...}) por sus links
export function conLinks(coleccion, doc) {
    const d = { ...doc };
    if (esDataUrl(d.image)) d.image = urlFoto(coleccion, d.id, 'image', null, d.image);
    if (Array.isArray(d.images)) d.images = d.images.map((v, i) => esDataUrl(v) ? urlFoto(coleccion, d.id, 'images', i, v) : v);
    return d;
}

// GET ?foto=...: devuelve la imagen en binario
export async function servirFoto(req, res) {
    const [coleccion, id, campo, i] = String(req.query.foto || '').split('/').map(decodeURIComponent);
    if (!COLECCIONES.includes(coleccion) || !CAMPOS.includes(campo) || !id || id.includes('/')) return res.status(400).end();
    const doc = await fetchFirestoreDoc(`${coleccion}/${encodeURIComponent(id)}`);
    const v = campo === 'images' ? doc?.images?.[Number(i)] : doc?.image;
    const m = esDataUrl(v) && v.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    if (!m) return res.status(404).end();
    res.setHeader('Content-Type', m[1]);
    // Con el hash en el link: si la foto cambia, cambia el link. Si el hash pedido ya no coincide
    // (foto reemplazada), se sirve la nueva pero sin caché larga.
    const vigente = req.query.h === hash(v);
    res.setHeader('Cache-Control', vigente ? 'public, max-age=31536000, s-maxage=31536000, immutable' : 'public, max-age=60, s-maxage=60');
    return res.status(200).send(Buffer.from(m[2], 'base64'));
}
