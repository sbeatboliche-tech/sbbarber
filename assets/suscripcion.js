// Suscripción de las otras barberías a la app (servidor: tienda/lib/suscripciones.js vía /api/uso).
// Lo usan recepcionista y anotar SOLO fuera de SB Barber:
//   - prueba / activa / sin cargo: nada (el admin ve su estado en ⋮ → Suscripción).
//   - aviso (faltan ≤7 días y no pagó): cartel arriba con "Activar".
//   - gracia (venció, hasta 5 días): cartel rojo con la fecha de bloqueo.
//   - bloqueada: pantalla que tapa la app (los datos quedan). El admin paga ahí mismo; el barbero ve que le avise.
// Los dueños de SB que entran a otra barbería (soporte) ven los carteles pero nunca quedan bloqueados.

const API = 'https://tienda.sbbarber.com.ar/api/uso';
// App de iPhone: Apple (regla 3.1.1) no deja precios, botones de pago ni indicaciones para pagar por fuera.
// Ahí solo se muestra el estado, sin precio, sin "Activar" y sin decir dónde pagar.
const ES_IOS = () => window.Capacitor?.getPlatform?.() === 'ios';
let ctx = null;      // { auth, esAdmin, esDueno }
let ultimo = null;   // última respuesta del servidor

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plata = n => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR');
const fecha = t => t ? new Date(t).toLocaleDateString('es-AR', { day: 'numeric', month: 'long' }) : '';

async function api(action, body = {}) {
    const token = await ctx.auth.currentUser.getIdToken();
    const r = await fetch(`${API}?action=${action}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
    // El servidor puso o sacó el bloqueo en el login: se renueva el token para que las reglas lo vean ya
    if (j.refrescarToken) await ctx.auth.currentUser.getIdToken(true).catch(() => {});
    return j;
}

export async function revisarSuscripcion(c) {
    ctx = c;
    // Vuelta de MercadoPago: se fuerza a preguntarle a MP y se limpia la URL
    const params = new URLSearchParams(location.search);
    const volvio = params.get('suscripcion') === 'volver';
    if (volvio) { params.delete('suscripcion'); history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params : '') + location.hash); }
    try {
        ultimo = await api('suscripcion', { refrescar: volvio });
    } catch (e) {
        console.warn('suscripcion:', e.message);   // sin red o error del servidor: no se bloquea a nadie
        return null;
    }
    pintar();
    if (volvio) abrirSuscripcion();
    return ultimo;
}

function pintar() {
    document.getElementById('susc-cartel')?.remove();
    document.getElementById('susc-bloqueo')?.remove();
    const s = ultimo;
    if (!s) return;
    if (s.estado === 'bloqueada' && !ctx.esDueno) return bloquear();
    if (s.estado !== 'aviso' && s.estado !== 'gracia' && !(s.estado === 'bloqueada' && ctx.esDueno)) return;
    const rojo = s.estado !== 'aviso';
    const txt = s.estado === 'aviso'
        ? `Tu prueba gratis termina el ${fecha(s.vence)}.`
        : s.estado === 'gracia' ? `Venció el ${fecha(s.vence)}. La app se bloquea el ${fecha(s.bloqueaEl)}.` : 'Barbería bloqueada por falta de pago (la ves porque sos dueño).';
    const el = document.createElement('div');
    el.id = 'susc-cartel';
    el.className = `fixed top-0 inset-x-0 z-[70] flex items-center justify-center gap-3 px-4 py-2 text-xs font-bold ${rojo ? 'bg-red-600 text-white' : 'bg-white text-black'}`;
    el.style.paddingTop = 'max(0.5rem, env(safe-area-inset-top))';
    el.innerHTML = `<span class="min-w-0">${esc(txt)}</span>${ctx.esAdmin && !ctx.esDueno && !ES_IOS()
        ? `<button type="button" class="flex-shrink-0 px-3 py-1 rounded-lg ${rojo ? 'bg-white text-red-600' : 'bg-black text-white'}">Activar</button>`
        : (ctx.esDueno || ES_IOS() ? '' : '<span class="flex-shrink-0 opacity-80">Avisale al admin</span>')}`;
    el.querySelector('button')?.addEventListener('click', abrirSuscripcion);
    document.body.appendChild(el);
}

function bloquear() {
    const el = document.createElement('div');
    el.id = 'susc-bloqueo';
    el.className = 'fixed inset-0 z-[95] bg-[#0a0a0a] flex items-center justify-center p-6';
    el.innerHTML = `
      <div class="max-w-sm w-full text-center space-y-4">
        <i class="fas fa-lock text-3xl text-gray-500"></i>
        <h2 class="text-xl font-extrabold text-white">La suscripción venció</h2>
        <p class="text-sm text-gray-400">${ES_IOS()
            ? 'El acceso de tu barbería no está activo. Tus datos están guardados. Consultá con el administrador.'
            : ctx.esAdmin
            ? `Para seguir usando SB BARBER activá la suscripción (${plata(ultimo.monto)} por mes). Tus datos están guardados.`
            : 'Avisale al admin de tu barbería que active la suscripción. Tus datos están guardados.'}</p>
        ${ctx.esAdmin && !ES_IOS() ? '<button type="button" data-susc="abrir" class="w-full bg-white text-black p-3 rounded-xl font-bold text-sm uppercase tracking-widest">Activar suscripción</button>' : ''}
        <button type="button" data-susc="salir" class="text-xs font-bold text-gray-500 hover:text-white">Cerrar sesión</button>
      </div>`;
    el.addEventListener('click', e => {
        const b = e.target.closest('[data-susc]');
        if (b?.dataset.susc === 'abrir') abrirSuscripcion();
        if (b?.dataset.susc === 'salir') window.logout?.();
    });
    document.body.appendChild(el);
}

// Pantalla de la suscripción (⋮ → Suscripción, el cartel o el bloqueo)
export async function abrirSuscripcion() {
    document.getElementById('susc-modal')?.remove();
    const m = document.createElement('div');
    m.id = 'susc-modal';
    m.className = 'fixed inset-0 bg-black/75 backdrop-blur-md z-[100] flex flex-col justify-end md:justify-center';
    m.innerHTML = `
      <div class="glass-modal md:rounded-3xl md:max-w-md md:mx-auto w-full border-t md:border border-white/10 pt-3 pb-8 px-5 shadow-2xl rounded-t-3xl max-h-[90vh] overflow-y-auto">
        <div class="w-10 h-1 bg-white/20 rounded-full mx-auto mb-5 md:hidden"></div>
        <div class="flex justify-between items-center mb-4">
          <h2 class="text-xl font-extrabold text-white tracking-tight">Suscripción</h2>
          <button type="button" data-susc="cerrar" class="w-9 h-9 rounded-full bg-white/10 flex items-center justify-center text-gray-400 hover:bg-white/15" aria-label="Cerrar"><i class="fas fa-times text-sm"></i></button>
        </div>
        <div data-cuerpo><p class="text-sm text-gray-500 text-center py-6"><i class="fas fa-spinner fa-spin mr-2"></i>Cargando…</p></div>
      </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', e => {
        if (e.target === m || e.target.closest('[data-susc="cerrar"]')) m.remove();
    });
    m.addEventListener('submit', e => { e.preventDefault(); pagar(e.target); });
    try { ultimo = await api('suscripcion', { refrescar: true }); pintar(); }
    catch (e) { m.querySelector('[data-cuerpo]').innerHTML = `<p class="text-sm text-red-400">${esc(e.message)}</p>`; return; }
    m.querySelector('[data-cuerpo]').innerHTML = detalle(ultimo);
}

function detalle(s) {
    const linea = (k, v) => `<div class="flex justify-between gap-3 text-sm"><span class="text-gray-500">${k}</span><span class="text-white font-bold text-right">${v}</span></div>`;
    if (s.estado === 'sinCargo') return '<p class="text-sm text-gray-300">Tu barbería usa SB BARBER sin cargo.</p>';
    if (ES_IOS()) {
        const est = { prueba: 'Prueba gratis', aviso: 'Prueba por terminar', activa: 'Activa', gracia: 'Vencida', bloqueada: 'Inactiva' };
        return `<div class="space-y-2.5">${linea('Estado', esc(est[s.estado] || s.estado))}${s.vence ? linea(s.estado === 'activa' ? 'Renueva' : 'Vence', esc(fecha(s.vence))) : ''}</div>`;
    }
    const estados = { prueba: 'Prueba gratis', aviso: 'Prueba por terminar', activa: 'Activa', gracia: 'Vencida', bloqueada: 'Bloqueada' };
    const filas = [
        linea('Estado', esc(estados[s.estado] || s.estado)),
        linea('Precio', `${plata(s.monto)} / mes`),
        s.pagando ? linea('Pago', 'Débito automático (MercadoPago)') : linea(s.estado === 'prueba' || s.estado === 'aviso' ? 'Gratis hasta' : 'Venció', esc(fecha(s.vence))),
        s.ultimoCobro ? linea('Último cobro', esc(fecha(s.ultimoCobro))) : ''
    ].join('');
    const nota = '<p class="text-[11px] text-gray-500">Son 2 cortes por mes al precio de tu "Corte" (mínimo $20.000). Se cobra solo todos los meses con MercadoPago; lo cancelás cuando quieras desde tu cuenta de MercadoPago.</p>';
    if (s.pagando) return `<div class="space-y-2.5">${filas}</div><div class="mt-4">${nota}</div>`;
    if (!ctx.esAdmin || ctx.esDueno) return `<div class="space-y-2.5">${filas}</div><p class="text-[11px] text-gray-500 mt-4">La activa el admin de la barbería.</p>`;
    const sinPrecio = !(s.monto > 0);
    return `
      <div class="space-y-2.5">${filas}</div>
      ${s.mpEstado === 'pending' ? '<p class="text-[11px] text-yellow-300 mt-3">Empezaste a suscribirte pero MercadoPago todavía no lo confirmó. Si ya pagaste, esperá unos minutos y volvé a abrir esta pantalla.</p>' : ''}
      <form class="space-y-2.5 mt-5" autocomplete="off">
        ${sinPrecio ? '<p class="text-sm text-yellow-300">Primero cargá el precio del "Corte" en Precios: la suscripción son 2 cortes por mes.</p>' : `
        <label class="block text-[10px] font-bold text-gray-500 uppercase tracking-widest">Mail de tu cuenta de MercadoPago</label>
        <input name="email" type="email" required value="${esc(s.payerEmail || ctx.auth.currentUser?.email || '')}" data-scan="nativo" class="w-full p-3 bg-black/30 border border-gray-700 rounded-xl text-white text-sm outline-none focus:border-white/60">
        <button class="w-full bg-white text-black p-3 rounded-xl font-bold text-sm uppercase tracking-widest disabled:opacity-50">Pagar con MercadoPago</button>`}
        ${nota}
        ${s.estado === 'prueba' || s.estado === 'aviso' ? `<p class="text-[11px] text-gray-500">Si te suscribís ahora, el primer cobro es el ${esc(fecha(s.vence))}, cuando termina la prueba.</p>` : ''}
        <div data-resultado></div>
      </form>`;
}

async function pagar(form) {
    const btn = form.querySelector('button'); const out = form.querySelector('[data-resultado]');
    btn.disabled = true; out.innerHTML = '';
    try {
        const r = await api('suscripcion-pagar', { email: form.elements.email.value.trim() });
        location.href = r.url;   // MercadoPago; al terminar vuelve con ?suscripcion=volver
    } catch (e) {
        out.innerHTML = `<p class="text-sm text-red-400">${esc(e.message)}</p>`;
        btn.disabled = false;
    }
}
