// Gorrito de Navidad sobre el logo de SB BARBER (recepcionista, anotar y el login de la app).
// Solo del 1/12 al 6/1: después de Reyes desaparece solo, no hace falta sacarlo del código.
// Envuelve cada <img> del logo en un contenedor y le apoya el gorro (SVG) sobre la "SB".
(() => {
    const hoy = new Date(), mes = hoy.getMonth(), dia = hoy.getDate();
    if (!(mes === 11 || (mes === 0 && dia <= 6))) return;

    const GORRO = `<svg viewBox="0 0 120 100" aria-hidden="true">
        <path d="M14 80 C22 46 46 18 84 12 C100 9 112 16 110 30 C98 26 90 32 90 44 C90 58 96 70 100 80 Z" fill="#d62828"/>
        <path d="M84 12 C100 9 112 16 110 30 C102 27 96 29 93 34 C92 24 88 16 84 12 Z" fill="#a4161a"/>
        <path d="M30 78 C36 52 52 30 74 20" stroke="#ff6b6b" stroke-width="4" fill="none" stroke-linecap="round" opacity=".55"/>
        <circle cx="108" cy="32" r="10" fill="#fff"/>
        <circle cx="105" cy="29" r="4" fill="#e9ecef"/>
        <rect x="4" y="72" width="104" height="22" rx="11" fill="#fff"/>
        <rect x="10" y="84" width="92" height="6" rx="3" fill="#dee2e6"/>
    </svg>`;

    const css = document.createElement('style');
    css.textContent = `
        .sb-gorro-wrap { position: relative; display: inline-block; line-height: 0; flex-shrink: 0; }
        /* margin-top en % se mide sobre el ancho: así el margen de abajo del logo (mb-6) no lo corre */
        .sb-gorro { position: absolute; left: 5%; top: 0; margin-top: 9%; width: 26%; pointer-events: none;
            transform: rotate(-14deg); transform-origin: 30% 90%; filter: drop-shadow(0 2px 3px rgba(0,0,0,.45)); }
        .sb-gorro svg { display: block; width: 100%; height: auto; }`;

    const poner = () => {
        document.head.appendChild(css);
        document.querySelectorAll('img[src*="xyjMT6X"]').forEach(img => {
            if (img.parentElement?.classList.contains('sb-gorro-wrap')) return;
            const wrap = document.createElement('span');
            wrap.className = 'sb-gorro-wrap';
            img.replaceWith(wrap);
            wrap.appendChild(img);
            const g = document.createElement('span');
            g.className = 'sb-gorro';
            g.innerHTML = GORRO;
            wrap.appendChild(g);
        });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', poner);
    else poner();
})();
