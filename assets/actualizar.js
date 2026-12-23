// Recepcionista y anotar se quedan abiertas días (sobre todo en la app del celu, que las deja en segundo plano) y seguían con
// la versión vieja. Al volver a la pantalla después de un rato, si hay una versión nueva publicada, se recarga sola.
// Nunca recarga si hay una ventana abierta o algo a medio escribir: espera a la próxima vez.
(() => {
    const ESPERA_MS = 10 * 60 * 1000;
    let oculta = 0;
    const visible = el => !!el.getClientRects().length;
    function ocupada() {
        const a = document.activeElement;
        if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
        if ([...document.querySelectorAll('[id*="modal"]')].some(visible)) return true;
        return [...document.querySelectorAll('textarea, input')].some(i =>
            !/^(checkbox|radio|hidden|button|submit|file|date|time|month|range|color)$/.test(i.type) && i.value !== i.defaultValue && i.value && visible(i));
    }
    async function revisar() {
        try {
            const r = await fetch(location.pathname, { method: 'HEAD', cache: 'no-store' });
            const nueva = Date.parse(r.headers.get('last-modified') || '');
            const actual = Date.parse(document.lastModified);
            if (!r.ok || !nueva || !actual || nueva <= actual + 1000 || document.visibilityState !== 'visible' || ocupada()) return;
            // Una sola vez por versión: si el celu insiste con la copia vieja, no queda recargando sin parar
            if (sessionStorage.getItem('sb_recarga') === String(nueva)) return;
            sessionStorage.setItem('sb_recarga', String(nueva));
            location.reload();
        } catch {}
    }
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') { oculta = Date.now(); return; }
        if (oculta && Date.now() - oculta > ESPERA_MS) revisar();
    });
})();
