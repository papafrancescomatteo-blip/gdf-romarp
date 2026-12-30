require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { User, Grado, Link, Gestione, Categoria, Provvedimento, Log, Setting, Turno, Verbale, Contatore, Ingresso, ESITI } = require('./models');
const creaBot = require('./bot-discord');
const Calcolo = require('./public/calcolo-sanzioni');
const CODICI = require('./dati/codici.json');

const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  console.error('Manca la variabile MONGODB_URI');
  process.exit(1);
}

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);
app.locals.me = null;
app.locals.flash = null;
app.locals.csrf = '';
app.locals.path = '';
app.locals.ESITI = ESITI;
app.locals.d = (x) => (x ? new Date(x).toLocaleDateString('it-IT') : '—');
app.locals.dt = (x) => (x ? new Date(x).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' }) : '—');
app.locals.fmtMin = (m) => `${Math.floor((m || 0) / 60)}h ${String((m || 0) % 60).padStart(2, '0')}m`;
app.locals.nomeCompleto = (u) => (u ? `${u.nome} ${u.cognome}`.trim() || u.username : '—');

app.use(express.urlencoded({ extended: true, limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'cambia-questo-segreto',
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({ mongoUrl: MONGODB_URI }),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1000 * 60 * 60 * 8,
    },
  })
);

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// ---------- contesto di sessione ----------
app.use(
  ah(async (req, res, next) => {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
    res.locals.csrf = req.session.csrf;
    res.locals.flash = req.session.flash || null;
    delete req.session.flash;
    res.locals.path = req.path;
    res.locals.me = null;
    if (req.session.uid) {
      const u = await User.findById(req.session.uid).populate('grado');
      if (u && u.attivo) {
        req.user = u;
        res.locals.me = u;
      } else {
        req.session.uid = null;
      }
    }
    next();
  })
);

app.use((req, res, next) => {
  if (req.method === 'POST' && req.body._csrf !== req.session.csrf) {
    return res.status(403).render('errore', { msg: 'Sessione scaduta o richiesta non valida. Ricarica la pagina e riprova.' });
  }
  next();
});

const need = (...roles) => (req, res, next) => {
  if (!req.user) return res.redirect('/login');
  if (req.user.mustChangePassword && req.path !== '/password') return res.redirect('/password');
  if (roles.length && !roles.includes(req.user.ruolo)) {
    return res.status(403).render('errore', { msg: 'Non hai i permessi per accedere a questa sezione.' });
  }
  next();
};

const flash = (req, text, type = 'ok') => {
  req.session.flash = { text, type };
};
const log = (req, azione, descrizione, bersaglio = null) =>
  Log.create({ azione, descrizione, autore: req.user._id, bersaglio });
const getSetting = async (key) => (await Setting.findOne({ key }))?.value || '';
const setSetting = (key, value) => Setting.findOneAndUpdate({ key }, { value }, { upsert: true });
const isUrl = (s) => /^https?:\/\/\S+$/i.test(s || '');

// link al modulo di supervisione, mostrato nel menu dei finanzieri
app.use(
  ah(async (req, res, next) => {
    res.locals.supervisioneUrl = req.user && req.user.ruolo === 'finanziere' ? await getSetting('supervisioneUrl') : '';
    next();
  })
);
const tempPassword = () => crypto.randomBytes(5).toString('hex');
const nomeU = (u) => (u ? `${u.nome} ${u.cognome}`.trim() || u.username : '—');

// matricola nel formato GF-xx ('' = vuota, null = non valida)
const normMatricola = (s) => {
  const t = String(s || '').trim().toUpperCase();
  if (!t) return '';
  const m = /^(?:GF-?)?(\d{1,4})$/.exec(t);
  return m ? `GF-${m[1].padStart(2, '0')}` : null;
};
const prossimaMatricola = async () => {
  const tutti = await User.find({ matricola: /^GF-\d+$/ }, 'matricola');
  const max = tutti.reduce((n, u) => Math.max(n, parseInt(u.matricola.slice(3), 10) || 0), 0);
  return `GF-${String(max + 1).padStart(2, '0')}`;
};

// settimane e turni
const lunedi = (d = new Date()) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
};
const isoDay = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const minutiRange = async (from, to, utente = null) => {
  const q = { inizio: { $gte: from, $lt: to } };
  if (utente) q.utente = utente;
  const out = {};
  for (const t of await Turno.find(q)) {
    const m = t.fine ? t.durataMin : Math.round((Date.now() - t.inizio) / 60000);
    out[t.utente] = (out[t.utente] || 0) + m;
  }
  return out;
};

// ruolo "In servizio" su Discord (opzionale: serve DISCORD_BOT_TOKEN, DISCORD_GUILD_ID, DISCORD_ROLE_SERVIZIO)
const discordOn = () =>
  !!(process.env.DISCORD_BOT_TOKEN && process.env.DISCORD_GUILD_ID && process.env.DISCORD_ROLE_SERVIZIO);
async function discordRole(user, add) {
  if (!discordOn() || !user.discordId) return { ok: false, skipped: true };
  try {
    const r = await fetch(
      `https://discord.com/api/v10/guilds/${process.env.DISCORD_GUILD_ID}/members/${user.discordId}/roles/${process.env.DISCORD_ROLE_SERVIZIO}`,
      {
        method: add ? 'PUT' : 'DELETE',
        headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`, 'X-Audit-Log-Reason': 'Turno GdF Roma RP' },
      }
    );
    return { ok: r.ok };
  } catch (e) {
    console.error('Discord:', e.message);
    return { ok: false };
  }
}

// ---------- sincronizzazione automatica dei ruoli Discord ----------
// Serve solo DISCORD_BOT_TOKEN + DISCORD_GUILD_ID. I ruoli si configurano da Impostazioni (base, avvertimento,
// sospensione, restrizione) e da Gradi (un ruolo per grado). Il ruolo "In servizio" resta gestito dai turni.
const discordBase = () => !!(process.env.DISCORD_BOT_TOKEN && process.env.DISCORD_GUILD_ID);
const isRoleId = (x) => /^\d{17,20}$/.test(x || '');
const RUOLI_KEYS = { roleBase: 'Ruolo base', roleAvvertimento: 'Avvertimento', roleSospensione: 'Sospensione', roleRestrizione: 'Restrizione' };
const TIPO_KEY = { avvertimento: 'roleAvvertimento', sospensione: 'roleSospensione', restrizione: 'roleRestrizione' };
async function ruoliCfg() {
  const out = {};
  for (const k of Object.keys(RUOLI_KEYS)) out[k] = await getSetting(k);
  return out;
}
async function discordFetch(method, url, body) {
  const r = await fetch(`https://discord.com/api/v10/guilds/${process.env.DISCORD_GUILD_ID}/${url}`, {
    method,
    headers: {
      Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`,
      'X-Audit-Log-Reason': 'Sincronizzazione portale GdF Roma RP',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return r;
}
// Calcola i ruoli che l'utente deve avere e li applica in un'unica chiamata, lasciando intatti tutti gli altri ruoli.
async function syncRuoli(userOrId) {
  if (!discordBase()) return { skipped: true };
  const u = userOrId && userOrId._id ? await User.findById(userOrId._id) : await User.findById(userOrId);
  if (!u || !u.discordId || u.ruolo === 'prefettura') return { skipped: true };
  try {
    const cfg = await ruoliCfg();
    const gradi = await Grado.find();
    const g = u.grado ? gradi.find((x) => String(x._id) === String(u.grado._id || u.grado)) : null;
    // senza un grado sul portale non si toccano i gradi che la persona ha già su Discord
    const ruoliGrado = u.attivo && !g ? [] : gradi.flatMap((x) => [x.discordRoleId, x.discordSezioneId]);
    const gestiti = new Set([...ruoliGrado, ...Object.values(cfg)].filter(isRoleId));
    const voluti = new Set();
    if (u.attivo) {
      if (isRoleId(cfg.roleBase)) voluti.add(cfg.roleBase);
      if (g && isRoleId(g.discordRoleId)) voluti.add(g.discordRoleId);
      if (g && isRoleId(g.discordSezioneId)) voluti.add(g.discordSezioneId);
      const att = await Provvedimento.find({ utente: u._id, attivo: true });
      for (const p of att) {
        if (p.dataScadenza && p.dataScadenza < new Date()) continue;
        const k = TIPO_KEY[p.tipo];
        if (k && isRoleId(cfg[k])) voluti.add(cfg[k]);
      }
    }
    const rm = await discordFetch('GET', `members/${u.discordId}`);
    if (!rm.ok) return { ok: false, motivo: rm.status === 404 ? 'utente non presente nel server Discord' : `Discord ha risposto ${rm.status}` };
    const attuali = (await rm.json()).roles || [];
    const nuovi = [...attuali.filter((r) => !gestiti.has(r)), ...voluti];
    const uguali = nuovi.length === attuali.length && nuovi.every((r) => attuali.includes(r));
    if (uguali) return { ok: true, invariato: true };
    const rp = await discordFetch('PATCH', `members/${u.discordId}`, { roles: [...new Set(nuovi)] });
    if (!rp.ok) return { ok: false, motivo: rp.status === 403 ? 'il bot non ha il permesso (il suo ruolo deve stare sopra a quelli da assegnare)' : `Discord ha risposto ${rp.status}` };
    return { ok: true };
  } catch (e) {
    console.error('Discord sync:', e.message);
    return { ok: false, motivo: 'errore di rete' };
  }
}
// testo da aggiungere ai messaggi per l'utente
const esitoSync = (r) => {
  if (!r || r.skipped) return '';
  return r.ok ? ' Ruoli Discord aggiornati.' : ` Ruoli Discord NON aggiornati (${r.motivo}).`;
};

async function chiudiTurno(t, user, chiusoDa = null) {
  t.fine = new Date();
  t.durataMin = Math.max(0, Math.round((t.fine - t.inizio) / 60000));
  t.chiusoDa = chiusoDa;
  await t.save();
  return discordRole(user, false);
}

// spalline: collega public/gradi/<nome-del-grado>.png ai gradi senza immagine
const slug = (x) =>
  String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const ORDINE_CATEGORIE = [
  ['generali', 700],
  ['superiori', 600],
  ['inferiori', 500],
  ['subalterni', 400],
  ['sottufficiali', 300],
  ['qs', 200],
];
const baseCategoria = (cat) => (ORDINE_CATEGORIE.find(([k]) => slug(cat).includes(k)) || [0, 100])[1];
function leggiSpalline() {
  const root = path.join(__dirname, 'public', 'gradi');
  const out = [];
  const walk = (dir, cat) => {
    let voci = [];
    try {
      voci = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {}
    for (const v of voci) {
      const full = path.join(dir, v.name);
      if (v.isDirectory()) walk(full, cat || v.name);
      else if (/\.(png|jpe?g|webp|svg|gif)$/i.test(v.name)) {
        const rel = path.relative(root, full).split(path.sep).map(encodeURIComponent).join('/');
        out.push({ url: '/gradi/' + rel, stem: v.name.replace(/\.[^.]+$/, ''), categoria: cat || '' });
      }
    }
  };
  walk(root, '');
  return out;
}
async function syncSpalline(creaMancanti = false) {
  const files = leggiSpalline();
  const map = new Map(files.map((f) => [slug(f.stem), f]));
  const usati = new Set();
  let collegati = 0;
  let creati = 0;
  const senza = [];
  for (const g of await Grado.find()) {
    const f = map.get(slug(g.nome));
    if (f) {
      usati.add(slug(f.stem));
      let mod = false;
      if (!g.immagine) {
        g.immagine = f.url;
        collegati += 1;
        mod = true;
      }
      if (!g.categoria && f.categoria) {
        g.categoria = f.categoria;
        mod = true;
      }
      if (mod) await g.save();
    } else if (!g.immagine) senza.push(g.nome);
  }
  const nonAbbinati = files.filter((f) => !usati.has(slug(f.stem)));
  if (creaMancanti) {
    for (const f of nonAbbinati) {
      const nome = f.stem.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b\p{L}/gu, (c) => c.toUpperCase());
      if (await Grado.exists({ nome })) continue;
      await Grado.create({ nome, immagine: f.url, categoria: f.categoria, ordine: baseCategoria(f.categoria) });
      creati += 1;
    }
  }
  return { collegati, creati, senza, file: files.length, nonAbbinati: creaMancanti ? [] : nonAbbinati.map((f) => f.stem) };
}

const bot = creaBot({ getSetting, setSetting, syncRuoli, normMatricola, prossimaMatricola, tempPassword, slug });

// ---------- login ----------
const tentativi = new Map();
app.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('login', { title: 'Accesso' });
});

app.post(
  '/login',
  ah(async (req, res) => {
    const ip = req.ip;
    const t = tentativi.get(ip) || { n: 0, until: 0 };
    if (t.until > Date.now()) {
      flash(req, 'Troppi tentativi. Riprova tra qualche minuto.', 'err');
      return res.redirect('/login');
    }
    const u = await User.findOne({ username: String(req.body.username || '').toLowerCase().trim() });
    const ok = u && u.attivo && (await bcrypt.compare(String(req.body.password || ''), u.passwordHash));
    if (!ok) {
      t.n += 1;
      if (t.n >= 6) {
        t.until = Date.now() + 5 * 60 * 1000;
        t.n = 0;
      }
      tentativi.set(ip, t);
      flash(req, 'Credenziali non valide.', 'err');
      return res.redirect('/login');
    }
    tentativi.delete(ip);
    req.session.regenerate((err) => {
      if (err) throw err;
      req.session.uid = String(u._id);
      req.session.csrf = crypto.randomBytes(24).toString('hex');
      res.redirect('/');
    });
  })
);

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

app.get('/password', need(), (req, res) => res.render('password', { title: 'Cambio password' }));
app.post(
  '/password',
  need(),
  ah(async (req, res) => {
    const { vecchia, nuova, conferma } = req.body;
    if (!(await bcrypt.compare(vecchia || '', req.user.passwordHash))) {
      flash(req, 'La password attuale non è corretta.', 'err');
      return res.redirect('/password');
    }
    if (!nuova || nuova.length < 8 || nuova !== conferma) {
      flash(req, 'La nuova password deve avere almeno 8 caratteri e coincidere con la conferma.', 'err');
      return res.redirect('/password');
    }
    req.user.passwordHash = await bcrypt.hash(nuova, 10);
    req.user.mustChangePassword = false;
    await req.user.save();
    flash(req, 'Password aggiornata.');
    res.redirect('/');
  })
);

// ---------- home ----------
app.get(
  '/',
  need(),
  ah(async (req, res) => {
    const r = req.user.ruolo;
    const data = { title: 'Home', turno: null, minSettimana: 0, discordOn: discordOn() };
    if (r !== 'prefettura') {
      data.turno = await Turno.findOne({ utente: req.user._id, fine: null });
      const da = lunedi();
      data.minSettimana = (await minutiRange(da, new Date(da.getTime() + 7 * 864e5), req.user._id))[req.user._id] || 0;
    }
    if (r === 'finanziere') {
      const gest = await Gestione.find({ 'voci.utente': req.user._id }).sort({ settimana: -1 }).limit(2);
      data.gestioni = gest.map((g) => ({
        settimana: g.settimana,
        etichetta: g.etichetta,
        voce: g.voci.find((v) => String(v.utente) === String(req.user._id)),
      }));
      data.provvedimenti = await Provvedimento.find({ utente: req.user._id, attivo: true }).sort({ createdAt: -1 });
      data.supervisioneUrl = await getSetting('supervisioneUrl');
      data.direttive = await Link.find({ sezione: 'direttive' }).sort({ ordine: 1, titolo: 1 }).limit(4);
      data.nDirettive = await Link.countDocuments({ sezione: 'direttive' });
    } else if (r === 'ufficiale') {
      data.nFinanzieri = await User.countDocuments({ ruolo: 'finanziere', attivo: true });
      data.nProvvAttivi = await Provvedimento.countDocuments({ attivo: true });
      data.inServizio = await Turno.countDocuments({ fine: null });
      data.ultimaGestione = await Gestione.findOne().sort({ settimana: -1 });
      data.mancanti = [];
      data.logs = await Log.find().sort({ createdAt: -1 }).limit(6).populate('autore bersaglio');
      // finanzieri senza gestione nell'ultima settimana registrata
      if (data.ultimaGestione) {
        const inGestione = new Set(data.ultimaGestione.voci.map((v) => String(v.utente)));
        const tutti = await User.find({ ruolo: 'finanziere', attivo: true });
        data.mancanti = tutti.filter((u) => !inGestione.has(String(u._id)));
      }
      // sospensioni in scadenza / scadute ancora attive
      data.scadute = await Provvedimento.find({ attivo: true, dataScadenza: { $ne: null, $lt: new Date() } }).populate('utente');
    } else {
      data.gestioni = await Gestione.find().sort({ settimana: -1 }).limit(3);
      data.nFinanzieri = await User.countDocuments({ ruolo: 'finanziere', attivo: true });
    }
    res.render('home', data);
  })
);

// ---------- direttive e normativa (sezioni separate) ----------
const SEZIONI = {
  direttive: {
    path: '/direttive',
    titolo: 'Direttive operative',
    sub: 'Le disposizioni operative in vigore per il servizio.',
    vuoto: 'Nessuna direttiva pubblicata.',
  },
  linee_guida: {
    path: '/normativa',
    titolo: 'Regolamento FdO',
    sub: 'Regolamento delle Forze dell\'Ordine e delle aziende collegate.',
    vuoto: 'Nessun documento del regolamento pubblicato.',
  },
  legale: {
    path: '/normativa',
    titolo: 'Codici e normativa legale',
    sub: 'Codice penale e altri testi di riferimento legale.',
    vuoto: 'Nessun testo legale pubblicato.',
  },
};
const paginaDocumenti = (sezioni, pagina) =>
  ah(async (req, res) => {
    const gruppi = [];
    for (const sezione of sezioni) {
      gruppi.push({ sezione, cfg: SEZIONI[sezione], links: await Link.find({ sezione }).sort({ ordine: 1, titolo: 1 }) });
    }
    res.render('documenti', { title: pagina.titolo, pagina, gruppi });
  });
app.get(
  '/direttive',
  need(),
  paginaDocumenti(['direttive'], { titolo: 'Direttive operative', sub: 'Le disposizioni operative in vigore per il servizio. Ogni documento si apre su Google Docs.' })
);
app.get(
  '/normativa',
  need('ufficiale', 'prefettura'),
  paginaDocumenti(['linee_guida', 'legale'], {
    titolo: 'Normativa',
    sub: 'Regolamento FdO e testi legali di riferimento, in sola consultazione. Ogni documento si apre su Google Docs.',
  })
);
app.get('/linee-guida', (req, res) => res.redirect('/normativa'));

app.post(
  '/direttive',
  need('ufficiale'),
  ah(async (req, res) => {
    const { sezione, titolo, url, descrizione, ordine } = req.body;
    if (!SEZIONI[sezione]) return res.redirect('/direttive');
    const back = SEZIONI[sezione].path;
    if (!titolo || !isUrl(url)) {
      flash(req, 'Compila il titolo e inserisci un link valido (http/https).', 'err');
      return res.redirect(back);
    }
    const l = await Link.create({ sezione, titolo, url, descrizione, ordine: Number(ordine) || 0 });
    await log(req, 'link_aggiunto', `Aggiunto "${l.titolo}" in ${SEZIONI[sezione].titolo}`);
    flash(req, 'Documento aggiunto.');
    res.redirect(back);
  })
);

app.post(
  '/direttive/:id',
  need('ufficiale'),
  ah(async (req, res) => {
    const { titolo, url, descrizione, ordine } = req.body;
    const prima = await Link.findById(req.params.id);
    if (!prima) return res.redirect('/direttive');
    const back = SEZIONI[prima.sezione].path;
    if (!titolo || !isUrl(url)) {
      flash(req, 'Titolo o link non validi.', 'err');
      return res.redirect(back);
    }
    await Link.findByIdAndUpdate(req.params.id, { titolo, url, descrizione, ordine: Number(ordine) || 0 });
    await log(req, 'link_modificato', `Modificato "${titolo}"`);
    flash(req, 'Documento aggiornato.');
    res.redirect(back);
  })
);

app.post(
  '/direttive/:id/elimina',
  need('ufficiale'),
  ah(async (req, res) => {
    const l = await Link.findByIdAndDelete(req.params.id);
    if (!l) return res.redirect('/direttive');
    await log(req, 'link_eliminato', `Eliminato "${l.titolo}"`);
    flash(req, 'Documento eliminato.');
    res.redirect(SEZIONI[l.sezione].path);
  })
);

// ---------- foglio matricole ----------
app.get(
  '/matricole',
  need('ufficiale', 'prefettura'),
  ah(async (req, res) => {
    const utenti = await User.find({ attivo: true }).populate('grado');
    utenti.sort((a, b) => (b.grado?.ordine || 0) - (a.grado?.ordine || 0) || a.cognome.localeCompare(b.cognome));
    const gradi = await Grado.find().sort({ ordine: -1 });
    res.render('matricole', { title: 'Foglio matricole', utenti, gradi });
  })
);

app.post(
  '/matricole/:id',
  need('ufficiale'),
  ah(async (req, res) => {
    const u = await User.findById(req.params.id).populate('grado');
    if (!u) return res.redirect('/matricole');
    const matricola = normMatricola(req.body.matricola);
    if (matricola === null) {
      flash(req, 'La matricola deve avere il formato GF-xx (es. GF-07).', 'err');
      return res.redirect('/matricole');
    }
    if (matricola) {
      const dup = await User.findOne({ matricola, _id: { $ne: u._id } });
      if (dup) {
        flash(req, `La matricola ${matricola} è già assegnata a ${nomeU(dup)}.`, 'err');
        return res.redirect('/matricole');
      }
    }
    const nuovoGrado = mongoose.isValidObjectId(req.body.grado) ? await Grado.findById(req.body.grado) : null;
    const cambi = [];
    if (u.matricola !== matricola) cambi.push(`matricola ${u.matricola || '—'} → ${matricola || '—'}`);
    if (String(u.grado?._id || '') !== String(nuovoGrado?._id || '')) {
      cambi.push(`grado ${u.grado?.nome || '—'} → ${nuovoGrado?.nome || '—'}`);
    }
    u.matricola = matricola;
    u.grado = nuovoGrado?._id || null;
    await u.save();
    if (cambi.length) await log(req, 'matricola_modificata', `${nomeU(u)}: ${cambi.join('; ')}`, u._id);
    const sy = await syncRuoli(u);
    flash(req, 'Scheda aggiornata.' + esitoSync(sy), sy.ok === false ? 'err' : 'ok');
    res.redirect('/matricole');
  })
);

app.get(
  '/matricole.csv',
  need('ufficiale', 'prefettura'),
  ah(async (req, res) => {
    const utenti = await User.find({ attivo: true }).populate('grado');
    utenti.sort((a, b) => (b.grado?.ordine || 0) - (a.grado?.ordine || 0) || a.cognome.localeCompare(b.cognome));
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const righe = [['Matricola', 'Cognome', 'Nome', 'Grado', 'Categoria', 'Ruolo']].concat(
      utenti.map((u) => [u.matricola, u.cognome, u.nome, u.grado?.nome || '', u.grado?.categoria || '', u.ruolo])
    );
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="foglio-matricole.csv"' });
    res.send('\ufeff' + righe.map((r) => r.map(q).join(';')).join('\r\n'));
  })
);

app.get(
  '/militare/:id',
  need('ufficiale'),
  ah(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.redirect('/matricole');
    const m = await User.findById(req.params.id).populate('grado');
    if (!m) return res.redirect('/matricole');
    const [provv, gest, turni, logs, aperto, tot] = await Promise.all([
      Provvedimento.find({ utente: m._id }).sort({ createdAt: -1 }).populate('emessoDa', 'nome cognome'),
      Gestione.find({ 'voci.utente': m._id }).sort({ settimana: -1 }).limit(12),
      Turno.find({ utente: m._id }).sort({ inizio: -1 }).limit(10),
      Log.find({ bersaglio: m._id }).sort({ createdAt: -1 }).limit(30).populate('autore', 'nome cognome username'),
      Turno.findOne({ utente: m._id, fine: null }),
      Turno.aggregate([{ $match: { utente: m._id, fine: { $ne: null } } }, { $group: { _id: null, min: { $sum: '$durataMin' }, n: { $sum: 1 } } }]),
    ]);
    res.render('militare', {
      title: nomeU(m),
      m,
      provv,
      gest,
      turni,
      logs,
      inServizio: !!aperto,
      minTot: tot[0]?.min || 0,
      nTurni: tot[0]?.n || 0,
    });
  })
);

// ---------- gestioni settimanali ----------
app.get(
  '/gestioni',
  need('ufficiale', 'prefettura'),
  ah(async (req, res) => {
    const limit = req.user.ruolo === 'prefettura' ? 3 : 60;
    const gestioni = await Gestione.find()
      .sort({ settimana: -1 })
      .limit(limit)
      .populate('voci.utente', 'nome cognome matricola')
      .populate('creataDa', 'nome cognome');
    res.render('gestioni', { title: 'Gestioni settimanali', gestioni, botAttivo: bot.attivo() });
  })
);

app.get(
  '/gestioni/nuova',
  need('ufficiale'),
  ah(async (req, res) => {
    const finanzieri = await User.find({ ruolo: 'finanziere', attivo: true }).populate('grado');
    finanzieri.sort((a, b) => (b.grado?.ordine || 0) - (a.grado?.ordine || 0) || a.cognome.localeCompare(b.cognome));
    const da = req.query.settimana ? lunedi(new Date(req.query.settimana + 'T12:00:00')) : lunedi();
    const mins = await minutiRange(da, new Date(da.getTime() + 7 * 864e5));
    const ore = {};
    finanzieri.forEach((u) => {
      ore[u._id] = Math.round(((mins[u._id] || 0) / 60) * 2) / 2;
    });
    res.render('gestione-nuova', { title: 'Nuova gestione', finanzieri, ore, settimana: isoDay(da) });
  })
);

app.post(
  '/gestioni',
  need('ufficiale'),
  ah(async (req, res) => {
    const { settimana, etichetta } = req.body;
    const voci = req.body.voci || {};
    const lista = Object.entries(voci)
      .filter(([id, v]) => mongoose.isValidObjectId(id) && ESITI.includes(v.esito))
      .map(([id, v]) => ({
        utente: id,
        ore: Math.max(0, Number(v.ore) || 0),
        esito: v.esito,
        note: String(v.note || '').trim().slice(0, 500),
      }));
    if (!settimana || !lista.length) {
      flash(req, 'Indica la settimana e compila almeno un finanziere (esito).', 'err');
      return res.redirect('/gestioni/nuova');
    }
    const g = await Gestione.create({
      settimana: new Date(settimana),
      etichetta: (etichetta || '').trim(),
      creataDa: req.user._id,
      voci: lista,
    });
    await log(req, 'gestione_creata', `Gestione settimanale del ${new Date(settimana).toLocaleDateString('it-IT')} (${lista.length} finanzieri)`);
    if (!bot.attivo()) flash(req, 'Gestione salvata.');
    else {
      const r = await pubblicaGestione(g._id);
      flash(req, r.ok ? 'Gestione salvata e inviata su Discord.' : `Gestione salvata, ma non inviata su Discord (${r.motivo}).`, r.ok ? 'ok' : 'err');
    }
    res.redirect('/gestioni');
  })
);

async function pubblicaGestione(id) {
  const g = await Gestione.findById(id).populate({ path: 'voci.utente', populate: { path: 'grado' } }).populate('creataDa', 'nome cognome username');
  if (!g) return { ok: false, motivo: 'gestione non trovata' };
  const r = await bot.inviaGestione(g, nomeU(g.creataDa));
  if (r.ok) await Gestione.findByIdAndUpdate(id, { inviataDiscord: new Date() });
  return r;
}

app.post(
  '/gestioni/:id/discord',
  need('ufficiale'),
  ah(async (req, res) => {
    const r = mongoose.isValidObjectId(req.params.id) ? await pubblicaGestione(req.params.id) : { ok: false, motivo: 'gestione non trovata' };
    flash(req, r.ok ? 'Gestione inviata su Discord.' : `Gestione non inviata (${r.motivo}).`, r.ok ? 'ok' : 'err');
    res.redirect('/gestioni');
  })
);

// ---------- provvedimenti ----------
app.get(
  '/provvedimenti',
  need('finanziere', 'ufficiale', 'prefettura'),
  ah(async (req, res) => {
    if (req.user.ruolo === 'prefettura') {
      const lista = await Provvedimento.find().sort({ createdAt: -1 }).limit(300).populate('utente emessoDa', 'nome cognome matricola');
      return res.render('provvedimenti-prefettura', { title: 'Provvedimenti', lista });
    }
    if (req.user.ruolo === 'finanziere') {
      const miei = await Provvedimento.find({ utente: req.user._id }).sort({ createdAt: -1 }).populate('emessoDa', 'nome cognome');
      return res.render('provvedimenti-miei', { title: 'I miei provvedimenti', miei });
    }
    const [lista, finanzieri, categorie, gradi] = await Promise.all([
      Provvedimento.find().sort({ createdAt: -1 }).limit(200).populate('utente emessoDa', 'nome cognome matricola'),
      User.find({ attivo: true, ruolo: { $ne: 'prefettura' } }).sort({ cognome: 1 }),
      Categoria.find().sort({ nome: 1 }),
      Grado.find().sort({ ordine: -1 }),
    ]);
    res.render('provvedimenti', { title: 'Provvedimenti', lista, finanzieri, categorie, gradi });
  })
);

app.post(
  '/provvedimenti',
  need('ufficiale'),
  ah(async (req, res) => {
    const { utente, categoria, motivo, dataScadenza, grado } = req.body;
    const cat = mongoose.isValidObjectId(categoria) ? await Categoria.findById(categoria) : null;
    const u = mongoose.isValidObjectId(utente) ? await User.findById(utente) : null;
    if (!cat || !u || !(motivo || '').trim()) {
      flash(req, 'Seleziona finanziere, categoria e indica il motivo.', 'err');
      return res.redirect('/provvedimenti');
    }
    let extra = '';
    if (cat.tipo === 'promozione' || cat.tipo === 'degradazione') {
      const ng = mongoose.isValidObjectId(grado) ? await Grado.findById(grado) : null;
      if (!ng) {
        flash(req, 'Per promozioni e degradazioni scegli il nuovo grado.', 'err');
        return res.redirect('/provvedimenti');
      }
      const vecchio = u.grado ? (await Grado.findById(u.grado))?.nome : null;
      u.grado = ng._id;
      await u.save();
      extra = ` [${vecchio || '—'} → ${ng.nome}]`;
    }
    if (cat.tipo === 'licenziamento') {
      if (String(u._id) === String(req.user._id)) {
        flash(req, 'Non puoi licenziare te stesso.', 'err');
        return res.redirect('/provvedimenti');
      }
      const aperto = await Turno.findOne({ utente: u._id, fine: null });
      if (aperto) await chiudiTurno(aperto, u, req.user._id);
      u.attivo = false;
      await u.save();
      extra = ' [account disattivato]';
    }
    await Provvedimento.create({
      utente: u._id,
      categoria: cat.nome,
      tipo: cat.tipo,
      motivo: motivo.trim().slice(0, 1000) + extra,
      emessoDa: req.user._id,
      attivo: ['avvertimento', 'sospensione', 'restrizione'].includes(cat.tipo),
      dataScadenza: dataScadenza ? new Date(dataScadenza) : null,
    });
    await log(req, 'provvedimento_applicato', `${cat.nome} a ${nomeU(u)}: ${motivo.trim().slice(0, 200)}${extra}`, u._id);
    const sy = await syncRuoli(u);
    flash(req, 'Provvedimento registrato.' + esitoSync(sy), sy.ok === false ? 'err' : 'ok');
    res.redirect('/provvedimenti');
  })
);

app.post(
  '/provvedimenti/:id/revoca',
  need('ufficiale'),
  ah(async (req, res) => {
    const p = await Provvedimento.findById(req.params.id).populate('utente');
    if (p && p.attivo) {
      p.attivo = false;
      p.revocatoDa = req.user._id;
      await p.save();
      await log(req, 'provvedimento_revocato', `Revocato/chiuso: ${p.categoria} a ${nomeU(p.utente)}`, p.utente._id);
    }
    const sy = p ? await syncRuoli(p.utente._id) : {};
    flash(req, 'Provvedimento chiuso.' + esitoSync(sy), sy.ok === false ? 'err' : 'ok');
    res.redirect('/provvedimenti');
  })
);

// ---------- portale sanzioni e verbali ----------
const MAPPA_CODICI = new Map(CODICI.map((c) => [c.id, c]));
app.locals.euro = Calcolo.euro;
app.locals.penaTesto = Calcolo.pena;
app.locals.dataFatto = (s) => String(s || '').replace(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}).*$/, '$3/$2/$1 $4');
const testoBreve = (x, n) => (typeof x === 'string' ? x : '').trim().slice(0, n);

// verbali validi degli ultimi 24 mesi per la stessa persona
async function precedenti(nome) {
  const chiave = slug(nome);
  if (chiave.length < 3) return { n: 0, punti: 0, codici: [] };
  const da = new Date();
  da.setMonth(da.getMonth() - 24);
  const lista = await Verbale.find({ chiave, annullato: false, createdAt: { $gte: da } });
  return {
    n: lista.length,
    punti: lista.reduce((s, v) => s + (v.esito.punti || 0), 0),
    codici: [...new Set(lista.flatMap((v) => v.codici))],
  };
}

app.get('/sanzioni', need('finanziere', 'ufficiale'), (req, res) => {
  res.render('sanzioni', { title: 'Portale sanzioni', codiciJson: JSON.stringify(CODICI).replace(/</g, '\\u003c') });
});

app.get(
  '/sanzioni/precedenti',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => res.json(await precedenti(testoBreve(req.query.nome, 80))))
);

app.post(
  '/verbali',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    let scelte = [];
    try {
      scelte = JSON.parse(testoBreve(req.body.voci, 20000));
    } catch (e) {}
    if (!Array.isArray(scelte)) scelte = [];
    const trasgressore = testoBreve(req.body.trasgressore, 80);
    const fatto = testoBreve(req.body.fatto, 16);
    const chiave = slug(trasgressore);
    if (chiave.length < 3 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(fatto)) {
      flash(req, 'Indica nome e cognome del trasgressore, data e ora del fatto.', 'err');
      return res.redirect('/sanzioni');
    }
    // importi e recidiva si ricalcolano qui: quello che arriva dal browser è solo la scelta
    const { codici: recidive } = await precedenti(trasgressore);
    const esito = Calcolo.calcola(MAPPA_CODICI, scelte.slice(0, 40), { notte: Calcolo.isNotte(fatto), recidive });
    if (!esito.voci.length) {
      flash(req, 'Aggiungi almeno una violazione al verbale.', 'err');
      return res.redirect('/sanzioni');
    }
    const anno = new Intl.DateTimeFormat('it-IT', { year: 'numeric', timeZone: 'Europe/Rome' }).format(new Date());
    const cont = await Contatore.findOneAndUpdate({ _id: `verbali-${anno}` }, { $inc: { n: 1 } }, { upsert: true, new: true });
    const v = await Verbale.create({
      numero: `${anno}/${String(cont.n).padStart(4, '0')}`,
      trasgressore,
      chiave,
      targa: testoBreve(req.body.targa, 40).toUpperCase(),
      luogo: testoBreve(req.body.luogo, 120),
      fatto,
      descrizione: testoBreve(req.body.descrizione, 2000),
      agente: req.user._id,
      agenteNome: [req.user.grado?.nome, nomeU(req.user), req.user.matricola && `(${req.user.matricola})`].filter(Boolean).join(' '),
      codici: esito.voci.map((x) => x.id),
      esito,
    });
    await log(req, 'verbale_emesso', `Verbale ${v.numero} a ${v.trasgressore}: ${Calcolo.euro(esito.totale)}`);
    flash(req, `Verbale ${v.numero} registrato.`);
    res.redirect('/verbali/' + v._id);
  })
);

app.get(
  '/verbali',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    const q = testoBreve(req.query.q, 80);
    const filtro = req.user.ruolo === 'ufficiale' ? {} : { agente: req.user._id };
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filtro.$or = [{ trasgressore: re }, { numero: re }, { targa: re }, { agenteNome: re }];
    }
    const lista = await Verbale.find(filtro).sort({ createdAt: -1 }).limit(200);
    res.render('verbali', { title: 'Verbali', lista, q });
  })
);

app.get(
  '/verbali/:id',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    const v = mongoose.isValidObjectId(req.params.id) ? await Verbale.findById(req.params.id).populate('annullatoDa', 'nome cognome') : null;
    if (!v || (req.user.ruolo !== 'ufficiale' && String(v.agente) !== String(req.user._id))) {
      return res.status(404).render('errore', { msg: 'Verbale non trovato.' });
    }
    res.render('verbale', { title: `Verbale ${v.numero}`, v, testo: Calcolo.testo(v, v.esito) });
  })
);

app.post(
  '/verbali/:id/annulla',
  need('ufficiale'),
  ah(async (req, res) => {
    const v = mongoose.isValidObjectId(req.params.id) ? await Verbale.findById(req.params.id) : null;
    if (!v) return res.redirect('/verbali');
    const motivo = testoBreve(req.body.motivo, 300);
    if (!motivo) flash(req, "Indica il motivo dell'annullamento.", 'err');
    else if (!v.annullato) {
      v.annullato = true;
      v.annullatoDa = req.user._id;
      v.motivoAnnullo = motivo;
      await v.save();
      await log(req, 'verbale_annullato', `Annullato il verbale ${v.numero} a ${v.trasgressore}: ${motivo}`);
      flash(req, 'Verbale annullato: non conta più per la recidiva.');
    }
    res.redirect('/verbali/' + v._id);
  })
);

// ---------- turni (shift) ----------
app.post(
  '/turno/inizio',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    if (await Turno.exists({ utente: req.user._id, fine: null })) {
      flash(req, 'Sei già in servizio.', 'err');
      return res.redirect('/');
    }
    const sosp = await Provvedimento.findOne({
      utente: req.user._id,
      tipo: 'sospensione',
      attivo: true,
      $or: [{ dataScadenza: null }, { dataScadenza: { $gt: new Date() } }],
    });
    if (sosp) {
      flash(req, `Sei sospeso dal servizio (${sosp.categoria}): non puoi iniziare un turno.`, 'err');
      return res.redirect('/');
    }
    await Turno.create({ utente: req.user._id, inizio: new Date() });
    const d = await discordRole(req.user, true);
    if (d.skipped || d.ok) flash(req, d.ok ? 'Turno iniziato: ruolo "In servizio" assegnato su Discord.' : 'Turno iniziato.');
    else flash(req, 'Turno iniziato, ma non sono riuscito ad assegnare il ruolo su Discord.', 'err');
    res.redirect('/');
  })
);

app.post(
  '/turno/fine',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    const t = await Turno.findOne({ utente: req.user._id, fine: null });
    if (!t) {
      flash(req, 'Non hai un turno in corso.', 'err');
      return res.redirect('/');
    }
    const d = await chiudiTurno(t, req.user, req.user._id);
    const durata = app.locals.fmtMin(t.durataMin);
    if (d.skipped || d.ok) flash(req, `Turno concluso: ${durata}.${d.ok ? ' Ruolo "In servizio" rimosso.' : ''}`);
    else flash(req, `Turno concluso (${durata}), ma non sono riuscito a rimuovere il ruolo su Discord.`, 'err');
    res.redirect('/');
  })
);

app.get(
  '/turni',
  need('ufficiale'),
  ah(async (req, res) => {
    const aperti = await Turno.find({ fine: null }).populate({ path: 'utente', populate: { path: 'grado' } }).sort({ inizio: 1 });
    const da = lunedi();
    const mins = await minutiRange(da, new Date(da.getTime() + 7 * 864e5));
    const tutti = await User.find({ ruolo: 'finanziere', attivo: true }).populate('grado');
    const classifica = tutti.map((u) => ({ u, min: mins[u._id] || 0 })).sort((a, b) => b.min - a.min);
    res.render('turni', { title: 'Turni', aperti, classifica, da, discordOn: discordOn() });
  })
);

app.post(
  '/turni/:id/chiudi',
  need('ufficiale'),
  ah(async (req, res) => {
    const t = await Turno.findById(req.params.id).populate('utente');
    if (t && !t.fine) {
      await chiudiTurno(t, t.utente, req.user._id);
      await log(req, 'turno_chiuso_forzato', `Chiuso il turno di ${nomeU(t.utente)} (${app.locals.fmtMin(t.durataMin)})`, t.utente._id);
    }
    flash(req, 'Turno chiuso.');
    res.redirect('/turni');
  })
);

// ---------- registro (log) ----------
app.get(
  '/logs',
  need('ufficiale'),
  ah(async (req, res) => {
    const filtro = {};
    if (req.query.azione) filtro.azione = String(req.query.azione);
    const logs = await Log.find(filtro).sort({ createdAt: -1 }).limit(300).populate('autore bersaglio', 'nome cognome username');
    const azioni = await Log.distinct('azione');
    res.render('logs', { title: 'Registro attività', logs, azioni, azione: req.query.azione || '' });
  })
);

// ---------- utenti ----------
app.get(
  '/utenti',
  need('ufficiale'),
  ah(async (req, res) => {
    const utenti = await User.find().populate('grado').sort({ attivo: -1, cognome: 1 });
    const gradi = await Grado.find().sort({ ordine: -1 });
    res.render('utenti', { title: 'Utenti', utenti, gradi });
  })
);

app.post(
  '/utenti',
  need('ufficiale'),
  ah(async (req, res) => {
    const { username, nome, cognome, ruolo, matricola, grado, discordId } = req.body;
    if (!username || !nome || !cognome || !['finanziere', 'ufficiale', 'prefettura'].includes(ruolo)) {
      flash(req, 'Compila username, nome, cognome e ruolo.', 'err');
      return res.redirect('/utenti');
    }
    if (await User.findOne({ username: username.toLowerCase().trim() })) {
      flash(req, 'Username già esistente.', 'err');
      return res.redirect('/utenti');
    }
    let mat = normMatricola(matricola);
    if (mat === null) {
      flash(req, 'La matricola deve avere il formato GF-xx (es. GF-07).', 'err');
      return res.redirect('/utenti');
    }
    if (mat && (await User.exists({ matricola: mat }))) {
      flash(req, `La matricola ${mat} è già assegnata.`, 'err');
      return res.redirect('/utenti');
    }
    if (!mat && ruolo !== 'prefettura') mat = await prossimaMatricola();
    const pwd = tempPassword();
    const u = await User.create({
      username,
      nome,
      cognome,
      ruolo,
      discordId: /^\d{17,20}$/.test(discordId || '') ? discordId : '',
      matricola: mat,
      grado: mongoose.isValidObjectId(grado) ? grado : null,
      passwordHash: await bcrypt.hash(pwd, 10),
    });
    await log(req, 'utente_creato', `Creato ${u.username} (${ruolo})`, u._id);
    const sy = await syncRuoli(u);
    flash(req, `Utente ${u.username} creato. Password temporanea (mostrata una sola volta): ${pwd}.${esitoSync(sy)}`);
    res.redirect('/utenti');
  })
);

app.post(
  '/utenti/:id/ruolo',
  need('ufficiale'),
  ah(async (req, res) => {
    const u = await User.findById(req.params.id);
    if (u && ['finanziere', 'ufficiale', 'prefettura'].includes(req.body.ruolo)) {
      if (String(u._id) === String(req.user._id) && req.body.ruolo !== 'ufficiale') {
        flash(req, 'Non puoi togliere a te stesso il ruolo di ufficiale.', 'err');
        return res.redirect('/utenti');
      }
      const prima = u.ruolo;
      u.ruolo = req.body.ruolo;
      await u.save();
      if (prima !== u.ruolo) await log(req, 'ruolo_modificato', `${u.username}: ${prima} → ${u.ruolo}`, u._id);
      var sy = await syncRuoli(u);
    }
    flash(req, 'Ruolo aggiornato.' + esitoSync(sy), sy && sy.ok === false ? 'err' : 'ok');
    res.redirect('/utenti');
  })
);

app.post(
  '/utenti/:id/reset',
  need('ufficiale'),
  ah(async (req, res) => {
    const u = await User.findById(req.params.id);
    if (!u) return res.redirect('/utenti');
    const pwd = tempPassword();
    u.passwordHash = await bcrypt.hash(pwd, 10);
    u.mustChangePassword = true;
    await u.save();
    await log(req, 'password_reimpostata', `Reimpostata password di ${u.username}`, u._id);
    flash(req, `Nuova password temporanea per ${u.username}: ${pwd}`);
    res.redirect('/utenti');
  })
);

app.post(
  '/utenti/:id/discord',
  need('ufficiale'),
  ah(async (req, res) => {
    const id = String(req.body.discordId || '').trim();
    if (id && !/^\d{17,20}$/.test(id)) {
      flash(req, "L'ID Discord è un numero di 17-20 cifre.", 'err');
      return res.redirect('/utenti');
    }
    const u = await User.findByIdAndUpdate(req.params.id, { discordId: id });
    if (u) await log(req, 'discord_collegato', `${u.username}: ID Discord ${id || 'rimosso'}`, u._id);
    const sy = u && id ? await syncRuoli(u._id) : {};
    flash(req, 'ID Discord aggiornato.' + esitoSync(sy), sy.ok === false ? 'err' : 'ok');
    res.redirect('/utenti');
  })
);

app.post(
  '/utenti/:id/sync',
  need('ufficiale'),
  ah(async (req, res) => {
    const u = await User.findById(req.params.id);
    if (!u) return res.redirect('/utenti');
    const sy = await syncRuoli(u);
    if (sy.skipped) flash(req, 'Niente da sincronizzare: collega prima l\'ID Discord (e configura bot e server).', 'err');
    else flash(req, `${nomeU(u)}:` + esitoSync(sy), sy.ok ? 'ok' : 'err');
    res.redirect(req.body.torna === 'militare' ? '/militare/' + u._id : '/utenti');
  })
);

app.post(
  '/utenti/:id/elimina',
  need('ufficiale'),
  ah(async (req, res) => {
    const u = await User.findById(req.params.id);
    if (!u) return res.redirect('/utenti');
    if (String(u._id) === String(req.user._id)) {
      flash(req, 'Non puoi eliminare il tuo account.', 'err');
      return res.redirect('/utenti');
    }
    if (req.body.conferma !== u.username) {
      flash(req, `Per eliminare ${u.username} scrivi il suo username nella conferma.`, 'err');
      return res.redirect('/utenti');
    }
    const aperto = await Turno.findOne({ utente: u._id, fine: null });
    if (aperto) await chiudiTurno(aperto, u, req.user._id);
    u.attivo = false;
    await u.save();
    const sy = await syncRuoli(u); // toglie i ruoli gestiti su Discord prima di cancellare
    await Turno.deleteMany({ utente: u._id });
    await Provvedimento.deleteMany({ utente: u._id });
    await Gestione.updateMany({}, { $pull: { voci: { utente: u._id } } });
    await User.findByIdAndDelete(u._id);
    await log(req, 'utente_eliminato', `Eliminato definitivamente ${nomeU(u)} (${u.username})`);
    flash(req, `Account di ${nomeU(u)} eliminato definitivamente.` + esitoSync(sy), sy.ok === false ? 'err' : 'ok');
    res.redirect('/utenti');
  })
);

app.post(
  '/utenti/:id/attivo',
  need('ufficiale'),
  ah(async (req, res) => {
    const u = await User.findById(req.params.id);
    if (!u) return res.redirect('/utenti');
    if (String(u._id) === String(req.user._id)) {
      flash(req, 'Non puoi disattivare il tuo account.', 'err');
      return res.redirect('/utenti');
    }
    u.attivo = !u.attivo;
    await u.save();
    await log(req, u.attivo ? 'utente_riattivato' : 'utente_disattivato', u.username, u._id);
    if (!u.attivo) {
      const aperto = await Turno.findOne({ utente: u._id, fine: null });
      if (aperto) await chiudiTurno(aperto, u, req.user._id);
    }
    const sy = await syncRuoli(u);
    flash(req, (u.attivo ? 'Utente riattivato.' : 'Utente disattivato.') + esitoSync(sy), sy.ok === false ? 'err' : 'ok');
    res.redirect('/utenti');
  })
);

// ---------- ingressi da Discord ----------
app.get(
  '/ingressi',
  need('ufficiale'),
  ah(async (req, res) => {
    const tutti = await Ingresso.find().sort({ createdAt: -1 });
    const collegati = new Set((await User.find({ discordId: { $ne: '' } })).map((u) => u.discordId));
    res.render('ingressi', {
      title: 'Ingressi Discord',
      attivo: bot.attivo(),
      stato: bot.stato,
      attesa: tutti.filter((i) => i.stato === 'attesa' && !collegati.has(i.discordId)),
      falliti: tutti.filter((i) => i.stato === 'creato' && i.dmInviato === false && collegati.has(i.discordId)),
      ignorati: tutti.filter((i) => i.stato === 'ignorato' && !collegati.has(i.discordId)),
      liberi: await User.find({ discordId: '', attivo: true, ruolo: { $ne: 'prefettura' } }).sort({ cognome: 1 }),
    });
  })
);

app.post(
  '/ingressi/controlla',
  need('ufficiale'),
  ah(async (req, res) => {
    await bot.controlla();
    res.redirect('/ingressi');
  })
);

app.post(
  '/ingressi/:id/approva',
  need('ufficiale'),
  ah(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id) || !bot.attivo()) return res.redirect('/ingressi');
    if (mongoose.isValidObjectId(req.body.account)) {
      const i = await Ingresso.findById(req.params.id);
      const u = await User.findOne({ _id: req.body.account, discordId: '' });
      if (!i || !u || (await User.exists({ discordId: i.discordId }))) {
        flash(req, 'Collegamento non riuscito: account già collegato.', 'err');
        return res.redirect('/ingressi');
      }
      u.discordId = i.discordId;
      await u.save();
      i.stato = 'collegato';
      await i.save();
      await log(req, 'discord_collegato', `${u.username}: collegato a @${i.username}`, u._id);
      const sy = await syncRuoli(u);
      flash(req, `${nomeU(u)} collegato a @${i.username}.` + esitoSync(sy), sy.ok === false ? 'err' : 'ok');
      return res.redirect('/ingressi');
    }
    const r = await bot.approva(req.params.id, req.user._id);
    if (r.errore) flash(req, r.errore, 'err');
    else if (r.dm) flash(req, `Account ${r.utente.username} (${r.utente.matricola}) creato: credenziali inviate in privato.`);
    else flash(req, `Account ${r.utente.username} (${r.utente.matricola}) creato, ma il messaggio privato non è arrivato. Usa «Invia nuove credenziali».`, 'err');
    res.redirect('/ingressi');
  })
);

app.post(
  '/ingressi/:id/ignora',
  need('ufficiale'),
  ah(async (req, res) => {
    if (mongoose.isValidObjectId(req.params.id)) await Ingresso.findOneAndUpdate({ _id: req.params.id, stato: 'attesa' }, { stato: 'ignorato' });
    res.redirect('/ingressi');
  })
);

app.post(
  '/ingressi/:id/credenziali',
  need('ufficiale'),
  ah(async (req, res) => {
    const r = mongoose.isValidObjectId(req.params.id) && bot.attivo() ? await bot.nuoveCredenziali(req.params.id) : null;
    if (!r) flash(req, 'Account non trovato.', 'err');
    else {
      await log(req, 'password_reimpostata', `Nuove credenziali per ${r.utente.username}`, r.utente._id);
      if (r.dm) flash(req, `Nuove credenziali inviate a ${nomeU(r.utente)}.`);
      else flash(req, `Messaggio privato non consegnato. Dai tu le credenziali: ${r.utente.username} / ${r.pwd}`, 'err');
    }
    res.redirect('/ingressi');
  })
);

// ---------- gradi ----------
app.get(
  '/gradi',
  need('ufficiale'),
  ah(async (req, res) => {
    const gradi = await Grado.find().sort({ ordine: -1 });
    res.render('gradi', { title: 'Gradi', gradi, discordSync: discordBase() });
  })
);

app.post(
  '/gradi',
  need('ufficiale'),
  ah(async (req, res) => {
    const { nome, ordine, immagine } = req.body;
    if (!nome) {
      flash(req, 'Indica il nome del grado.', 'err');
      return res.redirect('/gradi');
    }
    await Grado.create({ nome, ordine: Number(ordine) || 0, immagine: (immagine || '').trim() });
    await log(req, 'grado_aggiunto', nome);
    flash(req, 'Grado aggiunto.');
    res.redirect('/gradi');
  })
);

app.post(
  '/gradi/sync',
  need('ufficiale'),
  ah(async (req, res) => {
    const r = await syncSpalline(req.body.crea === '1');
    if (!r.file) flash(req, 'Nessuna immagine trovata in public/gradi (sottocartelle comprese).', 'err');
    else {
      let msg = `Collegate ${r.collegati} spalline` + (r.creati ? `, creati ${r.creati} gradi nuovi` : '') + '.';
      if (r.nonAbbinati.length) msg += ` File senza grado corrispondente: ${r.nonAbbinati.join(', ')}. Rinominali come il grado oppure usa "Crea i gradi mancanti".`;
      flash(req, msg);
    }
    res.redirect('/gradi');
  })
);

app.post(
  '/gradi/:id',
  need('ufficiale'),
  ah(async (req, res) => {
    const { nome, ordine, immagine } = req.body;
    const rid = String(req.body.discordRoleId || '').trim();
    if (rid && !isRoleId(rid)) {
      flash(req, "L'ID del ruolo Discord è un numero di 17-20 cifre.", 'err');
      return res.redirect('/gradi');
    }
    await Grado.findByIdAndUpdate(req.params.id, { nome, ordine: Number(ordine) || 0, immagine: (immagine || '').trim(), discordRoleId: rid });
    await log(req, 'grado_modificato', nome);
    flash(req, 'Grado aggiornato.');
    res.redirect('/gradi');
  })
);

app.post(
  '/gradi/:id/elimina',
  need('ufficiale'),
  ah(async (req, res) => {
    if (await User.exists({ grado: req.params.id })) {
      flash(req, 'Impossibile eliminare: ci sono utenti con questo grado.', 'err');
      return res.redirect('/gradi');
    }
    const g = await Grado.findByIdAndDelete(req.params.id);
    if (g) await log(req, 'grado_eliminato', g.nome);
    flash(req, 'Grado eliminato.');
    res.redirect('/gradi');
  })
);

// ---------- impostazioni ----------
app.get(
  '/impostazioni',
  need('ufficiale'),
  ah(async (req, res) => {
    res.render('impostazioni', {
      title: 'Impostazioni',
      supervisioneUrl: await getSetting('supervisioneUrl'),
      categorie: await Categoria.find().sort({ nome: 1 }),
      ruoli: await ruoliCfg(),
      canaleGestioni: await getSetting('canaleGestioni'),
      ruoliKeys: RUOLI_KEYS,
      discordSync: discordBase(),
    });
  })
);

app.post(
  '/impostazioni',
  need('ufficiale'),
  ah(async (req, res) => {
    const url = (req.body.supervisioneUrl || '').trim();
    if (url && !isUrl(url)) {
      flash(req, 'Link non valido.', 'err');
      return res.redirect('/impostazioni');
    }
    await setSetting('supervisioneUrl', url);
    await log(req, 'impostazioni_modificate', 'Aggiornato link supervisione allievi');
    flash(req, 'Impostazioni salvate.');
    res.redirect('/impostazioni');
  })
);

app.post(
  '/impostazioni/ruoli',
  need('ufficiale'),
  ah(async (req, res) => {
    for (const k of Object.keys(RUOLI_KEYS)) {
      const v = String(req.body[k] || '').trim();
      if (v && !isRoleId(v)) {
        flash(req, `ID ruolo non valido per «${RUOLI_KEYS[k]}»: deve essere un numero di 17-20 cifre.`, 'err');
        return res.redirect('/impostazioni');
      }
    }
    for (const k of Object.keys(RUOLI_KEYS)) await setSetting(k, String(req.body[k] || '').trim());
    await log(req, 'impostazioni_modificate', 'Aggiornati i ruoli Discord');
    flash(req, 'Ruoli Discord salvati.');
    res.redirect('/impostazioni');
  })
);

app.post(
  '/impostazioni/canale',
  need('ufficiale'),
  ah(async (req, res) => {
    const v = String(req.body.canaleGestioni || '').trim();
    if (v && !isRoleId(v)) flash(req, "L'ID del canale è un numero di 17-20 cifre.", 'err');
    else {
      await setSetting('canaleGestioni', v);
      await log(req, 'impostazioni_modificate', 'Aggiornato il canale delle gestioni');
      flash(req, 'Canale salvato.');
    }
    res.redirect('/impostazioni');
  })
);

app.post(
  '/impostazioni/discord/sync',
  need('ufficiale'),
  ah(async (req, res) => {
    if (!discordBase()) {
      flash(req, 'Configura DISCORD_BOT_TOKEN e DISCORD_GUILD_ID su Render.', 'err');
      return res.redirect('/impostazioni');
    }
    const utenti = await User.find({ discordId: { $ne: '' }, ruolo: { $ne: 'prefettura' } });
    let ok = 0;
    const falliti = [];
    for (const u of utenti) {
      const r = await syncRuoli(u);
      if (r.ok) ok++;
      else if (!r.skipped) falliti.push(`${nomeU(u)} (${r.motivo})`);
    }
    await log(req, 'discord_sync', `Sincronizzati i ruoli Discord: ${ok} ok, ${falliti.length} errori`);
    if (falliti.length) flash(req, `Aggiornati ${ok} utenti. Errori: ${falliti.slice(0, 6).join('; ')}${falliti.length > 6 ? '…' : ''}`, 'err');
    else flash(req, `Ruoli Discord aggiornati per ${ok} utenti.`);
    res.redirect('/impostazioni');
  })
);

app.post(
  '/impostazioni/categorie',
  need('ufficiale'),
  ah(async (req, res) => {
    const { nome, tipo } = req.body;
    if (!nome || !['avvertimento', 'sospensione', 'altro'].includes(tipo)) {
      flash(req, 'Indica nome e tipo.', 'err');
      return res.redirect('/impostazioni');
    }
    await Categoria.create({ nome, tipo });
    await log(req, 'categoria_aggiunta', nome);
    flash(req, 'Categoria aggiunta.');
    res.redirect('/impostazioni');
  })
);

app.post(
  '/impostazioni/categorie/:id/elimina',
  need('ufficiale'),
  ah(async (req, res) => {
    const c = await Categoria.findByIdAndDelete(req.params.id);
    if (c) await log(req, 'categoria_eliminata', c.nome);
    flash(req, 'Categoria eliminata.');
    res.redirect('/impostazioni');
  })
);

// ---------- errori ----------
app.use((req, res) => res.status(404).render('errore', { msg: 'Pagina non trovata.' }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('errore', { msg: 'Errore interno del server.' });
});

// ---------- avvio e dati iniziali ----------
async function seed() {
  if (!(await Grado.countDocuments())) {
    const S = 'Sottufficiali', Q = 'QS';
    const gradi = [
      ['Allievo Finanziere', S], ['Finanziere', S], ['Finanziere Scelto', S], ['Appuntato', S],
      ['Appuntato Scelto', S], ['Appuntato Scelto QS', Q], ['Vice Brigadiere', S], ['Brigadiere', S],
      ['Brigadiere Capo', S], ['Brigadiere Capo QS', Q], ['Maresciallo', S], ['Maresciallo Ordinario', S],
      ['Maresciallo Capo', S], ['Maresciallo Aiutante', S], ['Luogotenente', S],
      ['Sottotenente', 'Ufficiali Subalterni'], ['Tenente', 'Ufficiali Subalterni'],
      ['Capitano', 'Ufficiali Inferiori'],
      ['Maggiore', 'Ufficiali Superiori'], ['Tenente Colonnello', 'Ufficiali Superiori'], ['Colonnello', 'Ufficiali Superiori'],
      ['Generale di Brigata', 'Ufficiali Generali'], ['Generale di Divisione', 'Ufficiali Generali'],
      ["Generale di Corpo d'Armata", 'Ufficiali Generali'],
    ];
    await Grado.insertMany(gradi.map(([nome, categoria], i) => ({ nome, categoria, ordine: i + 1 })));
  }
  const categorie = [
    ['Promozione', 'promozione'],
    ['Nota di Merito', 'merito'],
    ['Degradazione', 'degradazione'],
    ['Licenziamento', 'licenziamento'],
    ['Avvertimento Inattività', 'avvertimento'],
    ['Messaggio DM', 'altro'],
    ['N/A', 'altro'],
    ['Inattività Concordata', 'altro'],
    ['Avvertimento', 'avvertimento'],
    ['Sospensione dalla Guida', 'restrizione'],
    ['Sospensione', 'sospensione'],
    ['Avvertimento+Messaggio DM', 'avvertimento'],
    ['Sospensione dal Serv. + Avv.', 'sospensione'],
  ];
  for (const [nome, tipo] of categorie) {
    if (!(await Categoria.exists({ nome }))) await Categoria.create({ nome, tipo });
  }
  await syncSpalline();
  await bot.precaricaRuoli();
  if (!(await User.exists({ ruolo: 'ufficiale' }))) {
    const username = (process.env.ADMIN_USERNAME || 'admin').toLowerCase();
    const pwd = process.env.ADMIN_PASSWORD || tempPassword();
    await User.create({
      username,
      nome: 'Comando',
      cognome: 'Generale',
      ruolo: 'ufficiale',
      passwordHash: await bcrypt.hash(pwd, 10),
    });
    console.log('==============================================');
    console.log(`Creato primo ufficiale: ${username} / ${pwd}`);
    console.log('Al primo accesso verrà chiesto di cambiare la password.');
    console.log('==============================================');
  }
}

// ogni 10 minuti chiude i provvedimenti arrivati a scadenza e toglie i relativi ruoli Discord
async function chiudiScaduti() {
  try {
    const scaduti = await Provvedimento.find({ attivo: true, dataScadenza: { $ne: null, $lt: new Date() } });
    for (const p of scaduti) {
      p.attivo = false;
      await p.save();
      await Log.create({ azione: 'provvedimento_scaduto', descrizione: `Scaduto: ${p.categoria}`, autore: p.emessoDa, bersaglio: p.utente });
      await syncRuoli(p.utente);
    }
  } catch (e) {
    console.error('Scadenze:', e.message);
  }
}

mongoose
  .connect(MONGODB_URI)
  .then(seed)
  .then(() => {
    const port = process.env.PORT || 3000;
    app.listen(port, () => console.log(`Portale GdF Roma RP in ascolto sulla porta ${port}`));
    setInterval(chiudiScaduti, 10 * 60 * 1000);
    chiudiScaduti();
    bot.avvia();
  })
  .catch((e) => {
    console.error('Errore di avvio:', e);
    process.exit(1);
  });
