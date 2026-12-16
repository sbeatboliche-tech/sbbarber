// Arma tienda/hop-puntos.json con los puntos HOP donde se puede retirar un envío (para elegir el punto
// dentro del checkout de la tienda, sin ir a hopenvios.com.ar). La lista sale de la misma página pública
// "Conocé los puntos HOP" (viene entera en __NEXT_DATA__). Puntos nuevos o cerrados: volver a correrlo.
//   node scripts/hop-puntos.mjs            (baja la página)
//   node scripts/hop-puntos.mjs page.html  (usa una copia ya bajada)
// Formato: { actualizado, puntos: [[codigo, nombre, direccion, cp, lat, lng, horario], ...] }
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const URL_PUNTOS = 'https://hopenvios.com.ar/conoce-los-puntos-hop';
const SALIDA = fileURLToPath(new URL('../tienda/hop-puntos.json', import.meta.url));
const DIAS = ['', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

const html = process.argv[2]
    ? readFileSync(process.argv[2], 'utf8')
    : await (await fetch(URL_PUNTOS, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
if (!m) throw new Error('No encontré __NEXT_DATA__ en la página de HOP (¿cambió el sitio?)');
const pickup = JSON.parse(m[1]).props?.pageProps?.points?.pickup;
if (!Array.isArray(pickup) || pickup.length < 500) throw new Error('La lista de puntos vino vacía o muy corta');

const hora = h => String(h || '').slice(0, 5);
// "Lun–Vie 09:00–13:00 / 16:00–20:00 · Sáb 09:00–13:00": junta los días seguidos con el mismo horario
function horario(schedules) {
    const porDia = {};
    for (const s of schedules || []) {
        if (s.deleted_at) continue;
        (porDia[s.day_code] ||= []).push([hora(s.hour_from), hora(s.hour_to)]);
    }
    const textos = [];
    for (let d = 1; d <= 7; d++) {
        const r = (porDia[d] || []).sort((a, b) => a[0].localeCompare(b[0])).map(([a, b]) => `${a}–${b}`).join(' / ');
        textos.push(r);
    }
    const tramos = [];
    for (let d = 1; d <= 7; d++) {
        const t = textos[d - 1];
        if (!t) continue;
        const ult = tramos[tramos.length - 1];
        if (ult && ult.t === t && ult.hasta === d - 1) ult.hasta = d;
        else tramos.push({ desde: d, hasta: d, t });
    }
    return tramos.map(x => `${DIAS[x.desde]}${x.hasta > x.desde ? '–' + DIAS[x.hasta] : ''} ${x.t}`).join(' · ');
}

const puntos = pickup
    .filter(p => p.allow_deliveries && Number.isFinite(+p.lat) && Number.isFinite(+p.lng))
    .map(p => [
        String(p.agency_code || ''),
        String(p.name || '').trim(),
        String(p.full_address || '').trim(),
        String(p.zip_code || '').trim(),
        Math.round(+p.lat * 1e5) / 1e5,
        Math.round(+p.lng * 1e5) / 1e5,
        horario(p.schedules)
    ]);

writeFileSync(SALIDA, JSON.stringify({ actualizado: new Date().toISOString().slice(0, 10), puntos }));
console.log(`${puntos.length} puntos HOP → ${SALIDA}`);
