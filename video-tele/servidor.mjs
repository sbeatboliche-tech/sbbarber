// Menú para armar el video de Instagram del pendrive (corre en la compu, http://localhost:3940/edicion).
// Se eligen reels y publicaciones de fotos de la grilla, en orden, y "Crear video" corre scripts/video-instagram.mjs.
// El video queda en Escritorio/videos-teles (tele-instagram-reels.mp4 y si-queda-dado-vuelta/), listo para el pendrive.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';

const PUERTO = 3940;
const REPO = path.resolve(import.meta.dirname, '..');
const ESCRITORIO = [path.join(os.homedir(), 'OneDrive', 'Desktop'), path.join(os.homedir(), 'Desktop')].find(d => fs.existsSync(d));
const SALIDA = path.join(ESCRITORIO, 'videos-teles');
// La exportación de Instagram más nueva que haya en Descargas (instagram-sbbaarber-AAAA-MM-DD-...)
const exportacion = () => {
    const d = path.join(os.homedir(), 'Downloads');
    const c = fs.existsSync(d) ? fs.readdirSync(d).filter(n => /^instagram-sbbaarber-/.test(n) && fs.existsSync(path.join(d, n, 'media'))).sort() : [];
    return c.length ? path.join(d, c[c.length - 1]) : null;
};
const publicaciones = exp => {
    const f = exp && path.join(exp, 'your_instagram_activity/media/posts_1.html'), m = {};
    if (!f || !fs.existsSync(f)) return m;
    for (const b of fs.readFileSync(f, 'utf8').split('<div class="pam').slice(1)) {
        const imgs = [...b.matchAll(/<img src="([^"]+\.jpg)"/g)].map(x => x[1]);
        if (imgs.length) m[path.basename(imgs[0], '.jpg')] = imgs;
    }
    return m;
};

let proceso = null;
let trabajo = { corriendo: false, etapa: '', pct: 0, error: '', listo: false, log: [] };
// Paneles del final: tipo, tema, textos (vacío = el de siempre) y segundos. Se limpian antes de pasarlos al script.
const PANEL_TIPOS = ['instagram', 'turno'], PANEL_TEMAS = ['navidad', 'normal', 'fiestas'];
const limpiarPaneles = l => (Array.isArray(l) ? l : []).slice(0, 6).map(p => ({
    tipo: PANEL_TIPOS.includes(p?.tipo) ? p.tipo : 'instagram',
    tema: PANEL_TEMAS.includes(p?.tema) ? p.tema : 'navidad',
    ...Object.fromEntries(['titulo', 'destacado', 'accion'].map(k => [k, String(p?.[k] || '').slice(0, 80)]).filter(([, v]) => v.trim())),
    seg: Math.max(3, Math.min(20, Math.round(Number(p?.seg) || 7))),
}));
const crear = (items, dadoVuelta, paneles, cine) => {
    const exp = exportacion();
    if (!exp) throw new Error('No encuentro la exportación de Instagram en Descargas');
    trabajo = { corriendo: true, etapa: 'Preparando…', pct: 1, error: '', listo: false, log: [], inicio: Date.now() };
    const p = spawn(process.execPath, [path.join(REPO, 'scripts/video-instagram.mjs'), exp, SALIDA, items.join(','), [dadoVuelta && 'dadovuelta', !cine && 'sincine'].filter(Boolean).join(' '), JSON.stringify(paneles)], { cwd: REPO });
    proceso = p;
    let total = 0;
    const leer = d => d.toString().split(/\r?\n/).filter(Boolean).forEach(l => {
        trabajo.log.push(l); if (trabajo.log.length > 60) trabajo.log.shift();
        let m;
        if ((m = l.match(/^cuadros (\d+)/))) { trabajo.etapa = `Dibujando la animación (${m[1]} cuadros)`; trabajo.pct = Math.min(30, 2 + m[1] / 40); }
        else if ((m = l.match(/^tramo (\d+)\/(\d+)/))) { total = +m[2]; trabajo.etapa = `Armando las partes ${m[1]} de ${m[2]}`; trabajo.pct = 30 + 45 * m[1] / total; }
        else if ((m = l.match(/^final (\d)\/(\d)/))) { trabajo.etapa = m[1] === '1' ? 'Armando el video final para la tele' : 'Versión por si queda dado vuelta'; trabajo.pct = 75 + 20 * (m[1] - 1) / m[2]; }
        else if (l === 'previa') { trabajo.etapa = 'Vista previa'; trabajo.pct = 97; }
    });
    p.stdout.on('data', leer); p.stderr.on('data', leer);
    p.on('close', code => {
        trabajo.corriendo = false; proceso = null;
        if (trabajo.cancelado) { trabajo.etapa = 'Cancelado'; trabajo.pct = 0; return; }
        if (code === 0) {
            trabajo.listo = true; trabajo.pct = 100; trabajo.etapa = 'Listo';
            fs.writeFileSync(path.join(SALIDA, 'video-actual.json'), JSON.stringify({ items, paneles, cine, fecha: new Date().toISOString() }));
        }
        else { trabajo.error = trabajo.log.slice(-4).join('\n') || 'Falló'; trabajo.etapa = 'Error'; }
    });
};

const TIPOS = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.json': 'application/json', '.mp4': 'video/mp4', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webp': 'image/webp' };
const mandar = (q, s, f) => {
    if (!fs.existsSync(f)) { s.writeHead(404); return s.end(); }
    const tam = fs.statSync(f).size, tipo = TIPOS[path.extname(f)] || 'application/octet-stream';
    const r = /bytes=(\d*)-(\d*)/.exec(q.headers.range || '');
    if (r) { // rangos, para poder adelantar el video en la vista previa
        const a = r[1] ? +r[1] : 0, b = r[2] ? +r[2] : tam - 1;
        s.writeHead(206, { 'Content-Type': tipo, 'Content-Range': `bytes ${a}-${b}/${tam}`, 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1 });
        return fs.createReadStream(f, { start: a, end: b }).pipe(s);
    }
    s.writeHead(200, { 'Content-Type': tipo, 'Content-Length': tam, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(s);
};
const json = (s, o, code = 200) => { s.writeHead(code, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(o)); };
const dentro = (raiz, rel) => { const f = path.resolve(raiz, rel); return f.startsWith(path.resolve(raiz) + path.sep) ? f : null; };

// Solo este menú puede mandar órdenes (crear, cancelar, abrir carpeta): nada de pedidos desde otras páginas del navegador
const LOCAL = new Set([`localhost:${PUERTO}`, `127.0.0.1:${PUERTO}`]);
const deAca = q => LOCAL.has(q.headers.host) && (!q.headers.origin || LOCAL.has(q.headers.origin.replace(/^https?:\/\//, '')));
http.createServer(async (q, s) => {
    const u = new URL(q.url, 'http://x'), ruta = decodeURIComponent(u.pathname);
    if (!LOCAL.has(q.headers.host)) { s.writeHead(403); return s.end(); }
    if (q.method === 'POST' && !deAca(q)) return json(s, { error: 'Solo desde el menú' }, 403);
    try {
        if (ruta === '/') { s.writeHead(302, { Location: '/edicion' }); return s.end(); }
        if (ruta === '/edicion' || ruta === '/edicion/') return mandar(q, s, path.join(import.meta.dirname, 'menu.html'));
        if (ruta === '/lista') {
            const exp = exportacion(), posts = publicaciones(exp);
            const grilla = JSON.parse(fs.readFileSync(path.join(REPO, 'pantalla/reels/lista.json'), 'utf8')).grilla;
            return json(s, {
                exportacion: exp ? path.basename(exp) : null, salida: SALIDA,
                grilla: grilla.map(g => { const id = path.basename(g.img, '.jpg'); return { id, tipo: g.tipo, texto: g.texto, fotos: g.tipo === 'foto' ? (posts[id] || []) : undefined, web: !!g.video }; }),
            });
        }
        // la página de la tele, para la vista previa de los paneles del final
        if (ruta.startsWith('/pantalla/') || ruta.startsWith('/assets/')) {
            // cada prefijo solo ve su carpeta (nada de ../ hacia el resto del repo)
            const base = path.join(REPO, ruta.startsWith('/pantalla/') ? 'pantalla' : 'assets');
            let f = dentro(base, ruta.replace(/^\/(pantalla|assets)\//, '') || 'index.html');
            if (f && fs.existsSync(f) && fs.statSync(f).isDirectory()) f = dentro(base, path.relative(base, path.join(f, 'index.html')));
            return f ? mandar(q, s, f) : json(s, {}, 404);
        }
        if (ruta.startsWith('/g/')) { const f = dentro(path.join(REPO, 'pantalla/reels/g'), ruta.slice(3)); return f ? mandar(q, s, f) : json(s, {}, 404); }
        if (ruta.startsWith('/exp/')) { const exp = exportacion(), f = exp && dentro(exp, ruta.slice(5)); return f && f.endsWith('.jpg') ? mandar(q, s, f) : json(s, {}, 404); }
        if (ruta === '/video') { const f = ['vista-previa.mp4', 'instagram-vertical.mp4'].map(n => path.join(SALIDA, n)).find(x => fs.existsSync(x)); return f ? mandar(q, s, f) : json(s, {}, 404); }
        if (ruta === '/estado') {
            // el video que está hecho ahora (lo que va al pendrive) y con qué se armó, para poder editarlo
            const fa = path.join(SALIDA, 'video-actual.json');
            const actual = fs.existsSync(fa) ? JSON.parse(fs.readFileSync(fa, 'utf8')) : null;
            return json(s, { ...trabajo, existe: fs.existsSync(path.join(SALIDA, 'tele-instagram-reels.mp4')), actual });
        }
        if (ruta === '/carpeta' && q.method === 'POST') { execFile('explorer.exe', [SALIDA], () => {}); return json(s, { ok: true }); }
        if (ruta === '/cancelar' && q.method === 'POST') {
            // corta el armado entero (node + Chrome + ffmpeg); el video anterior queda como estaba
            if (proceso) { trabajo.cancelado = true; execFile('taskkill', ['/PID', String(proceso.pid), '/T', '/F'], () => {}); }
            return json(s, { ok: true });
        }
        if (ruta === '/crear' && q.method === 'POST') {
            if (trabajo.corriendo) return json(s, { error: 'Ya se está armando un video' }, 409);
            let b = ''; for await (const c of q) b += c;
            const cuerpo = JSON.parse(b), items = (cuerpo.items || []).map(String);
            // items en orden: reels ("ID"), fotos ("p:ID@1;3") y pantallas ("pan:N", N = posición en paneles)
            const paneles = limpiarPaneles(cuerpo.paneles), media = items.filter(t => !t.startsWith('pan:'));
            if (!media.length || media.length > 25 || !media.every(t => /^(p:)?\d{5,25}(@\d+(;\d+)*)?$/.test(t))) return json(s, { error: 'Elegí entre 1 y 25 publicaciones' }, 400);
            const pans = items.filter(t => t.startsWith('pan:'));
            if (!pans.every(t => /^pan:\d$/.test(t) && +t.slice(4) < paneles.length) || new Set(pans).size !== pans.length) return json(s, { error: 'Pantalla inválida' }, 400);
            crear(items, !!cuerpo.dadoVuelta, paneles, cuerpo.cine !== false);
            return json(s, { ok: true });
        }
        json(s, {}, 404);
    } catch (e) { json(s, { error: e.message }, 500); }
}).listen(PUERTO, '127.0.0.1', () => console.log(`Menú del video: http://localhost:${PUERTO}`));
