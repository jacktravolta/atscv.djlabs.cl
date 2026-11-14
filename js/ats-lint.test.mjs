import test from 'node:test';
import assert from 'node:assert/strict';

import * as modulo from './ats-lint.js';
import {
  normalizar,
  detectarElementosNoAts,
  detectarFrasesSinLogro,
  sugerirOrdenSecciones,
  huellaCv,
} from './ats-lint.js';

const PLANTILLAS_VALIDAS = ['harvard', 'simple', 'habilidades', 'ejecutivo', 'compacto'];

test('el módulo exporta exactamente el contrato público acordado', () => {
  assert.deepEqual(
    Object.keys(modulo).sort(),
    [
      'detectarElementosNoAts',
      'detectarFrasesSinLogro',
      'huellaCv',
      'normalizar',
      'sugerirOrdenSecciones',
    ].sort(),
  );
});

test('normalizar baja a minúsculas, quita acentos y colapsa espacios', () => {
  assert.equal(normalizar('  ÁÉÍÓÚ   NOMBRE  '), 'aeiou nombre');
  assert.equal(normalizar('Línea\n\tseparada'), 'linea separada');
  assert.equal(normalizar(null), '');
});

test('un CV limpio de una columna no produce advertencias', () => {
  const cv = `Juan Pérez
Analista de ventas
Resumen profesional con foco en atención al cliente y ventas.
Experiencia
2019 - 2023, Empresa Norte, Analista de ventas.
- Aumenté las ventas en 30% y atendí a 120 clientes.
- Coordiné la operación con un equipo de 8 personas.
- Reduje el tiempo de entrega de 12 a 6 días.
2023 - 2025, Empresa Sur, Analista comercial.
- Generé ingresos por $45.000.000 anuales.
Formación
Técnico en Administración, Instituto Central.
Habilidades
Ventas, atención al cliente, Excel, gestión comercial.`;

  const resultado = detectarElementosNoAts(cv);

  assert.deepEqual(resultado.advertencias, []);
  assert.equal(resultado.columnas, false);
  assert.equal(resultado.tablas, false);
  assert.equal(resultado.encabezadoPie, false);
  assert.equal(resultado.simbolosDecorativos, false);
});

test('detecta dos columnas reales cuando hay contacto en la zona izquierda', () => {
  const cv = `Juan Pérez    Analista de ventas
juan@mail.cl    5 años de experiencia
Juan Pérez    Analista de ventas
juan@mail.cl    5 años de experiencia
Juan Pérez    Analista de ventas`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.columnas, true);
  assert.ok(resultado.advertencias.some((advertencia) => advertencia.tipo === 'columnas'));
});

test('no confunde columnas alineadas sin datos de contacto con dos columnas', () => {
  const cv = `VENTAS    Equipo comercial y ventas del sector
OPERACIONES    Procesos y coordinación de operaciones
PRODUCCIÓN    Control de calidad y producción diaria
LOGÍSTICA    Bodega y distribución de productos
ADMINISTRACIÓN    Facturación y apoyo administrativo`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.columnas, false);
  assert.ok(!resultado.advertencias.some((advertencia) => advertencia.tipo === 'columnas'));
});

test('detecta tablas expresadas con pipes o tabulaciones', () => {
  const conPipes = `Experiencia | Empresa | Periodo
Ventas | Empresa Norte | 2020 - 2024`;
  const conTabs = `Experiencia\tEmpresa\tPeriodo
Ventas\tEmpresa Norte\t2020 - 2024`;

  assert.equal(detectarElementosNoAts(conPipes).tablas, true);
  assert.equal(detectarElementosNoAts(conTabs).tablas, true);
});

test('detecta símbolos decorativos usados como escala de habilidades', () => {
  const resultado = detectarElementosNoAts('Habilidades\nExcel ★★★★\nVentas ★★★');

  assert.equal(resultado.simbolosDecorativos, true);
  assert.ok(resultado.advertencias.some((advertencia) => advertencia.tipo === 'simbolosDecorativos'));
});

test('detecta datos de contacto aislados en las dos primeras líneas', () => {
  const cv = `juan@cl.cl
+56 9 1234 5678
Experiencia
Ventas y atención al cliente.
Formación
Técnico en Administración.`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.encabezadoPie, true);
  assert.ok(resultado.advertencias.some((advertencia) => advertencia.tipo === 'encabezadoPie'));
});

test('no confunde una mención normal de CV ni una letra d con un encabezado o pie', () => {
  const cv = `Juan Pérez
Analista de ventas
Resumen
Profesional con experiencia en ventas y atención al cliente.
Experiencia
Desarrollé procesos de atención al cliente.
Actualicé mi CV y acompañé a 20 clientes.
Formación
Técnico en Administración.
Habilidades
Ventas, Excel y comunicación.`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.encabezadoPie, false);
  assert.ok(!resultado.advertencias.some((advertencia) => advertencia.tipo === 'encabezadoPie'));
});

test('detecta una frase de función sin métrica y propone un marcador, sin inventar cifras', () => {
  const frases = detectarFrasesSinLogro('Responsable de ventas del sector retail');

  assert.equal(frases.length, 1);
  assert.equal(frases[0].frase, 'Responsable de ventas del sector retail');
  assert.equal(frases[0].categoria, 'ventas');
  assert.ok(frases[0].sugerencia.includes('['));
  assert.doesNotMatch(frases[0].sugerencia, /\d+\s*%/u);
});

test('no marca responsabilidades en plural ni frases con cantidades explícitas', () => {
  assert.deepEqual(detectarFrasesSinLogro('Responsables de ventas'), []);
  assert.deepEqual(detectarFrasesSinLogro('Realicé ventas por miles de pesos'), []);
});

test('no marca una frase que ya contiene una métrica', () => {
  const frases = detectarFrasesSinLogro('Aumenté las ventas en 30%');

  assert.equal(frases.length, 0);
});

test('detecta funciones en cualquier lugar del CV', () => {
  const lineas = Array.from({ length: 29 }, (_, indice) => `Experiencia relevante ${indice + 1}.`);
  lineas.push('Responsable de la coordinación de operaciones.');

  const frases = detectarFrasesSinLogro(lineas.join('\n'));

  assert.equal(frases.length, 1);
  assert.match(frases[0].frase, /^Responsable de la coordinación de operaciones/u);
});

test('acepta entradas vacías, nulas o sin letras sin lanzar excepciones', () => {
  assert.deepEqual(detectarElementosNoAts('').advertencias, []);
  assert.deepEqual(detectarElementosNoAts(null).advertencias, []);
  assert.deepEqual(detectarElementosNoAts('123 -- |').advertencias, []);
  assert.deepEqual(detectarFrasesSinLogro(''), []);
  assert.deepEqual(detectarFrasesSinLogro(null), []);
  assert.deepEqual(detectarFrasesSinLogro('123'), []);
});

test('huellaCv es determinista, distingue textos y normaliza acentos', () => {
  assert.equal(huellaCv('Juan Pérez'), huellaCv('Juan Pérez'));
  assert.notEqual(huellaCv('Juan Pérez'), huellaCv('María Gómez'));
  assert.equal(huellaCv('ÁÉÍÓÚ'), huellaCv('aeiou'));
  assert.equal(huellaCv('hello'), '4f9f2cab');
  assert.match(huellaCv('cualquier texto'), /^[a-f0-9]+$/u);
});

test('sugerirOrdenSecciones devuelve siempre una plantilla del catálogo válido', () => {
  const entradas = [
    { keywordsOferta: ['Excel', 'Salesforce', 'Power BI', 'SQL'], keywordsPresentes: ['Excel', 'Salesforce', 'SQL'] },
    { keywordsOferta: ['Dirección de equipo', 'Estrategia'], keywordsPresentes: ['Dirección de equipo'] },
    { keywordsOferta: [], keywordsPresentes: [] },
    { keywordsOferta: ['Ventas'], keywordsPresentes: [] },
    null,
  ];

  for (const entrada of entradas) {
    const resultado = sugerirOrdenSecciones(entrada);
    assert.ok(PLANTILLAS_VALIDAS.includes(resultado.plantilla));
    assert.ok(resultado.motivo.length > 0);
    assert.ok(Array.isArray(resultado.secciones));
  }
});

test('sugerirOrdenSecciones prioriza habilidades cuando coinciden la mayoría', () => {
  const resultado = sugerirOrdenSecciones({
    keywordsOferta: ['Excel', 'Salesforce', 'Power BI', 'SQL', 'Gestión de proyectos'],
    keywordsPresentes: ['Excel', 'Salesforce', 'Power BI', 'SQL'],
  });

  assert.equal(resultado.plantilla, 'habilidades');
  assert.ok(PLANTILLAS_VALIDAS.includes(resultado.plantilla));
});

/* -------------------------------------------------------------------------
 * Regresiones de defectos reales encontrados por verificación adversarial
 * posterior a la primera entrega del módulo.
 * ---------------------------------------------------------------------- */

test('un pipe suelto en la línea de contacto NO es una tabla', () => {
  const cv = `María Fernández Ruiz
Analista de Operaciones
maria.fernandez@ejemplo.cl | +56 9 8765 4321
EXPERIENCIA
- Coordiné el inventario de 3 bodegas con un equipo de 8 personas.
- Reduje los faltantes de stock un 22% en seis meses.
FORMACIÓN
Técnico en Logística, Instituto Profesional.`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.tablas, false, 'un pipe de contacto no puede leerse como tabla');
  assert.ok(!resultado.advertencias.some((advertencia) => advertencia.tipo === 'tablas'));
});

test('detecta dos columnas cuando el separador deriva de a poco', () => {
  const cv = `Juan Pérez           Analista de ventas
juan@mail.cl          5 años de experiencia
+56 9 8765 4321       Sector retail
Santiago, Chile       Español, Inglés
EXPERIENCIA
- Responsable de ventas del sector retail`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.columnas, true);
  assert.ok(resultado.advertencias.some((advertencia) => advertencia.tipo === 'columnas'));
});

test('detecta el contacto cuando vive solo en el encabezado, aunque la línea sea larga', () => {
  const cv = `Juan Pérez | +56 9 8765 4321 | Santiago | Chile | juan@mail.cl | 1990
Analista de ventas
EXPERIENCIA
- Responsable de ventas del sector retail`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.encabezadoPie, true);
  assert.ok(resultado.advertencias.some((advertencia) => advertencia.tipo === 'encabezadoPie'));
});

test('no advierte encabezado si el contacto vuelve a aparecer en el cuerpo', () => {
  const cv = `Juan Pérez | +56 9 8765 4321 | juan@mail.cl
Analista de ventas
EXPERIENCIA
- Responsable de ventas del sector retail
CONTACTO
juan@mail.cl | +56 9 8765 4321
FORMACIÓN
Técnico en Administración, Instituto Central.`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.encabezadoPie, false);
});

test('advierte encabezado si el contacto solo vive en encabezado y pie', () => {
  const cv = `Juan Pérez | +56 9 8765 4321 | juan@mail.cl
Analista de ventas
EXPERIENCIA
- Responsable de ventas del sector retail
CONTACTO
juan@mail.cl | +56 9 8765 4321`;

  const resultado = detectarElementosNoAts(cv);

  assert.equal(resultado.encabezadoPie, true);
});

test('las secciones sugeridas usan solo claves reales del catálogo del backend', () => {
  const clavesValidas = ['resumen', 'habilidades', 'experiencia', 'educacion'];
  const entradas = [
    { keywordsOferta: ['Excel', 'Salesforce', 'Power BI', 'SQL'], keywordsPresentes: ['Excel'] },
    { keywordsOferta: ['gerente', 'liderazgo', 'equipo'], keywordsPresentes: ['liderazgo'] },
    { keywordsOferta: [], keywordsPresentes: [] },
    { keywordsOferta: ['ventas', 'atención', 'clientes', 'comercial'], keywordsPresentes: [] },
  ];

  for (const entrada of entradas) {
    const resultado = sugerirOrdenSecciones(entrada);
    for (const seccion of resultado.secciones) {
      assert.ok(
        clavesValidas.includes(seccion.seccion),
        `la sección "${seccion.seccion}" no existe en AtsCatalog`,
      );
    }
  }
});
