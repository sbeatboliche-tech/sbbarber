// Clasificación de envíos Flex por zona según la localidad del comprador (lo que ML manda en city.name).
// Zona 1 = primer cordón del conurbano, Zona 2 = segundo, Zona 3 = tercero / más lejos. Capital = CABA.
// Si la logística usa otro corte, en recepcionista se cargan localidades por zona y esas mandan sobre esta tabla.

export const norm = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

// Lista DEFINITIVA de la logística (la pasó el dueño el 21/12/2026): CABA = todos los barrios de Capital; el resto,
// por partido y localidad. Lo que no está en su lista pero es del mismo partido quedó en la zona de ese partido.
// La Matanza se parte en norte (Zona 1) y sur (Zona 2): por eso "la matanza" sola no está (decide la localidad).
const TABLA = {
    'Zona 1': [
        // Avellaneda
        'avellaneda', 'pineyro', 'pineiro', 'gerli', 'dock sud', 'sarandi', 'crucecita', 'villa dominico', 'wilde',
        // Hurlingham (en la lista solo Villa Tesei) e Ituzaingó (entero)
        'villa tesei', 'hurlingham', 'william morris', 'ituzaingo', 'villa udaondo',
        // La Matanza norte
        'ramos mejia', 'lomas del mirador', 'san justo', 'la tablada', 'villa madero', 'tapiales', 'ciudad evita', 'aldo bonzi',
        // Lanús
        'lanus', 'valentin alsina', 'monte chingolo', 'remedios de escalada',
        // Lomas de Zamora
        'lomas de zamora', 'budge', 'ingeniero budge', 'banfield', 'turdera', 'temperley', 'llavallol', 'villa fiorito', 'fiorito', 'villa centenario', 'villa albertina',
        // Morón
        'moron', 'villa sarmiento', 'haedo', 'castelar',
        // San Fernando
        'san fernando', 'victoria',
        // San Isidro (la localidad San Isidro va en Zona 2: la logística la cobra así, dicho por el dueño el 29/12/2026)
        'villa adelina', 'boulogne', 'boulogne sur mer', 'martinez', 'acassuso', 'beccar',
        // San Martín
        'general san martin', 'san martin', 'billinghurst', 'loma hermosa', 'villa ballester', 'jose leon suarez', 'villa lynch', 'san andres', 'villa maipu', 'chilavert', 'villa libertad',
        // Tres de Febrero
        'tres de febrero', 'churruca', 'saenz pena', 'villa raffo', 'santos lugares', 'caseros', 'martin coronado', 'ciudad jardin', 'ciudad jardin lomas del palomar',
        'palomar', 'el palomar', 'pablo podesta', 'el libertador', 'ciudadela', 'jose ingenieros', 'villa bosch', 'once de septiembre', '11 de septiembre', 'remedios de escalada de san martin',
        // Vicente López
        'vicente lopez', 'florida', 'villa martelli', 'florida oeste', 'carapachay', 'la lucila', 'olivos', 'munro'
    ],
    'Zona 2': [
        // Almirante Brown
        'almirante brown', 'san jose', 'jose marmol', 'adrogue', 'rafael calzada', 'ministro rivadavia', 'claypole', 'don orione', 'malvinas argentinas almirante brown',
        'burzaco', 'longchamps', 'glew',
        // Berazategui
        'berazategui', 'sourigues', 'pereyra', 'villa espana', 'platanos', 'hudson', 'guillermo hudson', 'ranelagh', 'juan maria gutierrez', 'gutierrez',
        // Esteban Echeverría
        'esteban echeverria', 'nueve de abril', '9 de abril', 'canning', 'el jaguel', 'luis guillon', 'monte grande', 'montegrande',
        // Ezeiza
        'ezeiza', 'la union', 'tristan suarez', 'carlos spegazzini',
        // Florencio Varela
        'florencio varela', 'villa vatteone', 'gobernador costa', 'zeballos', 'santa rosa', 'bosques', 'ingeniero allan',
        // José C. Paz
        'jose c paz',
        // La Matanza sur
        'rafael castillo', 'isidro casanova', 'villa celina', 'gregorio de laferrere', 'laferrere', 'villa luzuriaga', 'gonzalez catan', 'mercado central', 'la salada',
        'virrey del pino', '20 de junio', 'veinte de junio',
        // Malvinas Argentinas
        'malvinas argentinas', 'ingeniero adolfo sourdeaux', 'adolfo sourdeaux', 'ing adolfo sourdeaux', 'ingeniero pablo nogues', 'pablo nogues', 'villa de mayo',
        'area de promocion el triangulo', 'el triangulo', 'grand bourg', 'tortuguitas', 'los polvorines', 'tierras altas',
        // Merlo
        'merlo', 'libertad', 'san antonio de padua', 'padua', 'parque san martin', 'mariano acosta', 'pontevedra',
        // Moreno
        'moreno', 'trujui', 'la reja', 'paso del rey', 'francisco alvarez', 'cuartel v',
        // Quilmes
        'quilmes', 'ezpeleta', 'bernal', 'san francisco solano', 'villa la florida', 'don bosco',
        // San Miguel
        'san miguel', 'campo de mayo', 'bella vista', 'muniz', 'santa maria',
        // San Isidro (solo la localidad; el resto del partido sigue en Zona 1)
        'san isidro',
        // Tigre
        'tigre', 'los troncos del talar', 'troncos del talar', 'ricardo rojas', 'don torcuato', 'general pacheco', 'el talar', 'benavidez', 'dique lujan',
        'rincon de milberg', 'virreyes', 'nordelta'
    ],
    'Zona 3': [
        'escobar', 'belen de escobar', 'del viso', 'pilar', 'pilar sur', 'garin', 'general rodriguez', 'marcos paz', 'la plata', 'city bell', 'gonnet', 'manuel b gonnet',
        'villa elisa', 'tolosa', 'los hornos', 'melchor romero', 'abasto', 'lujan', 'open door', 'zarate', 'campana', 'canuelas', 'san vicente', 'alejandro korn',
        'berisso', 'derqui', 'presidente derqui', 'ensenada', 'guernica', 'presidente peron', 'ingeniero maschwitz', 'maschwitz', 'villa rosa',
        'manuel alberti', 'fatima', 'manzanares', 'la lonja', 'villa astolfi', 'matheu', 'maquinista savio', 'exaltacion de la cruz', 'capilla del senor', 'brandsen', 'coronel brandsen'
    ]
};
const INDICE = new Map();
Object.entries(TABLA).forEach(([zona, lista]) => lista.forEach(l => INDICE.set(norm(l), zona)));

// Busca la localidad exacta y, si no, la más larga que sea el comienzo (ej. "lanus oeste" → "lanus").
function buscar(lugar, mapa) {
    if (!lugar) return null;
    if (mapa.has(lugar)) return mapa.get(lugar);
    let mejor = null, largo = 0;
    for (const [l, zona] of mapa) if (l.length > largo && lugar.startsWith(l + ' ')) { mejor = zona; largo = l.length; }
    return mejor;
}

// zonas = flex_config/zonas.zonas [{ nombre, localidades }]. Devuelve el nombre de zona tal como está configurado.
export function zonaDe(dir, zonas = []) {
    // Cada lugar también sin las iniciales sueltas: ML manda "William C. Morris" y en la tabla está "william morris"
    const lugares = [norm(dir?.city?.name), norm(dir?.neighborhood?.name)].filter(Boolean)
        .flatMap(l => { const sin = l.replace(/\b[a-z]\b/g, ' ').replace(/\s+/g, ' ').trim(); return sin && sin !== l ? [l, sin] : [l]; });
    const cp = String(dir?.zip_code || '').replace(/\D/g, '');

    // 1) Lo que cargó el usuario en cada zona (localidades o códigos postales) manda.
    const propio = new Map();
    zonas.forEach(z => String(z.localidades || '').split(',').map(norm).filter(Boolean).forEach(l => propio.set(l, z.nombre)));
    if (cp && propio.has(cp)) return propio.get(cp);
    for (const l of lugares) { const z = buscar(l, propio); if (z) return z; }

    // 2) Capital, por provincia o por código postal (C1000-C1499)
    const cpNum = Number(cp.slice(0, 4));
    const esCaba = dir?.state?.id === 'AR-C' || /capital federal|ciudad autonoma/.test(norm(dir?.state?.name)) || (cp.length >= 4 && cpNum >= 1000 && cpNum <= 1499);
    if (esCaba) return nombreConfigurado('CABA', zonas);

    // 3) Tabla del conurbano
    for (const l of lugares) { const z = buscar(l, INDICE); if (z) return nombreConfigurado(z, zonas); }
    return 'Sin zona';
}

const clave = n => { const t = norm(n); if (t === 'caba' || t === 'capital' || t === 'capital federal') return 'caba'; const m = /(\d+)\s*$/.exec(t); return m ? 'n' + m[1] : t; };

// Plata de cada envío Flex: lo que paga ML por la zona y lo que cobra la logística. Se cargan en recepcionista →
// Paquetes Flex → Zonas y precios (flex_config/zonas: precio = logística, pagaML = lo que paga ML); si una zona no
// los tiene, valen estos (12/2026). Zonas de ML ↔ las de la logística: CABA = cercanas, Zona 1 = media distancia,
// Zona 2 = lejanas, Zona 3 = muy lejanas.
export const PAGA_ML_FLEX = { caba: 4990, n1: 6990, n2: 8990, n3: 10490 };
export const LOGISTICA_FLEX = { caba: 3850, n1: 4730, n2: 6600, n3: 9130 };
export function tarifaFlex(zona, zonas = []) {
    const k = clave(zona);
    const z = zonas.find(x => clave(x.nombre) === k) || {};
    const pagaML = Number(z.pagaML) > 0 ? Number(z.pagaML) : (PAGA_ML_FLEX[k] ?? null);
    const logistica = Number(z.precio) > 0 ? Number(z.precio) : (LOGISTICA_FLEX[k] ?? null);
    if (pagaML == null || logistica == null) return { zona, pagaML, logistica, diferencia: null };
    return { zona, pagaML, logistica, diferencia: pagaML - logistica };
}

// "Zona 1" se guarda con el nombre que el usuario le haya puesto (ej. "GBA 1", "Zona 1", "Z1").
function nombreConfigurado(base, zonas) {
    const buscada = clave(base);
    return zonas.find(z => clave(z.nombre) === buscada)?.nombre || base;
}
