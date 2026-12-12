// Acceso privilegiado a Firestore (bypassa las Security Rules) para operaciones que un
// cliente público nunca debe poder hacer, como marcar un pedido como pagado. Requiere la
// env var FIREBASE_SERVICE_ACCOUNT en Vercel con el JSON de la cuenta de servicio
// (Firebase Console → Configuración del proyecto → Cuentas de servicio → Generar nueva clave privada).
// Si no está, usa la cuenta de servicio de la barbería (FIREBASE_SERVICE_ACCOUNT_BARBER) apuntando al proyecto
// de la tienda: para eso esa cuenta tiene el rol "Cloud Datastore User" en sbbarbertienda (Google Cloud → IAM).
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

let db = null;

// Dueños de la tienda (mismos mails que esDueno() en firestore.rules)
export const DUENOS_TIENDA = ['abalo7272@gmail.com', 'carusomanu21@gmail.com'];

// Valida el ID token del admin de la tienda (header Authorization: Bearer ...). Devuelve el usuario o null.
export async function usuarioTienda(req) {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return null;
    getAdminDb(); // inicializa la app por defecto
    try { return await getAuth(getApps().find(a => a.name === '[DEFAULT]')).verifyIdToken(token); }
    catch { return null; }
}

export function getAdminDb() {
    if (db) return db;
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_BARBER;
    if (!raw) throw new Error('Falta la env var FIREBASE_SERVICE_ACCOUNT en Vercel');
    const serviceAccount = JSON.parse(raw);
    // Buscar la app por defecto por nombre: lib/barberAdmin.js crea otra app ('barber') y
    // getApps()[0] podría devolver esa (otro proyecto). projectId fijo: con la cuenta de la barbería
    // tiene que apuntar igual a la base de la tienda (y validar los logins de la tienda).
    const app = getApps().find(a => a.name === '[DEFAULT]') || initializeApp({ credential: cert(serviceAccount), projectId: 'sbbarbertienda' });
    db = getFirestore(app);
    return db;
}
