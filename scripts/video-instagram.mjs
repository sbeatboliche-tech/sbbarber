// Arma UN solo video (para el pendrive de la tele) con la pantalla de Instagram de pantalla/?modo=instagram:
// perfil → el mouse hace clic en el reel → se agranda y se pasa entero → vuelve al perfil → … → tarjeta "Seguinos".
// La parte animada (perfil, deslizar, mouse, zoom) se dibuja cuadro por cuadro con Chrome sin ventana y los reels
// van con su calidad original desde la exportación de Instagram, con la interfaz de Reels encima (ffmpeg).
//
// Uso: node scripts/video-instagram.mjs <carpeta exportación IG> <carpeta salida> [id1,id2,...]
//   Sin ids usa los reels que tienen video en pantalla/reels/lista.json. Los ids son los números del archivo
//   (media/reels/AAAAMM/<id>.mp4) y tienen que estar en la grilla de lista.json.
// Deja: instagram-vertical.mp4 (1080×1920), tele-instagram-reels.mp4 (girado para la tele) y
//       si-queda-dado-vuelta/tele-instagram-reels.mp4.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';

// ffmpeg: FFMPEG_DIR, si no el que instala winget (Gyan.FFmpeg) en la compu de turno, si no el del PATH
const FFDIR = process.env.FFMPEG_DIR || (() => {
    const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'Microsoft/WinGet/Packages');
    try {
        for (const pkg of fs.readdirSync(base).filter(d => d.startsWith('Gyan.FFmpeg'))) {
            for (const sub of fs.readdirSync(path.join(base, pkg)).filter(d => d.startsWith('ffmpeg-')).sort().reverse()) {
                const bin = path.join(base, pkg, sub, 'bin');
                if (fs.existsSync(path.join(bin, 'ffmpeg.exe'))) return bin;
            }
        }
    } catch {}
    return null;
})();
const FF = FFDIR ? path.join(FFDIR, 'ffmpeg.exe') : 'ffmpeg', FP = FFDIR ? path.join(FFDIR, 'ffprobe.exe') : 'ffprobe';
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const [EXP, OUT, IDS, OPC = '', PANELES = ''] = process.argv.slice(2);
// OPC: 'dadovuelta' = hacer también la versión girada al revés; 'sincine' = sin la cinemática del perfil de Instagram
//      (los reels y fotos entran y salen con un fundido a negro, sin perfil ni mouse)
// PANELES: JSON [{tipo:'instagram'|'turno', tema:'navidad'|'normal'|'fiestas', titulo, destacado, accion, seg}] = pantallas; en IDS
//      "pan:N" pone la pantalla N en ese lugar. Sin ningún "pan:" van todas al final (sin PANELES: "Seguinos" navideño).
const CINE = !OPC.includes('sincine');
const paneles = (() => { try { const l = JSON.parse(PANELES || 'null'); if (Array.isArray(l)) return l; } catch {} return null; })() || [{ tipo: 'instagram', tema: 'navidad' }];
if (!EXP || !OUT) { console.log('uso: node scripts/video-instagram.mjs <exportación IG> <salida> [ids]'); process.exit(1); }
const REPO = path.resolve(import.meta.dirname, '..');
// Temporales fuera de OneDrive (son ~1-2 GB sin comprimir: OneDrive los sube y los bloquea)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sbvideo-')); fs.mkdirSync(OUT, { recursive: true });
const borrar = d => { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { console.log('aviso: no se pudo borrar', d); } };
process.on('exit', () => borrar(TMP));
const W = 1080, H = 1920, FPS = 30;
const ff = args => execFileSync(FF, ['-v', 'error', '-y', ...args], { stdio: 'inherit' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- reels elegidos ---
const lista = JSON.parse(fs.readFileSync(path.join(REPO, 'pantalla/reels/lista.json'), 'utf8')).grilla;
const tokens = IDS ? IDS.split(',').map(s => s.trim()).filter(Boolean) : lista.filter(g => g.video).map(g => path.basename(g.video, '.mp4'));
// orden del video: { tok } = reel o publicación; { pan } = pantalla
const orden = tokens.map(t => /^pan:\d+$/.test(t) ? { pan: +t.slice(4) } : { tok: t });
if (!orden.some(o => o.pan != null)) orden.push(...paneles.map((_, i) => ({ pan: i })));
for (const o of orden) if (o.pan != null && !paneles[o.pan]) throw new Error('No existe la pantalla ' + o.pan);
const ids = orden.filter(o => o.tok).map(o => o.tok);
const buscar = id => {
    const base = path.join(EXP, 'media/reels');
    for (const d of fs.readdirSync(base)) { const f = path.join(base, d, id + '.mp4'); if (fs.existsSync(f)) return f; }
    throw new Error('No está el reel ' + id + ' en la exportación');
};
// Publicaciones de fotos de la exportación: { idPrimeraFoto: ['media/posts/a.jpg', ...] }
const publicaciones = (() => {
    const f = path.join(EXP, 'your_instagram_activity/media/posts_1.html'), m = {};
    if (!fs.existsSync(f)) return m;
    for (const b of fs.readFileSync(f, 'utf8').split('<div class="pam').slice(1)) {
        const imgs = [...b.matchAll(/<img src="([^"]+\.jpg)"/g)].map(x => x[1]);
        if (imgs.length) m[path.basename(imgs[0], '.jpg')] = imgs;
    }
    return m;
})();
// "ID" = reel; "p:ID" = publicación de fotos entera; "p:ID@1,5" = solo esas fotos (en ese orden)
const reels = ids.map(tok => {
    const post = tok.startsWith('p:'), [id, sel] = (post ? tok.slice(2) : tok).split('@');
    const k = lista.findIndex(g => g.img === `g/${id}.jpg`);
    if (k < 0) throw new Error(id + ' no está en la grilla de lista.json');
    const base = { id, k, texto: lista[k].texto || '', barbero: lista[k].barbero || '' };
    if (post) {
        const todas = publicaciones[id]; if (!todas) throw new Error('No está la publicación ' + id + ' en la exportación');
        const fotos = sel ? sel.split(/[,;]/).map(n => todas[parseInt(n) - 1]).filter(Boolean) : todas;
        return { ...base, tipo: 'post', fotos };
    }
    const src = buscar(id);
    const [w, h, dur] = execFileSync(FP, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'csv=p=0:s=,', src]).toString().trim().split(/\s+/).join(',').split(',').map(Number);
    return { ...base, tipo: 'reel', src, w, h, dur };
});
// bloques: un reel/publicación, o un grupo de pantallas seguidas (pasan deslizando entre ellas)
const bloques = []; { let ri = 0;
    for (const o of orden) {
        if (o.tok) { bloques.push({ tipo: 'media', r: reels[ri++] }); continue; }
        const u = bloques[bloques.length - 1];
        if (u?.tipo === 'grupo') u.idx.push(o.pan); else bloques.push({ tipo: 'grupo', idx: [o.pan] });
    } }
console.log('Elegidos:', reels.map(r => r.tipo === 'post' ? `${r.id} (${r.fotos.length} fotos)` : `${r.id} (${r.dur.toFixed(1)}s)`).join(', '));

// Escalado de los reels (vienen en 720p): lanczos de precisión + un toque de nitidez para la tele
const ESCALA = 'flags=lanczos+accurate_rnd+full_chroma_int';
const AJUSTE = r => (r.w > r.h ? `scale=${W}:-2:${ESCALA},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`
    : `scale=${W}:${H}:force_original_aspect_ratio=increase:${ESCALA},crop=${W}:${H}`) + ',unsharp=5:5:0.45:5:5:0';
for (const r of reels) if (r.tipo === 'reel') {
    ff(['-i', r.src, '-vf', AJUSTE(r), '-frames:v', '1', path.join(TMP, `${r.id}-a.png`)]);
    ff(['-sseof', '-0.6', '-i', r.src, '-vf', AJUSTE(r), '-update', '1', path.join(TMP, `${r.id}-z.png`)]);
}

// --- servidor local del repo (sin rangos: acá no se reproduce video en el navegador) ---
const TIPOS = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.css': 'text/css' };
const srv = http.createServer((q, s) => {
    const ruta = decodeURIComponent(new URL(q.url, 'http://x').pathname);
    const pre = ['/exp/', '/tmp/'].find(x => ruta.startsWith(x)); // /exp/... = fotos de la exportación; /tmp/... = cuadros de los reels
    const raiz = pre === '/exp/' ? path.resolve(EXP) : pre === '/tmp/' ? path.resolve(TMP) : REPO;
    let f = path.join(raiz, pre ? ruta.slice(5) : ruta);
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
    if (!f.startsWith(raiz) || !fs.existsSync(f)) { s.writeHead(404); return s.end(); }
    s.writeHead(200, { 'Content-Type': TIPOS[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(s);
}).listen(0);
const PUERTO = srv.address().port;

// --- Chrome sin ventana por DevTools ---
const perfilChrome = fs.mkdtempSync(path.join(os.tmpdir(), 'sbig-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${perfilChrome}`, '--hide-scrollbars',
    `--window-size=${W},${H}`, '--force-device-scale-factor=1', '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res, rej) => {
    let buf = ''; chrome.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\S+)/); if (m) res(m[1]); });
    setTimeout(() => rej(new Error('Chrome no arrancó')), 20000);
});
const puertoDT = new URL(wsUrl).port;
const pag = (await (await fetch(`http://127.0.0.1:${puertoDT}/json/list`)).json()).find(t => t.type === 'page');
const ws = new WebSocket(pag.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let nid = 0; const pend = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } });
const cdp = (method, params = {}) => new Promise((res, rej) => { const i = ++nid; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => {
    const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
};
const foto = async file => fs.writeFileSync(file, Buffer.from((await cdp('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true })).data, 'base64'));

await cdp('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await cdp('Page.navigate', { url: `http://127.0.0.1:${PUERTO}/pantalla/?modo=instagram&render=1&paneles=${encodeURIComponent(JSON.stringify(paneles))}` });
for (let n = 0; !(await ev('!!window.IG').catch(() => false)); n++) { if (n > 100) throw new Error('La página no cargó'); await sleep(200); }
await ev(`Promise.all([...document.querySelectorAll('#ig-grid div, .ig-dest i')].map(d => new Promise(r => {
    const im = new Image(); im.onload = im.onerror = r; im.src = getComputedStyle(d).backgroundImage.slice(5, -2); })))
  .then(() => Promise.all([...document.images].map(i => i.complete ? 1 : new Promise(r => i.onload = i.onerror = r))))
  .then(() => document.fonts.ready).then(() => 1)`);
await sleep(800);

const RFOTO = { x: 0, y: 260, w: W, h: Math.round(W * 1350 / 1080) }; // donde queda la foto en la vista de publicación
// Estado de un cuadro: perfil/fin (opacidad), scroll, mouse, onda del clic y miniatura agrandada
await ev(`(() => {
  const { perfil, fin, reel, cursor, scroll, lienzo, celdas, caja } = IG;
  perfil.classList.remove('ig-oculto'); fin.classList.remove('ig-oculto');
  const svg = cursor.querySelector('svg');
  const caja2 = el => caja(el);
  IG.rect = (k, sc) => { scroll.scrollTop = sc; return caja2(celdas[k]); };
  IG.destino = (k, cur) => {
    scroll.scrollTop = cur;
    const c = celdas[k], tope = c.getBoundingClientRect().top - scroll.getBoundingClientRect().top + cur, alto = c.offsetHeight;
    let d = cur;
    if (tope < cur) d = tope - alto * .15;
    else if (tope + alto > cur + scroll.clientHeight) d = tope + alto - scroll.clientHeight + alto * .15;
    return Math.max(0, Math.min(d, scroll.scrollHeight - scroll.clientHeight));
  };
  IG.img = k => celdas[k].style.backgroundImage;
  IG.cursorTam = () => cursor.offsetWidth;
  // Vista de publicación (como al abrir un posteo de fotos en la app): arriba "Publicaciones", foto 4:5 que se desliza
  const est = document.createElement('style');
  est.textContent = \`
    #r-post { position:absolute; inset:0; background:#000; z-index:4; color:#fff; font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif; }
    #r-post svg { display:block; }
    .rp-top { height:150px; display:flex; align-items:center; gap:30px; padding:20px 36px 0; box-sizing:border-box; }
    .rp-top .back { width:56px; height:56px; }
    .rp-top small { display:block; color:#a8a8a8; font-size:26px; font-weight:600; letter-spacing:.5px; }
    .rp-top b { font-size:40px; }
    .rp-head { height:110px; display:flex; align-items:center; gap:22px; padding:0 30px; box-sizing:border-box; font-size:34px; font-weight:700; }
    .rp-head img { width:78px; height:78px; border-radius:50%; background:#000; }
    .rp-head .v { width:32px; height:32px; margin-left:-10px; }
    .rp-head .pts { margin-left:auto; width:46px; height:46px; }
    .rp-foto { position:absolute; left:0; top:${RFOTO.y}px; width:${W}px; height:${RFOTO.h}px; overflow:hidden; background:#111; }
    .rp-tira { display:flex; height:100%; }
    .rp-tira img { width:${W}px; height:100%; object-fit:cover; flex:none; }
    .rp-num { position:absolute; right:24px; top:24px; background:rgba(0,0,0,.65); border-radius:30px; padding:6px 20px; font-size:28px; font-weight:600; }
    .rp-acc { position:absolute; left:0; right:0; top:${RFOTO.y + RFOTO.h + 18}px; height:80px; display:flex; align-items:center; gap:34px; padding:0 30px; }
    .rp-acc svg { width:64px; height:64px; }
    .rp-acc .guardar { margin-left:auto; }
    .rp-dots { position:absolute; left:50%; transform:translateX(-50%); display:flex; gap:10px; }
    .rp-dots i { width:13px; height:13px; border-radius:50%; background:#555; }
    .rp-dots i.on { background:#0095f6; }
    .rp-txt { position:absolute; left:30px; right:30px; top:${RFOTO.y + RFOTO.h + 118}px; font-size:32px; line-height:1.35;
              display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }\`;
  document.head.appendChild(est);
  const GUARDAR = '<svg class="guardar" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M19 21 12 16 5 21V3h14z"/></svg>';
  const ATRAS = '<svg class="back" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12H4m7-7-7 7 7 7"/></svg>';
  IG.posts = ${JSON.stringify([])};
  IG.armarPost = (fotos, texto) => {
    const d = document.createElement('div'); d.id = 'r-post'; d.style.display = 'none';
    const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
    d.innerHTML = '<div class="rp-top">' + ATRAS + '<div><small>SBBAARBER</small><b>Publicaciones</b></div></div>'
      + '<div class="rp-head"><img src="' + IG.LOGO + '">sbbaarber<span class="v">' + IG.SVG.verif + '</span><span class="pts">' + IG.SVG.puntos + '</span></div>'
      + '<div class="rp-foto"><div class="rp-tira">' + fotos.map(f => '<img src="' + f + '">').join('') + '</div>' + (fotos.length > 1 ? '<div class="rp-num"></div>' : '') + '</div>'
      + '<div class="rp-acc">' + IG.SVG.cora + IG.SVG.coment + IG.SVG.enviar + (fotos.length > 1 ? '<div class="rp-dots">' + fotos.map(() => '<i></i>').join('') + '</div>' : '') + GUARDAR + '</div>'
      + '<div class="rp-txt"><b>sbbaarber</b> ' + esc(texto) + '</div>';
    IG.posts.push(d); lienzo.appendChild(d);
    return Promise.all([...d.querySelectorAll('img')].map(i => i.complete ? 1 : new Promise(r => i.onload = i.onerror = r))).then(() => IG.posts.length - 1);
  };
  window.P = s => {
    perfil.style.opacity = s.po; fin.style.opacity = s.fo; reel.classList.add('ig-oculto'); IG.moverPaneles(s.pn || 0);
    scroll.scrollTop = s.scroll;
    cursor.style.opacity = s.cop; cursor.style.transform = 'translate(' + s.cx + 'px,' + s.cy + 'px)';
    svg.style.transform = 'scale(' + s.cs + ')';
    let o = document.getElementById('r-onda');
    if (s.onda) {
      if (!o) { o = document.createElement('div'); o.id = 'r-onda'; o.className = 'ig-onda'; o.style.animation = 'none'; lienzo.appendChild(o); }
      o.style.left = s.onda.x + 'px'; o.style.top = s.onda.y + 'px'; o.style.transform = 'scale(' + (.2 + .8 * s.onda.p) + ')'; o.style.opacity = 1 - s.onda.p;
    } else if (o) o.remove();
    let z = document.getElementById('r-zoom');
    if (s.zoom) {
      if (!z) { z = document.createElement('div'); z.id = 'r-zoom'; z.className = 'ig-zoom'; lienzo.appendChild(z); }
      z.style.backgroundImage = s.zoom.img;
      let z2 = z.firstChild;
      if (!z2) { z2 = document.createElement('div'); z2.style.cssText = 'position:absolute;inset:0;background:center/cover no-repeat'; z.appendChild(z2); }
      z2.style.backgroundImage = s.zoom.img2 || 'none'; z2.style.opacity = s.zoom.mix || 0;
      z.style.left = s.zoom.x + 'px'; z.style.top = s.zoom.y + 'px'; z.style.width = s.zoom.w + 'px'; z.style.height = s.zoom.h + 'px';
      z.style.opacity = s.zoom.op == null ? 1 : s.zoom.op;
    } else if (z) z.remove();
    IG.posts.forEach((d, i) => {
      const on = s.post && s.post.i === i; d.style.display = on ? '' : 'none'; if (!on) return;
      d.style.opacity = s.post.op;
      d.querySelector('.rp-tira').style.transform = 'translateX(' + (-s.post.x * ${W}) + 'px)';
      const n = Math.round(s.post.x), tot = d.querySelectorAll('.rp-tira img').length, num = d.querySelector('.rp-num');
      if (num) num.textContent = (n + 1) + '/' + tot;
      d.querySelectorAll('.rp-dots i').forEach((p, k) => p.classList.toggle('on', k === n));
    });
    document.getAnimations().forEach(a => { if (a.effect?.target?.id !== 'r-onda') { a.pause(); a.currentTime = s.t * 1000; } });
    return 1;
  };
  return 1;
})()`);
const TAM_CURSOR = await ev('IG.cursorTam()');

// --- curvas (las mismas de la página) ---
const bez = (x1, y1, x2, y2) => t => {
    if (t <= 0) return 0; if (t >= 1) return 1;
    let lo = 0, hi = 1, u = .5;
    for (let n = 0; n < 50; n++) { u = (lo + hi) / 2; const x = 3 * (1 - u) ** 2 * u * x1 + 3 * (1 - u) * u * u * x2 + u ** 3; x < t ? lo = u : hi = u; }
    return 3 * (1 - u) ** 2 * u * y1 + 3 * (1 - u) * u * u * y2 + u ** 3;
};
const eZoom = bez(.4, 0, .2, 1), eCursor = bez(.45, 0, .2, 1), eScroll = bez(.42, 0, .58, 1), eOut = bez(0, 0, .58, 1);
const lerp = (a, b, p) => a + (b - a) * p, cl = p => Math.max(0, Math.min(1, p));
const lerpR = (a, b, p) => ({ x: lerp(a.x, b.x, p), y: lerp(a.y, b.y, p), w: lerp(a.w, b.w, p), h: lerp(a.h, b.h, p) });
const FULL = { x: 0, y: 0, w: W, h: H };

// --- línea de tiempo: tramos animados (cuadros) y reels (ffmpeg), en orden ---
const st = { po: 1, fo: 0, pn: 0, scroll: 0, cx: W * .78, cy: H * .3, cop: 0, cs: 1, onda: null, zoom: null, t: 0 };
const partes = []; let cuadros = null;
const abrir = () => { cuadros = []; partes.push({ tipo: 'anim', cuadros }); };
const tramo = (seg, fn) => { const n = Math.round(seg * FPS); for (let f = 0; f < n; f++) { fn(f / FPS, n > 1 ? f / (n - 1) : 1); cuadros.push({ ...st, onda: st.onda && { ...st.onda }, zoom: st.zoom && { ...st.zoom }, post: st.post && { ...st.post } }); st.t += 1 / FPS; } };
const urlFoto = f => `url("/exp/${f}")`;
const zoomFuera = async r => {
    const c = await ev(`IG.rect(${r.k}, ${st.scroll})`);
    if (r.tipo === 'post') { // la foto que se está viendo vuelve a su lugar en la grilla y la publicación se apaga
        const img = urlFoto(r.fotos[r.fotos.length - 1]);
        tramo(.72, s => { st.zoom = { ...lerpR(RFOTO, c, eZoom(cl(s / .7))), img }; st.post = s < .4 ? { ...st.post, op: 1 - s / .4 } : null; });
    } else {
        const img = await ev(`IG.img(${r.k})`), img2 = `url("/tmp/${r.id}-z.png")`;
        tramo(.72, s => { const e = eZoom(cl(s / .7)); st.zoom = { ...lerpR(FULL, c, e), img, img2, mix: 1 - e }; });
    }
    st.zoom = null; st.post = null;
};
st.post = null;
for (const r of reels) if (r.tipo === 'post') r.ip = await ev(`IG.armarPost(${JSON.stringify(r.fotos.map(f => '/exp/' + f))}, ${JSON.stringify(r.texto)})`);
const eDesliza = bez(.25, .1, .25, 1), ePanel = bez(.65, 0, .25, 1);
const FUNDIDO = .35; // sin cinemática: entrar/salir de cada reel o publicación con fundido a negro
let inicio = true;
// Entra a un reel o publicación. Con cinemática: desde el perfil (deslizar hasta la miniatura, mouse, clic y zoom).
const entrar = async r => {
    const post = r.tipo === 'post';
    if (!CINE) {
        st.po = 0;
        if (post) tramo(FUNDIDO, s => { st.post = { i: r.ip, x: 0, op: cl(s / FUNDIDO) }; });
        else tramo(.2, () => {}); // negro: el reel arranca con un fundido desde acá
    } else {
        tramo(inicio ? 3 : 1.6, () => {});
        const dest = await ev(`IG.destino(${r.k}, ${st.scroll})`), desde = st.scroll;
        if (Math.abs(dest - desde) >= 2) tramo(1, s => { st.scroll = lerp(desde, dest, eScroll(cl(s / .7))); });
        st.scroll = dest;
        const c = await ev(`IG.rect(${r.k}, ${st.scroll})`), img = post ? urlFoto(r.fotos[0]) : await ev(`IG.img(${r.k})`);
        const x0 = st.cx, y0 = st.cy, x1 = c.x + c.w * .5, y1 = c.y + c.h * .5;
        tramo(1.15, s => { st.cop = cl(s / .4); st.cx = lerp(x0, x1, eCursor(cl(s))); st.cy = lerp(y0, y1, eCursor(cl(s))); });
        const onda = { x: x1 + TAM_CURSOR * .15, y: y1 + TAM_CURSOR * .1 };
        // clic: la flecha se achica, sale la onda; a los .41 s arranca el zoom mientras el mouse se apaga
        tramo(.41, s => { st.cs = s < .16 ? lerp(1, .82, cl(s / .12)) : lerp(.82, 1, cl((s - .16) / .12)); st.onda = { ...onda, p: eOut(cl(s / .5)) }; });
        tramo(.72, s => {
            st.cop = 1 - cl(s / .4); const so = s + .41;
            st.onda = so < .5 ? { ...onda, p: eOut(cl(so / .5)) } : null;
            const e = eZoom(cl(s / .7));
            st.zoom = { ...lerpR(c, post ? RFOTO : FULL, e), img, ...(post ? {} : { img2: `url("/tmp/${r.id}-a.png")`, mix: e }) };
            if (post) st.post = { i: r.ip, x: 0, op: eZoom(cl(s / .7)) };
        });
        st.onda = null; st.cop = 0;
    }
    inicio = false;
    if (post) { // se queda en la publicación y desliza las fotos como en la app
        st.zoom = null; st.post = { i: r.ip, x: 0, op: 1 };
        for (let n = 0; n < r.fotos.length; n++) {
            tramo(n === 0 ? 2.3 : 2.6, () => {});
            if (n < r.fotos.length - 1) tramo(.55, s => { st.post.x = n + eDesliza(cl(s / .5)); });
            st.post.x = n + 1 < r.fotos.length ? n + 1 : n;
        }
        return;
    }
    partes.push({ tipo: 'reel', r, desde: cuadros[cuadros.length - 1] });
};
// Sale de un reel o publicación: con cinemática vuelve a su lugar en la grilla; sin, se funde a negro
const salir = async r => {
    if (CINE) return zoomFuera(r);
    if (r.tipo === 'post') { const op0 = st.post.op; tramo(FUNDIDO, s => { st.post = { ...st.post, op: op0 * (1 - cl(s / FUNDIDO)) }; }); st.post = null; return; }
    const img = `url("/tmp/${r.id}-z.png")`;
    tramo(FUNDIDO, s => { st.zoom = { ...FULL, img, op: 1 - cl(s / FUNDIDO) }; });
    st.zoom = null;
};
// Grupo de pantallas: entran con fundido (desde el perfil o el negro), pasan deslizando hacia arriba y salen con fundido
const pantallas = idx => {
    if (inicio && CINE) tramo(1.5, () => {}); // el video arranca mostrando el perfil un momento
    st.pn = idx[0];
    tramo(.6, s => { st.fo = s / .6; if (CINE) st.po = 1 - st.fo; });
    st.cx = W * .78; st.cy = H * .3;
    idx.forEach((n, j) => {
        if (j === 0 && CINE) st.scroll = 0; // detrás de la pantalla el perfil vuelve arriba
        const seg = Math.max(3, Math.min(20, Number(paneles[n].seg) || 7));
        tramo(Math.max(.5, seg - (j === 0 ? .6 : 0) - (j === idx.length - 1 ? .6 : 0)), () => {});
        if (j < idx.length - 1) { const a = n, b = idx[j + 1]; tramo(.9, s => { st.pn = a + (b - a) * ePanel(cl(s / .87)); }); st.pn = b; }
    });
    tramo(.6, s => { st.fo = 1 - s / .6; if (CINE) st.po = s / .6; });
    st.fo = 0; if (CINE) st.po = 1;
    inicio = false;
};
// Recorre los bloques en orden. Después de un reel (que es video aparte) hace falta un tramo animado nuevo.
const tras = () => { if (!partes.length || partes[partes.length - 1].tipo === 'reel') abrir(); };
st.po = CINE ? 1 : 0;
let previo = null;
for (const b of bloques) {
    tras();
    if (previo?.tipo === 'media') await salir(previo.r);
    if (b.tipo === 'grupo') pantallas(b.idx); else await entrar(b.r);
    previo = b;
}
// cierre: si terminó en un reel o publicación, sale y (con cinemática) el perfil vuelve arriba, así el video queda en loop sin salto
tras();
if (previo?.tipo === 'media') {
    await salir(previo.r);
    if (CINE && st.scroll > 1) { const d = st.scroll; tramo(1, s => { st.scroll = lerp(d, 0, eScroll(cl(s / .9))); }); }
    st.scroll = 0; tramo(.4, () => {});
}
st.po = CINE ? 1 : 0; st.fo = 0; st.pn = 0;

// --- dibujar los cuadros (los iguales se repiten sin volver a sacar foto) ---
let nfoto = 0;
const clave = c => JSON.stringify({ ...c, t: c.fo > 0 ? c.t : 0 });
for (const [p, parte] of partes.entries()) {
    if (parte.tipo !== 'anim') continue;
    const dir = path.join(TMP, 'a' + p); fs.mkdirSync(dir);
    let prev = null, lineas = [];
    for (const c of parte.cuadros) {
        const k = clave(c);
        if (k !== prev) { await ev('P(' + JSON.stringify(c) + ')'); const f = `f${String(++nfoto).padStart(5, '0')}.png`; await foto(path.join(dir, f)); lineas.push({ f, n: 1 }); prev = k; }
        else lineas[lineas.length - 1].n++;
    }
    parte.dir = dir; parte.lineas = lineas;
    console.log(`cuadros ${nfoto}`);
}
console.log();
// Interfaz de Reels (texto, audio, botones) sobre fondo transparente, una por reel; la barra de progreso la dibuja ffmpeg
await cdp('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
for (const [p, parte] of partes.entries()) {
    if (parte.tipo !== 'reel') continue;
    const r = parte.r;
    await ev(`(() => { P(${JSON.stringify({ ...st, po: 0, fo: 0, cop: 0, zoom: null, onda: null, post: null })});
      document.documentElement.style.background = document.body.style.background = IG.lienzo.style.background = 'transparent';
      IG.reel.style.background = 'transparent'; IG.reel.classList.remove('ig-oculto');
      IG.video.style.visibility = 'hidden'; IG.prog.parentElement.style.visibility = 'hidden';
      document.getElementById('ig-txt').textContent = ${JSON.stringify(r.texto)};
      document.getElementById('ig-audio').textContent = ${JSON.stringify(r.barbero ? 'Audio original · ' + r.barbero : 'Audio original · sbbaarber')};
      return 1; })()`);
    parte.ui = path.join(TMP, `ui${p}.png`); await foto(parte.ui);
    await ev(`(() => { IG.reel.classList.add('ig-oculto'); document.documentElement.style.background = document.body.style.background = IG.lienzo.style.background = ''; return 1; })()`);
}
ws.close(); chrome.kill(); srv.close();

// --- armar los tramos ---
const ENC = ['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-an']; // sin pérdida: se comprime una sola vez al final
const tramos = [];
for (const [p, parte] of partes.entries()) {
    const out = path.join(TMP, `t${String(p).padStart(3, '0')}.mp4`);
    if (parte.tipo === 'anim') {
        const txt = parte.lineas.map(l => `file '${l.f}'\nduration ${(l.n / FPS).toFixed(6)}`).join('\n') + `\nfile '${parte.lineas[parte.lineas.length - 1].f}'\n`;
        fs.writeFileSync(path.join(parte.dir, 'lista.txt'), txt);
        const total = parte.lineas.reduce((a, l) => a + l.n, 0);
        ff(['-f', 'concat', '-safe', '0', '-i', path.join(parte.dir, 'lista.txt'), '-vf', `fps=${FPS},format=yuv420p`, '-frames:v', String(total), ...ENC, out]);
        parte.ultimo = path.join(parte.dir, parte.lineas[parte.lineas.length - 1].f);
    } else {
        const { r } = parte, D = r.dur, horiz = r.w > r.h;
        const ajuste = AJUSTE(r);
        const miniatura = partes[p - 1].ultimo; // la miniatura ya agrandada, igual a como termina el zoom
        const fc = [
            `[0:v]setpts=PTS-STARTPTS,fps=${FPS},${ajuste},setsar=1,format=rgba[v]`,
            `[v][1:v]overlay=0:0[a]`,
            `color=c=white@0.25:s=${W}x2:r=${FPS}:d=${D},format=rgba[bg]`,
            `color=c=white:s=${W}x2:r=${FPS}:d=${D},format=rgba[fill]`,
            `[a][bg]overlay=0:${H - 2}[b]`,
            `[b][fill]overlay=x='-${W}+${W}*t/${D}':y=${H - 2}[c]`,
            // el zoom termina en el primer cuadro del video: se funde y aparece la interfaz de Reels
            `[2:v]format=rgba,fade=out:st=0:d=0.3:alpha=1[m1]`,
            `[c][m1]overlay=0:0:eof_action=pass,format=yuv420p[o]`,
        ].join(';');
        ff(['-i', r.src, '-loop', '1', '-i', parte.ui, '-loop', '1', '-t', '0.6', '-i', miniatura,
            '-filter_complex', fc, '-map', '[o]', '-t', String(D), ...ENC, out]);
    }
    tramos.push(out);
    console.log(`tramo ${p + 1}/${partes.length}`);
}
fs.writeFileSync(path.join(TMP, 'tramos.txt'), tramos.map(t => `file '${t.replace(/\\/g, '/')}'`).join('\n'));
// Calidad alta pero que cualquier tele lea del pendrive: H.264 High 4.1, tope 20 Mbps.
// Se comprime una sola vez y solo lo que va a la tele (preset medium: misma calidad que slow a crf 14, la mitad de tiempo)
const FIN = ['-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-crf', '14',
    '-maxrate', '20M', '-bufsize', '40M', '-r', String(FPS), '-an', '-movflags', '+faststart'];
const master = path.join(TMP, 'master.mkv');
ff(['-f', 'concat', '-safe', '0', '-i', path.join(TMP, 'tramos.txt'), '-c', 'copy', master]);
const dado = OPC.includes('dadovuelta'), N = dado ? 2 : 1;
console.log(`final 1/${N}`); ff(['-i', master, '-vf', 'transpose=1', ...FIN, path.join(OUT, 'tele-instagram-reels.mp4')]);
const alReves = path.join(OUT, 'si-queda-dado-vuelta', 'tele-instagram-reels.mp4');
if (dado) {
    fs.mkdirSync(path.dirname(alReves), { recursive: true });
    console.log(`final 2/${N}`); ff(['-i', master, '-vf', 'transpose=1,hflip,vflip', ...FIN, alReves]);
} else fs.rmSync(alReves, { force: true }); // no dejar uno viejo que no coincide con el video nuevo
// Vista previa vertical chiquita para el menú (rápida, no es la que va a la tele)
console.log('previa');
ff(['-i', master, '-vf', 'scale=540:960', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart', path.join(OUT, 'vista-previa.mp4')]);
fs.rmSync(path.join(OUT, 'instagram-vertical.mp4'), { force: true });
borrar(perfilChrome);
console.log('listo:', OUT);
