// Serve the AdminJS panel only on its own subdomain (ADMIN_HOST). Unset = no restriction.
const isAdminPath = (url) => /^\/admin(?:[/?#]|$)/.test(url);

export const registerAdminHost = (app, adminHost) => {
  const wanted = (adminHost || '').trim().toLowerCase();
  if (!wanted) return;
  app.addHook('onRequest', async (request, reply) => {
    const host = String(request.hostname || '').toLowerCase().replace(/:\d+$/, '');
    if (host === wanted) {
      if (request.url === '/') return reply.redirect('/admin', 302);
      return;
    }
    if (isAdminPath(request.url)) return reply.code(404).send({ status: 404, title: 'Not Found' });
  });
};
