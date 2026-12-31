/* =========================================================
   Envíos de Julia: etiquetas Flex (recepcionista y anotar)

   - leerEtiquetaFlex(texto): saca el n° de envío y el remitente del QR de la etiqueta.
   - zonaPorCP(cp, zonas): zona y localidad por código postal (CABA 1000-1499 + JULIA_CP).
   - escanearEtiquetasJulia(db, { email }): (anotar, celu) cámara que lee el QR y, de la misma foto,
     el código postal impreso en la etiqueta (OCR con Tesseract.js, se carga la primera vez). El QR NO
     trae la dirección y ML no deja ver los envíos de otra cuenta (/shipments responde Forbidden), por
     eso se lee la etiqueta: el CP y la localidad (lista de tienda/lib/flexZonas.js + barrios de CABA).
     Si el CP y la localidad dicen la misma zona se agrega solo a la lista (1,5 s para corregir); si no
     coinciden o falta algo, se muestra la zona propuesta y se agrega con un toque. La lista queda en el
     celu (localStorage) hasta tocar "Guardar", que guarda todo junto y muestra el detalle (paquetes por
     zona y localidad de cada uno).

   Datos: flex_julia/{AAAA-MM-DD} = { fecha, envios: {numero: {zona, ciudad, cp, cobrado}}, zonas: {zona: n}, total }
   (lo mismo que escribe recepcionista → Paquetes Flex). Zonas: flex_config/zonas.
   ========================================================= */
import { doc, collection, query, orderBy, limit, increment, serverTimestamp, runTransaction } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { getDocs, getDoc } from "./uso-lecturas.js?v=u2";
import { TABLA, zonaDe } from "../tienda/lib/flexZonas.js?v=j3";

export const JULIA_SENDER = '136012756';   // cuenta de ML de Julia (GEXXA), sale en sus etiquetas

// El lector USB escribe como teclado y con el teclado en español las comillas y llaves salen cambiadas: se busca por texto.
export function leerEtiquetaFlex(raw) {
    const t = String(raw || '');
    try {
        const j = JSON.parse(t);
        if (j && j.id && (j.sender_id || j.hash_code)) {
            const id = String(j.id).replace(/\D/g, '');
            return /^\d{9,13}$/.test(id) ? { id, sender: j.sender_id != null ? String(j.sender_id) : null } : null;
        }
    } catch (_) { /* no es JSON limpio */ }
    if (!/sender/i.test(t) || !/hash/i.test(t)) return null;
    const id = /(?:^|[^a-z_])id[^0-9a-z]{0,6}(\d{9,13})/i.exec(t)?.[1];
    if (!id) return null;
    return { id, sender: /sender[^0-9]{0,8}(\d{4,13})/i.exec(t)?.[1] || null };
}

// Código postal → [localidad, zona], armada con la lista de zonas de la logística (la misma de tienda/lib/flexZonas.js).
// Los CP compartidos por localidades de zonas distintas (ej. 1894 Villa Elisa / Pereyra) no están: esos se eligen
// a mano y quedan aprendidos (lo ya cargado manda sobre la tabla).
export const JULIA_CP = (() => {
    const t = {
        'Zona 1': '1868 Piñeyro,1869 Gerli,1870 Avellaneda,1871 Dock Sud,1872 Sarandí,1874 Villa Domínico,1875 Wilde,' +
            '1822 Valentín Alsina,1824 Lanús,1825 Monte Chingolo,1826 Remedios de Escalada,' +
            '1828 Banfield,1832 Lomas de Zamora,1834 Temperley,1836 Llavallol,' +
            '1704 Ramos Mejía,1752 Lomas del Mirador,1754 San Justo,1766 La Tablada,1768 Villa Madero,1770 Tapiales,1778 Ciudad Evita,' +
            '1686 Hurlingham,1688 Villa Tesei,1713 Villa Udaondo,1714 Ituzaingó,1706 Haedo,1708 Morón,1712 Castelar,' +
            '1644 Victoria,1646 San Fernando,1640 Martínez,1641 Acassuso,1642 San Isidro,1643 Beccar,1607 Villa Adelina,1609 Boulogne,' +
            '1650 San Martín,1651 San Andrés,1653 Villa Ballester,1655 José León Suárez,1672 Villa Lynch,' +
            '1674 Sáenz Peña,1675 Villa Raffo,1676 Santos Lugares,1678 Caseros,1682 Martín Coronado,1684 El Palomar,1702 Ciudadela,' +
            '1602 Florida,1603 Villa Martelli,1604 Florida Oeste,1605 Munro,1636 Olivos,1638 Vicente López',
        'Zona 2': '1876 Bernal,1878 Quilmes,1879 Quilmes Oeste,1881 San Francisco Solano,1882 Ezpeleta,' +
            '1845 José Mármol,1846 Adrogué,1847 Rafael Calzada,1849 Claypole,1852 Burzaco,1854 Longchamps,1856 Glew,' +
            '1884 Berazategui,1885 Hudson,1886 Ranelagh,1888 Florencio Varela,1889 Bosques,1890 Juan María Gutiérrez,' +
            '1838 Luis Guillón,1839 9 de Abril,1842 Monte Grande,1804 Ezeiza,1806 Tristán Suárez,1812 Carlos Spegazzini,' +
            '1753 Villa Luzuriaga,1755 Rafael Castillo,1757 Laferrere,1759 González Catán,1761 Pontevedra,1763 Virrey del Pino,1765 Isidro Casanova,1772 Villa Celina,' +
            '1665 José C. Paz,1612 Ing. Adolfo Sourdeaux,1613 Los Polvorines,1614 Villa de Mayo,1615 Grand Bourg,1667 Tortuguitas,' +
            '1716 Libertad,1718 San Antonio de Padua,1722 Merlo,1723 Mariano Acosta,1738 La Reja,1742 Paso del Rey,1744 Moreno,1746 Francisco Álvarez,1664 Trujui,' +
            '1659 Campo de Mayo,1661 Bella Vista,1663 San Miguel,' +
            '1610 Ricardo Rojas,1611 Don Torcuato,1617 General Pacheco,1618 El Talar,1621 Benavídez,1648 Tigre,1670 Nordelta',
        'Zona 3': '1619 Garín,1623 Ingeniero Maschwitz,1625 Escobar,1627 Matheu,1629 Pilar,1631 Villa Rosa,1633 Fátima,1635 Presidente Derqui,1669 Del Viso,' +
            '1748 General Rodríguez,1727 Marcos Paz,6700 Luján,6708 Open Door,2800 Zárate,2804 Campana,2812 Capilla del Señor,' +
            '1814 Cañuelas,1862 Guernica,1864 Alejandro Korn,1865 San Vicente,1980 Brandsen,' +
            '1896 City Bell,1897 Gonnet,1900 La Plata,1923 Berisso,1925 Ensenada'
    };
    const m = {};
    Object.entries(t).forEach(([zona, l]) => l.split(',').forEach(x => { const i = x.indexOf(' '); m[x.slice(0, i)] = [x.slice(i + 1), zona]; }));
    return m;
})();

const norm = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const esCabaCP = cp => +cp >= 1000 && +cp <= 1499;
export const nombresZonas = zonas => (zonas || []).map(z => z.nombre).filter(n => n && n !== 'Sin zona');

// Zona por CP con los nombres de zona configurados ("Zona 1" puede llamarse "GBA 1"). Lo cargado a mano en Paquetes
// Flex → Zonas y precios (localidades o CP de cada zona) manda sobre la tabla. zonas = flex_config/zonas.zonas
export function zonaPorCP(cp, zonas) {
    const zonasN = nombresZonas(zonas);
    const zonaCaba = zonasN.find(n => /caba|capital/i.test(n)) || 'CABA';
    const propia = l => (zonas || []).find(z => String(z.localidades || '').split(',').map(norm).includes(l))?.nombre;
    const porCp = propia(cp);
    if (porCp) return { zona: porCp, ciudad: JULIA_CP[cp]?.[0] || '' };
    if (esCabaCP(cp)) return { zona: zonaCaba, ciudad: '', caba: true };
    const fila = JULIA_CP[cp];
    if (!fila) return null;
    const [ciudad, base] = fila;
    const num = base.slice(-1);
    const zona = propia(norm(ciudad)) || zonasN.find(n => n === base) || zonasN.find(n => new RegExp('(^|\\D)' + num + '\\s*$').test(n)) || base;
    return { zona, ciudad };
}

/* ---------------- Cámara + OCR (anotar, celu) ---------------- */
const JSQR_URL = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const ZONAS_BASE = ['CABA', 'Zona 1', 'Zona 2', 'Zona 3'].map(nombre => ({ nombre, localidades: '' }));

const cargados = {};
function script(url) {
    return cargados[url] = cargados[url] || new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = url; s.onload = res;
        s.onerror = () => { delete cargados[url]; rej(new Error('No se pudo cargar ' + url.split('/')[4])); };
        document.head.appendChild(s);
    });
}
let ocrWorker = null;
async function ocr() {
    if (ocrWorker) return ocrWorker;
    await script(TESS_URL);
    ocrWorker = (async () => {
        const w = await window.Tesseract.createWorker('eng', 1);
        await w.setParameters({ tessedit_pageseg_mode: '11' });   // texto suelto: la etiqueta no es un párrafo
        return w;
    })().catch(e => { ocrWorker = null; throw e; });
    return ocrWorker;
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hoyISO = () => new Date().toLocaleDateString('en-CA');
const fmtFecha = f => new Date(f + 'T12:00:00').toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'short' });
function beep(ok = true) {
    try {
        beep.ctx = beep.ctx || new (window.AudioContext || window.webkitAudioContext)();
        const o = beep.ctx.createOscillator(), g = beep.ctx.createGain();
        o.frequency.value = ok ? 1800 : 320; g.gain.value = 0.08;
        o.connect(g); g.connect(beep.ctx.destination); o.start(); o.stop(beep.ctx.currentTime + (ok ? 0.08 : 0.25));
    } catch (_) {}
    try { navigator.vibrate?.(ok ? 40 : [80, 60, 80]); } catch (_) {}
}

// ---- Control antes de despachar (etiquetas Flex de NUESTRA cuenta de ML) ----
// Escanear la etiqueta justo antes de dársela al de la moto: ML dice si la venta sigue en pie o ya la cancelaron
// (/api/ml?action=control-envio). Pantalla completa verde o roja, que no se pase por alto. ajeno = no es de nuestra cuenta.
const ML_API = 'https://tienda.sbbarber.com.ar/api/ml';
export async function controlarEnvioPropio(id, getToken) {
    const token = await getToken();
    const r = await fetch(`${ML_API}?action=control-envio&id=${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
    if (!j.ajeno && j.verificado !== true) throw new Error(j.error || 'Respuesta sin verificar');
    return j;
}
export function textoControl(r) {
    if (r?.verificado !== true) return { ok: false, aviso: true, titulo: 'NO SE PUDO VERIFICAR', bajada: 'Fijate la venta en la app de ML antes de entregarlo.' };
    if (r.cancelada) return { ok: false, titulo: 'VENTA CANCELADA', bajada: 'NO lo entregues. Guardalo: el stock ya volvió solo.' };
    if (r.entregado) return { ok: false, titulo: 'YA ENTREGADO', bajada: 'Este envío figura entregado: no lo despaches de nuevo.' };
    if (r.yaSalio) return { ok: true, aviso: true, titulo: 'YA ESCANEADO', bajada: 'La logística ya lo levantó. La venta sigue en pie.' };
    return { ok: true, titulo: 'ENTREGALO', bajada: 'La venta sigue en pie. Que el de la moto lo escanee ahora.' };
}
export function mostrarControlEnvio(r, error = null) {
    const t = error ? { ok: false, aviso: true, titulo: 'NO SE PUDO VERIFICAR', bajada: `${error}. Fijate la venta en la app de ML antes de entregarlo.` } : textoControl(r);
    const color = t.ok ? (t.aviso ? '#ca8a04' : '#16a34a') : (t.aviso ? '#ca8a04' : '#dc2626');
    const ov = document.createElement('div');
    ov.style.cssText = `position:fixed;inset:0;z-index:10001;background:${color};color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px;font-family:inherit`;
    ov.innerHTML = `
        <i class="fas ${t.ok ? (t.aviso ? 'fa-truck' : 'fa-check-circle') : 'fa-ban'}" style="font-size:76px;margin-bottom:18px"></i>
        <p style="font-size:34px;font-weight:900;letter-spacing:.02em;margin:0;line-height:1.1">${esc(t.titulo)}</p>
        <p style="font-size:17px;font-weight:600;margin:14px 0 0;max-width:520px">${esc(t.bajada)}</p>
        ${r?.items ? `<p style="font-size:15px;margin:18px 0 0;opacity:.92;max-width:520px">${esc(r.items)}</p>` : ''}
        ${r?.id ? `<p style="font-size:12px;margin:8px 0 0;opacity:.75">Envío ${esc(r.id)}</p>` : ''}
        <button type="button" style="margin-top:28px;padding:15px 38px;border-radius:14px;background:rgba(0,0,0,.28);color:#fff;font-weight:800;font-size:16px;border:none">Listo</button>`;
    const cerrar = () => { ov.remove(); document.removeEventListener('keydown', tecla, true); };
    const tecla = e => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cerrar(); } };
    ov.querySelector('button').onclick = cerrar;
    ov.addEventListener('click', e => { if (e.target === ov) cerrar(); });
    document.body.appendChild(ov);
    // En verde se va sola a los 4 s (para seguir escaneando); en rojo/amarillo queda hasta tocar Listo
    if (t.ok && !t.aviso) setTimeout(cerrar, 4000);
    else setTimeout(() => document.addEventListener('keydown', tecla, true), 400);
    beep(t.ok && !t.aviso);
    if (!t.ok) setTimeout(() => beep(false), 350);
}

// Gira el cuadro para que el QR quede derecho (el texto de la etiqueta está impreso en el mismo sentido) y lo achica.
function enderezar(src, loc) {
    const ang = Math.atan2(loc.topRightCorner.y - loc.topLeftCorner.y, loc.topRightCorner.x - loc.topLeftCorner.x);
    const giro = Math.round(ang / (Math.PI / 2)) * (Math.PI / 2);   // de a 90°: lo fino lo aguanta el OCR
    const esc_ = Math.min(1, 1800 / Math.max(src.width, src.height));
    const w = src.width * esc_, h = src.height * esc_;
    const vertical = Math.abs(Math.round(giro / (Math.PI / 2))) % 2 === 1;
    const c = document.createElement('canvas');
    c.width = vertical ? h : w; c.height = vertical ? w : h;
    const x = c.getContext('2d');
    x.translate(c.width / 2, c.height / 2); x.rotate(-giro); x.drawImage(src, -w / 2, -h / 2, w, h);
    return c;
}

// Busca el código postal entre lo que leyó el OCR: 4 números sueltos (o "CP 1640", "B1640ABC"); manda el más grande
// (en la etiqueta el CP va en letra grande), con puntos extra si dice "CP" antes o si es un CP conocido.
const elegirCP = words => elegirCPdet(words)?.cp || null;
function elegirCPdet(words) {
    const cands = [];
    words.forEach((w, i) => {
        if ((String(w.text || '').match(/\d/g) || []).length < 3) return;   // "LOLA" no es 1010
        const t = String(w.text || '').toUpperCase().replace(/[OQ]/g, '0').replace(/[IL|]/g, '1');
        const m = /^(?:C\.?P\.?:?)?[A-Z]?(\d{4})[A-Z]{0,3}[.,:;]?$/.exec(t);
        if (!m) return;
        const cp = m[1], n = +cp;
        if (n < 1000 || (n >= 2020 && n <= 2035)) return;   // años de la fecha de la etiqueta
        const alto = (w.bbox?.y1 || 0) - (w.bbox?.y0 || 0);
        const antes = String(words[i - 1]?.text || '').toUpperCase();
        let p = alto * Math.max(0.3, (w.confidence || 50) / 100);
        if (/C\.?P/.test(t) || /^C\.?P\.?:?$/.test(antes)) p *= 2;
        if (JULIA_CP[cp] || esCabaCP(cp)) p *= 1.6;
        cands.push({ cp, p, w });
    });
    cands.sort((a, b) => b.p - a.p);
    return cands[0] ? { ...cands[0], todos: cands } : null;
}

// ---- Localidad impresa en la etiqueta ----
const CABA_BARRIOS = ['Agronomía', 'Almagro', 'Balvanera', 'Barracas', 'Belgrano', 'Boedo', 'Caballito', 'Chacarita', 'Coghlan', 'Colegiales',
    'Constitución', 'Flores', 'Floresta', 'La Boca', 'La Paternal', 'Liniers', 'Mataderos', 'Monte Castro', 'Montserrat', 'Monserrat', 'Nueva Pompeya',
    'Núñez', 'Palermo', 'Parque Avellaneda', 'Parque Chacabuco', 'Parque Chas', 'Parque Patricios', 'Puerto Madero', 'Recoleta', 'Retiro',
    'Saavedra', 'San Cristóbal', 'San Nicolás', 'San Telmo', 'Vélez Sársfield', 'Versalles', 'Villa Crespo', 'Villa del Parque', 'Villa Devoto',
    'Villa General Mitre', 'Villa Lugano', 'Villa Luro', 'Villa Ortúzar', 'Villa Pueyrredón', 'Villa Real', 'Villa Riachuelo', 'Villa Santa Rita',
    'Villa Soldati', 'Villa Urquiza'];
const CABA_CLAVES = ['capital federal', 'caba', 'ciudad autonoma de buenos aires', 'ciudad autonoma buenos aires', 'ciudad de buenos aires'];
const titulo = t => t.split(' ').map((p, i) => i && /^(de|del|la|las|los|y)$/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
let LUGARES = null;   // nombre normalizado → { nombre lindo, caba?, clave? }
function lugares() {
    if (LUGARES) return LUGARES;
    const m = new Map(), lindo = {};
    Object.values(JULIA_CP).forEach(([n]) => { lindo[norm(n)] = n; });
    Object.values(TABLA).flat().forEach(l => { const k = norm(l); if (k.length >= 4 && !/^\d/.test(k)) m.set(k, { nombre: lindo[k] || titulo(k) }); });
    CABA_BARRIOS.forEach(b => m.set(norm(b), { nombre: b, caba: true }));
    CABA_CLAVES.forEach(c => m.set(c, { nombre: '', caba: true, clave: true }));
    return LUGARES = m;
}
function lev(a, b) {
    const f = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        let prev = f[0]; f[0] = i;
        for (let j = 1; j <= b.length; j++) { const t = f[j]; f[j] = Math.min(f[j] + 1, f[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
    }
    return f[b.length];
}
// Todas las localidades/barrios que aparecen en el texto (de 1 a 4 palabras; con 1-2 letras mal leídas en los nombres largos)
function buscarLugares(words) {
    const t = [];
    words.forEach(w => {
        const b = w.bbox || {}, cx = ((b.x0 || 0) + (b.x1 || 0)) / 2, cy = ((b.y0 || 0) + (b.y1 || 0)) / 2;
        norm(w.text).split(' ').filter(Boolean).forEach(s => t.push({ s, cx, cy }));
    });
    const L = lugares(), porN = {};
    for (const k of L.keys()) { const n = k.split(' ').length; (porN[n] = porN[n] || []).push(k); }
    const res = [];
    for (let i = 0; i < t.length; i++) for (let n = 1; n <= 4 && i + n <= t.length; n++) {
        const j = t.slice(i, i + n).map(x => x.s).join(' ');
        let k = L.has(j) ? j : null, d = 0;
        if (!k && j.length >= 7) for (const c of porN[n] || []) {
            if (c.length < 7 || Math.abs(c.length - j.length) > 2) continue;
            const dd = lev(c, j);
            if (dd <= (c.length >= 11 ? 2 : 1) && (!k || dd < d)) { k = c; d = dd; }
        }
        if (k) res.push({ k, ...L.get(k), i, n, d, cx: t[i].cx, cy: t[i].cy });
    }
    // "Parque Avellaneda" (CABA) no es también "Avellaneda": se descartan las que quedan adentro de una más larga
    return res.filter(a => !res.some(b => b !== a && b.k.length > a.k.length && b.i <= a.i && b.i + b.n >= a.i + a.n));
}
// CP + localidad → { cp, zona, ciudad, auto, aviso }. auto = el CP y la localidad dicen la misma zona.
// lugarDe(cp) = lo aprendido de envíos anteriores o la tabla (zonaPorCP).
function analizarEtiqueta(words, zonas, lugarDe) {
    const det = elegirCPdet(words);
    const cp = det?.cp || '';
    const b = det?.w?.bbox || {}, px = ((b.x0 || 0) + (b.x1 || 0)) / 2, py = ((b.y0 || 0) + (b.y1 || 0)) / 2;
    const zonaCaba = zonaPorCP('1000', zonas)?.zona || 'CABA';
    const locs = buscarLugares(words)
        .map(l => ({ ...l, zona: l.caba ? zonaCaba : zonaDe({ city: { name: l.k } }, zonas), dist: det ? Math.hypot(l.cx - px, l.cy - py) : 0 }))
        .filter(l => l.zona && l.zona !== 'Sin zona')
        .sort((a, b) => a.dist - b.dist);
    const porCp = cp ? lugarDe(cp) : null;
    // El número más grande no es un CP conocido (ej. la altura de la calle): otro número de 4 cifras de la etiqueta
    // que sea CP de la misma zona que la localidad leída
    if (!porCp && det && locs.length) {
        for (const c of det.todos.slice(1)) {
            const l = lugarDe(c.cp);
            const igual = l && locs.find(x => x.zona === l.zona);
            if (igual) return { cp: c.cp, zona: l.zona, ciudad: igual.clave ? (l.ciudad || 'CABA') : igual.nombre, auto: true, locs };
        }
    }
    if (porCp) {
        const iguales = locs.filter(l => l.zona === porCp.zona);
        const deTabla = norm(porCp.ciudad);
        const mejor = iguales.find(l => !l.clave && l.k === deTabla) || iguales.find(l => !l.clave) || iguales[0];
        if (mejor) return { cp, zona: porCp.zona, ciudad: mejor.clave ? (porCp.ciudad || 'CABA') : mejor.nombre, auto: true, locs };
        const otra = locs.find(l => !l.clave);
        return { cp, zona: porCp.zona, ciudad: porCp.ciudad || '', auto: false, locs,
            aviso: otra ? `La etiqueta dice ${otra.nombre} (${otra.zona}) y el CP ${cp} es ${porCp.zona}: revisá` : 'No pude leer la localidad: revisá la zona' };
    }
    const loc = locs.find(l => !l.clave) || locs[0];
    if (loc) return { cp, zona: loc.zona, ciudad: loc.nombre || (loc.caba ? 'CABA' : ''), auto: false, locs,
        aviso: cp ? `CP ${cp} nuevo: la zona sale de la localidad` : 'No pude leer el CP: la zona sale de la localidad' };
    return { cp, zona: null, ciudad: '', auto: false, locs };
}

// Para probar la lectura sin cámara (consola): _prueba.leer(canvas|img), _prueba.analizar(words)
export const _prueba = {
    elegirCP, enderezar, buscarLugares,
    analizar: (words, zonas = ZONAS_BASE) => analizarEtiqueta(words, zonas, cp => zonaPorCP(cp, zonas)),
    leer: async (img, zonas = ZONAS_BASE) => { const w = (await (await ocr()).recognize(img)).data.words || []; return { ...analizarEtiqueta(w, zonas, cp => zonaPorCP(cp, zonas)), texto: w.map(x => x.text).join(' ') }; }
};

let abierto = false;
// getToken: si viene, una etiqueta de nuestra cuenta de ML hace el control antes de despachar (verde/rojo)
export async function escanearEtiquetasJulia(db, { email = null, getToken = null } = {}) {
    if (abierto) return;
    abierto = true;
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;z-index:10000;background:#000;display:flex;flex-direction:column;font-family:inherit';
    ov.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:14px 16px;padding-top:max(14px,env(safe-area-inset-top));flex-shrink:0">
            <div><p style="color:#f472b6;font-size:11px;text-transform:uppercase;letter-spacing:.12em;margin:0"><i class="fas fa-box"></i> Envíos de Julia</p>
            <p data-a="hoy" style="color:#fff;font-size:14px;font-weight:700;margin:2px 0 0">Cargando…</p></div>
            <button data-a="cerrar" aria-label="Cerrar" style="width:38px;height:38px;border-radius:999px;background:rgba(255,255,255,.12);color:#fff;border:none"><i class="fas fa-times"></i></button>
        </div>
        <div style="flex:1;position:relative;overflow:hidden;background:#000">
            <video data-a="video" playsinline muted autoplay style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video>
            <div style="position:absolute;inset:12% 8%;border:2px solid rgba(255,255,255,.55);border-radius:18px;pointer-events:none"></div>
        </div>
        <p data-a="estado" style="text-align:center;color:#e5e5e5;font-size:14px;font-weight:600;padding:12px 16px;margin:0;min-height:2.8rem;flex-shrink:0">Abriendo la cámara…</p>
        <div style="flex-shrink:0;background:#0d0d0d;border-top:1px solid #222;padding:10px 14px;padding-bottom:max(10px,env(safe-area-inset-bottom))">
            <div data-a="lista" style="max-height:24vh;overflow-y:auto"></div>
            <button data-a="guardar" type="button" style="width:100%;margin-top:8px;padding:15px;border-radius:14px;background:#ec4899;color:#fff;font-weight:800;font-size:16px;border:none">Guardar</button>
        </div>
        <div data-a="hoja" style="display:none"></div>
        <div data-a="detalle" style="display:none"></div>`;
    document.body.appendChild(ov);
    const $ = s => ov.querySelector(s);
    const video = $('[data-a="video"]'), estado = $('[data-a="estado"]'), hoja = $('[data-a="hoja"]');
    let stream = null, timer = null, autoTimer = null, ocupado = false, cerrado = false, dias = [], zonas = ZONAS_BASE;
    const fijarEstado = (t, ok = true) => { estado.textContent = t; estado.style.color = ok ? '#e5e5e5' : '#fca5a5'; };
    // Lo escaneado y no guardado todavía: queda en el celu (si se cierra la app sigue ahí) hasta tocar Guardar
    const LOTE_KEY = 'sb_julia_lote';
    let lote = [];
    try { lote = (JSON.parse(localStorage.getItem(LOTE_KEY) || '[]') || []).filter(x => x && /^\d{9,13}$/.test(x.id) && x.zona); } catch (_) { lote = []; }
    const guardarLoteLocal = () => { try { localStorage.setItem(LOTE_KEY, JSON.stringify(lote)); } catch (_) {} };
    function pintarLote() {
        const lista = $('[data-a="lista"]'), btn = $('[data-a="guardar"]');
        lista.innerHTML = lote.length ? lote.map((x, i) => `
            <div style="display:flex;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid #1c1c1c">
                <span style="color:#737373;font-size:12px;font-weight:700;width:22px;text-align:right">${lote.length - i}</span>
                <div style="flex:1;min-width:0"><p style="color:#fafafa;font-size:14px;font-weight:700;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(x.ciudad || 'Sin localidad')} <span style="color:#f472b6">· ${esc(x.zona)}</span></p>
                <p style="color:#737373;font-size:11px;margin:0;font-family:ui-monospace,monospace">${esc(x.id)}${x.cp ? ' · CP ' + esc(x.cp) : ''}</p></div>
                <button type="button" data-quitar="${esc(x.id)}" aria-label="Sacar" style="width:30px;height:30px;border-radius:999px;background:#1f1f1f;color:#a3a3a3;border:none;font-size:13px"><i class="fas fa-times"></i></button>
            </div>`).join('') : '<p style="color:#737373;font-size:13px;margin:4px 0;text-align:center">Escaneá las etiquetas: se van sumando acá</p>';
        lista.querySelectorAll('[data-quitar]').forEach(b => b.onclick = () => { lote = lote.filter(x => x.id !== b.dataset.quitar); guardarLoteLocal(); pintarLote(); });
        btn.textContent = lote.length ? `Guardar ${lote.length} envío${lote.length === 1 ? '' : 's'}` : 'Guardar';
        btn.disabled = !lote.length; btn.style.opacity = lote.length ? '1' : '.4';
    }
    pintarLote();
    $('[data-a="guardar"]').onclick = () => guardarTodo();   // anda aunque la cámara no abra (lista que quedó de antes)
    const cantHoy = () => Number(dias.find(x => x.fecha === hoyISO())?.total) || 0;
    const pintarHoy = () => { $('[data-a="hoy"]').textContent = `Hoy van ${cantHoy()} envío${cantHoy() === 1 ? '' : 's'}`; };

    const cerrar = () => {
        if (lote.length && !confirm(`Tenés ${lote.length} envío${lote.length === 1 ? '' : 's'} sin guardar. Quedan en la lista para cuando vuelvas a abrir. ¿Cerrar igual?`)) return;
        cerrado = true; abierto = false; clearInterval(timer); clearTimeout(autoTimer);
        stream?.getTracks().forEach(t => t.stop());
        ov.remove();
    };
    $('[data-a="cerrar"]').onclick = cerrar;

    // Datos: últimos 90 días (duplicados y CP ya aprendidos) y nombres de zona. Una sola vez por apertura.
    let datos;
    const leerDatos = () => datos = (async () => {
        const [snap, cfg] = await Promise.all([
            getDocs(query(collection(db, 'flex_julia'), orderBy('fecha', 'desc'), limit(90))),
            getDoc(doc(db, 'flex_config', 'zonas')).catch(() => null)
        ]);
        dias = snap.docs.map(d => d.data());
        const z = cfg?.exists?.() ? cfg.data()?.zonas : null;
        if (Array.isArray(z) && z.length) zonas = z.map(x => ({ nombre: String(x.nombre || ''), localidades: String(x.localidades || '') }));
        pintarHoy();
    })();
    leerDatos().catch(e => fijarEstado('No se pudieron leer los envíos: ' + e.message, false));
    // El OCR se va cargando mientras se apunta (la primera vez baja unos MB)
    ocr().catch(() => {});

    try {
        await script(JSQR_URL);
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
        if (cerrado) { stream.getTracks().forEach(t => t.stop()); return; }
        video.srcObject = stream;
        await video.play().catch(() => {});
        fijarEstado('Apuntá al QR de la etiqueta (que se vea la etiqueta entera)');
    } catch (e) {
        fijarEstado('No se pudo abrir la cámara: ' + (e.message || e) + '. Revisá el permiso de cámara de la app.', false);
        return;
    }

    let ignorar = null;   // el último cargado/cancelado: si sigue en cuadro no se vuelve a abrir
    const cuadro = document.createElement('canvas'), chico = document.createElement('canvas');
    timer = setInterval(() => {
        if (ocupado || cerrado || video.readyState < 2 || !video.videoWidth) return;
        const W = video.videoWidth, H = video.videoHeight, k = Math.min(1, 720 / Math.max(W, H));
        chico.width = W * k; chico.height = H * k;
        const cx = chico.getContext('2d', { willReadFrequently: true });
        cx.drawImage(video, 0, 0, chico.width, chico.height);
        const qr = window.jsQR(cx.getImageData(0, 0, chico.width, chico.height).data, chico.width, chico.height, { inversionAttempts: 'dontInvert' });
        if (!qr) return;
        const flex = leerEtiquetaFlex(qr.data);
        if (!flex) { fijarEstado('Ese QR no es de una etiqueta Flex', false); return; }
        if (flex.id === ignorar) return;
        ocupado = true;
        cuadro.width = W; cuadro.height = H;
        cuadro.getContext('2d').drawImage(video, 0, 0, W, H);
        const loc = {}; ['topLeftCorner', 'topRightCorner'].forEach(c => loc[c] = { x: qr.location[c].x / k, y: qr.location[c].y / k });
        procesar(flex, enderezar(cuadro, loc));
    }, 250);

    async function guardarTodo() {
        const btn = $('[data-a="guardar"]');
        if (!lote.length || btn.dataset.guardando) return;
        btn.dataset.guardando = '1'; btn.textContent = 'Guardando…'; btn.disabled = true;
        ocupado = true;
        try {
            try { await datos; } catch (_) { await leerDatos(); }
            const hoy = hoyISO(), ref = doc(db, 'flex_julia', hoy);
            // Los que ya están en otro día no entran
            const enOtroDia = lote.filter(x => dias.some(d => d.fecha !== hoy && d.envios?.[x.id]));
            const candidatos = lote.filter(x => !enOtroDia.includes(x));
            // En una transacción: lo que ya esté en el día de hoy (otro celu) no se suma otra vez
            const nuevos = await runTransaction(db, async tx => {
                const actual = await tx.get(ref);
                const ya = actual.exists() ? (actual.data().envios || {}) : {};
                const n = candidatos.filter(x => !ya[x.id]);
                if (!n.length) return [];
                const envios = {}, porZona = {};
                n.forEach(x => { envios[x.id] = { zona: x.zona, ciudad: x.ciudad, cp: x.cp, cobrado: false }; porZona[x.zona] = (porZona[x.zona] || 0) + 1; });
                tx.set(ref, { fecha: hoy, envios, zonas: Object.fromEntries(Object.entries(porZona).map(([z, c]) => [z, increment(c)])),
                    total: increment(n.length), userEmail: email, actualizadoEn: serverTimestamp() }, { merge: true });
                return n;
            });
            const repetidos = lote.filter(x => !nuevos.includes(x));
            let d = dias.find(x => x.fecha === hoy);
            if (!d) { d = { fecha: hoy, envios: {}, zonas: {}, total: 0 }; dias.unshift(d); }
            nuevos.forEach(x => { d.envios = { ...(d.envios || {}), [x.id]: { zona: x.zona, ciudad: x.ciudad, cp: x.cp, cobrado: false } }; });
            d.total = (Number(d.total) || 0) + nuevos.length;
            lote = []; guardarLoteLocal(); pintarLote(); pintarHoy();
            beep(true);
            mostrarDetalle(nuevos, repetidos);
        } catch (e) {
            beep(false); fijarEstado('No se pudo guardar: ' + e.message + ' (la lista sigue acá, probá de nuevo)', false);
            ocupado = false;
        } finally { delete btn.dataset.guardando; pintarLote(); }
    }

    function mostrarDetalle(nuevos, repetidos) {
        const det = $('[data-a="detalle"]');
        const porZona = {};
        nuevos.forEach(x => { porZona[x.zona] = (porZona[x.zona] || 0) + 1; });
        const orden = nombresZonas(zonas).filter(z => porZona[z]).concat(Object.keys(porZona).filter(z => !nombresZonas(zonas).includes(z)));
        det.style.cssText = 'position:absolute;inset:0;background:#000;overflow-y:auto;padding:18px;padding-top:max(18px,env(safe-area-inset-top));padding-bottom:max(18px,env(safe-area-inset-bottom));z-index:5';
        det.innerHTML = `
            <p style="color:#4ade80;font-size:13px;font-weight:800;text-transform:uppercase;letter-spacing:.1em;margin:0;text-align:center"><i class="fas fa-check-circle"></i> Guardado</p>
            <p style="color:#fff;font-size:30px;font-weight:900;margin:4px 0 0;text-align:center">${nuevos.length} paquete${nuevos.length === 1 ? '' : 's'}</p>
            <p style="color:#a3a3a3;font-size:13px;margin:2px 0 14px;text-align:center">Hoy van ${cantHoy()} en total</p>
            <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:center;margin-bottom:14px">
                ${orden.map(z => `<span style="background:rgba(236,72,153,.15);color:#f9a8d4;border:1px solid rgba(236,72,153,.4);border-radius:999px;padding:6px 12px;font-size:14px;font-weight:800">${esc(z)}: ${porZona[z]}</span>`).join('')}
            </div>
            ${nuevos.map((x, i) => `
                <div style="display:flex;gap:10px;align-items:center;padding:10px 4px;border-bottom:1px solid #1c1c1c">
                    <span style="color:#737373;font-size:12px;font-weight:700;width:22px;text-align:right">${i + 1}</span>
                    <div style="flex:1;min-width:0"><p style="color:#fafafa;font-size:15px;font-weight:700;margin:0">${esc(x.ciudad || 'Sin localidad')}</p>
                    <p style="color:#737373;font-size:12px;margin:0;font-family:ui-monospace,monospace">${esc(x.id)}${x.cp ? ' · CP ' + esc(x.cp) : ''}</p></div>
                    <span style="color:#f472b6;font-size:13px;font-weight:800">${esc(x.zona)}</span>
                </div>`).join('')}
            ${repetidos.length ? `<p style="color:#fbbf24;font-size:13px;margin:12px 0 0">${repetidos.length} ya estaba${repetidos.length === 1 ? '' : 'n'} cargado${repetidos.length === 1 ? '' : 's'} y no se sum${repetidos.length === 1 ? 'ó' : 'aron'}: ${repetidos.map(x => esc(x.id)).join(', ')}</p>` : ''}
            <div style="display:flex;gap:10px;margin-top:18px">
                <button type="button" data-d="cerrar" style="flex:1;padding:15px;border-radius:14px;background:#262626;color:#e5e5e5;font-weight:700;font-size:15px;border:none">Cerrar</button>
                <button type="button" data-d="seguir" style="flex:1.4;padding:15px;border-radius:14px;background:#ec4899;color:#fff;font-weight:800;font-size:15px;border:none">Seguir escaneando</button>
            </div>`;
        det.style.display = 'block';
        det.querySelector('[data-d="cerrar"]').onclick = cerrar;
        det.querySelector('[data-d="seguir"]').onclick = () => { det.style.display = 'none'; ocupado = false; fijarEstado('Apuntá al QR de la próxima etiqueta'); };
    }

    async function procesar({ id, sender }, foto) {
        // Solo envíos de Julia: los Flex de nuestra cuenta de ML se cuentan solos (el sistema los lee de ML)
        if (sender && sender !== JULIA_SENDER) {
            if (getToken) {
                fijarEstado('Etiqueta de tu cuenta de ML: verificando la venta…');
                let r = null, err = null;
                try { r = await controlarEnvioPropio(id, getToken); } catch (e) { err = e.message; }
                if (!r?.ajeno) { mostrarControlEnvio(r || { id }, err); fijarEstado('Apuntá al QR de la próxima etiqueta'); return seguir(2500, id); }
            }
            beep(false); fijarEstado('Esta etiqueta no es de Julia: no se carga (tus envíos Flex de ML se cuentan solos)', false); return seguir(3000, id);
        }
        beep(true);
        // Sin los envíos anteriores no se sabe si está repetido: no se deja guardar (se reintenta con el próximo escaneo)
        try { await datos; } catch (e) {
            try { await leerDatos(); } catch (e2) { beep(false); fijarEstado('No se pudieron leer los envíos (' + e2.message + '): probá de nuevo', false); return seguir(2500, id); }
        }
        const ya = dias.find(x => x.envios?.[id]);
        if (ya) { beep(false); fijarEstado(`El envío ${id} ya está cargado (${fmtFecha(ya.fecha)}): no se suma`, false); return seguir(2500, id); }
        if (lote.some(x => x.id === id)) { beep(false); fijarEstado(`El envío ${id} ya está en la lista`, false); return seguir(2500, id); }
        mostrarHoja({ id, sender, cp: '', leyendo: true });
        let r = { cp: '', zona: null, ciudad: '', auto: false };
        try {
            const w = await ocr();
            const { data } = await w.recognize(foto);
            r = analizarEtiqueta(data.words || [], zonas, lugarDe);
        } catch (e) { console.warn('OCR:', e); }
        if (cerrado || hoja.dataset.id !== id || hoja.dataset.guardando) return;
        const escrito = hoja.querySelector('[data-h="cp"]')?.value || '';   // si ya lo empezó a escribir, manda lo suyo
        if (escrito) return mostrarHoja({ id, sender, cp: escrito, leyendo: false });
        mostrarHoja({ id, sender, cp: r.cp, pre: r.zona ? { zona: r.zona, ciudad: r.ciudad } : null, aviso: r.aviso,
            auto: r.auto && sender === JULIA_SENDER, leyendo: false, fallo: !r.cp && !r.zona });   // solo se guarda solo si la etiqueta es de Julia
    }

    // Vuelve a leer, ignorando el mismo QR un rato (si sigue en cuadro no lo carga dos veces)
    function seguir(ms = 0, id = null) {
        clearTimeout(autoTimer); autoTimer = null;
        hoja.style.display = 'none'; hoja.dataset.id = '';
        if (id) { ignorar = id; setTimeout(() => { if (ignorar === id) ignorar = null; }, 6000); }
        setTimeout(() => { if (!cerrado) { ocupado = false; fijarEstado('Apuntá al QR de la próxima etiqueta'); } }, ms);
    }
    // Lo aprendido de los envíos ya cargados (el más nuevo manda) y si no la tabla
    function lugarDe(cp) {
        let sabido = null;
        [...dias].reverse().forEach(x => Object.values(x.envios || {}).forEach(e => { if (e?.cp === cp && e.zona) sabido = { zona: e.zona, ciudad: e.ciudad || '' }; }));
        return sabido || zonaPorCP(cp, zonas);
    }

    function mostrarHoja({ id, sender, cp, leyendo, fallo, pre = null, aviso = '', auto = false }) {
        clearTimeout(autoTimer); autoTimer = null;
        const zonasN = nombresZonas(zonas);
        hoja.dataset.id = id; delete hoja.dataset.guardando;
        hoja.style.cssText = 'position:absolute;left:0;right:0;bottom:0;background:#141414;border-top:1px solid #2a2a2a;border-radius:22px 22px 0 0;padding:18px 18px;padding-bottom:max(18px,env(safe-area-inset-bottom));box-shadow:0 -10px 40px rgba(0,0,0,.6)';
        hoja.innerHTML = `
            <p style="color:#a3a3a3;font-size:11px;text-transform:uppercase;letter-spacing:.1em;margin:0;text-align:center">Envío</p>
            <p style="color:#fafafa;font-size:22px;font-weight:800;margin:0;text-align:center;font-family:ui-monospace,monospace">${esc(id)}</p>
            ${!sender ? `<p style="color:#fbbf24;font-size:12px;margin:6px 0 0;text-align:center">Ojo: no se pudo leer el remitente de la etiqueta. Agregalo solo si es un envío de Julia.</p>` : ''}
            <div style="display:flex;gap:10px;align-items:center;margin-top:12px">
                <input data-h="cp" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="CP" value="${esc(cp)}" style="width:110px;flex-shrink:0;box-sizing:border-box;background:#0a0a0a;border:1px solid #404040;border-radius:12px;padding:10px;color:#fff;font-size:24px;font-weight:800;text-align:center;letter-spacing:.12em;outline:none">
                <p data-h="info" style="flex:1;color:#d4d4d4;font-size:14px;font-weight:700;margin:0"></p>
            </div>
            ${aviso ? `<p style="color:#fbbf24;font-size:12px;font-weight:600;margin:8px 0 0">${esc(aviso)}</p>` : ''}
            <input data-h="ciudad" placeholder="Localidad (se acuerda para la próxima)" autocomplete="off" style="width:100%;box-sizing:border-box;margin-top:10px;background:#0a0a0a;border:1px solid #404040;border-radius:10px;padding:10px 12px;color:#fff;font-size:15px;outline:none">
            <div style="display:grid;grid-template-columns:repeat(${Math.max(1, Math.min(4, zonasN.length))},1fr);gap:6px;margin-top:8px">
                ${zonasN.map(n => `<button type="button" data-z="${esc(n)}" style="padding:12px 4px;border-radius:10px;background:#262626;color:#e5e5e5;font-weight:800;font-size:13px;border:2px solid transparent">${esc(n)}</button>`).join('')}
            </div>
            <div style="display:flex;gap:10px;margin-top:14px">
                <button type="button" data-h="cancelar" style="flex:1;padding:14px;border-radius:12px;background:#262626;color:#d4d4d4;font-weight:700;font-size:15px;border:none">Cancelar</button>
                <button type="button" data-h="ok" style="flex:1.5;padding:14px;border-radius:12px;background:#ec4899;color:#fff;font-weight:800;font-size:15px;border:none">Agregar</button>
            </div>`;
        hoja.style.display = 'block';
        const h = s => hoja.querySelector(s);
        const inCp = h('[data-h="cp"]'), inCiudad = h('[data-h="ciudad"]'), info = h('[data-h="info"]'), ok = h('[data-h="ok"]');
        let zona = null, guardando = false;
        const marcar = () => {
            hoja.querySelectorAll('[data-z]').forEach(b => { const s = b.dataset.z === zona; b.style.borderColor = s ? '#ec4899' : 'transparent'; b.style.background = s ? 'rgba(236,72,153,.2)' : '#262626'; });
            // Sin CP vale si hay localidad (la etiqueta puede no tenerlo legible)
            const listo = zona && (inCp.value.length === 4 || (!inCp.value && inCiudad.value.trim())) && !guardando;
            ok.disabled = !listo; ok.style.opacity = listo ? '1' : '.4';
        };
        const porCp = (pre = null) => {
            inCp.value = inCp.value.replace(/\D/g, '').slice(0, 4);
            zona = null;
            if (pre?.zona) { zona = pre.zona; inCiudad.value = pre.ciudad || ''; info.innerHTML = `→ <span style="color:#f472b6">${esc(zona)}</span>${pre.ciudad ? ' · ' + esc(pre.ciudad) : ''}`; }
            else if (inCp.value.length === 4) {
                const l = lugarDe(inCp.value);
                if (l) { zona = l.zona; inCiudad.value = l.ciudad || ''; info.innerHTML = `→ <span style="color:#f472b6">${esc(zona)}</span>${l.ciudad ? ' · ' + esc(l.ciudad) : ''}`; }
                else { inCiudad.value = ''; info.textContent = 'CP nuevo: poné la localidad y elegí la zona'; }
            } else info.innerHTML = leyendo ? '<i class="fas fa-spinner fa-spin"></i> Leyendo el código postal…'
                : fallo ? '<span style="color:#fca5a5">No pude leer el código postal: escribí los 4 números grandes</span>' : '';
            marcar();
        };
        // Guardado solo: cualquier toque en la hoja (salvo Guardar) lo frena para poder corregir
        const pararAuto = () => { if (!autoTimer) return; clearTimeout(autoTimer); autoTimer = null; ok.textContent = 'Agregar'; fijarEstado('Revisá la zona y tocá Agregar'); };
        hoja.onpointerdown = e => { if (!e.target.closest('[data-h="ok"]')) pararAuto(); };
        inCp.oninput = () => { pararAuto(); porCp(); };
        inCiudad.oninput = () => { pararAuto(); marcar(); };
        porCp(pre);
        if (leyendo) fijarEstado('Leyendo la etiqueta…');
        else if (fallo) fijarEstado('No pude leer la etiqueta: escribí el código postal');
        else if (auto && !ok.disabled) {
            ok.textContent = 'Se agrega solo…';
            fijarEstado('CP y localidad coinciden: se agrega solo (tocá la hoja para corregir)');
            autoTimer = setTimeout(() => { autoTimer = null; ok.onclick(); }, 1500);
        } else fijarEstado('Revisá la zona y tocá Agregar');
        if (fallo) setTimeout(() => inCp.focus(), 50);
        hoja.querySelectorAll('[data-z]').forEach(b => b.onclick = () => { zona = b.dataset.z; marcar(); });
        h('[data-h="cancelar"]').onclick = () => seguir(300, id);
        ok.onclick = () => {
            const cpV = inCp.value;
            if (cerrado || hoja.dataset.id !== id || ok.disabled || !zona || guardando) return;
            if (lote.some(x => x.id === id)) return seguir(300, id);
            const ciudad = inCiudad.value.trim().slice(0, 60);
            lote.unshift({ id, zona, ciudad, cp: cpV });
            guardarLoteLocal(); pintarLote(); beep(true);
            fijarEstado(`+ ${ciudad || 'Sin localidad'} · ${zona} (falta tocar Guardar)`);
            seguir(1000, id);
        };
    }
}
