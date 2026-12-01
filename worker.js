// Cloudflare Worker entry for the ATSCV front.
//
// The repository root is the site (see wrangler.jsonc): the Worker owns the
// canonical URLs and the asset binding serves the files. The headers (CSP,
// HSTS, permissions) come from _headers, which the assets layer applies to
// every response it produces.
//
// Canonical URLs: the landing lives at /, the panel at /app, the password and
// verification pages at /contrasena and /verificar. The .html file redirects
// to the canonical path with a 307 (query string included) so the old links
// keep working, and unknown paths stay a 404: the landing and the panel are
// separate documents, there is no SPA fallback.

// Page name (without extension) -> the HTML file that serves it.
const PAGES = ['app', 'contrasena', 'verificar'];

// Same origin, canonical path, same query string: the ?api= override the
// panel uses has to survive the redirect.
function canonical(url, pathname) {
  const target = new URL(url.toString());
  target.pathname = pathname;
  return target.toString();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // The landing document is index.html, but its canonical URL is /.
    if (path === '/index.html') {
      return Response.redirect(canonical(url, '/'), 307);
    }
    if (path === '/') {
      return env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
    }

    for (const page of PAGES) {
      // /app.html -> 307 /app (the query string is preserved).
      if (path === `/${page}.html`) {
        return Response.redirect(canonical(url, `/${page}`), 307);
      }
      // /app -> the /app.html asset, served under the canonical URL.
      if (path === `/${page}`) {
        return env.ASSETS.fetch(new Request(new URL(`/${page}.html`, url), request));
      }
    }

    return env.ASSETS.fetch(request);
  },
};
