// Serve the AdminJS panel only on its own subdomain (ADMIN_HOST). Unset = no restriction.
// The decision uses the raw Host header (never X-Forwarded-Host, which a client can spoof)
// and a normalised path (so encoded / doubled-slash / cased variants cannot slip past).
const isAdminPath = (url) => {
  let path = String(url || '').split(/[?#]/, 1)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    return true; // malformed encoding: treat as an admin path
  }
  path = path.replace(/\/{2,}/g, '/').toLowerCase();
  return path === '/admin' || path.startsWith('/admin/');
};

export const registerAdminHost = (app, adminHost) => {
  const wanted = (adminHost || '').trim().toLowerCase();
  if (!wanted) return;
  app.addHook('onRequest', async (request, reply) => {
    const host = String(request.raw.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (host === wanted) {
      if (request.url === '/') return reply.redirect('/admin', 302);
      return;
    }
    const routeUrl = String(request.routeOptions?.url || '').toLowerCase();
    if (isAdminPath(request.url) || routeUrl === '/admin' || routeUrl.startsWith('/admin/')) {
      return reply.code(404).send({ status: 404, title: 'Not Found' });
    }
  });
};
