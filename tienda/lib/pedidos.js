// Alta de un pedido de la tienda (checkout de MercadoPago y transferencia), siempre en el servidor.
// El número (SBB-2345...) sale de tienda_config/orderCounter con la cuenta de servicio. Antes lo pedía el navegador, pero
// las reglas no dejan escribir tienda_config a un comprador: caía siempre en un número de respaldo con solo 1.000 valores
// posibles y un pedido nuevo podía pisar uno viejo ya pagado. Acá un pedido existente nunca se pisa.
import { getAdminDb } from './firebaseAdmin.js';
import { writeFirestoreDoc } from './firestore.js';

const PRIMERO = 2342;
const SALTO = 40;   // números ya usados que se saltean por intento

// idCliente: solo lo mandan las páginas abiertas antes de este cambio; se respeta si está libre. Devuelve el id usado.
export async function crearPedido(idCliente, datos) {
    const doc = { ...datos, creadoEn: new Date() };
    try {
        const db = getAdminDb();
        const ref = id => db.doc(`tienda_pedidos/${id}`);
        const contador = db.doc('tienda_config/orderCounter');
        for (let intento = 0; intento < 5; intento++) {
            const id = await db.runTransaction(async tx => {
                if (idCliente && !(await tx.get(ref(idCliente))).exists) { tx.create(ref(idCliente), doc); return idCliente; }
                const guardado = Number((await tx.get(contador)).data()?.next);
                const desde = Number.isInteger(guardado) && guardado >= PRIMERO ? guardado : PRIMERO;
                const snaps = await tx.getAll(...Array.from({ length: SALTO }, (_, k) => ref(`SBB-${desde + k}`)));
                const libre = snaps.findIndex(s => !s.exists);
                tx.set(contador, { next: desde + (libre < 0 ? SALTO : libre + 1) }, { merge: true });
                if (libre < 0) return null;
                tx.create(ref(`SBB-${desde + libre}`), doc);
                return `SBB-${desde + libre}`;
            }, { maxAttempts: 8 });
            if (id) return id;
        }
        throw new Error('No se encontró un número libre');
    } catch (e) {
        // Sin cuenta de servicio o sin cuota: que no se pierda la venta. La hora en milisegundos no se repite.
        console.error('pedido: numeración', e.message);
        const id = `SBB-${Date.now()}`;
        if (!await writeFirestoreDoc(`tienda_pedidos/${id}`, doc)) console.error('pedido: no se pudo guardar', id);
        return id;
    }
}
