// Morph Instagram Automation: risponde ai commenti Instagram con un messaggio privato. Un solo Cloudflare Worker.
// Collegamenti: DB (D1), KV (PDF), PANEL_PASSWORD (segreto). Timer: ogni 5 minuti.
const API = 'https://graph.facebook.com/v27.0';
const RETRY = 5 * 60 * 1000; // 5 minuti, poi ogni volta il doppio
const DAY = 86400000;
const PUBLIC = ['Ti ho scritto in privato 📩', 'Fatto, controlla i messaggi privati 😉', 'Ti ho mandato un messaggio in privato ✨'];
const PERMS = ['instagram_basic', 'instagram_manage_comments', 'instagram_manage_messages'];

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS materials (id INTEGER PRIMARY KEY AUTOINCREMENT, norm TEXT UNIQUE, word TEXT, title TEXT, link TEXT, pdf TEXT, message TEXT, ask INTEGER, nextpost INTEGER, created INTEGER)',
  'CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, caption TEXT, permalink TEXT, thumb TEXT, ts INTEGER, comments_count INTEGER, seen INTEGER DEFAULT -1, cursor TEXT, mat INTEGER, active INTEGER DEFAULT 0, since INTEGER, isnew INTEGER, manual INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, post TEXT, uid TEXT, username TEXT, text TEXT, ts INTEGER, status TEXT, checked INTEGER DEFAULT 0, mat INTEGER, job TEXT, next INTEGER, tries INTEGER DEFAULT 0, pubnext INTEGER, pubtries INTEGER DEFAULT 0, sent INTEGER DEFAULT 0, delivered INTEGER DEFAULT 0, toid TEXT, click INTEGER, erased INTEGER DEFAULT 0, err TEXT)',
  'CREATE TABLE IF NOT EXISTS events (mid TEXT PRIMARY KEY, ts INTEGER)'
];

const q = (env, sql, ...a) => { const s = env.DB.prepare(sql); return a.length ? s.bind(...a) : s; };
const all = async (env, sql, ...a) => (await q(env, sql, ...a).all()).results;
const get = async (env, k) => (await q(env, 'SELECT v FROM settings WHERE k=?', k).first())?.v ?? null;
const set = (env, k, v) => q(env, 'INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v)).run();
const json = (o, status = 200, headers = {}) => Response.json(o, { status, headers });
const html = (s, status = 200) => new Response(s, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' } });

// --- cifratura e firme ---
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const random = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, typeof data === 'string' ? enc.encode(data) : data));
}
function same(a, b) {
  let d = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function aesKey(env) {
  const h = await crypto.subtle.digest('SHA-256', enc.encode('enc:' + env.PANEL_PASSWORD));
  return crypto.subtle.importKey('raw', h, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function encrypt(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const c = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), enc.encode(text));
  return hex(iv) + hex(c);
}
async function decrypt(env, s) {
  const b = new Uint8Array(s.match(/../g).map(x => parseInt(x, 16)));
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, await aesKey(env), b.slice(12)));
}
async function config(env) {
  const s = Object.fromEntries((await all(env, 'SELECT k,v FROM settings')).map(r => [r.k, r.v]));
  const c = { s, ig: s.ig ?? null, user: s.user ?? null, bad: false };
  for (const k of ['token', 'secret']) {
    try { c[k] = s[k] ? await decrypt(env, s[k]) : null; } catch { c[k] = null; c.bad = true; }
  }
  return c;
}

async function meta(c, path, body) {
  const r = await fetch(API + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + c.token, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error?.message || 'Meta ha risposto ' + r.status);
  return j;
}

// --- parole chiave ---
const norm = s => (String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).join(' ');
function near(a, b) { // al massimo una lettera sbagliata, in più o in meno
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const x = a.length >= b.length ? 1 : 0, y = b.length >= a.length ? 1 : 0;
  return a === b || a.slice(i + x) === b.slice(i + y);
}
function hasWord(text, word) {
  const t = norm(text).split(' '), n = word.split(' ').length;
  return t.some((_, i) => {
    const s = t.slice(i, i + n).join(' ');
    return s === word || (word.length >= 5 && near(s, word));
  });
}
function invites(caption, word) {
  const c = ' ' + norm(caption) + ' ';
  return new RegExp(' commenta(te)? (con )?(la parola )?' + word + ' ').test(c) ||
    new RegExp(' scriv(i|ete) (la parola )?' + word + ' (qui )?(sotto )?nei commenti ').test(c);
}

// --- post e commenti ---
async function syncPosts(env, c) {
  const data = (await meta(c, '/' + c.ig + '/media?fields=id,caption,media_product_type,permalink,thumbnail_url,media_url,comments_count,timestamp&limit=50')).data || [];
  let first = Number(c.s.first_read);
  if (!first) { first = Date.now(); await set(env, 'first_read', first); }
  if (!data.length) return;
  // una sola query per tutti i post: ogni chiamata al database consuma CPU
  const rows = data.map(p => {
    const ts = Date.parse(p.timestamp), isNew = ts > first ? 1 : 0;
    return [p.id, p.caption || '', p.permalink || '', p.thumbnail_url || p.media_url || '', ts, p.comments_count || 0, isNew ? 0 : first, isNew];
  });
  await q(env, "INSERT INTO posts(id,caption,permalink,thumb,ts,comments_count,since,isnew) SELECT value->>0,value->>1,value->>2,value->>3,value->>4,value->>5,value->>6,value->>7 FROM json_each(?) WHERE 1 ON CONFLICT(id) DO UPDATE SET caption=excluded.caption, permalink=excluded.permalink, thumb=excluded.thumb, comments_count=excluded.comments_count", JSON.stringify(rows)).run();
  // le caption si riesaminano solo quando cambiano o arriva un post nuovo
  const key = JSON.stringify(rows.map(x => [x[0], x[1].length]));
  if (key === c.s.posts_key) return;
  await linkPosts(env);
  await set(env, 'posts_key', key);
}
async function linkPosts(env) {
  const mats = await all(env, 'SELECT * FROM materials');
  if (!mats.length) return;
  const free = await all(env, 'SELECT id,caption,ts,isnew FROM posts WHERE mat IS NULL AND manual=0 ORDER BY ts LIMIT 100');
  const link = async (p, m) => {
    p.done = true;
    await q(env, 'UPDATE posts SET mat=?, active=1, seen=-1 WHERE id=?', m.id, p.id).run();
    if (p.isnew && m.nextpost && p.ts >= m.created - 1000) {
      m.nextpost = 0;
      await q(env, 'UPDATE materials SET nextpost=0 WHERE id=?', m.id).run();
    }
  };
  for (const p of free) {
    const m = mats.find(m => invites(p.caption, m.norm));
    if (m) await link(p, m);
  }
  for (const m of mats.filter(m => m.nextpost)) {
    const p = free.find(p => !p.done && p.isnew && p.ts >= m.created - 1000);
    if (p) await link(p, m);
  }
}
async function register(env, c, list) {
  const rows = list.filter(x => x.id && x.uid !== c.ig && !(c.user && x.username === c.user));
  if (!rows.length) return 0;
  const res = await env.DB.batch(rows.map(x => q(env, "INSERT OR IGNORE INTO comments(id,post,uid,username,text,ts,status) VALUES(?,?,?,?,?,?,'letto')",
    x.id, x.post, x.uid || '', x.username || '', x.text || '', x.ts)));
  return res.reduce((n, r) => n + r.meta.changes, 0);
}
async function readPage(env, c, post, cursor) {
  const j = await meta(c, '/' + post + '/comments?fields=id,text,username,from,timestamp&limit=50' + (cursor ? '&after=' + encodeURIComponent(cursor) : ''));
  const list = (j.data || []).map(x => ({ id: x.id, post, uid: x.from?.id, username: x.from?.username || x.username, text: x.text, ts: Date.parse(x.timestamp) }));
  return { fresh: await register(env, c, list), oldest: Math.min(...list.map(x => x.ts)), next: list.length ? j.paging?.cursors?.after : null };
}
async function readComments(env, c) {
  let budget = 10;
  const posts = await all(env, 'SELECT * FROM posts WHERE active=1 AND (comments_count!=seen OR cursor IS NOT NULL) ORDER BY ts DESC LIMIT 50');
  for (const p of posts) {
    let cursor = p.cursor, done = false;
    try {
      while (budget > 0 && !done) {
        budget--;
        const r = await readPage(env, c, p.id, cursor);
        done = !r.next || !r.fresh || r.oldest < Math.max(p.since, Date.now() - 7 * DAY);
        cursor = done ? null : r.next;
      }
    } catch (e) { await set(env, 'read_error', e.message); continue; }
    // dopo una ripresa da metà si rilegge una volta dall'inizio
    await q(env, 'UPDATE posts SET cursor=?, seen=? WHERE id=?', cursor, done && !p.cursor ? p.comments_count : -1, p.id).run();
  }
}
async function evaluate(env) {
  const rows = await all(env, 'SELECT c.id, c.text, c.ts, p.since, p.mat, m.norm FROM comments c JOIN posts p ON p.id=c.post JOIN materials m ON m.id=p.mat WHERE c.checked=0 AND p.active=1 ORDER BY c.ts LIMIT 200');
  if (!rows.length) return;
  await env.DB.batch(rows.map(r => {
    const old = r.ts < Math.max(r.since, Date.now() - 7 * DAY), hit = !old && hasWord(r.text, r.norm);
    return q(env, 'UPDATE comments SET checked=1, status=?, mat=?, job=?, next=0 WHERE id=? AND checked=0',
      old ? 'troppo vecchio' : hit ? 'da inviare' : 'senza parola', r.mat, hit ? 'dm' : null, r.id);
  }));
}

// --- invii ---
const button = (text, id) => ({ text, quick_replies: [{ content_type: 'text', title: 'Mandami il link', payload: 'LINK:' + id }] });
async function send(env, c, id) {
  let now = Date.now(), pub = false;
  // prenotazione: solo chi riesce a spostare "next" spedisce
  const [claim, mat] = await env.DB.batch([
    q(env, 'UPDATE comments SET next=? WHERE id=? AND job IS NOT NULL AND next<=? RETURNING *', now + RETRY, id, now),
    q(env, 'SELECT m.* FROM materials m JOIN comments c ON c.mat=m.id WHERE c.id=?', id)
  ]);
  let r = claim.results[0];
  if (r) {
    try {
      const m = mat.results[0], late = now > (r.job === 'dm' ? r.ts + 7 * DAY : r.click + DAY);
      if (!m || late) {
        await q(env, 'UPDATE comments SET job=NULL, status=? WHERE id=?', late ? 'scaduto' : 'materiale eliminato', id).run();
      } else {
        const url = m.pdf ? c.s.origin + '/pdf/' + m.pdf : m.link;
        if (r.job === 'dm') {
          const message = m.ask
            ? button(m.message || 'Ciao! Ho qui per te "' + m.title + '". Premi il pulsante qui sotto per riceverlo.', id)
            : { text: (m.message || m.title) + '\n' + url };
          await meta(c, '/' + c.ig + '/messages', { recipient: { comment_id: id }, message });
          // la risposta pubblica è già prenotata qui: se il giro si interrompe, la riprende il prossimo
          await q(env, 'UPDATE comments SET job=NULL, sent=1, delivered=?, status=?, err=NULL, pubnext=? WHERE id=?', m.ask ? 0 : 1, m.ask ? 'messaggio inviato' : 'link consegnato', Date.now() + RETRY, id).run();
          pub = true;
        } else {
          const follows = !m.ask || (await meta(c, '/' + r.toid + '?fields=is_user_follow_business')).is_user_follow_business;
          const message = follows ? { text: m.title + '\n' + url } : button('Per riceverlo seguimi, poi premi di nuovo il pulsante', id);
          await meta(c, '/' + c.ig + '/messages', { recipient: { id: r.toid }, messaging_type: 'RESPONSE', message });
          await q(env, 'UPDATE comments SET job=CASE WHEN click=? THEN NULL ELSE job END, delivered=MAX(delivered,?), status=?, err=NULL WHERE id=?',
            r.click, follows ? 1 : 0, follows ? 'link consegnato' : 'non ti segue ancora', id).run();
        }
      }
    } catch (e) {
      const wait = now + RETRY * 2 ** r.tries, give = wait > (r.job === 'dm' ? r.ts + 7 * DAY : r.click + DAY);
      await q(env, 'UPDATE comments SET job=CASE WHEN ? THEN NULL ELSE job END, next=?, tries=tries+1, status=?, err=? WHERE id=? AND erased=0',
        give ? 1 : 0, wait, give ? 'non riuscito' : 'errore, riprovo', e.message, id).run();
    }
  } else {
    r = await q(env, 'UPDATE comments SET pubnext=? WHERE id=? AND pubnext<=? RETURNING *', now + RETRY, id, now).first();
    pub = !!r;
  }
  if (!pub) return;
  now = Date.now();
  try {
    await meta(c, '/' + id + '/replies', { message: PUBLIC[Math.floor(Math.random() * PUBLIC.length)] });
    await q(env, 'UPDATE comments SET pubnext=NULL WHERE id=?', id).run();
  } catch (e) {
    const wait = now + RETRY * 2 ** r.pubtries;
    await q(env, 'UPDATE comments SET pubnext=?, pubtries=pubtries+1, err=? WHERE id=? AND erased=0', wait > r.ts + 7 * DAY ? null : wait, 'Risposta pubblica: ' + e.message, id).run();
  }
}

async function cron(env) {
  const now = Date.now(), c = await config(env), jobs = [q(env, "INSERT INTO settings(k,v) VALUES('last_cron',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(now))];
  if (now - (Number(c.s.last_clean) || 0) > DAY) jobs.push(
    q(env, "UPDATE comments SET uid='', username='', text='', toid=NULL, job=NULL, pubnext=NULL, checked=1, erased=1 WHERE ts<? AND erased=0", now - 90 * DAY),
    q(env, 'DELETE FROM events WHERE ts<?', now - 8 * DAY),
    q(env, "INSERT INTO settings(k,v) VALUES('last_clean',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(now)));
  await env.DB.batch(jobs);
  if (!c.ig || !c.token) return;
  try { await syncPosts(env, c); } catch (e) { await set(env, 'read_error', e.message); }
  await readComments(env, c);
  await evaluate(env);
  const due = await all(env, 'SELECT id FROM comments WHERE (job IS NOT NULL AND next<=?) OR (pubnext IS NOT NULL AND pubnext<=?) ORDER BY ts LIMIT 15', now, now);
  for (const r of due) await send(env, c, r.id);
}

async function webhook(env, c, body) {
  const ids = [];
  for (const e of body.entry || []) {
    for (const ch of e.changes || []) {
      const v = ch.value || {}, id = v.id || v.comment_id;
      if (ch.field !== 'comments' || !id || !v.media?.id || v.from?.id === c.ig) continue;
      await register(env, c, [{ id, post: v.media.id, uid: v.from?.id, username: v.from?.username, text: v.text, ts: Date.now() }]);
      if (!await q(env, 'SELECT 1 AS x FROM posts WHERE id=?', v.media.id).first()) await syncPosts(env, c).catch(() => {});
      ids.push(id);
    }
    for (const m of e.messaging || []) {
      const p = m.message?.quick_reply?.payload;
      if (m.message?.is_echo || !p?.startsWith('LINK:') || !m.message.mid || !m.sender?.id) continue;
      if (!(await q(env, 'INSERT OR IGNORE INTO events(mid,ts) VALUES(?,?)', m.message.mid, Date.now()).run()).meta.changes) continue;
      const id = p.slice(5);
      await q(env, "UPDATE comments SET job='link', toid=?, click=?, next=0, tries=0 WHERE id=? AND erased=0 AND sent=1", m.sender.id, Date.now(), id).run();
      ids.push(id);
    }
  }
  await evaluate(env);
  for (const id of ids.slice(0, 15)) await send(env, c, id);
}

// --- pannello: API ---
async function logged(env, req) {
  const [, exp, sig] = (req.headers.get('cookie') || '').match(/(?:^|; )s=(\d+)\.([0-9a-f]+)/) || [];
  return !!exp && Number(exp) > Date.now() && same(sig, await hmac('cookie:' + env.PANEL_PASSWORD, exp));
}
async function connect(env, b) {
  const ig = String(b.ig || '').trim();
  if (ig) {
    if (!/^\d+$/.test(ig)) return [{ ok: false, text: 'ID account non valido: sono solo numeri.' }];
    await set(env, 'ig', ig);
  }
  for (const k of ['name', 'email']) if (String(b[k] || '').trim()) await set(env, 'owner_' + k, String(b[k]).trim().slice(0, 120));
  for (const k of ['token', 'secret']) if (String(b[k] || '').trim()) await set(env, k, await encrypt(env, String(b[k]).trim()));
  const c = await config(env), out = [];
  if (!c.ig || !c.token || !c.secret) return [{ ok: false, text: 'Compila ID account, token e app secret, poi salva di nuovo.' }];
  const check = async (okText, fix, fn) => {
    try { const extra = await fn(); out.push({ ok: true, text: okText + (extra || '') }); }
    catch (e) { out.push({ ok: false, text: fix + ' (' + e.message + ')' }); }
  };
  await check('Pagina privacy completa', 'Scrivi nome ed email e salva di nuovo: Meta vuole una pagina privacy.', async () => {
    if (!c.s.owner_name || !c.s.owner_email) throw new Error('mancano nome o email');
  });
  await check('Il token funziona: @', 'Token o ID account non accettati: rigenera il token su Meta e controlla l\'ID.', async () => {
    c.user = (await meta(c, '/' + c.ig + '?fields=username')).username;
    await set(env, 'user', c.user);
    return c.user;
  });
  await check('Permessi presenti', 'Permessi mancanti: rigenera il token su Meta spuntandoli', async () => {
    const got = (await meta(c, '/me/permissions')).data.filter(p => p.status === 'granted').map(p => p.permission);
    const missing = PERMS.filter(p => !got.includes(p));
    if (missing.length) throw new Error(missing.join(', '));
  });
  await check('Account iscritto alle notifiche', 'Iscrizione non riuscita: controlla i permessi e riprova.', async () => {
    await meta(c, '/' + c.ig + '/subscribed_apps?subscribed_fields=comments,messages', {});
  });
  await check('Post letti', 'Non riesco a leggere i post: controlla token e permessi.', () => syncPosts(env, c));
  return out;
}

async function api(env, req, url) {
  const path = url.pathname.slice(5), post = req.method === 'POST';
  if (path === 'entra' && post) {
    const b = await req.json().catch(() => ({})), key = env.PANEL_PASSWORD;
    if (!same(await hmac(key, String(b.password || '')), await hmac(key, key))) return json({ error: 'Password sbagliata' }, 401);
    const exp = Date.now() + 30 * DAY;
    await set(env, 'origin', url.origin);
    return json({ ok: true }, 200, { 'set-cookie': 's=' + exp + '.' + await hmac('cookie:' + key, String(exp)) + '; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict' });
  }
  if (!await logged(env, req)) return json({ error: 'Accesso richiesto' }, 401);
  if (path === 'stato') {
    const c = await config(env), s = {};
    for (const k of ['verified', 'last_ok', 'last_bad', 'last_cron']) s[k] = Number(c.s[k]) || 0;
    return json({ ...s, ig: c.ig, user: c.user, name: c.s.owner_name || '', email: c.s.owner_email || '', bad: c.bad, saved: !!(c.token && c.secret), webhook: url.origin + '/webhook', verify: c.s.verify ?? null, privacy: url.origin + '/privacy' });
  }
  if (path === 'materiali' && !post) return json(await all(env, 'SELECT * FROM materials ORDER BY id DESC'));
  if (path === 'post' && !post) return json(await all(env, 'SELECT p.*, (SELECT COUNT(*) FROM comments WHERE post=p.id AND sent=1) AS inviati, (SELECT COUNT(*) FROM comments WHERE post=p.id AND delivered=1) AS consegnati FROM posts p ORDER BY ts DESC LIMIT 50'));
  if (path === 'commenti') {
    const id = url.searchParams.get('post') || '', c = await config(env);
    if (c.token && /^[\w-]+$/.test(id)) await readPage(env, c, id).then(() => evaluate(env)).catch(() => {});
    return json(await all(env, 'SELECT id,username,text,ts,status,err,erased FROM comments WHERE post=? ORDER BY ts DESC LIMIT 200', id));
  }
  if (!post) return json({ error: 'Non trovato' }, 404);
  if (path === 'pdf') {
    const data = await req.arrayBuffer();
    if (data.byteLength > 20 * 1024 * 1024 || new TextDecoder().decode(data.slice(0, 5)) !== '%PDF-') return json({ error: 'Serve un file PDF di massimo 20 MB' }, 400);
    const key = random(16);
    await env.KV.put(key, data);
    return json({ pdf: key });
  }
  const b = await req.json().catch(() => ({}));
  if (path === 'collega') return json(await connect(env, b));
  if (path === 'cancella') {
    await q(env, "UPDATE comments SET uid='', username='', text='', toid=NULL, err=NULL, job=NULL, pubnext=NULL, checked=1, erased=1, status='dati cancellati' WHERE id=?", String(b.id)).run();
    return json({ ok: true });
  }
  const recheck = () => q(env, "UPDATE comments SET checked=0 WHERE status='senza parola' AND erased=0").run();
  if (path === 'materiali') {
    const id = Number(b.id) || 0, word = String(b.word || '').trim(), n = norm(word), title = String(b.title || '').trim(), link = String(b.link || '').trim();
    const old = id ? await q(env, 'SELECT * FROM materials WHERE id=?', id).first() : null;
    const pdf = /^[0-9a-f]{32}$/.test(b.pdf) ? b.pdf : link ? null : old?.pdf || null;
    if (!n || !title) return json({ error: 'Scrivi parola chiave e titolo' }, 400);
    if (!pdf && !/^https?:\/\/\S+$/.test(link)) return json({ error: 'Carica un PDF oppure scrivi un link che inizia con https://' }, 400);
    if (await q(env, 'SELECT 1 AS x FROM materials WHERE norm=? AND id!=?', n, id).first()) return json({ error: 'Questa parola è già usata da un altro materiale' }, 400);
    const v = [n, word, title, pdf ? '' : link, pdf, String(b.message || '').trim().slice(0, 600), b.ask ? 1 : 0, b.nextpost ? 1 : 0];
    if (old) await q(env, 'UPDATE materials SET norm=?,word=?,title=?,link=?,pdf=?,message=?,ask=?,nextpost=?, created=CASE WHEN nextpost=0 THEN ? ELSE created END WHERE id=?', ...v, Date.now(), id).run();
    else await q(env, 'INSERT INTO materials(norm,word,title,link,pdf,message,ask,nextpost,created) VALUES(?,?,?,?,?,?,?,?,?)', ...v, Date.now()).run();
    if (old?.pdf && old.pdf !== pdf) await env.KV.delete(old.pdf);
    await linkPosts(env);
    await recheck();
    return json({ ok: true });
  }
  if (path === 'elimina') {
    const m = await q(env, 'SELECT * FROM materials WHERE id=?', Number(b.id)).first();
    if (m) {
      await q(env, 'DELETE FROM materials WHERE id=?', m.id).run();
      await q(env, 'UPDATE posts SET mat=NULL, active=0 WHERE mat=?', m.id).run();
      if (m.pdf) await env.KV.delete(m.pdf);
    }
    return json({ ok: true });
  }
  if (path === 'post') {
    const mat = Number(b.mat) || null;
    await q(env, 'UPDATE posts SET mat=?, active=?, manual=1, seen=-1, cursor=NULL WHERE id=?', mat, mat && b.active ? 1 : 0, String(b.id)).run();
    await recheck();
    return json({ ok: true });
  }
  return json({ error: 'Non trovato' }, 404);
}

// --- pagine ---
const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const page = (title, body) => '<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title><style>body{font:18px/1.5 system-ui,sans-serif;max-width:640px;margin:0 auto;padding:16px;color:#17202a}</style></head><body>' + body + '</body></html>';
const privacy = s => {
  const name = esc(s.owner_name || 'da completare nel pannello'), email = esc(s.owner_email || 'da completare nel pannello');
  return page('Privacy', '<h1>Privacy</h1><p>Titolare: ' + name + (s.user ? ' (Instagram @' + esc(s.user) + ')' : '') + ', email ' + email + '.</p><p>Il programma legge nome utente, ID e testo di chi commenta i nostri post, e se ci segue (solo dopo che ha premuto il pulsante nel messaggio).</p><p>Servono solo a inviare il materiale richiesto e a non inviare doppioni. Nome, ID e testo si cancellano da soli dopo 90 giorni.</p><p>Per chiedere la cancellazione scrivi a ' + email + '.</p>');
};

const PANEL = String.raw`<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Risponditore</title>
<style>
body{font:18px/1.45 system-ui,sans-serif;max-width:640px;margin:0 auto;padding:14px;background:#0B0908;color:#fff;color-scheme:dark}
nav{display:flex;gap:8px}nav button{flex:1;margin:0;padding:13px 6px;background:#1C1916;color:#fff;border:1px solid rgba(255,255,255,.14)}
button{font:700 18px system-ui;background:#FF6A2B;color:#0B0908;border:0;border-radius:10px;padding:13px 16px;margin:6px 6px 6px 0}
button.red{background:#b42318;color:#fff}nav button.on{background:#FF6A2B;color:#0B0908}
label{display:block;font-weight:600;margin-top:14px}
input,textarea,select{font:18px system-ui;width:100%;box-sizing:border-box;padding:12px;border:1px solid #7d746d;border-radius:10px;background:#0B0908;color:#fff}
input[type=checkbox]{width:24px;height:24px;vertical-align:middle;accent-color:#FF6A2B}
small{display:block;color:#c9c3be}a{color:#FFA04D}
.card{background:#1C1916;border:1px solid rgba(255,255,255,.08);border-top-color:rgba(255,106,43,.35);border-radius:14px;padding:14px;margin:12px 0;overflow-wrap:anywhere}
.ok,.ko{border-radius:10px;padding:10px;margin:8px 0;color:#fff;background:#146c2e}.ko{background:#b42318}
img{max-width:110px;border-radius:8px}
.ad{display:block;margin:28px 0 12px;padding:14px;border-left:3px solid #FF6A2B;border-radius:8px;background:rgba(255,106,43,.16);color:#fff;text-decoration:none;font-size:16px}
.ad b{display:block}.ad span{color:#FFA04D;font-weight:700}
</style></head><body><h1>Risponditore Instagram</h1><div id="app"></div>
<a class="ad" href="https://www.instagram.com/morph_pmi/" target="_blank" rel="noopener"><b>Vuoi un sistema fatto su misura?</b>Morph sviluppa software e automazioni per professionisti e PMI. Scrivici su Instagram: <span>@morph_pmi</span></a>
<script>
var app = document.getElementById('app');
function h(tag, text, props) {
  var e = document.createElement(tag);
  if (text !== undefined && text !== null) e.textContent = text;
  Object.assign(e, props || {});
  return e;
}
function add(parent) {
  for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
  return parent;
}
function btn(text, fn, cls) { return h('button', text, { type: 'button', className: cls || '', onclick: fn }); }
async function call(path, body, raw) {
  var r = await fetch('/api/' + path, body === undefined ? {} : { method: 'POST', body: raw ? body : JSON.stringify(body) });
  var j = await r.json().catch(function () { return { error: 'Errore del server, riprova' }; });
  if (r.status === 401 && path !== 'entra') { login(); throw new Error('login'); }
  if (!r.ok) { alert(j.error || 'Errore'); throw new Error(j.error); }
  return j;
}
function field(box, label, help, input) {
  add(box, add(h('label', label), input), h('small', help));
  return input;
}
function login() {
  app.textContent = '';
  var f = h('form', null, { className: 'card' });
  var p = field(f, 'Password', 'Quella che hai scritto su Cloudflare (PANEL_PASSWORD).', h('input', null, { type: 'password', autocomplete: 'current-password' }));
  add(f, h('button', 'Entra'));
  f.onsubmit = async function (ev) { ev.preventDefault(); await call('entra', { password: p.value }); home(); };
  add(app, f);
}
var view;
function home(which) {
  app.textContent = '';
  var nav = h('nav');
  [['Collegamento', link], ['Materiali', materials], ['Post', posts]].forEach(function (x) {
    add(nav, btn(x[0], function () { home(x[1]); }, (which || link) === x[1] ? 'on' : ''));
  });
  view = h('div');
  add(app, nav, view);
  (which || link)(view);
}
function line(box, ok, text) { add(box, h('div', (ok ? '✅ ' : '❌ ') + text, { className: ok ? 'ok' : 'ko' })); }
function when(t) { return new Date(t).toLocaleString('it-IT'); }
async function link(box, results) {
  var s = await call('stato');
  box.textContent = '';
  var copy = h('div', null, { className: 'card' });
  add(copy, h('h2', 'Da copiare su Meta'));
  [['Indirizzo del webhook', s.webhook, 'Va nel campo URL di callback.'], ['Token di verifica', s.verify, 'Va nel campo Verifica il token.'], ['Indirizzo privacy', s.privacy, 'Va nei campi URL dell\'Informativa sulla privacy ed Eliminazione dei dati dell\'utente.']].forEach(function (x) {
    field(copy, x[0], x[2], h('input', null, { value: x[1], readOnly: true }));
    var b = btn('Copia', function () { navigator.clipboard.writeText(x[1]); b.textContent = 'Copiato'; });
    add(copy, b);
  });
  var form = h('div', null, { className: 'card' });
  add(form, h('h2', 'Il tuo account'));
  if (s.bad) line(form, false, 'La password è cambiata: incolla di nuovo token e app secret.');
  var kept = s.saved ? ' Già salvato: lascia vuoto per non cambiarlo.' : '';
  var name = field(form, 'Nome tuo o dell\'azienda', 'Compare nella pagina privacy, che è pubblica.', h('input', null, { value: s.name, maxLength: 120 }));
  var email = field(form, 'Email', 'Compare nella pagina privacy, per chi vuole cancellare i suoi dati.', h('input', null, { type: 'email', value: s.email, maxLength: 120 }));
  var ig = field(form, 'ID account Instagram', 'Il numero che trovi su Meta.', h('input', null, { value: s.ig || '', inputMode: 'numeric' }));
  var token = field(form, 'Token', 'Il token dell\'utente di sistema.' + kept, h('input', null, { type: 'password', autocomplete: 'off' }));
  var secret = field(form, 'App secret', 'La chiave segreta dell\'app.' + kept, h('input', null, { type: 'password', autocomplete: 'off' }));
  var go = btn('Salva e controlla', async function () {
    go.disabled = true;
    try { link(box, await call('collega', { name: name.value, email: email.value, ig: ig.value, token: token.value, secret: secret.value })); }
    finally { go.disabled = false; }
  });
  add(form, go);
  (results || []).forEach(function (r) { line(form, r.ok, r.text); });
  var st = h('div', null, { className: 'card' });
  add(st, h('h2', 'Stato'));
  line(st, s.verified, s.verified ? 'Meta ha verificato il webhook il ' + when(s.verified) : 'Meta non ha ancora verificato il webhook: inserisci indirizzo e token di verifica nella dashboard di Meta.');
  var good = s.last_ok && s.last_ok >= s.last_bad;
  line(st, good, good ? 'Ultima notifica valida: ' + when(s.last_ok) : s.last_bad ? 'Ultima notifica con firma sbagliata (' + when(s.last_bad) + '): incolla di nuovo l\'app secret.' : 'Nessuna notifica ricevuta: prova a commentare un post.');
  var alive = Date.now() - s.last_cron < 20 * 60000;
  line(st, alive, alive ? 'Ultimo controllo automatico: ' + when(s.last_cron) : 'Il controllo automatico non parte: se hai appena installato il programma aspetta 15 minuti, altrimenti controlla su Cloudflare in Settings, Trigger events, Cron triggers.');
  add(box, copy, form, st);
}
async function materials(box, editing) {
  var list = await call('materiali');
  box.textContent = '';
  var m = editing || { ask: 1 };
  var f = h('div', null, { className: 'card' });
  add(f, h('h2', m.id ? 'Modifica materiale' : 'Nuovo materiale'));
  var word = field(f, 'Parola chiave', 'La parola che le persone devono commentare.', h('input', null, { value: m.word || '' }));
  var title = field(f, 'Titolo', 'Il nome del materiale, compare nei messaggi.', h('input', null, { value: m.title || '' }));
  var file = field(f, 'PDF', m.pdf ? 'PDF già caricato: scegline uno solo per sostituirlo.' : 'Massimo 20 MB. In alternativa scrivi un link sotto.', h('input', null, { type: 'file', accept: 'application/pdf' }));
  var url = field(f, 'Link', 'Usalo se non carichi un PDF.', h('input', null, { type: 'url', value: m.link || '' }));
  var msg = field(f, 'Primo messaggio (facoltativo)', 'Sostituisce il testo automatico.', h('textarea', null, { value: m.message || '', maxLength: 600 }));
  var ask = field(f, 'Chiedi di seguirmi prima del link', 'Se è spenta, il link parte subito nel primo messaggio.', h('input', null, { type: 'checkbox', checked: !!m.ask }));
  var next = field(f, 'Usa per il prossimo post che esce', 'Si collega da solo al primo contenuto che pubblichi.', h('input', null, { type: 'checkbox', checked: !!m.nextpost }));
  var save = btn('Salva materiale', async function () {
    save.disabled = true;
    try {
      var pdf = file.files[0] ? (await call('pdf', file.files[0], true)).pdf : undefined;
      await call('materiali', { id: m.id, word: word.value, title: title.value, link: url.value, pdf: pdf, message: msg.value, ask: ask.checked, nextpost: next.checked });
      materials(box);
    } finally { save.disabled = false; }
  });
  add(f, save, m.id ? btn('Annulla', function () { materials(box); }) : null);
  add(box, f);
  list.forEach(function (x) {
    var c = h('div', null, { className: 'card' });
    add(c, h('h3', x.word + ': ' + x.title), x.pdf ? h('a', 'Apri il PDF', { href: '/pdf/' + x.pdf, target: '_blank' }) : h('div', x.link), h('div'),
      btn('Modifica', function () { materials(box, x); scrollTo(0, 0); }),
      btn('Elimina', async function () { if (confirm('Eliminare il materiale ' + x.word + '?')) { await call('elimina', { id: x.id }); materials(box); } }, 'red'));
    add(box, c);
  });
}
async function posts(box) {
  var mats = await call('materiali'), list = await call('post');
  box.textContent = '';
  if (!list.length) add(box, h('div', 'Ancora nessun post: collega l\'account.', { className: 'card' }));
  list.forEach(function (p) {
    var c = h('div', null, { className: 'card' });
    var on = p.active && p.mat;
    var state = on ? 'Acceso' : (p.isnew && !p.mat && !p.manual ? 'Da completare' : 'Spento');
    var sel = h('select');
    add(sel, h('option', 'Scegli il materiale', { value: '' }));
    mats.forEach(function (m) { add(sel, h('option', m.word + ': ' + m.title, { value: m.id })); });
    sel.value = p.mat || '';
    var save = async function (active) { await call('post', { id: p.id, mat: sel.value, active: active }); posts(box); };
    sel.onchange = function () { save(on); };
    var comments = h('div');
    add(c, p.thumb ? h('img', null, { src: p.thumb, alt: 'Copertina' }) : null,
      h('p', p.caption.slice(0, 120) || '(senza didascalia)'),
      h('strong', state), h('div', 'Messaggi inviati: ' + p.inviati), h('div', 'Link consegnati: ' + p.consegnati), sel,
      btn(on ? 'Spegni' : 'Accendi', function () { if (!sel.value) return alert('Scegli prima il materiale dal menu'); save(!on); }),
      btn('Vedi commenti', function () { show(p.id, comments); }), comments);
    add(box, c);
  });
}
async function show(id, box) {
  var list = await call('commenti?post=' + encodeURIComponent(id));
  box.textContent = '';
  if (!list.length) add(box, h('p', 'Nessun commento.'));
  list.forEach(function (x) {
    var c = h('div', null, { className: 'card' });
    add(c, h('strong', x.erased ? '(dati cancellati)' : '@' + x.username), h('div', x.text), h('small', when(x.ts) + ' · ' + x.status), x.err ? h('small', 'Errore: ' + x.err) : null,
      x.erased ? null : btn('Cancella dati', async function () { if (confirm('Cancellare nome, ID e testo?')) { await call('cancella', { id: x.id }); show(id, box); } }, 'red'));
    add(box, c);
  });
}
call('stato').then(function () { home(); }).catch(function () {});
</script></body></html>`;

let ready = false;
function missing(env) {
  const out = [];
  if (!env.DB) out.push('DB, il database: Settings, Bindings, Add binding, D1 database, nome DB.');
  if (!env.KV) out.push('KV, lo spazio per i PDF: Settings, Bindings, Add binding, KV namespace, nome KV.');
  if (!env.PANEL_PASSWORD) out.push('PANEL_PASSWORD, la password del pannello: Settings, Runtime variables and secrets, Add variable, casella Secret, almeno 16 caratteri.');
  else if (env.PANEL_PASSWORD.length < 16) out.push('PANEL_PASSWORD è troppo corta: servono almeno 16 caratteri. Settings, Runtime variables and secrets, matita, Rotate, poi Deploy.');
  return out;
}
async function init(env) {
  if (ready) return;
  await env.DB.batch([...SCHEMA.map(s => q(env, s)), q(env, "INSERT OR IGNORE INTO settings(k,v) VALUES('verify',?)", random(16))]);
  ready = true;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), path = url.pathname;
    const miss = missing(env);
    if (miss.length) return html(page('Manca qualcosa', '<h1>Manca qualcosa su Cloudflare</h1><p>Apri il tuo Worker e sistema:</p><ul>' + miss.map(x => '<li>' + x + '</li>').join('') + '</ul><p>Se l\'hai appena fatto, aspetta un minuto e ricarica.</p>'));
    await init(env);
    if (path === '/privacy') return html(privacy((await config(env)).s));
    if (path.startsWith('/pdf/')) {
      const key = path.slice(5), data = /^[0-9a-f]{32}$/.test(key) ? await env.KV.get(key, 'arrayBuffer') : null;
      return data ? new Response(data, { headers: { 'content-type': 'application/pdf' } }) : new Response('Non trovato', { status: 404 });
    }
    if (path === '/webhook' && req.method === 'GET') {
      const p = url.searchParams;
      if (p.get('hub.mode') !== 'subscribe' || p.get('hub.verify_token') !== await get(env, 'verify')) return new Response('No', { status: 403 });
      await set(env, 'verified', Date.now());
      return new Response(p.get('hub.challenge'));
    }
    if (path === '/webhook' && req.method === 'POST') {
      const raw = await req.arrayBuffer(), c = await config(env);
      const sig = req.headers.get('x-hub-signature-256') || '';
      if (!c.secret || !same(sig, 'sha256=' + await hmac(c.secret, raw))) {
        await set(env, 'last_bad', Date.now());
        return new Response('No', { status: 403 });
      }
      await set(env, 'last_ok', Date.now());
      let body;
      try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return new Response('No', { status: 400 }); }
      if (c.token) ctx.waitUntil(webhook(env, c, body));
      return new Response('OK');
    }
    if (path.startsWith('/api/')) return api(env, req, url);
    return path === '/' ? html(PANEL) : new Response('Non trovato', { status: 404 });
  },
  async scheduled(event, env, ctx) {
    if (missing(env).length) return;
    await init(env);
    ctx.waitUntil(cron(env));
  }
};
