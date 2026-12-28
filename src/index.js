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
    if (data.byteLength > 20 * 1024 * 1024 || new TextDecoder().decode(data.slice(0, 5)) !== '%PDF-') return json({ error: 'Serve un file PDF di massimo 20 MB', campo: 'pdf' }, 400);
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
    if (await q(env, 'SELECT 1 AS x FROM materials WHERE norm=? AND id!=?', n, id).first()) return json({ error: 'Questa parola è già usata da un altro materiale', campo: 'word' }, 400);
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
// Colori, caratteri e misure in chiaro e in scuro. Tre livelli: la pagina è la più scura, il menu sta in mezzo, i riquadri sono i più chiari.
// L'arancione serve solo a pulsanti principali, focus e voce attiva. Verde, giallo e rosso sono riservati agli stati.
const STYLE = `<style>
@font-face{font-family:Hanken;src:url(/caratteri/hanken-grotesk.woff2) format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:Bricolage;src:url(/caratteri/bricolage-grotesque.woff2) format("woff2");font-weight:200 800;font-display:swap}
:root{color-scheme:light;--raggio:.65rem;
--background:oklch(.955 .008 70);--foreground:oklch(.2 .02 45);--sidebar:oklch(.985 .005 70);--card:oklch(1 0 0);--popover:oklch(1 0 0);
--primary:oklch(.54 .18 42);--primary-foreground:oklch(.99 .004 70);--muted:oklch(.945 .008 70);--muted-foreground:oklch(.48 .012 60);
--accent:oklch(.95 .035 50);--border:oklch(.88 .01 70);--input:oklch(.62 .01 60);--ring:var(--primary);
--positivo:oklch(.46 .12 150);--positivo-vivo:oklch(.62 .17 150);--positivo-tinta:color-mix(in oklab,var(--positivo-vivo) 12%,transparent);
--avviso:oklch(.45 .092 80);--avviso-vivo:oklch(.82 .16 88);--avviso-tinta:color-mix(in oklab,var(--avviso-vivo) 32%,transparent);
--critico:oklch(.49 .19 20);--critico-vivo:oklch(.6 .22 22);--critico-tinta:color-mix(in oklab,var(--critico-vivo) 13%,transparent);
--vetro:color-mix(in oklch,var(--card) 78%,transparent);--bagliore:7%;
--ombra-sollevata:0 1px 2px oklch(0 0 0/6%),0 10px 28px -8px oklch(0 0 0/16%);--ombra-riquadro:0 1px 2px oklch(0 0 0/4%),0 6px 20px -10px oklch(0 0 0/10%);
--ease:cubic-bezier(.16,1,.3,1);--barra:0px}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;
--background:oklch(.15 .008 50);--foreground:oklch(.96 .006 70);--sidebar:oklch(.185 .009 50);--card:oklch(.225 .01 50);--popover:oklch(.25 .011 50);
--primary:oklch(.74 .18 48);--primary-foreground:oklch(.2 .03 45);--muted:oklch(.28 .01 50);--muted-foreground:oklch(.74 .012 60);
--accent:oklch(.3 .05 48);--border:oklch(1 0 0/12%);--input:oklch(.54 .01 60);
--positivo:oklch(.82 .16 152);--positivo-vivo:oklch(.76 .18 152);--positivo-tinta:color-mix(in oklab,var(--positivo-vivo) 14%,transparent);
--avviso:oklch(.88 .15 94);--avviso-vivo:oklch(.86 .17 94);--avviso-tinta:color-mix(in oklab,var(--avviso-vivo) 18%,transparent);
--critico:oklch(.76 .14 20);--critico-vivo:oklch(.66 .21 22);--critico-tinta:color-mix(in oklab,var(--critico-vivo) 24%,transparent);
--vetro:color-mix(in oklch,var(--card) 68%,transparent);--bagliore:13%;
--ombra-sollevata:0 1px 2px oklch(0 0 0/35%),0 14px 36px -10px oklch(0 0 0/60%);--ombra-riquadro:inset 0 1px 0 oklch(1 0 0/5%),0 8px 24px -12px oklch(0 0 0/50%)}}
*,::before,::after{box-sizing:border-box}
html{caret-color:var(--primary);-webkit-text-size-adjust:100%;-webkit-tap-highlight-color:transparent}
body{margin:0;min-height:100dvh;background:var(--background);color:var(--foreground);font:.9375rem/1.5 Hanken,ui-sans-serif,system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.intero{white-space:nowrap}
body::before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background:radial-gradient(56rem 34rem at 100% -8%,color-mix(in oklch,var(--primary) var(--bagliore),transparent),transparent 70%)}
h1,h2,h3{font-family:Bricolage,Hanken,ui-sans-serif,sans-serif;font-weight:600;letter-spacing:-.01em;line-height:1.25;margin:0;text-wrap:balance}
h1{font-size:1.5rem;outline:0}h2{font-size:1.0625rem}p{margin:0}a{color:inherit;text-underline-offset:4px}small,.tenue{color:var(--muted-foreground);font-size:.875rem}
.testo{max-width:40rem;margin:0 auto;padding:2.5rem 1rem;display:grid;gap:1rem}
.riquadro{border:1px solid var(--border);border-radius:calc(var(--raggio) + 8px);background:var(--card);box-shadow:var(--ombra-riquadro)}
</style>`;
const HEAD = '<!DOCTYPE html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="icon" href="/icona.png"><title>';
const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const page = (title, body) => HEAD + title + '</title>' + STYLE + '</head><body><main class="testo">' + body + '</main></body></html>';
const privacy = s => {
  const name = esc(s.owner_name || 'da completare nel pannello'), email = esc(s.owner_email || 'da completare nel pannello');
  return page('Privacy', '<h1>Privacy</h1><p>Titolare: ' + name + (s.user ? ' (Instagram @' + esc(s.user) + ')' : '') + ', email ' + email + '.</p><p>Il programma legge nome utente, ID e testo di chi commenta i nostri post, e se ci segue (solo dopo che ha premuto il pulsante nel messaggio).</p><p>Servono solo a inviare il materiale richiesto e a non inviare doppioni. Nome, ID e testo si cancellano da soli dopo 90 giorni.</p><p>Per chiedere la cancellazione scrivi a ' + email + '.</p>');
};

const PANEL = HEAD + 'Risponditore</title><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icona.png"><meta name="theme-color" content="#f3f0ec" media="(prefers-color-scheme:light)"><meta name="theme-color" content="#0f0b09" media="(prefers-color-scheme:dark)">' + STYLE + String.raw`<style>
/* guscio: menu di lato su computer, barra in basso su telefono */
#guscio{display:grid;grid-template-columns:15.5rem minmax(0,1fr);min-height:100dvh}
.lato{position:sticky;top:0;height:100dvh;display:flex;flex-direction:column;gap:1.25rem;padding:1rem .75rem;background:var(--sidebar);border-right:1px solid var(--border)}
.marchio{display:flex;align-items:center;gap:.625rem;padding:.25rem .5rem;font:600 1.0625rem Bricolage,Hanken,sans-serif}.marchio svg{width:1.875rem;height:1.75rem;flex:none}
nav{display:grid;gap:.125rem}nav a{display:flex;align-items:center;gap:.625rem;min-height:2.25rem;padding:0 .625rem;border-radius:var(--raggio);text-decoration:none;font-weight:500;color:var(--muted-foreground)}
nav a:hover{color:var(--foreground);background:var(--muted)}nav a[aria-current]{background:var(--accent);color:var(--foreground)}nav a[aria-current] svg{color:var(--primary)}
.annuncio{display:grid;gap:.25rem;margin-top:auto;padding:.875rem;text-decoration:none;font-size:.875rem;color:var(--muted-foreground)}.annuncio b{color:var(--foreground);font-weight:600}.annuncio:hover{border-color:color-mix(in oklch,var(--foreground) 25%,transparent)}
.annuncio span{font-weight:600;color:var(--foreground);text-decoration:underline;text-decoration-color:var(--primary)}
main{display:flex;flex-direction:column;gap:1rem;width:100%;max-width:62rem;margin:0 auto;padding:1.75rem 1.5rem 2.5rem}
svg.i{width:1.125rem;height:1.125rem;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.fuori #guscio{grid-template-columns:minmax(0,1fr)}.fuori .lato{position:static;height:auto;border:0;background:none;max-width:26rem;width:100%;margin:0 auto;padding:3rem 1rem 0}.fuori nav,.fuori .lato .annuncio{display:none}.fuori main{max-width:26rem;padding:1rem}
.sotto{display:none}.fuori .sotto{display:block}
/* testata di pagina */
.testa{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:.75rem}.testa>div:first-child{display:grid;gap:.25rem;min-width:0;flex:1 1 18rem}
.indietro{display:inline-flex;align-items:center;gap:.25rem;color:var(--muted-foreground);text-decoration:none;font-size:.875rem;width:fit-content}.indietro:hover{color:var(--foreground);text-decoration:underline}
.riga{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem .75rem}.cresci{flex:1;min-width:0}
/* comandi */
button,.pulsante{display:inline-flex;align-items:center;justify-content:center;gap:.375rem;min-height:2.25rem;padding:0 .875rem;border:1px solid transparent;border-radius:var(--raggio);background:var(--primary);color:var(--primary-foreground);font:500 .9375rem Hanken,system-ui,sans-serif;text-decoration:none;white-space:nowrap;touch-action:manipulation;transition:background-color .16s,border-color .16s,transform .16s}
button:not(:disabled):hover,.pulsante:hover{background:color-mix(in oklch,var(--primary) 85%,var(--foreground))}button:not(:disabled):active{transform:translateY(1px)}
.bordo,.bordo:not(:disabled):hover{background:var(--card);color:var(--foreground);border-color:var(--border)}.bordo:not(:disabled):hover{border-color:color-mix(in oklch,var(--foreground) 25%,transparent)}
.togli,.togli:not(:disabled):hover{background:var(--card);color:var(--critico);border-color:var(--border)}.togli:not(:disabled):hover{border-color:var(--critico)}
.critica,.critica:not(:disabled):hover{background:var(--critico-tinta);color:var(--critico)}.critica:not(:disabled):hover{border-color:var(--critico)}
button:disabled{opacity:.55}
:is(a,button,input,select,textarea,summary):focus-visible{outline:3px solid color-mix(in oklch,var(--ring) 55%,transparent);outline-offset:1px}
a[href],button,summary,select,input:is([type=checkbox],[type=radio],[type=file]),label:has(input:is([type=checkbox],[type=radio])){cursor:pointer}
:disabled,label:has(:disabled){cursor:not-allowed}[aria-busy=true],[aria-busy=true] :disabled{cursor:progress}
input,textarea,select{width:100%;min-height:2.25rem;padding:.375rem .75rem;border:1px solid var(--input);border-radius:var(--raggio);background:var(--card);color:var(--foreground);font:.9375rem/1.5 Hanken,system-ui,sans-serif}
textarea{min-height:6rem;resize:vertical}::placeholder{color:var(--muted-foreground);opacity:1}option{background:var(--popover);color:var(--foreground)}
[aria-invalid=true]{border-color:var(--critico);outline:3px solid var(--critico-tinta)}input::file-selector-button{margin-right:.75rem;border:0;background:none;color:var(--foreground);font:600 .875rem Hanken,sans-serif}
/* form */
.gruppo{display:grid;gap:1rem 2rem;padding:1.25rem;grid-template-columns:13rem minmax(0,1fr)}.gruppo>div{display:grid;gap:1rem;align-content:start}.gruppo>div:first-child{gap:.25rem}
.campo{display:grid;gap:.25rem}.campo>label{font-weight:500}.errore{color:var(--critico);font-size:.875rem}
.spunta{display:grid;grid-template-columns:auto 1fr;gap:0 .625rem;align-items:start;font-weight:500}.spunta input,.scelte input{width:1.125rem;height:1.125rem;min-height:0;margin:.2rem 0 0;accent-color:var(--primary)}.spunta small{grid-column:2;font-weight:400}
.scelte{display:flex;gap:.5rem;border:0;padding:0;margin:0;min-width:0}.scelte label{display:flex;gap:.5rem;align-items:center;flex:1;min-height:2.5rem;padding:0 .75rem;border:1px solid var(--input);border-radius:var(--raggio);background:var(--card);font-weight:500}.scelte input{margin:0}.scelte label:has(:checked){border-color:var(--primary);background:var(--accent)}
details.riquadro>summary{padding:1rem 1.25rem;border-radius:inherit;font:600 1.0625rem Bricolage,Hanken,sans-serif}details>.dentro{padding:0 1.25rem 1.25rem;display:grid;gap:1rem}
.salva{position:sticky;bottom:calc(var(--barra) + .75rem);z-index:5;display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:.5rem;padding:.625rem;border:1px solid var(--border);border-radius:1rem;background:var(--vetro);backdrop-filter:blur(20px) saturate(1.6);-webkit-backdrop-filter:blur(20px) saturate(1.6);box-shadow:var(--ombra-sollevata)}.salva .errore{flex:1 1 12rem;padding-left:.5rem}.salva .errore:empty{display:none}
/* stati */
.stato{display:inline-flex;align-items:center;min-height:1.375rem;padding:.05rem .5rem;border-radius:2rem;border:1px solid var(--border);font-size:.8125rem;font-weight:500;color:var(--muted-foreground);white-space:nowrap}
.stato.positivo{border-color:transparent;background:var(--positivo-tinta);color:var(--positivo)}.stato.avviso{border-color:transparent;background:var(--avviso-tinta);color:var(--avviso)}.stato.critico{border-color:transparent;background:var(--critico-tinta);color:var(--critico)}
.messaggio{display:flex;gap:.625rem;padding:.75rem 1rem;border-radius:var(--raggio);border:1px solid var(--border);background:var(--card)}.messaggio svg{margin-top:.125rem}
.messaggio.positivo svg{color:var(--positivo)}.messaggio.positivo{background:linear-gradient(var(--positivo-tinta) 0 0),var(--card)}.messaggio.avviso svg{color:var(--avviso)}.messaggio.avviso{background:linear-gradient(var(--avviso-tinta) 0 0),var(--card)}.messaggio.critico svg{color:var(--critico)}.messaggio.critico{background:linear-gradient(var(--critico-tinta) 0 0),var(--card)}
.voci{list-style:none;margin:0;padding:0}.voci li{display:grid;grid-template-columns:.625rem minmax(0,1fr);gap:0 .75rem;padding:.75rem 1.25rem}.voci li+li{border-top:1px solid var(--border)}.voci li>*{grid-column:2}.voci .punto{grid-column:1;width:.625rem;height:.625rem;margin-top:.45rem;border-radius:50%;background:var(--input)}.punto.positivo{background:var(--positivo-vivo)}.punto.avviso{background:var(--avviso-vivo);box-shadow:0 0 0 1px var(--avviso)}.punto.critico{background:var(--critico-vivo)}
dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem 2rem;margin:0;padding:1.25rem}dt{color:var(--muted-foreground);font-size:.875rem}dd{margin:0}
.copia{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.125rem 1rem;align-items:center}.copia+.copia{border-top:1px solid var(--border);padding-top:1rem}.copia code{font:.875rem ui-monospace,Consolas,monospace}.copia button{grid-column:2;grid-row:1/4}.copia>:not(button){grid-column:1}
.numeri{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}.numeri>div{padding:1rem 1.25rem}.numeri b{display:block;font:600 2.25rem/1.15 Bricolage,Hanken,sans-serif}
/* elenco: tabella su computer, schede su telefono */
.strumenti{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}.cerca{position:relative;flex:1 1 14rem;max-width:20rem}.cerca svg{position:absolute;left:.75rem;top:50%;translate:0 -50%;color:var(--muted-foreground);pointer-events:none}.cerca input{padding-left:2.25rem}
.pillole{display:flex;gap:.375rem;overflow-x:auto;scrollbar-width:none;padding:3px;margin:-3px}.pillole button{border-radius:2rem;flex:none}.pillole [aria-pressed=true],.pillole [aria-pressed=true]:hover{border-color:var(--primary);background:var(--accent)}
.elenco{overflow:hidden}table{width:100%;border-collapse:collapse}th{padding:.375rem 1rem;text-align:left;font-weight:500;border-bottom:1px solid var(--border)}th button{min-height:1.75rem;margin-left:-.5rem;padding:0 .5rem;background:none;color:var(--muted-foreground);font-size:.8125rem}th button:not(:disabled):hover{background:var(--muted);color:var(--foreground)}
td{padding:.625rem 1rem;vertical-align:middle}tr{position:relative}tbody tr+tr td{border-top:1px solid var(--border)}td:first-child{font-weight:500}td:last-child,th:last-child{text-align:right}tbody tr:has(.apri):hover{background:var(--muted)}
.apri{text-decoration:none}.apri::after{content:"";position:absolute;inset:0}.apri:focus-visible{outline:0}tr:has(.apri:focus-visible){outline:3px solid color-mix(in oklch,var(--ring) 55%,transparent);outline-offset:-3px}
.post{display:flex;gap:.75rem;align-items:center}.post>span:last-child{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.foto{width:2.5rem;height:2.5rem;flex:none;border-radius:.5rem;background:var(--muted) center/cover}.foto.grande{width:3.5rem;height:4.5rem}
.vuoto{display:grid;justify-items:center;gap:.75rem;padding:2.5rem 1.25rem;text-align:center;color:var(--muted-foreground)}.vuoto b{color:var(--foreground);font:600 1.0625rem Bricolage,Hanken,sans-serif}
.attesa{display:grid;gap:.5rem}.attesa i{height:3rem;border-radius:var(--raggio);background:var(--card);animation:attesa 1.2s ease-in-out infinite alternate}@keyframes attesa{to{opacity:.45}}
/* finestra di conferma e avviso */
dialog{width:min(28rem,calc(100vw - 2rem));padding:1.25rem;border:1px solid var(--border);border-radius:1.125rem;background:var(--popover);color:var(--foreground);box-shadow:var(--ombra-sollevata)}dialog::backdrop{background:oklch(0 0 0/45%)}dialog[open]{animation:entra .32s var(--ease)}dialog>div{display:grid;gap:.75rem}dialog p{color:var(--muted-foreground)}dialog .errore{color:var(--critico)}dialog .riga{justify-content:flex-end;margin-top:.5rem}
#avviso{position:fixed;left:50%;bottom:calc(var(--barra) + 1.25rem);translate:-50% 0;z-index:9;max-width:calc(100vw - 2rem);padding:.625rem 1rem;border:1px solid var(--border);border-radius:2rem;background:var(--popover);box-shadow:var(--ombra-sollevata);font-weight:500}#avviso:empty{display:none}
@keyframes entra{from{opacity:0;transform:translateY(10px)}}main>*{animation:entra .32s var(--ease) backwards}
@media(width<48rem){
:root{--barra:calc(4rem + max(.5rem,env(safe-area-inset-bottom)))}
body:has(input:not([type=checkbox],[type=radio],[type=file]):focus,textarea:focus){--barra:0px}body:has(input:not([type=checkbox],[type=radio],[type=file]):focus,textarea:focus) nav{visibility:hidden}
#guscio{display:flex;flex-direction:column}body:not(.fuori) .lato{display:contents}.lato .annuncio{display:none}.sotto{display:block}
body:not(.fuori) .marchio{position:sticky;top:0;z-index:6;padding:calc(.625rem + env(safe-area-inset-top)) 1rem .625rem;border-bottom:1px solid var(--border);background:var(--vetro);backdrop-filter:blur(20px) saturate(1.6);-webkit-backdrop-filter:blur(20px) saturate(1.6)}
nav{position:fixed;inset:auto 0 0;z-index:6;grid-template-columns:repeat(3,1fr);gap:0;padding:.375rem .5rem max(.5rem,env(safe-area-inset-bottom));border-top:1px solid var(--border);background:var(--vetro);backdrop-filter:blur(20px) saturate(1.6);-webkit-backdrop-filter:blur(20px) saturate(1.6)}
nav a{flex-direction:column;justify-content:center;gap:.125rem;min-height:3.25rem;font-size:.75rem}
main{padding:1rem 1rem 0}.sotto{padding:1rem 1rem calc(var(--barra) + 1rem)}.fuori .sotto{padding-bottom:1rem}
button,.pulsante,input,select{min-height:2.75rem}input,textarea,select{font-size:1rem}.indietro{min-height:2.5rem}.pillole button{min-height:2.5rem}
.gruppo{grid-template-columns:minmax(0,1fr);padding:1rem}dl{grid-template-columns:minmax(0,1fr);padding:1rem}.voci li{padding:.75rem 1rem}.cerca{max-width:none;flex-basis:100%}.pillole{max-width:100%}
.testa>.riga{flex:1 1 100%}.testa>.riga>:not(.togli){flex:1}.salva button{flex:1}
thead{display:none}table,tbody{display:block}tbody tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.25rem .75rem;align-items:start;padding:.875rem 1rem}tbody tr+tr{border-top:1px solid var(--border)}td{display:block;padding:0;border:0!important;grid-column:1/-1}td:first-child{grid-area:1/1}td:last-child{grid-area:1/2}td:empty,td.largo{display:none}
dialog{margin:auto 0 0;width:100%;max-width:none;border-radius:1.25rem 1.25rem 0 0;padding-bottom:max(1.25rem,env(safe-area-inset-bottom))}dialog .riga>*{flex:1}}
@media(prefers-reduced-motion:reduce){*,::before,::after{animation:none!important;transition:none!important}}
</style></head><body class="fuori">
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><symbol id="morph" viewBox="260 320 1420 1290"><path fill="#ff6b19" d="M605 470C618 437 648 402 680 380C712 358 757 339 800 340C843 341 903 358 940 385C977 412 993 466 1020 500C1047 534 1068 568 1100 590C1132 612 1177 628 1210 630C1243 632 1267 622 1300 605C1333 588 1380 544 1410 530C1440 516 1448 511 1480 518C1512 525 1571 540 1600 570C1629 600 1652 660 1655 700C1658 740 1641 781 1620 810C1599 839 1552 848 1530 875C1508 902 1490 941 1488 975C1486 1009 1501 1048 1515 1080C1529 1112 1558 1140 1570 1170C1582 1200 1589 1224 1585 1260C1581 1296 1568 1351 1545 1385C1522 1419 1484 1448 1450 1465C1416 1482 1378 1490 1340 1490C1302 1490 1260 1478 1225 1462C1190 1446 1162 1412 1130 1395C1098 1378 1063 1362 1030 1360C997 1358 958 1368 930 1385C902 1402 883 1435 860 1465C837 1495 817 1544 790 1565C763 1586 733 1591 700 1590C667 1589 620 1583 590 1560C560 1537 532 1487 522 1450C512 1413 520 1374 530 1340C540 1306 571 1273 580 1245C589 1217 591 1194 585 1170C579 1146 564 1116 545 1100C526 1084 499 1080 470 1072C441 1064 398 1067 370 1055C342 1043 320 1026 305 1000C290 974 276 935 278 900C280 865 296 818 320 790C344 762 388 744 420 732C452 720 484 728 510 718C536 708 560 693 575 670C590 647 595 613 600 580C605 547 592 503 605 470Z"/></symbol>
<symbol id="collegamento" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.8 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></symbol>
<symbol id="materiali" viewBox="0 0 24 24"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7zM14 2v6h6M8 13h8M8 17h5"/></symbol>
<symbol id="post" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="5"/><path d="M10 8.5v7l5.5-3.5z"/></symbol>
<symbol id="bene" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="m8.5 12 2.5 2.5 5-5"/></symbol>
<symbol id="attenzione" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 7.5v5.5M12 16.5v.01"/></symbol>
<symbol id="cerca" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></symbol>
<symbol id="indietro" viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></symbol></svg>
<div id="guscio"><div class="lato"><div class="marchio"><svg aria-hidden="true"><use href="#morph"/></svg>Risponditore</div>
<nav aria-label="Menu"><a href="#collegamento"><svg class="i" aria-hidden="true"><use href="#collegamento"/></svg>Collegamento</a><a href="#materiali"><svg class="i" aria-hidden="true"><use href="#materiali"/></svg>Materiali</a><a href="#post"><svg class="i" aria-hidden="true"><use href="#post"/></svg>Post</a></nav>
<a class="annuncio riquadro" href="https://www.instagram.com/morph_pmi/" target="_blank" rel="noopener"><b>Vuoi un sistema fatto su misura?</b>Morph sviluppa software e automazioni per professionisti e PMI.<span>Scrivi a @morph_pmi</span></a></div>
<main id="contenuto"></main><div class="sotto"><a class="annuncio riquadro" href="https://www.instagram.com/morph_pmi/" target="_blank" rel="noopener"><b>Vuoi un sistema fatto su misura?</b>Morph sviluppa software e automazioni per professionisti e PMI.<span>Scrivi a @morph_pmi</span></a></div></div>
<div id="avviso" role="status"></div>
<script>
const pagina = document.getElementById('contenuto'), avviso = document.getElementById('avviso');
let quanti = 0, giro = 0, orologio;
function h(tag, props, ...figli) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) k.includes('-') || k === 'role' ? e.setAttribute(k, v) : e[k] = v;
  e.append(...figli.flat().filter(x => x !== null && x !== undefined && x !== false));
  return e;
}
function icona(nome) {
  const s = h('span', { style: 'display:contents' });
  s.innerHTML = '<svg class="i" aria-hidden="true"><use href="#' + nome + '"/></svg>'; // nome: sempre scritto qui nel codice
  return s;
}
const quando = t => new Date(t).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
const stato = (testo, tono) => h('span', { className: 'stato ' + (tono || '') }, testo);
const messaggio = (tono, ...cosa) => h('div', { className: 'messaggio ' + tono, role: tono === 'critico' ? 'alert' : 'status' }, icona(tono === 'positivo' ? 'bene' : 'attenzione'), h('div', { className: 'cresci' }, cosa));
const pulsante = (testo, fn, classe) => h('button', { type: 'button', className: classe || '', onclick: fn }, testo);
function avvisa(testo) { avviso.textContent = testo; clearTimeout(orologio); orologio = setTimeout(() => { avviso.textContent = ''; }, 4000); }
async function call(path, body, raw) {
  let r;
  try { r = await fetch('/api/' + path, body === undefined ? {} : { method: 'POST', body: raw ? body : JSON.stringify(body) }); }
  catch (e) { throw new Error('Connessione assente: controlla internet e riprova.'); }
  const j = await r.json().catch(() => ({ error: 'Errore del server, riprova.' }));
  if (r.status === 401 && path !== 'entra') { accesso(); throw Object.assign(new Error('Accesso richiesto'), { accesso: true }); }
  if (!r.ok) throw Object.assign(new Error(j.error || 'Errore, riprova.'), { campo: j.campo });
  return j;
}
// Pulsante fermo mentre lavora; il testo torna com'era alla fine.
async function lavora(b, testo, fn) {
  const prima = b.textContent, blocco = b.closest('form,dialog,section') || b;
  b.disabled = true; b.textContent = testo; blocco.setAttribute('aria-busy', 'true');
  try { return await fn(); } finally { b.disabled = false; b.textContent = prima; blocco.removeAttribute('aria-busy'); }
}
function campo(etichetta, input, aiuto) {
  const id = input.id = 'c' + ++quanti, errore = h('p', { className: 'errore', id: id + 'e', hidden: true });
  input.setAttribute('aria-describedby', id + 'a ' + id + 'e');
  input.segnala = t => { errore.textContent = t; errore.hidden = !t; input.setAttribute('aria-invalid', String(!!t)); if (t) input.focus(); };
  input.addEventListener('input', () => { if (!errore.hidden) input.segnala(''); });
  return h('div', { className: 'campo' }, h('label', { htmlFor: id }, etichetta), input, h('small', { id: id + 'a' }, aiuto || ''), errore);
}
const spunta = (testo, input, aiuto) => h('label', { className: 'spunta' }, input, h('span', null, testo), h('small', null, aiuto));
const gruppo = (titolo, aiuto, ...campi) => h('div', { className: 'gruppo riquadro', role: 'group', 'aria-label': titolo }, h('div', null, h('h2', null, titolo), aiuto ? h('p', { className: 'tenue' }, aiuto) : null), h('div', null, campi));
function testa(titolo, sotto, azioni, indietro) {
  return h('div', { className: 'testa' }, h('div', null, indietro ? h('a', { className: 'indietro', href: indietro[1] }, icona('indietro'), indietro[0]) : null, h('h1', { tabIndex: -1 }, titolo), sotto ? h('div', { className: 'riga tenue' }, sotto) : null), azioni ? h('div', { className: 'riga' }, azioni) : null);
}
const vuoto = (titolo, testo, azione) => h('div', { className: 'vuoto riquadro' }, h('b', null, titolo), h('p', null, testo), azione);
// Seconda conferma di ciò che non si può annullare: dice cosa succede e a chi, poi esegue.
function conferma(titolo, testi, verbo, esegui, elimina) {
  const errore = h('p', { className: 'errore', role: 'alert', hidden: true }), annulla = pulsante('Annulla', () => d.close(), 'bordo');
  const vai = pulsante(verbo, () => lavora(vai, 'Attendi…', async () => {
    annulla.disabled = true; errore.hidden = true;
    try { await esegui(); d.close(); } catch (e) { errore.textContent = e.message; errore.hidden = false; } finally { annulla.disabled = false; }
  }), elimina ? 'critica' : '');
  const d = h('dialog', { 'aria-label': titolo, oncancel: e => { if (annulla.disabled) e.preventDefault(); }, onclose: () => d.remove() }, h('div', null, h('h2', null, titolo), testi.map(t => h('p', null, t)), errore, h('div', { className: 'riga' }, annulla, vai)));
  document.body.append(d); d.showModal(); annulla.focus();
  return d;
}
// Elenco con ricerca, filtri e ordinamento. Colonne: [titolo, valore da mostrare, valore da ordinare, nascosta su telefono].
function elenco(nome, colonne, righe, testo, filtri) {
  let cerca = '', filtro = 0, ordine = -1, verso = 1;
  const corpo = h('div'), barra = h('div', { className: 'strumenti' });
  const disegna = () => {
    const scelte = righe.filter(x => (!filtri || filtri[filtro][1](x)) && testo(x).toLowerCase().includes(cerca));
    if (ordine >= 0) { const v = colonne[ordine][2]; scelte.sort((a, b) => (v(a) > v(b) ? 1 : v(a) < v(b) ? -1 : 0) * verso); }
    corpo.replaceChildren(scelte.length ? h('div', { className: 'elenco riquadro' }, h('table', { 'aria-label': nome },
      h('thead', null, h('tr', null, colonne.map((c, i) => h('th', { 'aria-sort': ordine === i ? (verso > 0 ? 'ascending' : 'descending') : 'none' }, c[2] ? pulsante(c[0] + (ordine === i ? (verso > 0 ? ' ↑' : ' ↓') : ''), () => { verso = ordine === i ? -verso : 1; ordine = i; disegna(); corpo.querySelectorAll('th')[i].querySelector('button').focus(); }) : h('span', { className: 'tenue', style: 'font-size:.8125rem' }, c[0]))))),
      h('tbody', null, scelte.map(x => h('tr', null, colonne.map(c => h('td', { className: c[3] ? 'largo' : '' }, c[1](x)))))))) : vuoto('Nessun risultato', 'Cambia la ricerca o il filtro.'));
    if (filtri) [...barra.querySelectorAll('.pillole button')].forEach((b, i) => b.setAttribute('aria-pressed', String(i === filtro)));
  };
  barra.append(h('div', { className: 'cerca' }, icona('cerca'), h('input', { type: 'search', placeholder: 'Cerca', 'aria-label': 'Cerca: ' + nome, oninput: e => { cerca = e.target.value.trim().toLowerCase(); disegna(); } })));
  if (filtri) barra.append(h('div', { className: 'pillole' }, filtri.map((f, i) => pulsante(f[0] + ' ' + righe.filter(f[1]).length, () => { filtro = i; disegna(); }, 'bordo'))));
  disegna();
  return [barra, corpo];
}

// --- accesso ---
function accesso() {
  giro++;
  document.body.className = 'fuori';
  const p = h('input', { type: 'password', autocomplete: 'current-password' }), b = h('button', null, 'Entra');
  pagina.replaceChildren(h('form', { className: 'riquadro', style: 'padding:1.25rem;display:grid;gap:1rem', noValidate: true, onsubmit: async e => {
    e.preventDefault();
    try { await lavora(b, 'Controllo…', () => call('entra', { password: p.value })); vai(); } catch (x) { p.segnala(x.message); }
  } }, h('h1', { style: 'font-size:1.25rem' }, 'Entra nel pannello'), campo('Password', p, 'Quella che hai scritto su Cloudflare, in PANEL_PASSWORD.'), b));
  p.focus();
}

// --- collegamento ---
function controlli(s) {
  const bene = s.last_ok && s.last_ok >= s.last_bad, vivo = Date.now() - s.last_cron < 20 * 60000;
  return [
    s.bad ? ['critico', 'Chiavi da reinserire', 'La password del pannello è cambiata: incolla di nuovo token e app secret.'] : s.saved && s.user ? ['positivo', 'Account collegato', '@' + s.user] : ['avviso', 'Account da collegare', 'Compila il modulo qui sotto e premi Salva e controlla.'],
    s.verified ? ['positivo', 'Webhook verificato da Meta', quando(s.verified)] : ['avviso', 'Webhook da verificare', 'Porta su Meta indirizzo e token di verifica: li trovi in «Da portare su Meta».'],
    bene ? ['positivo', 'Notifiche in arrivo', 'Ultima: ' + quando(s.last_ok)] : s.last_bad ? ['critico', 'Notifiche con firma sbagliata', 'Ultima: ' + quando(s.last_bad) + '. Incolla di nuovo l\'app secret.'] : ['avviso', 'Nessuna notifica ricevuta', 'Dopo aver verificato il webhook, prova a commentare un tuo post.'],
    vivo ? ['positivo', 'Controllo automatico ogni 5 minuti', 'Ultimo: ' + quando(s.last_cron)] : [s.last_cron ? 'critico' : 'avviso', 'Il controllo automatico non è partito', 'Se hai appena installato il programma aspetta 15 minuti. Altrimenti controlla su Cloudflare: Settings, Trigger events, Cron triggers.']
  ];
}
async function collegamento(id, esiti) {
  const s = await call('stato'), voci = controlli(s), toni = voci.map(v => v[0]);
  const finito = !toni.includes('critico') && !toni.includes('avviso'), guasto = esiti && esiti.some(r => !r.ok);
  const corpo = h('div', { style: 'display:grid;gap:1rem' });
  const leggi = () => corpo.replaceChildren(h('section', { className: 'riquadro' }, h('div', { className: 'riga', style: 'padding:1rem 1.25rem 0' }, h('h2', { className: 'cresci' }, 'Il tuo account'), pulsante('Modifica i dati', () => { modifica(); corpo.querySelector('input').focus(); }, 'bordo')),
    h('dl', null, [['Instagram', '@' + s.user], ['ID account', s.ig], ['Nome', s.name], ['Email', s.email], ['Token e app secret', 'Salvati e cifrati']].filter(v => v[1]).map(v => h('div', null, h('dt', null, v[0]), h('dd', null, v[1]))))));
  const modifica = () => {
    const tieni = s.saved ? 'Già salvato: lascia vuoto per non cambiarlo.' : '';
    const nome = h('input', { value: s.name, maxLength: 120, placeholder: 'Es. Officina Bianchi', autocomplete: 'organization' }), email = h('input', { type: 'email', value: s.email, maxLength: 120, placeholder: 'Es. info@tuosito.it', autocomplete: 'email' });
    const ig = h('input', { value: s.ig || '', inputMode: 'numeric', placeholder: 'Es. 17841400000000000' }), token = h('input', { type: 'password', autocomplete: 'off', placeholder: s.saved ? 'Vuoto: resta quello salvato' : '' }), secret = h('input', { type: 'password', autocomplete: 'off', placeholder: s.saved ? 'Vuoto: resta quello salvato' : '' });
    const errore = h('p', { className: 'errore', role: 'alert' }), b = h('button', null, 'Salva e controlla');
    corpo.replaceChildren(h('form', { noValidate: true, style: 'display:grid;gap:1rem', onsubmit: async e => {
      e.preventDefault(); errore.textContent = '';
      if (!nome.value.trim()) return nome.segnala('Scrivi il tuo nome o quello dell\'azienda.');
      if (!/^\S+@\S+\.\S+$/.test(email.value.trim())) return email.segnala('Scrivi un\'email valida.');
      if (!/^\d+$/.test(ig.value.trim())) return ig.segnala('Sono solo numeri: copialo da Meta.');
      if (!s.saved || s.bad) for (const [c, t] of [[token, 'Incolla il token.'], [secret, 'Incolla l\'app secret.']]) if (!c.value.trim()) return c.segnala(t);
      try {
        const r = await lavora(b, 'Controllo…', () => call('collega', { name: nome.value, email: email.value, ig: ig.value, token: token.value, secret: secret.value }));
        mostra(await collegamento(null, r));
      } catch (x) { errore.textContent = x.message; }
    } }, gruppo('Per la pagina privacy', 'Meta la chiede per pubblicare l\'app. La crea il programma, con questi dati: sono pubblici.', campo('Nome tuo o dell\'azienda', nome), campo('Email', email, 'Per chi vuole far cancellare i suoi dati.')),
      gruppo('Le chiavi di Meta', 'Restano nel tuo Cloudflare, cifrate.', campo('ID account Instagram', ig, 'Il numero che trovi su Meta.'), campo('Token', token, 'Il token dell\'utente di sistema. ' + tieni), campo('App secret', secret, 'La chiave segreta dell\'app. ' + tieni)),
      h('div', { className: 'salva' }, errore, s.saved && !s.bad && s.user ? pulsante('Annulla', leggi, 'bordo') : null, b)));
  };
  s.saved && !s.bad && s.user && !guasto ? leggi() : modifica();
  const copia = (titolo, valore, aiuto) => { const b = pulsante('Copia', async () => { try { await navigator.clipboard.writeText(valore); b.textContent = 'Copiato'; } catch (e) { b.textContent = 'Copialo a mano'; } setTimeout(() => { b.textContent = 'Copia'; }, 2500); }, 'bordo'); b.setAttribute('aria-label', 'Copia: ' + titolo); return h('div', { className: 'copia' }, h('b', null, titolo), h('code', null, valore), h('small', null, aiuto), b); };
  return [
    testa('Collegamento', [stato(finito ? 'Tutto funziona' : toni.includes('critico') ? 'Da sistemare' : 'Da completare', finito ? 'positivo' : toni.includes('critico') ? 'critico' : 'avviso'), s.user ? '@' + s.user : null]),
    esiti ? h('section', { style: 'display:grid;gap:.5rem', 'aria-label': 'Esito del controllo' }, esiti.map(r => messaggio(r.ok ? 'positivo' : 'critico', r.text))) : null,
    h('ul', { className: 'voci riquadro', 'aria-label': 'Stato' }, voci.map(v => h('li', null, h('span', { className: 'punto ' + v[0] }), h('b', { style: 'font-weight:500' }, v[1]), h('span', { className: 'tenue' }, v[2])))),
    corpo,
    h('details', { className: 'riquadro', open: !s.verified }, h('summary', null, 'Da portare su Meta'), h('div', { className: 'dentro' }, copia('Indirizzo del webhook', s.webhook, 'Va nel campo URL di callback.'), copia('Token di verifica', s.verify, 'Va nel campo Verifica il token.'), copia('Indirizzo privacy', s.privacy, 'Va nei campi URL dell\'Informativa sulla privacy ed Eliminazione dei dati dell\'utente.')))
  ];
}

// --- materiali ---
async function materiali(id) {
  const lista = await call('materiali');
  if (id) return materiale(id === 'nuovo' ? { ask: 1 } : lista.find(m => String(m.id) === id));
  const nuovo = () => h('a', { className: 'pulsante', href: '#materiali/nuovo' }, 'Nuovo materiale');
  if (!lista.length) return [testa('Materiali'), vuoto('Ancora nessun materiale', 'Scegli una parola chiave e cosa ricevono le persone che la commentano.', nuovo())];
  return [testa('Materiali', ['La parola da commentare e cosa riceve chi la scrive.'], nuovo()), ...elenco('Materiali', [
    ['Parola', m => h('a', { className: 'apri intero', href: '#materiali/' + m.id }, m.word), m => m.norm],
    ['Titolo', m => m.title, m => m.title.toLowerCase()],
    ['Prossimo post', m => m.nextpost ? 'Parte con il prossimo post' : ''],
    ['Cosa manda', m => stato(m.pdf ? 'PDF' : 'Link'), m => m.pdf ? 'PDF' : 'Link']
  ], lista, m => m.word + ' ' + m.title)];
}
function materiale(m) {
  if (!m) return [testa('Materiale non trovato', null, null, ['Materiali', '#materiali']), vuoto('Questo materiale non c\'è più', 'Forse è stato eliminato.', h('a', { className: 'pulsante', href: '#materiali' }, 'Torna ai materiali'))];
  const parola = h('input', { value: m.word || '', placeholder: 'Es. GUIDA', autocapitalize: 'characters' }), titolo = h('input', { value: m.title || '', placeholder: 'Es. Guida ai costi del bagno' });
  const file = h('input', { type: 'file', accept: 'application/pdf' }), link = h('input', { type: 'url', value: m.link || '', placeholder: 'https://' });
  const msg = h('textarea', { value: m.message || '', maxLength: 600, placeholder: 'Vuoto: testo automatico' }), segui = h('input', { type: 'checkbox', checked: !!m.ask }), prossimo = h('input', { type: 'checkbox', checked: !!m.nextpost });
  const cPdf = campo('File PDF', file, m.pdf ? 'Già caricato: scegline uno solo per sostituirlo.' : 'Massimo 20 MB.'), cLink = campo('Indirizzo', link, 'Deve iniziare con https://');
  const modo = (v, t, si) => h('label', null, h('input', { type: 'radio', name: 'modo', value: v, checked: si, onchange: scegli }), t);
  const scelta = h('fieldset', { className: 'scelte', 'aria-label': 'Cosa mandi' }, modo('pdf', 'Un PDF', !m.link), modo('link', 'Un link', !!m.link));
  const conPdf = () => scelta.querySelector('input').checked;
  function scegli() { cPdf.hidden = !conPdf(); cLink.hidden = conPdf(); cPdf.style.display = conPdf() ? '' : 'none'; cLink.style.display = conPdf() ? 'none' : ''; }
  scegli();
  const errore = h('p', { className: 'errore', role: 'alert' }), b = h('button', null, 'Salva materiale'), campi = { word: parola, title: titolo, pdf: file, link: link };
  const elimina = m.id ? pulsante('Elimina', () => conferma('Eliminare ' + m.word + '?', [m.pdf ? 'Si cancella anche il PDF: i link già mandati smettono di funzionare.' : 'Chi lo ha già ricevuto tiene il suo link.', 'I post collegati si spengono. Non si può annullare.'], 'Elimina il materiale', async () => { await call('elimina', { id: m.id }); location.hash = '#materiali'; avvisa('Materiale eliminato'); }, true), 'togli') : null;
  return [testa(m.id ? m.word : 'Nuovo materiale', m.id ? [m.title, m.pdf ? h('a', { href: '/pdf/' + m.pdf, target: '_blank', rel: 'noopener' }, 'Apri il PDF') : null] : null, elimina, ['Materiali', '#materiali']),
    h('form', { noValidate: true, style: 'display:grid;gap:1rem', onsubmit: async e => {
      e.preventDefault(); errore.textContent = '';
      if (!parola.value.trim()) return parola.segnala('Scrivi la parola da commentare.');
      if (!titolo.value.trim()) return titolo.segnala('Scrivi il titolo.');
      if (conPdf() && !file.files[0] && !m.pdf) return file.segnala('Scegli il PDF.');
      if (conPdf() && file.files[0] && file.files[0].size > 20 * 1024 * 1024) return file.segnala('Il PDF supera i 20 MB: riducilo e riprova.');
      if (!conPdf() && !/^https?:\/\/\S+$/.test(link.value.trim())) return link.segnala('Scrivi un indirizzo che inizia con https://');
      try {
        await lavora(b, 'Salvo…', async () => {
          const pdf = conPdf() && file.files[0] ? (await call('pdf', file.files[0], true)).pdf : undefined;
          await call('materiali', { id: m.id, word: parola.value, title: titolo.value, link: conPdf() ? '' : link.value, pdf: pdf, message: msg.value, ask: segui.checked, nextpost: prossimo.checked });
        });
        location.hash = '#materiali'; avvisa('Materiale salvato');
      } catch (x) { campi[x.campo] ? campi[x.campo].segnala(x.message) : errore.textContent = x.message; }
    } }, gruppo('Parola e titolo', null, campo('Parola chiave', parola, 'La parola che le persone devono commentare.'), campo('Titolo', titolo, 'Il nome del materiale: compare nei messaggi.')),
      gruppo('Cosa mandi', null, scelta, cPdf, cLink),
      gruppo('Quando parte', 'Un post che nella didascalia invita a commentare questa parola si accende da solo.', spunta('Usa per il prossimo post che esce', prossimo, 'Si collega da solo al primo contenuto che pubblichi.'), spunta('Chiedi di seguirmi prima del link', segui, 'Se è spenta, il link parte subito nel primo messaggio.')),
      h('details', { className: 'riquadro', open: !!m.message }, h('summary', null, 'Primo messaggio'), h('div', { className: 'dentro' }, campo('Testo', msg, 'Il testo automatico è: Ciao! Ho qui per te "titolo". Premi il pulsante qui sotto per riceverlo.'))),
      h('div', { className: 'salva' }, errore, h('a', { className: 'pulsante bordo', href: '#materiali' }, 'Annulla'), b))];
}

// --- post ---
const statoPost = p => p.active && p.mat ? ['Acceso', 'positivo'] : p.isnew && !p.mat && !p.manual ? ['Da completare', 'avviso'] : ['Spento', ''];
const breve = (p, n) => { const t = p.caption.split('\n')[0].trim() || 'Senza didascalia'; return t.length > n ? t.slice(0, n).trim() + '…' : t; };
const foto = (p, classe) => { const s = h('span', { className: 'foto ' + (classe || '') }); if (/^(https:|data:image)/.test(p.thumb)) s.style.backgroundImage = 'url("' + p.thumb.replace(/["\\\n]/g, '') + '")'; return s; };
async function post(id) {
  const [mats, lista] = await Promise.all([call('materiali'), call('post')]);
  const parola = p => (mats.find(m => m.id === p.mat) || {}).word || '';
  if (id) return dettaglio(lista.find(p => p.id === id), mats);
  if (!lista.length) return [testa('Post'), vuoto('Ancora nessun post', 'Compaiono qui dopo aver collegato l\'account.', h('a', { className: 'pulsante', href: '#collegamento' }, 'Vai a Collegamento'))];
  const e = t => p => statoPost(p)[0] === t;
  return [testa('Post', ['Gli ultimi 50 post e reel, aggiornati ogni 5 minuti.']), ...elenco('Post', [
    ['Post', p => h('a', { className: 'apri post', href: '#post/' + encodeURIComponent(p.id) }, foto(p), h('span', null, breve(p, 110))), p => -p.ts],
    ['Parola', p => parola(p) ? h('span', { className: 'intero' }, parola(p)) : '', parola],
    ['Inviati', p => String(p.inviati), p => -p.inviati, true],
    ['Consegnati', p => String(p.consegnati), p => -p.consegnati, true],
    ['Stato', p => stato(...statoPost(p)), p => statoPost(p)[0]]
  ], lista, p => p.caption + ' ' + parola(p), [['Tutti', () => true], ['Da completare', e('Da completare')], ['Accesi', e('Acceso')], ['Spenti', e('Spento')]])];
}
function dettaglio(p, mats) {
  if (!p) return [testa('Post non trovato', null, null, ['Post', '#post']), vuoto('Questo post non è tra gli ultimi 50', 'Il programma segue solo i più recenti.', h('a', { className: 'pulsante', href: '#post' }, 'Torna ai post'))];
  const acceso = !!(p.active && p.mat), scelta = h('select', { onchange: () => cambia() }, h('option', { value: '' }, 'Nessun materiale'), mats.map(m => h('option', { value: m.id }, m.word + ': ' + m.title)));
  scelta.value = p.mat || '';
  const errore = h('p', { className: 'errore', role: 'alert' }), rifai = async () => mostra(await post(p.id));
  const salva = async attivo => { await call('post', { id: p.id, mat: scelta.value, active: attivo }); await rifai(); };
  const prova = async fn => { errore.textContent = ''; try { await fn(); } catch (x) { errore.textContent = x.message; } };
  const chiedi = (titolo, verbo) => {
    const parola = mats.find(m => String(m.id) === scelta.value).word;
    return conferma(titolo, ['Riceve un messaggio privato e una risposta pubblica chi commenta ' + parola + ', compreso chi lo ha già fatto ' + (p.since ? 'negli ultimi 7 giorni, dopo l\'installazione del programma.' : 'negli ultimi 7 giorni.'), 'I messaggi partiti non si possono ritirare.'], verbo, () => salva(true));
  };
  const cambia = () => {
    if (!acceso || !scelta.value) return prova(() => salva(false));
    const d = chiedi('Cambiare materiale?', 'Cambia materiale');
    d.addEventListener('close', () => { if (scelta.isConnected) scelta.value = p.mat; });
  };
  const b = acceso ? pulsante('Spegni', () => prova(() => lavora(b, 'Spengo…', () => salva(false))), 'bordo') : pulsante('Accendi', () => chiedi('Accendere le risposte?', 'Accendi le risposte'));
  b.disabled = !acceso && !p.mat;
  const commenti = h('div', { style: 'display:grid;gap:1rem' });
  const rileggi = pulsante('Rileggi i commenti', () => lavora(rileggi, 'Leggo…', leggi), 'bordo');
  async function leggi() {
    try {
      const lista = await call('commenti?post=' + encodeURIComponent(p.id));
      const tono = s => s === 'link consegnato' ? 'positivo' : /^(errore|non riuscito)/.test(s) ? 'critico' : '';
      commenti.replaceChildren(...(lista.length ? elenco('Commenti', [
        ['Persona', x => h('span', { className: 'intero' }, x.erased ? 'Dati cancellati' : '@' + x.username), x => x.username.toLowerCase()],
        ['Commento', x => x.err ? [x.text, h('p', { className: 'errore' }, x.err)] : x.text],
        ['Quando', x => h('span', { className: 'tenue' }, quando(x.ts)), x => -x.ts],
        ['', x => x.erased ? '' : pulsante('Cancella dati', () => conferma('Cancellare i dati di @' + x.username + '?', ['Si cancellano nome, ID e testo di questo commento dal programma. Su Instagram il commento resta.', 'Se aspettava ancora un messaggio, non lo riceve. Non si può annullare.'], 'Cancella i dati', async () => { await call('cancella', { id: x.id }); await leggi(); avvisa('Dati cancellati'); }, true), 'togli')],
        ['Stato', x => stato(x.status.charAt(0).toUpperCase() + x.status.slice(1), tono(x.status)), x => x.status]
      ], lista, x => x.username + ' ' + x.text) : [vuoto('Nessun commento', 'Quando qualcuno commenta, lo trovi qui.')]));
    } catch (x) { if (!x.accesso) commenti.replaceChildren(messaggio('critico', x.message)); }
  }
  commenti.append(attesa('Leggo i commenti')); leggi();
  return [testa(breve(p, 70), [stato(...statoPost(p)), new Date(p.ts).toLocaleDateString('it-IT', { dateStyle: 'long' }), /^https:/.test(p.permalink) ? h('a', { href: p.permalink, target: '_blank', rel: 'noopener' }, 'Apri su Instagram') : null], null, ['Post', '#post']),
    h('section', { className: 'gruppo riquadro', 'aria-label': 'Risposta automatica' }, h('div', null, h('div', { className: 'riga' }, foto(p, 'grande'), h('h2', { className: 'cresci' }, 'Risposta automatica'))), h('div', null, mats.length ? campo('Materiale', scelta, acceso ? 'Chi commenta la parola lo riceve in privato.' : p.mat ? 'Ora è spento: nessuno riceve messaggi.' : 'Scegli il materiale per poter accendere.') : messaggio('avviso', 'Prima serve un materiale. ', h('a', { href: '#materiali/nuovo' }, 'Crea il primo')), h('div', { className: 'riga' }, b, errore))),
    h('div', { className: 'numeri' }, h('div', { className: 'riquadro' }, h('b', null, String(p.inviati)), h('span', { className: 'tenue' }, 'Messaggi inviati')), h('div', { className: 'riquadro' }, h('b', null, String(p.consegnati)), h('span', { className: 'tenue' }, 'Link consegnati'))),
    h('div', { className: 'riga' }, h('h2', { className: 'cresci' }, 'Commenti'), rileggi), commenti];
}

// --- navigazione: ogni pagina ha il suo indirizzo, così «indietro» funziona ---
const VOCI = { collegamento: collegamento, materiali: materiali, post: post };
const attesa = testo => h('div', { className: 'attesa', role: 'status', 'aria-busy': 'true', 'aria-label': testo }, h('i'), h('i'), h('i'));
const mostra = nodi => pagina.replaceChildren(...nodi.filter(Boolean));
async function vai() {
  const mio = ++giro, [nome, id] = location.hash.slice(1).split('/'), voce = VOCI[nome] ? nome : 'collegamento';
  document.querySelectorAll('nav a').forEach(a => a.hash === '#' + voce ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  mostra([attesa('Caricamento')]);
  try {
    const nodi = await VOCI[voce](id && decodeURIComponent(id));
    if (mio !== giro) return;
    document.body.className = '';
    mostra(nodi); scrollTo(0, 0);
    const t = pagina.querySelector('h1'); document.title = t.textContent + ' | Risponditore'; t.focus({ preventScroll: true });
  } catch (e) {
    if (e.accesso || mio !== giro) return;
    mostra([messaggio('critico', h('p', null, e.message), pulsante('Riprova', vai, 'bordo'))]);
  }
}
addEventListener('hashchange', vai);
vai();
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
