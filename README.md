# CV ATS Match — front

Front del producto **CV ATS MATCH** (corazón `atscv`). Analiza tu CV contra
una oferta de empleo y te dice, con calma, qué palabras clave ya tienes y
cuáles te faltan.

No es el producto legal: el chat y el RAG de leyes siguen disponibles en el
panel, pero la primera tarjeta es el analizador.

## Rutas

| Ruta | Qué es |
|---|---|
| `/` | Landing del producto (inicio, cómo funciona, qué ofrece, CTA) |
| `/app.html` | Panel del usuario: el analizador como **primera tarjeta**, chat, billetera, archivos |

El analizador vive en el panel como primera tarjeta y usa el módulo
(`js/cv-ats.js`): el modal de vista previa, las gráficas, la animación de
carga, el bloque de URL y el colapso de la sección de adjuntos se comportan
de forma consistente dentro del panel.

## Cómo correrlo en local

```bash
# front (desde este directorio)
python3 serve_front.py 8002 .        # o: python3 -m http.server 8002

# API (corazón atscv), en api-independent/
php -S 127.0.0.1:8086 -t public bin/dev-router.php
```

El front llama a la API con `window.API(ruta)`, que usa `window.__API_BASE__`
(`api-config.js`). En producción apunta al dominio `https://api.djlabs.cl`;
en local se puede apuntar a `http://127.0.0.1:8086` con `?api=` (sólo
funciona en `localhost`).

> El API es multi-corazón: el heart (`atscv`) viaja en cada llamada
> heart-scoped (body `heart`, query `heart` o header `X-Heart-Id`). Una
> llamada autenticada sin heart devuelve `HEART_REQUIRED` en vez de cobrar la
> billetera de otro corazón.

### Caché

`serve_front.py` envía `Cache-Control: no-cache` a propósito: sin él, el
edge de Cloudflare guarda el HTML/JS por horas (o meses para los `.js`) y
sigue sirviendo un front viejo — un `api-config.js` apuntando a un origen
muerto deja el chat sin conexión. Con `no-cache` el edge revalida siempre.

## Las dos tarjetas de entrada (idénticas por diseño)

**Tu CV** y **La oferta** tienen la misma forma, sólo cambia el propósito:

1. **Bloque de link** — pegas la URL y el servicio la lee:
   - un **PDF o un Word** viaja como archivo y se carga **igual que un
     adjunto** (mismo lector, misma barra de progreso, mismos mensajes);
   - una **página web** viaja como texto.
   - `Enter` también lee, y un link sin `https://` funciona igual.
2. **Pestañas** — `Pegar texto` (editable) y `Subir archivo`.
3. **Nota** — "Se usará lo último que hayas agregado".

Lo que agregues al final es lo que se usa.

### La sección de adjuntos se minimiza sola

Cuando el informe aparece, la sección de adjuntos se pliega (0fr) para
dejarle el lugar al informe. El botón **Ocultar / Mostrar adjuntos** está
siempre a mano y nada se pierde: el texto y los archivos siguen cargados.

## El chat: varias conversaciones y voz de lectura

- **Varias conversaciones**: la barra lateral lista tus conversaciones con su
  última actividad, "Nueva conversación" abre un hilo limpio y cada hilo
  conserva su propio historial. Cambiar de hilo no borra nada.
- **Voz de lectura**: el switch "Voz de lectura" de la cabecera del chat hace
  que cada respuesta se lea sola; el ícono de escucha de cualquier mensaje
  (también de mensajes antigos) la lee cuando quieras.
- **La locución es una operación pagada**: se cobran los créditos de la tarifa
  vigente antes de leer (base + tokens) y el saldo se actualiza al momento. Con
  el switch apagado solo se cobra cuando pides escuchar un mensaje.
- El audio lo reproduce el navegador (Web Speech API), no el servidor: por eso
  solo funciona en `localhost` o en un sitio servido con HTTPS.

## Sistema visual (tokens, tipografías y build)

- **Color de acento**: lo declara el markup (`data-skin="indigo"` en
  `index.html` y `app.html`). La respuesta de
  `GET /ui/theme?heart=atscv` ya **no** repinta la página: queda en
  `window.__HEART_THEME__` para el panel. El visitante elige sólo día o
  noche, y esa preferencia (`aj:tema`) se aplica **antes del primer paint**
  en las dos superficies.
- **Tipografías**: Newsreader (display) y Public Sans (body) están
  autoalojadas en `fonts/` (subconjunto latin, woff2 variable) y se
  declaran con `@font-face` en `css/tokens.css`. La CSP (`font-src 'self'
  data:`) no permite pedirlas a un tercero en runtime: por eso se sirven
  desde este mismo origen.
- **`css/tailwind.css` es un artefacto generado**: no se edita a mano. Se
  reconstruye con `npm run build:css` (Tailwind 3.4.19; con esa versión el
  rebuild reproduce el archivo versionado byte a byte). Los cortes de ancho
  que necesita el header (`nav-desktop` / `nav-mobile`) viven en
  `css/tokens.css`, para no depender de ese artefacto.

## Contrato con la API

```text
POST /v1/cv-ats/match          { cv_texto, oferta_texto, idempotency_key? }
POST /v1/cv-ats/generar-adaptado { operacion?, perfil?, oferta?, brecha?, plantilla, tipo?, idempotency_key? }
POST /v1/cv-ats/desde-url      { url }        -> { tipo: 'texto' | 'archivo', ... }
GET  /v1/cv-ats/documentos/{id}                -> bytes (DOCX / PDF)
```

`POST /v1/cv-ats/desde-url` **no cobra**: leer un link no gasta créditos ni
tokens y tiene su propio cupo (`atscv_url`, 30/hora), separado del de los
análisis (`atscv_match`, 10/hora).

Las respuestas son `{success, data}` o `{success:false, error:{code, message}}`
(401 / 402 / 403 / 429 / 502). Los `docx_url` y `pdf_url` son relativos: hay
que prefijarlos con `window.API(url)`.

## Publicar dentro de la API (servidor único)

```bash
cd api.djlabs.cl
bash scripts/publish-atscv-front.sh --dry-run   # ver qué cambiaría
bash scripts/publish-atscv-front.sh             # copiar + verificar
```

Copia el front a `api.djlabs.cl/public/atscv/` y verifica que `/atscv/`,
`/atscv/app.html` y `/atscv/js/cv-ats.js` respondan 200.
El front es autocontenido (rutas relativas), así que funciona desde
cualquier subdirectorio sin tocar `public/js/` de otros productos.

## Notas

- Los créditos se muestran **siempre** en el header y se actualizan en vivo
  (`wallet:balance-updated`).
- La sección **Tus análisis** está oculta a propósito.
- El puntaje generado nunca pasa de **97**: un 100% se lee como automático.
