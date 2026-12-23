// Aviso de stock de los productos que más se venden (cron diario de /api/uso, 7:00 AR). Pedido del dueño (23/12/2026):
// quedarse sin stock de un ganador hace perder el primer lugar en el catálogo de ML y cuesta recuperarlo.
// Ritmo = unidades vendidas en los últimos DIAS días (todas las ventas: local, tienda y ML; `cantidad` de cada fila de
// ventas_productos ya son unidades del producto, también en los kits). Si al ritmo actual el stock alcanza para
// AVISO_DIAS días o menos, push a los dueños con lo que conviene reponer para COBERTURA días. Un aviso por producto cada
// REPETIR días (ml_config/stockAvisos/productos/{id}). Lecturas: productos_barber entero + las ventas de DIAS días, una vez por día.
import { barberDb } from './barberAdmin.js';

const DIAS = 21, AVISO_DIAS = 7, COBERTURA = 30, REPETIR = 3, MIN_RITMO = 0.2;   // 0,2 = al menos 1 cada 5 días
const fechaAR = (ms) => new Date(ms - 3 * 3600e3).toISOString().slice(0, 10);

export async function revisarStock() {
    const db = barberDb();
    const desde = fechaAR(Date.now() - DIAS * 864e5);
    const [ventas, productos] = await Promise.all([
        db.collection('ventas_productos').where('fecha', '>=', desde).get(),
        db.collection('productos_barber').get()
    ]);
    const vendidas = {}, nombres = {};
    ventas.forEach(d => {
        const v = d.data();
        if (v.eliminado || !v.productoId || v.esConsumoStaff) return;
        vendidas[v.productoId] = (vendidas[v.productoId] || 0) + (Number(v.cantidad) || 0);
        if (v.producto && v.canal !== 'ml') nombres[v.productoId] = v.producto;   // en ML `producto` puede ser el título del kit
    });
    const alertas = [];
    productos.forEach(d => {
        const p = d.data();
        const ritmo = (vendidas[d.id] || 0) / DIAS;
        if (p.eliminado || p.oculto || ritmo < MIN_RITMO) return;
        const stock = Number(p.stock) || 0;
        const dias = stock / ritmo;
        if (dias > AVISO_DIAS) return;
        alertas.push({ id: d.id, nombre: p.name || p.nombre || nombres[d.id] || d.id, stock, porDia: Math.round(ritmo * 10) / 10, dias: Math.floor(dias),
            reponer: Math.max(0, Math.ceil(ritmo * COBERTURA - stock)) });
    });
    return alertas.sort((a, b) => a.dias - b.dias);
}

export async function cronStock(enviarPush) {
    const db = barberDb();
    const hoy = fechaAR(Date.now());
    const alertas = await revisarStock();
    const nuevas = [];
    for (const a of alertas) {
        const ref = db.doc(`ml_config/stockAvisos/productos/${a.id}`);
        const prev = (await ref.get()).data();
        if (prev?.fecha && (Date.parse(hoy) - Date.parse(prev.fecha)) / 864e5 < REPETIR) continue;
        await ref.set({ fecha: hoy, stock: a.stock, dias: a.dias });
        nuevas.push(a);
    }
    if (nuevas.length) {
        const cuerpo = nuevas.map(a => a.stock <= 0 ? `${a.nombre}: SIN STOCK (vende ${a.porDia}/día, reponé ${a.reponer})`
            : `${a.nombre}: ${a.stock} u., alcanza ~${a.dias} día${a.dias === 1 ? '' : 's'} (reponé ${a.reponer})`).join(' · ').slice(0, 900);
        await enviarPush({ admins: true }, { titulo: `Reponer stock: ${nuevas.length} producto${nuevas.length === 1 ? '' : 's'}`, cuerpo, datos: { tipo: 'stock' } })
            .catch(e => console.error('push stock:', e));
    }
    return { alertas, avisadas: nuevas.length };
}
