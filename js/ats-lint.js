const PLANTILLAS_VALIDAS = new Set([
  'harvard',
  'simple',
  'habilidades',
  'ejecutivo',
  'compacto',
]);

const RE_METRICAS = /(?:\d|\$|€|%|\b(?:clp|usd|docenas|miles|millones|decenas|cientos|millares)\b)/iu;
const RE_METADATA_EXTREMA = /\b(curriculum|curr[ií]culum|vitae|cv|email|e-?mail|tel[eé]fono|celular|m[oó]vil|rut)\b/iu;
const RE_EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/iu;
const RE_RUT = /\b\d{1,2}\.?\d{3}\.?\d{3}-?\d\b/u;
const RE_FUNCION_INICIO = /^\b(responsable de|encargado de|encargarse de|a cargo de|dedicado a|funciones de|tareas de|labores de|gestionar|gestion de|administrar|coordinar|supervisar|atiendo|atendi|realice|realizar|apoye|apoyo a|brinde|mantuve|manejo de|desarrollo de)\b/u;
const RE_SIMBOLO_DECORATIVO = /[★☆✦✧✪✫✬✭✮✯✱✲✳✴✵✶✷✸✹✺✻✼✽✾✿❀❁❂❃❄❅❆❇❈❉❊❋✓✔✗✘❌➔➕➖➗➘➙➚➛➜➝➞➟➠➡➢➣➤❖❗❘❙❚♦♠♣♥♡◆◇◈●○◉◌◎▰▱▮▯▬▭←↑→↓↔↪⇒⇢]/u;
const RE_EMOJI_DECORATIVO = /\p{Extended_Pictographic}/u;
const MAX_DRIFT_COLUMN_SEPARATOR = 4;
const MIN_FILAS_COLUMNAS = 4;

const PALABRAS_METADATA = new Set([
  'curriculum',
  'vitae',
  'cv',
  'email',
  'e-mail',
  'telefono',
  'celular',
  'movil',
  'rut',
]);

const PALABRAS_NO_NOMBRE = new Set([
  'aptitudes',
  'capacidades',
  'certificaciones',
  'contacto',
  'curriculum',
  'datos',
  'educacion',
  'email',
  'experiencia',
  'formacion',
  'habilidades',
  'informacion',
  'laboral',
  'objetivo',
  'perfil',
  'profesional',
  'referencias',
  'resumen',
  'vitae',
]);

const SUGERENCIAS = {
  ventas: 'Aumenté las ventas en [X%] — ¿qué porcentaje? añade el número real',
  equipo: 'Lideré un equipo de [N] personas y [logro medible] — ¿qué tamaño y resultado tuviste?',
  operaciones: 'Mejoré [proceso o indicador] en [X%] — ¿qué resultado medible obtuviste?',
  administracion: 'Optimicé [proceso administrativo] en [X%] o [N] casos — ¿qué dato real puedes añadir?',
  produccion: 'Aumenté la producción en [X%] o [N] unidades — ¿qué resultado real registraste?',
  logistica: 'Reduje [tiempo o costos] en [X%] y despaché [N] pedidos — ¿qué cifras puedes indicar?',
  general: 'Completé [responsabilidad] y logré [resultado medible] — ¿qué cantidad, porcentaje o alcance lograste?',
};

/**
 * Lowercase text, remove accents and collapse whitespace.
 *
 * @param {string} texto
 * @returns {string}
 */
export function normalizar(texto) {
  if (typeof texto !== 'string' || texto.length === 0) return '';

  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tieneLetras(texto) {
  return typeof texto === 'string' && /\p{L}/u.test(texto);
}

function obtenerLineas(texto) {
  return texto
    .split(/\r?\n/u)
    .map((linea) => linea.trim())
    .filter(Boolean);
}

function pareceTelefono(fragmento) {
  const candidatos = fragmento.match(/(?:\+?\d[\d\s().-]{5,}\d)/gu) || [];

  return candidatos.some((candidato) => {
    const digitos = candidato.replace(/\D/gu, '');
    if (digitos.length < 7 || digitos.length > 15) return false;

    const grupos = candidato.match(/\d+/gu) || [];
    if (grupos.length <= 2 && grupos.every((grupo) => grupo.length === 4)) {
      return false;
    }

    return true;
  });
}

function contieneContacto(fragmento) {
  return RE_EMAIL.test(fragmento) || RE_RUT.test(fragmento) || pareceTelefono(fragmento);
}

function pareceNombreCorto(fragmento) {
  const limpio = fragmento.replace(/[,:;|/\\()[\]{}]/gu, ' ').trim();
  const tokens = limpio.split(/\s+/u).filter(Boolean);

  if (tokens.length < 2 || tokens.length > 4) return false;
  if (!tokens.every((token) => /^[\p{L}'’-]+$/u.test(token))) return false;

  const normalizados = tokens.map((token) => normalizar(token));
  if (normalizados.some((token) => PALABRAS_NO_NOMBRE.has(token))) return false;
  if (normalizados.some((token) => ['de', 'del', 'la', 'las', 'los', 'y'].includes(token))) {
    return false;
  }

  return normalizados.every((token) => /^\p{Lu}/u.test(token));
}

function detectarColumnas(lineas) {
  const observaciones = [];

  lineas.forEach((linea, indiceLinea) => {
    const separadores = /\t+| {2,}/gu;
    let coincidencia;

    while ((coincidencia = separadores.exec(linea)) !== null) {
      const posicion = coincidencia.index;
      // La columna izquierda no tiene por qué ocupar un tercio de la línea:
      // en un CV real puede ocupar la mitad. Se exige que el separador esté
      // en la mitad izquierda para no confundirlo con una separación de
      // texto normal.
      if (posicion > 0 && posicion < linea.length / 2) {
        observaciones.push({
          linea: indiceLinea,
          posicion,
          izquierda: linea.slice(0, posicion).trim(),
        });
      }
    }
  });

  if (observaciones.length < MIN_FILAS_COLUMNAS) return false;

  observaciones.sort((a, b) => a.posicion - b.posicion);
  const grupos = [];

  for (const observacion of observaciones) {
    const grupo = grupos[grupos.length - 1];
    const anterior = grupo ? grupo[grupo.length - 1] : null;
    // La deriva se mide contra la observación previa, no contra el inicio
    // del grupo: al extraer texto de un PDF la columna se desplaza poco a
    // poco y un ancla fija lo partiría en grupos distintos.
    if (!anterior || observacion.posicion - anterior.posicion > MAX_DRIFT_COLUMN_SEPARATOR) {
      grupos.push([observacion]);
    } else {
      grupo.push(observacion);
    }
  }

  return grupos.some((grupo) => {
    const lineasDistintas = new Set(grupo.map((observacion) => observacion.linea));
    if (lineasDistintas.size < MIN_FILAS_COLUMNAS) return false;

    const zonas = [...new Set(grupo.map((observacion) => observacion.izquierda))];
    if (zonas.some((zona) => contieneContacto(zona))) return true;

    const nombres = new Set(zonas.filter((zona) => pareceNombreCorto(zona)));
    return nombres.size >= 2;
  });
}

/**
 * ¿La línea parece una tabla?
 *
 * Un solo pipe NO es una tabla: los CVs traen pipes en la línea de
 * contacto ("maria@mail.cl | +56 9 8765 4321"). Una tabla real repite la
 * estructura en varias líneas: por eso se exigen dos o más filas con al
 * menos tres celdas, o dos o más líneas con tabulaciones.
 *
 * @param {string[]} lineas
 * @returns {boolean}
 */
function detectarTablas(lineas) {
  const conTabulaciones = lineas.filter((linea) => linea.includes('\t')).length;
  if (conTabulaciones >= 2) return true;

  const conCeldas = lineas.filter((linea) => linea.split('|').length - 1 >= 2).length;
  return conCeldas >= 2;
}

function esLineaMetadataExtrema(linea) {
  const tokens = linea.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length > 6) return false;

  const tieneContacto = contieneContacto(linea);
  if (!tieneContacto && !RE_METADATA_EXTREMA.test(linea)) return false;
  if (tieneContacto) return true;

  const primera = normalizar(tokens[0]).replace(/[^\p{L}\d-]/gu, '');
  return PALABRAS_METADATA.has(primera);
}

/**
 * ¿Los datos de contacto viven SOLO en el encabezado o en el pie?
 *
 * El problema ATS no es "tener el contacto arriba": es que ese bloque
 * sea lo ÚNICO donde aparecen los datos, porque muchos ATS descartan
 * encabezados y pies. Si el contacto vuelve a aparecer en el cuerpo, no
 * hay nada que advertir.
 *
 * @param {string[]} lineas
 * @returns {boolean}
 */
function detectarEncabezadoPie(lineas) {
  if (lineas.length === 0) return false;

  const conContacto = lineas.filter((linea) => contieneContacto(linea));

  if (conContacto.length === 0) {
    // Sin contacto reconocible solo se acepta la forma "Currículum Vitae"
    // aislada en los extremos.
    const extremas = [...lineas.slice(0, 2), ...lineas.slice(-2)];
    return extremas.some(esLineaMetadataExtrema);
  }

  const indicesContacto = lineas
    .map((linea, indice) => (contieneContacto(linea) ? indice : -1))
    .filter((indice) => indice >= 0);

  const sonExtremos = (indice) => indice < 2 || indice >= lineas.length - 2;

  return indicesContacto.every(sonExtremos);
}

function construirAdvertencia(tipo, titulo, detalle) {
  return { tipo, titulo, detalle };
}

/**
 * Detect CV structures that commonly reduce ATS readability.
 *
 * @param {string} texto
 * @returns {{columnas: boolean, tablas: boolean, encabezadoPie: boolean, simbolosDecorativos: boolean, advertencias: Array<{tipo: string, titulo: string, detalle: string}>}}
 */
export function detectarElementosNoAts(texto) {
  const resultado = {
    columnas: false,
    tablas: false,
    encabezadoPie: false,
    simbolosDecorativos: false,
    advertencias: [],
  };

  if (!tieneLetras(texto)) return resultado;

  const lineas = obtenerLineas(texto);
  if (lineas.length === 0) return resultado;

  resultado.columnas = detectarColumnas(lineas);
  resultado.tablas = detectarTablas(lineas);
  resultado.encabezadoPie = detectarEncabezadoPie(lineas);
  resultado.simbolosDecorativos = RE_SIMBOLO_DECORATIVO.test(texto) || RE_EMOJI_DECORATIVO.test(texto);

  if (resultado.columnas) {
    resultado.advertencias.push(construirAdvertencia(
      'columnas',
      'El CV usa una distribución en dos columnas',
      'Manyos sistemas ATS leen las columnas en un orden incorrecto. Conviene mover el contenido a una sola columna.',
    ));
  }

  if (resultado.tablas) {
    resultado.advertencias.push(construirAdvertencia(
      'tablas',
      'El CV contiene una tabla o tabulaciones',
      'Las tablas pueden ocultar información o cambiar el orden de lectura. Es mejor expresarla como texto y viñetas simples.',
    ));
  }

  if (resultado.encabezadoPie) {
    resultado.advertencias.push(construirAdvertencia(
      'encabezadoPie',
      'Hay datos de encabezado o pie de página',
      'Algunos ATS separan el contacto del resto del CV. Revisa que esos datos también aparezcan en una sección principal.',
    ));
  }

  if (resultado.simbolosDecorativos) {
    resultado.advertencias.push(construirAdvertencia(
      'simbolosDecorativos',
      'El CV contiene símbolos decorativos',
      'Los símbolos como estrellas, casillas o íconos pueden generar ruido. Conviene reemplazarlos por texto claro.',
    ));
  }

  return resultado;
}

function contieneMetrica(frase) {
  if (/\d/u.test(frase)) return true;

  const texto = normalizar(frase);
  return RE_METRICAS.test(texto);
}

function limpiarInicioFrase(frase) {
  return frase
    .trim()
    .replace(/^(?:[-*•▪◦‣●○–—]|\d+[.)])\s+/u, '')
    .trim();
}

function dividirFrases(linea) {
  const segmentos = linea.match(/[^.!?;]+[.!?;]?/gu) || [linea];
  return segmentos.flatMap((segmento) => segmento.split(/\s*[•]\s*/u));
}

function categorizarFrase(frase) {
  const texto = normalizar(frase);

  if (/\b(venta|ventas|comercial|cliente|clientes|atencion)\b/u.test(texto)) {
    return 'ventas';
  }
  if (/\b(equipo|personal|plantilla|talento|capacitacion|liderazgo|supervision)\b/u.test(texto)) {
    return 'equipo';
  }
  if (/\b(logistic|logistica|despacho|bodega|transporte|distribucion|reposicion)\b/u.test(texto)) {
    return 'logistica';
  }
  if (/\b(produccion|fabrica|planta|calidad|mantenimiento|manufactura)\b/u.test(texto)) {
    return 'produccion';
  }
  if (/\b(administracion|administrativo|rrhh|recursos humanos|finanzas|contabilidad|facturacion)\b/u.test(texto)) {
    return 'administracion';
  }
  if (/\b(operacion|operaciones|proceso|procedimiento|mejora continua)\b/u.test(texto)) {
    return 'operaciones';
  }

  return 'general';
}

/**
 * Find responsibility phrases that do not include a measurable result.
 *
 * @param {string} texto
 * @returns {Array<{frase: string, categoria: string, sugerencia: string}>}
 */
export function detectarFrasesSinLogro(texto) {
  if (!tieneLetras(texto)) return [];

  const frases = [];
  const vistas = new Set();

  for (const linea of obtenerLineas(texto)) {
    for (const segmento of dividirFrases(linea)) {
      const frase = limpiarInicioFrase(segmento);
      if (!frase || !tieneLetras(frase)) continue;

      const clave = normalizar(frase);
      if (!clave || vistas.has(clave)) continue;

      if (!RE_FUNCION_INICIO.test(clave)) continue;
      if (contieneMetrica(frase)) continue;

      const categoria = categorizarFrase(frase);
      frases.push({
        frase,
        categoria,
        sugerencia: SUGERENCIAS[categoria],
      });
      vistas.add(clave);
    }
  }

  return frases;
}

function normalizarKeywords(keywords) {
  if (!Array.isArray(keywords)) return [];

  return [...new Set(
    keywords
      .filter((keyword) => typeof keyword === 'string')
      .map((keyword) => normalizar(keyword))
      .filter(Boolean),
  )];
}

function contieneTerminoLiderazgo(keywords) {
  return keywords.some((keyword) => /\b(direccion|gerente|gerencia|lider|liderazgo|jefe|jefatura|supervisor|supervision|estrategia|mandato|equipo)\b/u.test(keyword));
}

function construirSecciones(plantilla, coincidentes) {
  const enfasis = coincidentes.length > 0
    ? ` ${coincidentes.slice(0, 3).join(', ')}`
    : '';

  const seccionesPorPlantilla = {
    simple: [
      ['resumen', `Presenta un perfil breve y fácil de leer${enfasis}.`],
      ['experiencia', 'Destaca las funciones y los resultados en orden cronológico.'],
      ['educacion', 'Ubica la formación y las certificaciones relevantes.'],
      ['habilidades', 'Cierra con habilidades vinculadas a la oferta.'],
    ],
    habilidades: [
      ['resumen', `Aclara el perfil y la orientación${enfasis}.`],
      ['habilidades', `Destaca primero las palabras clave que coinciden con la oferta${enfasis}.`],
      ['experiencia', 'Relaciona cada competencia con resultados del trabajo.'],
      ['educacion', 'Incluye formación y certificaciones pertinentes.'],
    ],
    ejecutivo: [
      ['resumen', 'Resume alcance, liderazgo y contexto en pocas líneas.'],
      ['experiencia', 'Ordena las responsabilidades directivas y sus logros verificables.'],
      ['educacion', 'Resume la formación relevante.'],
      ['habilidades', 'Relaciona las competencias directivas con la oferta.'],
    ],
    compacto: [
      ['resumen', 'Usa una introducción breve y concreta.'],
      ['habilidades', `Agrupa solo las habilidades relevantes${enfasis}.`],
      ['experiencia', 'Conserva las funciones y resultados más importantes.'],
      ['educacion', 'Incluye la formación esencial.'],
    ],
    harvard: [
      ['resumen', 'Presenta el perfil profesional en un párrafo breve.'],
      ['experiencia', 'Desarrolla la trayectoria con funciones y logros verificables.'],
      ['educacion', 'Destaca la formación relacionada con la oferta.'],
      ['habilidades', 'Cierra con habilidades y palabras clave relevantes.'],
    ],
  };

  return seccionesPorPlantilla[plantilla].map(([seccion, motivo]) => ({ seccion, motivo }));
}

/**
 * Recommend one of the backend-supported CV templates.
 *
 * @param {{keywordsOferta?: string[], keywordsPresentes?: string[]}} datos
 * @returns {{plantilla: string, motivo: string, secciones: Array<{seccion: string, motivo: string}>}}
 */
export function sugerirOrdenSecciones(datos) {
  const entrada = datos && typeof datos === 'object' ? datos : {};
  const oferta = normalizarKeywords(entrada.keywordsOferta);
  const presentes = normalizarKeywords(entrada.keywordsPresentes);
  const conjuntoOferta = new Set(oferta);
  const coincidentes = presentes.filter((keyword) => conjuntoOferta.has(keyword));

  let plantilla = 'harvard';
  let motivo;

  if (oferta.length === 0) {
    plantilla = 'simple';
    motivo = 'No hay palabras clave de la oferta para personalizar el orden, por lo que conviene una estructura simple y lineal.';
  } else if (contieneTerminoLiderazgo(oferta) || contieneTerminoLiderazgo(presentes)) {
    plantilla = 'ejecutivo';
    motivo = 'La oferta o el CV priorizan liderazgo y responsabilidades directivas, por lo que una plantilla ejecutiva destaca alcance, gestión y resultados.';
  } else if (coincidentes.length > 0 && coincidentes.length / oferta.length > 0.5) {
    plantilla = 'habilidades';
    motivo = 'La mayoría de las palabras clave relevantes ya aparecen en el CV, por lo que conviene hacerlas visibles al comienzo.';
  } else if (oferta.length >= 10) {
    plantilla = 'compacto';
    motivo = 'La oferta contiene muchas palabras clave, por lo que una plantilla compacta permite destacar lo esencial sin perder claridad.';
  } else {
    motivo = 'El CV tiene coincidencias parciales con la oferta, por lo que una plantilla equilibrada ayuda a mostrar contexto, trayectoria y habilidades.';
  }

  if (!PLANTILLAS_VALIDAS.has(plantilla)) plantilla = 'simple';

  return {
    plantilla,
    motivo,
    secciones: construirSecciones(plantilla, coincidentes),
  };
}

/**
 * Calculate a deterministic FNV-1a fingerprint for normalized CV text.
 *
 * @param {string} texto
 * @returns {string}
 */
export function huellaCv(texto) {
  const bytes = new TextEncoder().encode(normalizar(texto));
  let hash = 0x811c9dc5;

  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }

  return hash.toString(16).padStart(8, '0');
}
