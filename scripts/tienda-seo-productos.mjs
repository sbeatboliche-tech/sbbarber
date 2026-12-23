// Escribe en tienda/index.html (pie de página, entre <!-- SEO-PRODUCTOS --> y <!-- /SEO-PRODUCTOS -->) la lista de
// productos con links a /p/:id, para que Google vea todos los productos en el HTML de la página principal sin
// depender de que ejecute el JS (los productos se pintan desde /api/catalogo). Solo nombres y links, sin precios,
// así no queda nada viejo si cambia un precio. Correrlo al agregar o sacar productos: node scripts/tienda-seo-productos.mjs
import fs from 'fs';

const ARCHIVO = new URL('../tienda/index.html', import.meta.url);
const lista = await (await fetch('https://tienda.sbbarber.com.ar/api/producto?lista=1')).json();
if (!Array.isArray(lista) || !lista.length) throw new Error('lista vacía');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const items = lista.slice().sort((a, b) => a.name.localeCompare(b.name, 'es'))
    .map(p => `        <li><a href="/p/${encodeURIComponent(p.id)}">${esc(p.name)}</a></li>`).join('\n');
const bloque = `<!-- SEO-PRODUCTOS -->
    <nav class="footer-productos" aria-label="Productos de la tienda">
        <h2>SB BARBER · Tienda online de insumos de barbería</h2>
        <p>Tienda online oficial de SB BARBER, la barbería de Dávila 951 en Parque Chacabuco (CABA). Vendemos los mismos productos que usamos en el local: pomadas, polvo texturizador, after shave, capas, alfombras, tijeras y navajas. Envío a todo el país, retiro gratis en el local y 10% off pagando por transferencia.</p>
        <ul>
${items}
        </ul>
    </nav>
    <!-- /SEO-PRODUCTOS -->`;

let html = fs.readFileSync(ARCHIVO, 'utf8');
const crlf = html.includes('\r\n');
html = html.replace(/\r\n/g, '\n');
if (/<!-- SEO-PRODUCTOS -->[\s\S]*?<!-- \/SEO-PRODUCTOS -->/.test(html)) {
    html = html.replace(/<!-- SEO-PRODUCTOS -->[\s\S]*?<!-- \/SEO-PRODUCTOS -->/, bloque);
} else {
    const ancla = '<footer class="tienda-footer">\n';
    if (!html.includes(ancla)) throw new Error('no encuentro el footer');
    html = html.replace(ancla, ancla + '    ' + bloque + '\n');
}
fs.writeFileSync(ARCHIVO, crlf ? html.replace(/\n/g, '\r\n') : html);
console.log(`${lista.length} productos en el pie de la tienda`);
