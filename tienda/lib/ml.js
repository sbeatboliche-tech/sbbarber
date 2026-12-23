// Conexión con la API de MercadoLibre para sincronizar el stock de productos_barber.
// Env vars en Vercel: ML_CLIENT_ID y ML_CLIENT_SECRET (de la app creada en developers.mercadolibre.com.ar).
//
// Los tokens se guardan en Firestore (ml_config/cuenta del proyecto de la barbería) CIFRADOS con una
// clave derivada de ML_CLIENT_SECRET: las reglas dejan leer cualquier doc a cualquier usuario logueado
// (incluida la sesión anónima de recepción), así que en claro cualquiera podría manejar la cuenta de ML.
import crypto from 'node:crypto';
import { barberDb } from './barberAdmin.js';
import { getAdminDb } from './firebaseAdmin.js';
import { FieldValue } from 'firebase-admin/firestore';

export const ML_API = 'https://api.mercadolibre.com';
export const ML_AUTH_URL = 'https://auth.mercadolibre.com.ar/authorization';
export const CONFIG_DOC = 'ml_config/cuenta';
export const PRODUCTOS = 'productos_barber';
const ITEM_ID_RE = /^ML[A-Z]{1,2}\d+$/; // IDs de publicación de ML, ej. MLA123456789

export function redirectUri() {
    return `${process.env.STORE_URL || 'https://tienda.sbbarber.com.ar'}/api/ml`;
}

function key() {
    const secret = process.env.ML_CLIENT_SECRET;
    if (!secret) throw new Error('Falta la env var ML_CLIENT_SECRET en Vercel');
    return crypto.createHash('sha256').update('sb-ml-tokens:' + secret).digest();
}

function encrypt(obj) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
    const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decrypt(enc) {
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(enc.iv, 'base64'));
    d.setAuthTag(Buffer.from(enc.tag, 'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]).toString('utf8'));
}

async function tokenRequest(params) {
    const r = await fetch(`${ML_API}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
            client_id: process.env.ML_CLIENT_ID,
            client_secret: process.env.ML_CLIENT_SECRET,
            ...params
        })
    });
    const j = await r.json();
    if (!r.ok || !j.access_token) throw new Error(`ML token: ${j.message || j.error || r.status}`);
    return j;
}

// Guarda tokens nuevos. Los datos que no son secretos (usuario, fecha) quedan en claro para mostrarlos en la app.
export async function saveTokens(t, extra = {}) {
    await barberDb().doc(CONFIG_DOC).set({
        tokens: encrypt({ access: t.access_token, refresh: t.refresh_token }),
        expiraEn: Date.now() + (Number(t.expires_in) || 21600) * 1000,
        userId: t.user_id,
        actualizadoEn: new Date(),
        ...extra
    }, { merge: true });
}

export async function exchangeCode(code) {
    return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
}

export async function getCuenta() {
    const snap = await barberDb().doc(CONFIG_DOC).get();
    return snap.exists && snap.data().tokens ? snap.data() : null;
}

// Devuelve un access token válido, renovándolo si está por vencer. El refresh token de ML es de un
// solo uso: si dos funciones renuevan a la vez, la segunda falla; en ese caso se relee el doc y se
// usa el token que guardó la otra.
export async function getAccessToken() {
    let cuenta = await getCuenta();
    if (!cuenta) throw new Error('MercadoLibre no está conectado');
    if (cuenta.expiraEn - Date.now() > 5 * 60 * 1000) return { token: decrypt(cuenta.tokens).access, userId: cuenta.userId };
    try {
        const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decrypt(cuenta.tokens).refresh });
        await saveTokens(t);
        return { token: t.access_token, userId: t.user_id };
    } catch (e) {
        cuenta = await getCuenta();
        if (cuenta && cuenta.expiraEn - Date.now() > 5 * 60 * 1000) return { token: decrypt(cuenta.tokens).access, userId: cuenta.userId };
        throw e;
    }
}

export async function mlFetch(path, { method = 'GET', body, headers = {} } = {}) {
    const { token } = await getAccessToken();
    const r = await fetch(`${ML_API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
        const causa = Array.isArray(j.cause) && j.cause.length ? ` (${j.cause.map(c => c.message || c.code).join('; ')})` : '';
        throw new Error(`ML ${method} ${path}: ${j.message || r.status}${causa}`);
    }
    return j;
}

// Publicaciones activas y pausadas del vendedor, aplanadas: una fila por publicación o por variante.
export async function listarPublicaciones() {
    const { userId } = await getAccessToken();
    const ids = [];
    for (const status of ['active', 'paused']) {
        for (let offset = 0; offset < 1000; offset += 50) {
            const r = await mlFetch(`/users/${userId}/items/search?status=${status}&limit=50&offset=${offset}`);
            ids.push(...(r.results || []));
            if (offset + 50 >= (r.paging?.total || 0)) break;
        }
    }
    const filas = [];
    // De a una publicación (de a 8 en paralelo): el multiget /items?ids= lo dio de baja ML para esta app
    // ("Resource deprecated - client no longer allowed to consume this resource", visto el 04/12/2026).
    for (let i = 0; i < ids.length; i += 8) {
        const lote = await Promise.all(ids.slice(i, i + 8).map(id =>
            mlFetch(`/items/${id}?attributes=id,title,price,available_quantity,thumbnail,variations,status,listing_type_id,sold_quantity,catalog_listing,catalog_product_id,user_product_id,item_relations,shipping`)
                .then(body => ({ code: 200, body }))
                .catch(e => { console.warn('ML item:', id, e.message); return { code: 500 }; })));
        for (const { code, body: it } of lote) {
            if (code !== 200 || !it) continue;
            const base = { itemId: it.id, title: it.title, thumbnail: it.thumbnail, status: it.status, precio: Number(it.price) || 0,
                tipo: it.listing_type_id || null, vendidas: it.sold_quantity ?? null, catalogo: !!it.catalog_listing,
                catalogoId: it.catalog_product_id || null, userProductId: it.user_product_id || null, envioGratis: !!it.shipping?.free_shipping };
            if (Array.isArray(it.variations) && it.variations.length) {
                for (const v of it.variations) {
                    const nombre = (v.attribute_combinations || []).map(a => a.value_name).filter(Boolean).join(' / ');
                    filas.push({ ...base, variationId: v.id, variacion: nombre, stock: v.available_quantity, precio: Number(v.price) || base.precio });
                }
            } else {
                filas.push({ ...base, variationId: null, variacion: '', stock: it.available_quantity });
            }
        }
    }
    return filas;
}

// Publicaciones enlazadas a un producto. Un producto puede estar en varias publicaciones (ej. el mismo
// after shave publicado dos veces) y una publicación puede ser un kit: `unidades` = cuántas del producto
// salen por cada venta (Kit x3 → 3). Formato viejo (mlItemId/mlVariationId sueltos) = un enlace de 1 unidad.
export function enlacesDe(p) {
    const lista = Array.isArray(p?.mlEnlaces) ? p.mlEnlaces.filter(e => e && e.itemId) : [];
    if (!lista.length && p?.mlItemId) lista.push({ itemId: p.mlItemId, variationId: p.mlVariationId || null, unidades: 1 });
    return lista.map(e => ({
        itemId: String(e.itemId),
        variationId: e.variationId ? String(e.variationId) : null,
        unidades: Math.max(1, Math.floor(Number(e.unidades) || 1))
    }));
}

// Cambia el precio de una publicación (lo pide recepcionista; es independiente del precio del local).
// Con variantes, ML borra las que no se mandan en el PUT: se mandan todas con el precio nuevo.
export async function cambiarPrecio(itemId, precio) {
    itemId = String(itemId || '');
    precio = Math.round(Number(precio));
    if (!ITEM_ID_RE.test(itemId)) throw new Error('Publicación inválida');
    if (!Number.isFinite(precio) || precio < 100 || precio > 50000000) throw new Error('Precio inválido');
    const path = `/items/${encodeURIComponent(itemId)}`;
    const item = await mlFetch(`${path}?attributes=variations`);
    const body = Array.isArray(item.variations) && item.variations.length
        ? { variations: item.variations.map(v => ({ id: v.id, price: precio, available_quantity: v.available_quantity })) }
        : { price: precio };
    const r = await mlFetch(path, { method: 'PUT', body });
    return { itemId, precio: Number(r.price) || precio };
}

// Tipo de publicación (gold_special = Clásica, gold_pro = Premium con cuotas). Sin tipo solo consulta:
// devuelve el actual, si tiene envío gratis y a qué tipos se puede pasar.
const TIPOS = ['gold_special', 'gold_pro'];
export async function cambiarTipo(itemId, tipo) {
    itemId = String(itemId || '');
    if (!ITEM_ID_RE.test(itemId)) throw new Error('Publicación inválida');
    const path = `/items/${encodeURIComponent(itemId)}`;
    const it = await mlFetch(`${path}?attributes=id,listing_type_id,price,shipping,status`);
    const actual = { itemId, tipo: it.listing_type_id, precio: it.price, envioGratis: !!it.shipping?.free_shipping, status: it.status };
    if (!tipo) {
        const mejoras = await mlFetch(`${path}/available_upgrades`).catch(e => ({ error: e.message }));
        return { ...actual, mejoras: Array.isArray(mejoras) ? mejoras.map(m => m.id) : mejoras };
    }
    if (!TIPOS.includes(tipo)) throw new Error('Tipo inválido');
    if (tipo === actual.tipo) return actual;
    await mlFetch(`${path}/listing_type`, { method: 'POST', body: { id: tipo } });
    return cambiarTipo(itemId);
}

// Los enlaces los escribe el cliente (cualquier usuario logueado puede), así que se validan antes de
// meterlos en una URL que se llama con el token del vendedor.
const enlaceValido = e => ITEM_ID_RE.test(e.itemId) && (!e.variationId || /^\d+$/.test(e.variationId));

// Producto de la tienda web enlazado (productos_barber/{id}.tiendaId = id del producto en la tienda: base de
// PRODUCTS o de tienda_productos_custom; tiendaVariante = color/opción, si en la tienda es un solo producto con
// variantes y en el local son varios). Lo escribe el cliente, así que se valida antes de armar una ruta.
export const tiendaIdDe = p => (typeof p?.tiendaId === 'string' && /^[\w-]{1,100}$/.test(p.tiendaId)) ? p.tiendaId : null;
export const tiendaVarianteDe = p => (typeof p?.tiendaVariante === 'string' && p.tiendaVariante.trim()) ? p.tiendaVariante.trim().slice(0, 60) : '';

// Copia el stock de la app a la tienda web (proyecto sbbarbertienda): con 0 la tienda lo muestra "Sin stock".
// grupo = productos del local enlazados al MISMO producto de la tienda (uno solo, o uno por variante).
// Solo escribe en productos que existen en la tienda (doc en tienda_productos_custom o override en
// tienda_productos): el enlace lo elige el cliente y no tiene que poder crear ni tocar otra cosa.
async function copiarATienda(tid, grupo, qtyDe) {
    const tdb = getAdminDb();
    const custom = tdb.doc(`tienda_productos_custom/${tid}`);
    const over = tdb.doc(`tienda_productos/${tid}`);
    const [cs, os] = await Promise.all([custom.get(), over.get()]);
    const ref = cs.exists ? custom : os.exists ? over : null;
    if (!ref) throw new Error('Ese producto no existe en la tienda (si es de los fijos, cargale stock una vez desde el admin de la tienda)');
    const conVariante = grupo.filter(p => tiendaVarianteDe(p));
    // stockDelLocal: el admin de la tienda bloquea el campo de stock (lo maneja recepcionista)
    if (!conVariante.length) return ref.update({ stock: Math.min(...grupo.map(qtyDe)), stockDelLocal: true });
    // Por variante: cada opción con su stock; el producto entero queda agotado solo si todas sus opciones
    // están enlazadas y en 0 (una opción sin enlazar no tiene stock conocido).
    const stockVariantes = {};
    conVariante.forEach(p => { stockVariantes[tiendaVarianteDe(p)] = qtyDe(p); });
    const datos = (cs.exists ? cs : os).data() || {};
    const variantes = Array.isArray(datos.variantes) ? datos.variantes : [];
    const todas = variantes.length && variantes.every(v => stockVariantes[v] != null);
    return ref.update({ stockVariantes, stock: todas ? variantes.reduce((n, v) => n + stockVariantes[v], 0) : null, stockDelLocal: true });
}

// Pone en ML (y en la tienda web) el stock que tiene la app para los productos enlazados indicados (o todos
// si ids es null). Cada publicación recibe stock / unidades (un kit x3 con 10 en la app → 3 en ML).
// Siempre "copia" el valor actual de Firestore, así que llamarla de más no hace daño.
export async function sincronizarStock(ids = null) {
    const db = barberDb();
    // Se leen todos (son pocos, ~20): una publicación puede depender de varios productos (kit armado),
    // así que al cambiar uno hay que mirar también a los otros del kit.
    const docs = (await db.collection(PRODUCTOS).get()).docs;
    const visibles = docs.map(d => ({ id: d.id, ...d.data() })).filter(p => !p.oculto);
    const conML = visibles.filter(p => enlacesDe(p).length);
    let todos = conML;
    let conTienda = visibles.filter(p => tiendaIdDe(p));
    let desenlazados = [];
    if (ids && ids.length) {
        const pedidos = new Set(ids.slice(0, 50).map(String));
        const items = new Set(conML.filter(p => pedidos.has(p.id)).flatMap(p => enlacesDe(p).map(e => e.itemId)));
        todos = conML.filter(p => pedidos.has(p.id) || enlacesDe(p).some(e => items.has(e.itemId)));
        // En la tienda, un producto con variantes junta a varios del local: van todos los del mismo producto
        const tids = new Set(conTienda.filter(p => pedidos.has(p.id)).map(tiendaIdDe));
        desenlazados = visibles.filter(p => pedidos.has(p.id) && !tiendaIdDe(p) && typeof p.tiendaDesenlazado === 'string' && /^[\w-]{1,100}$/.test(p.tiendaDesenlazado));
        desenlazados.forEach(p => tids.add(p.tiendaDesenlazado));
        conTienda = conTienda.filter(p => tids.has(tiendaIdDe(p)));
    }
    const qtyDe = p => Math.max(0, Math.floor(Number(p.stock) || 0));

    // La tienda web va primero y aparte: si ML falla (token vencido, publicación pausada), igual se corta la venta en la tienda.
    const erroresTienda = {};
    const grupos = {};
    conTienda.forEach(p => (grupos[tiendaIdDe(p)] ||= []).push(p));
    // Desenlazado en recepcionista: si ya no queda ningún producto del local en ese producto de la tienda, se le
    // devuelve el stock al admin de la tienda (sin colores tachados); si quedan otros colores, se recalcula arriba.
    for (const p of desenlazados) {
        const tid = p.tiendaDesenlazado;
        if (!grupos[tid]) {
            try {
                const tdb = getAdminDb();
                // tiendaDesenlazado lo escribe el cliente: solo se toca un producto que el servidor marcó como enlazado
                for (const ref of [tdb.doc(`tienda_productos_custom/${tid}`), tdb.doc(`tienda_productos/${tid}`)]) {
                    const snap = await ref.get();
                    if (snap.exists && snap.data().stockDelLocal === true) await ref.update({ stockDelLocal: false, stockVariantes: FieldValue.delete() });
                }
            } catch (e) { console.error('desenlazar tienda:', tid, e.message); }
        }
        await db.doc(`${PRODUCTOS}/${p.id}`).set({ tiendaDesenlazado: FieldValue.delete() }, { merge: true });
    }
    for (const [tid, grupo] of Object.entries(grupos)) {
        try { await copiarATienda(tid, grupo, qtyDe); }
        catch (e) { grupo.forEach(p => { erroresTienda[p.id] = String(e.message).slice(0, 250); }); }
    }
    for (const p of conTienda) {
        const error = erroresTienda[p.id];
        await db.doc(`${PRODUCTOS}/${p.id}`).set({ tiendaSync: error ? { ok: false, error, en: new Date() } : { ok: true, stock: qtyDe(p), en: new Date() } }, { merge: true });
    }

    // Agrupar por publicación: con variantes, ML borra las que no se mandan en el PUT, así que
    // hay que mandar todas las variantes de la publicación (cambiando solo las enlazadas).
    const porItem = {};
    const invalidos = new Set();
    for (const p of todos) {
        for (const e of enlacesDe(p)) {
            if (!enlaceValido(e)) { invalidos.add(p.id); continue; }
            (porItem[e.itemId] ||= []).push({ p, variationId: e.variationId, unidades: e.unidades });
        }
    }

    // Copia el stock a una publicación. Si en ML ya está ese número no se escribe: varias publicaciones del mismo
    // producto comparten stock y ML copia el cambio a todas, así que reescribirlas solo gasta el límite de pedidos.
    const copiarItem = async (itemId, filas) => {
        // Un kit armado con varios productos (ej. Kit x3 = 1 celeste + 1 verde + 1 violeta) tiene una fila
        // por producto: en ML va lo que alcanza para armarlo, o sea el mínimo.
        const minimo = fs => Math.min(...fs.map(f => Math.floor(qtyDe(f.p) / f.unidades)));
        const conVariante = filas.filter(f => f.variationId);
        const ruta = `/items/${encodeURIComponent(itemId)}`;
        // Se lee antes de escribir para dejar anotado qué va a quedar en ML (ver stockCambiadoEnML): así el aviso
        // de "publicación modificada" que dispara este mismo PUT no se confunde con un cambio hecho a mano en ML.
        const item = await mlFetch(`${ruta}?attributes=id,available_quantity,sold_quantity,variations,status`);
        // Publicación finalizada o inactiva (ML no deja tocarle el stock): no vende, se saltea sin marcar error.
        if (['closed', 'inactive'].includes(item.status)) return;
        let destino, body, igual; // destino: [{ varId, available }] lo que va a quedar
        if (conVariante.length) {
            const variations = (item.variations || []).map(v => {
                const fs = conVariante.filter(x => x.variationId === String(v.id));
                return { id: v.id, available_quantity: fs.length ? minimo(fs) : v.available_quantity };
            });
            destino = variations.map(v => ({ varId: String(v.id), available: v.available_quantity }));
            body = { variations };
            igual = variations.every((v, i) => v.available_quantity === item.variations[i].available_quantity);
        } else {
            destino = [{ varId: null, available: minimo(filas) }];
            body = { available_quantity: minimo(filas) };
            igual = item.available_quantity === minimo(filas);
        }
        const antes = await anotarVisto(itemId, item, destino);
        if (igual) return;
        try { await mlFetch(ruta, { method: 'PUT', body }); }
        catch (e) { await restaurarVisto(antes); throw e; }
    };

    // ML frena los cambios seguidos sobre un mismo stock compartido (local_rate_limited, 429) o los choca entre sí
    // (409 conflict): se espera y se reintenta. Antes de reintentar se relee el stock, por si se vendió algo mientras tanto.
    const pasajero = e => /rate.?limit|too many requests|conflict|\b(409|429)\b/i.test(String(e.message).replace(/\/items\/\w+/g, ''));
    const ESPERAS = [1500, 4000, 8000];
    let reintentos = 0; // tope por corrida, para no pasarse del tiempo de la función
    const errores = {}; // productoId → mensaje
    for (const [itemId, filas] of Object.entries(porItem)) {
        for (let intento = 0; ; intento++) {
            try { await copiarItem(itemId, filas); break; }
            catch (e) {
                if (pasajero(e) && intento < ESPERAS.length && reintentos < 6) {
                    reintentos++;
                    await new Promise(r => setTimeout(r, ESPERAS[intento]));
                    for (const p of new Set(filas.map(f => f.p))) {
                        const s = await db.doc(`${PRODUCTOS}/${p.id}`).get();
                        if (s.exists) p.stock = s.data().stock;
                    }
                    continue;
                }
                filas.forEach(f => { errores[f.p.id] = `${itemId}: ${String(e.message).slice(0, 250)}`; });
                break;
            }
        }
    }

    const resultados = [];
    for (const p of todos) {
        const error = invalidos.has(p.id) ? 'Enlace inválido: volvé a enlazar el producto' : errores[p.id];
        await db.doc(`${PRODUCTOS}/${p.id}`).set({ mlSync: error ? { ok: false, error, en: new Date() } : { ok: true, stock: qtyDe(p), en: new Date() } }, { merge: true });
        resultados.push(error ? { id: p.id, ok: false, error } : { id: p.id, ok: true, stock: qtyDe(p) });
    }
    // Los que solo están en la tienda (sin ML) también vuelven en la respuesta
    const enML = new Set(todos.map(p => p.id));
    conTienda.filter(p => !enML.has(p.id)).forEach(p => resultados.push(erroresTienda[p.id] ? { id: p.id, ok: false, error: 'Tienda: ' + erroresTienda[p.id] } : { id: p.id, ok: true, stock: qtyDe(p) }));
    return resultados;
}

// ---- Stock cambiado a mano en ML → local, tienda web y las otras publicaciones del producto ----
// ML avisa (topic "items", api/ml-webhook.js) cada vez que cambia una publicación, sea por una venta, por un
// cambio a mano del dueño o por nuestro propio PUT. Para saber cuánto cambió "a mano" se guarda por publicación
// (y variante) el último stock y las unidades vendidas que vimos: una venta baja el stock y sube las vendidas en
// lo mismo (delta 0: esa la descuenta el aviso de la orden), un cambio a mano mueve solo el stock y deja el local
// igual al stock de ML (no le suma la diferencia: ver abajo).
// Guardado en ml_config/... (las reglas lo dejan solo al servidor).
const VISTO = 'ml_config/stockML/publicaciones';
const refVisto = (itemId, varId) => barberDb().doc(`${VISTO}/${itemId}_${varId || '0'}`);
// Stock y vendidas de la publicación (o de cada variante). sold null = ML no lo mandó.
function filasDeItem(it) {
    const n = x => (typeof x === 'number' && isFinite(x) ? x : null);
    if (Array.isArray(it.variations) && it.variations.length) {
        return it.variations.map(v => ({ varId: String(v.id), available: n(v.available_quantity), sold: n(v.sold_quantity) }));
    }
    return [{ varId: null, available: n(it.available_quantity), sold: n(it.sold_quantity) }];
}
// Antes de un PUT nuestro: anota el stock que va a quedar con las vendidas de ahora. Devuelve lo anterior por si el PUT falla.
async function anotarVisto(itemId, item, destino) {
    const actuales = Object.fromEntries(filasDeItem(item).map(f => [f.varId || '0', f]));
    const antes = [];
    for (const d of destino) {
        const ref = refVisto(itemId, d.varId);
        const snap = await ref.get();
        antes.push({ ref, data: snap.exists ? snap.data() : null });
        const sold = actuales[d.varId || '0']?.sold;
        await ref.set({ available: d.available, sold: sold ?? null, en: new Date() });
    }
    return antes;
}
async function restaurarVisto(antes) {
    for (const { ref, data } of antes) await (data ? ref.set(data) : ref.delete()).catch(() => {});
}

// Llamada por el webhook al cambiar una publicación. Solo se aplica cuando la publicación (o variante) está
// enlazada a UN producto con 1 unidad por venta: en un kit (x3) o en una publicación que arma varios productos
// no se sabe de cuál sacar o poner, así que ahí manda siempre el stock del local.
export async function stockCambiadoEnML(itemId) {
    if (!ITEM_ID_RE.test(String(itemId))) return [];
    const it = await mlFetch(`/items/${encodeURIComponent(itemId)}?attributes=id,available_quantity,sold_quantity,variations`);
    const db = barberDb();
    // Los productos se leen solo si el stock cambió a mano. ML avisa por cualquier cambio de la publicación, no solo del stock:
    // el 22/12/2026 llegaron ~800 avisos en el día (casi todos a las 7), cada uno leía los 54 productos y se fue la cuota del día entera.
    let prods = null;
    const cargarProds = async () => prods ||= (await db.collection(PRODUCTOS).get()).docs.map(d => ({ id: d.id, ...d.data() })).filter(p => !p.oculto);
    const cambios = [];
    for (const f of filasDeItem(it)) {
        if (f.available == null || f.sold == null) continue;
        const visto = (await refVisto(itemId, f.varId).get()).data();
        if (visto && visto.available === f.available && visto.sold === f.sold) continue;   // nada nuevo
        if (!visto || typeof visto.sold !== 'number' || typeof visto.available !== 'number' ||
            (f.available - visto.available) + (f.sold - visto.sold) === 0) {
            // Primera vez, o una venta (la descuenta el aviso de la orden): se anota sin mirar productos. Si justo otro
            // aviso lo cambió en el medio, sigue por el camino completo.
            const anotado = await db.runTransaction(async tx => {
                const b = (await tx.get(refVisto(itemId, f.varId))).data();
                if (b?.available !== visto?.available || b?.sold !== visto?.sold) return false;
                tx.set(refVisto(itemId, f.varId), { available: f.available, sold: f.sold, en: new Date() });
                return true;
            });
            if (anotado) continue;
        }
        await cargarProds();
        const enl = prods.flatMap(p => enlacesDe(p)
            .filter(e => e.itemId === itemId && (f.varId ? e.variationId === f.varId : !e.variationId))
            .map(e => ({ p, e })));
        const unico = enl.length === 1 && enl[0].e.unidades === 1 ? enl[0].p : null;
        const ref = refVisto(itemId, f.varId);
        const pref = unico ? db.doc(`${PRODUCTOS}/${unico.id}`) : null;
        const delta = await db.runTransaction(async tx => {
            const b = await tx.get(ref);
            const ps = pref ? await tx.get(pref) : null;
            tx.set(ref, { available: f.available, sold: f.sold, en: new Date() });
            // Primera vez que se ve (o sin vendidas anotadas): queda de referencia, no se toca nada
            if (!b.exists || typeof b.data().sold !== 'number' || typeof b.data().available !== 'number') return 0;
            const d = (f.available - b.data().available) + (f.sold - b.data().sold);
            if (!d || !pref || !ps?.exists) return 0;
            // Cambio a mano: el local queda IGUAL a lo que dice ML (no se suma la diferencia). Varias publicaciones del
            // mismo producto comparten stock en ML (ML copia el cambio a todas y manda un aviso por cada una): sumando,
            // un mismo cambio se contaba una vez por publicación y nuestro propio PUT volvía como "cambio a mano" en las
            // otras, así que el stock crecía solo (22/12/2026: el desinfectante pasó de 48 a 960). Igualando, los avisos
            // repetidos no cambian nada y no se vuelve a sincronizar.
            const actual = Math.max(0, Math.floor(Number(ps.data().stock) || 0));
            const nuevo = Math.max(0, f.available);
            if (nuevo === actual) return 0;
            tx.update(pref, {
                stock: nuevo,
                mlCambioManual: { itemId, variationId: f.varId, delta: nuevo - actual, stockML: f.available, en: new Date() }
            });
            return nuevo - actual;
        });
        if (delta && unico) cambios.push({ id: unico.id, delta });
    }
    // El stock nuevo del local se copia a la tienda y a las otras publicaciones del producto
    if (cambios.length) await sincronizarStock([...new Set(cambios.map(c => c.id))]);
    return cambios;
}

// Sube la factura (PDF) a la venta para que el comprador la vea en ML. Va al pack: en un carrito con varias
// órdenes ML lo agrupa ahí (si la orden no tiene pack, el pack es la orden misma).
export async function subirDocumentoFiscal(packId, pdf, nombre = 'factura.pdf') {
    if (!/^\d+$/.test(String(packId))) throw new Error('Pack inválido');
    const { token } = await getAccessToken();
    const form = new FormData();
    form.append('fiscal_document', new Blob([pdf], { type: 'application/pdf' }), nombre);
    const r = await fetch(`${ML_API}/packs/${packId}/fiscal_documents`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`ML factura: ${j.message || r.status}`);
    return j;
}
