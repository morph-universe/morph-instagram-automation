// Finto server di Meta: stato modificabile dai test, tutte le chiamate registrate.
import { createServer } from 'node:http';

export async function fintoMeta(port = 0) {
  const state = { calls: [], posts: [], comments: {}, follows: false, fail: 0 };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', d => (raw += d));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const path = url.pathname.replace(/^\/v27\.0/, '');
      const body = raw ? JSON.parse(raw) : null;
      state.calls.push({ method: req.method, path, body, auth: req.headers.authorization });
      const send = (data, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      let m;
      if (req.method === 'POST' && path.endsWith('/messages')) {
        if (state.fail > 0) { state.fail--; return send({ error: { code: 2, message: 'errore finto' } }, 500); }
        return send({ message_id: 'm' + state.calls.length });
      }
      if (path.endsWith('/replies') || path.endsWith('/subscribed_apps')) return send({ success: true, id: 'r' });
      if (path.endsWith('/media')) return send({ data: state.posts.map(p => ({ ...p, comments_count: (state.comments[p.id] ?? []).length })) });
      if ((m = /^\/([^/]+)\/comments$/.exec(path))) return send({ data: state.comments[m[1]] ?? [] });
      if (path === '/me/permissions') return send({ data: ['instagram_basic', 'instagram_manage_comments', 'instagram_manage_messages'].map(permission => ({ permission, status: 'granted' })) });
      if (url.searchParams.get('fields') === 'is_user_follow_business') return send({ is_user_follow_business: state.follows });
      if (url.searchParams.get('fields') === 'username') return send({ username: 'officina_prova' });
      send({ error: { message: 'percorso sconosciuto ' + path } }, 404);
    });
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { state, url: `http://127.0.0.1:${server.address().port}/v27.0`, close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) };
}
