require('dotenv').config();
process.env.TZ = 'Europe/Rome'; // settimane e turni seguono l'ora italiana anche se il server è altrove
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { User, Grado, Link, Gestione, Categoria, Provvedimento, Log, Setting, Turno, Azzeramento, Verbale, Modulo, Foto, Contatore, Ingresso, ESITI } = require('./models');
const roblox = require('./roblox');
const { MODULI, puoSupervisionare, valore, leggi, ruoliPing, decidi } = require('./moduli');
const { getSetting, setSetting, tempPassword, slug, normMatricola, prossimaMatricola, discordBase, isRoleId, RUOLI_KEYS, contaAvvertimento, contaAvvertimenti, ruoliCfg, importaDaDiscord, syncRuoli } = require('./comune');
const creaBot = require('./bot-discord');
const servizio = require('./servizio');
const { lunedi, piuGiorni, msTurno, minutiTurno, minutiRange, discordOn, discordRole, fissaFine, chiudiTurno } = servizio;
const { consiglia, ore: oreTesto } = require('./consigli');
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
app.set('x-powered-by', false);
app.locals.me = null;
app.locals.flash = null;
app.locals.csrf = '';
app.locals.path = '';
app.locals.ESITI = ESITI;
app.locals.d = (x) => (x ? new Date(x).toLocaleDateString('it-IT', { timeZone: 'Europe/Rome' }) : '—');
app.locals.fineProvv = (p) => (p.finoA ? ' · ' + p.finoA : p.dataScadenza ? ' fino al ' + app.locals.d(p.dataScadenza) : '');
app.locals.dt = (x) => (x ? new Date(x).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Rome' }) : '—');
app.locals.fmtMin = servizio.fmtMin;
app.locals.minutiTurno = minutiTurno;
app.locals.msTurno = msTurno;
app.locals.nomeCompleto = (u) => (u ? `${u.nome} ${u.cognome}`.trim() || u.username : '—');

// protezioni del browser: niente pagine del portale dentro altri siti, moduli solo verso il portale
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "frame-ancestors 'none'; form-action 'self'; base-uri 'self'; object-src 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    ...(process.env.NODE_ENV === 'production' ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
  });
  next();
});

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
      if (u && u.attivo && (req.session.versione || 0) === (u.versioneSessione || 0)) {
        req.user = u;
        res.locals.me = u;
        req.bloccoRoblox = u.ruolo !== 'prefettura' && !u.robloxStato && (await getSetting('robloxObbligatorio')) !== 'no';
        res.set({ 'Cache-Control': 'no-store' });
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

// senza account Roblox si aprono solo queste pagine; gli ufficiali anche le impostazioni, per poter togliere il blocco se Roblox non risponde
const senzaRoblox = (req) => {
  const p = req.path.toLowerCase().replace(/\/$/, '');
  return ['/roblox', '/password'].includes(p) || (req.user.ruolo === 'ufficiale' && /^\/(pin|impostazioni)(\/|$)/.test(p));
};

const need = (...roles) => (req, res, next) => {
  if (!req.user) return res.redirect('/login');
  if (req.user.mustChangePassword && req.path !== '/password') return res.redirect('/password');
  if (req.bloccoRoblox && !senzaRoblox(req)) return res.redirect('/roblox');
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
const isUrl = (s) => /^https?:\/\/\S+$/i.test(s || '');

const nomeU = (u) => (u ? `${u.nome} ${u.cognome}`.trim() || u.username : '—');

// settimane e turni
const isoDay = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// testo da aggiungere ai messaggi per l'utente
const esitoSync = (r) => {
  if (!r || r.skipped) return '';
  return r.ok ? ' Ruoli Discord aggiornati.' : ` Ruoli Discord NON aggiornati (${r.motivo}).`;
};

// spalline: collega public/gradi/<nome-del-grado>.png ai gradi senza immagine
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

const bot = creaBot();

// ---------- login ----------
// errori consecutivi: 6 dallo stesso indirizzo o 10 sullo stesso account bloccano per 5 minuti
const tentativi = new Map();
const BLOCCO = 5 * 60 * 1000;
const bloccato = (k) => (tentativi.get(k)?.until || 0) > Date.now();
const segnaErrore = (k, max) => {
  const ora = Date.now();
  if (tentativi.size > 5000) for (const [x, v] of tentativi) if (ora - v.ultimo > BLOCCO) tentativi.delete(x);
  const t = tentativi.get(k) || { n: 0, until: 0 };
  t.n += 1;
  t.ultimo = ora;
  if (t.n >= max) {
    t.until = ora + BLOCCO;
    t.n = 0;
  }
  tentativi.set(k, t);
};
app.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('login', { title: 'Accesso' });
});

app.post(
  '/login',
  ah(async (req, res) => {
    const username = String(req.body.username || '').toLowerCase().trim().slice(0, 60);
    const chiavi = ['ip:' + req.ip, 'account:' + username];
    if (chiavi.some(bloccato)) {
      flash(req, 'Troppi tentativi. Riprova tra qualche minuto.', 'err');
      return res.redirect('/login');
    }
    const u = await User.findOne({ username });
    const ok = u && u.attivo && (await bcrypt.compare(String(req.body.password || ''), u.passwordHash));
    if (!ok) {
      segnaErrore(chiavi[0], 6);
      segnaErrore(chiavi[1], 10);
      flash(req, 'Credenziali non valide.', 'err');
      return res.redirect('/login');
    }
    chiavi.forEach((k) => tentativi.delete(k));
    req.session.regenerate((err) => {
      if (err) throw err;
      req.session.uid = String(u._id);
      req.session.versione = u.versioneSessione || 0;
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
    req.user.versioneSessione = (req.user.versioneSessione || 0) + 1;
    await req.user.save();
    req.session.versione = req.user.versioneSessione;
    flash(req, 'Password aggiornata.');
    res.redirect('/');
  })
);

// ---------- verifica Roblox e foto della tessera ----------
const altroConRoblox = (id, mio) => User.exists({ robloxId: id, _id: { $ne: mio } });
async function salvaFoto(utente, robloxId) {
  const f = await roblox.scatta(robloxId);
  await Foto.findOneAndUpdate({ utente }, { tipo: f.tipo, dati: f.dati }, { upsert: true });
}
const ROBLOX_GIU = 'Roblox non risponde in questo momento. Riprova tra un minuto.';

app.get(
  '/roblox',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    if (req.user.robloxStato === 'verificato') return res.redirect('/');
    const nome = String(req.query.nome || '').trim().replace(/^@/, '').slice(0, 20);
    let trovato = null, foto = '', errore = '';
    if (nome) {
      try {
        trovato = await roblox.cerca(nome);
        if (!trovato) errore = `Nessun account Roblox si chiama «${nome}».`;
        else if (await altroConRoblox(trovato.id, req.user._id)) {
          trovato = null;
          errore = 'Questo account Roblox è già collegato a un\'altra persona. Se è il tuo, avvisa un ufficiale.';
        } else foto = await roblox.urlFoto(trovato.id);
      } catch (e) {
        console.error('Roblox:', e.message);
        trovato = null;
        errore = ROBLOX_GIU;
      }
    }
    res.render('roblox', { title: 'Verifica Roblox', blocco: !req.user.robloxStato, nome, trovato, foto, errore });
  })
);

app.post(
  '/roblox',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    if (req.user.robloxStato === 'verificato') return res.redirect('/');
    try {
      const r = await roblox.cerca(String(req.body.nome || '').trim());
      if (!r || (await altroConRoblox(r.id, req.user._id))) {
        flash(req, 'Account non trovato o già collegato a un\'altra persona.', 'err');
        return res.redirect('/roblox');
      }
      await salvaFoto(req.user._id, r.id);
      // un ufficiale può già confermare chiunque, quindi il suo account vale subito
      const subito = req.user.ruolo === 'ufficiale';
      const adesso = new Date();
      await User.findByIdAndUpdate(req.user._id, { robloxId: r.id, robloxNome: r.nome, robloxStato: subito ? 'verificato' : 'attesa', robloxIl: subito ? adesso : null, robloxFoto: adesso, robloxRifiutato: false });
      await log(req, 'roblox_indicato', `${nomeU(req.user)} ha indicato l'account Roblox ${r.nome}`, req.user._id);
      flash(req, subito ? 'Tessera rilasciata.' : 'Foto scattata. La tessera diventa valida quando un ufficiale conferma il tuo account.');
      res.redirect('/');
    } catch (e) {
      console.error('Roblox:', e.message);
      flash(req, ROBLOX_GIU, 'err');
      res.redirect('/roblox');
    }
  })
);

app.post(
  '/roblox/foto',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    const u = req.user;
    if (!u.robloxStato) return res.redirect('/roblox');
    if (u.robloxFoto && Date.now() - u.robloxFoto < 60000) flash(req, 'Aspetta un minuto prima di rifare la foto.', 'err');
    else {
      try {
        await salvaFoto(u._id, u.robloxId);
        await User.findByIdAndUpdate(u._id, { robloxFoto: new Date() });
        flash(req, 'Foto aggiornata.');
      } catch (e) {
        console.error('Roblox:', e.message);
        flash(req, ROBLOX_GIU, 'err');
      }
    }
    res.redirect('/');
  })
);

app.get(
  '/foto/:id',
  need(),
  ah(async (req, res) => {
    const mia = req.params.id === String(req.user._id);
    const f = mongoose.isValidObjectId(req.params.id) && (mia || req.user.ruolo === 'ufficiale') ? await Foto.findOne({ utente: req.params.id }) : null;
    if (!f) return res.status(404).send('');
    res.set({ 'Content-Type': f.tipo, 'Cache-Control': 'private, max-age=86400' });
    res.send(f.dati);
  })
);

app.get(
  '/roblox/verifiche',
  need('ufficiale'),
  ah(async (req, res) => {
    const tutti = await User.find({ attivo: true, ruolo: { $ne: 'prefettura' } }).populate('grado').sort({ cognome: 1, nome: 1 });
    const con = (stato) => tutti.filter((u) => (u.robloxStato || '') === stato);
    res.render('roblox-verifiche', { title: 'Verifiche Roblox', attesa: con('attesa'), verificati: con('verificato'), mancano: con('') });
  })
);

app.post(
  '/roblox/verifiche/:id',
  need('ufficiale'),
  ah(async (req, res) => {
    const conferma = req.body.esito === 'conferma';
    const account = String(req.body.account || '');
    // l'account deve essere ancora quello visto dall'ufficiale
    const filtro = { _id: req.params.id, robloxId: account };
    if (conferma) filtro.robloxStato = 'attesa';
    const cambio = conferma ? { robloxStato: 'verificato', robloxIl: new Date() } : { robloxId: '', robloxNome: '', robloxStato: '', robloxIl: null, robloxFoto: null, robloxRifiutato: true };
    const u = mongoose.isValidObjectId(req.params.id) && account ? await User.findOneAndUpdate(filtro, cambio) : null;
    if (!u) flash(req, 'Richiesta cambiata o già gestita: controlla di nuovo.', 'err');
    else {
      if (!conferma) await Foto.deleteOne({ utente: u._id });
      await log(req, conferma ? 'roblox_confermato' : 'roblox_annullato', `${conferma ? 'Confermato' : 'Annullato'} l'account Roblox di ${nomeU(u)}`, u._id);
      flash(req, conferma ? `Tessera di ${nomeU(u)} valida.` : `${nomeU(u)} dovrà indicare di nuovo il suo account.`);
    }
    res.redirect('/roblox/verifiche');
  })
);

// ---------- PIN delle pagine riservate ----------
// Il PIN sta cifrato nel database e si sceglie dal sito. PIN_RISERVATO su Render, se presente, lo sostituisce (utile se viene dimenticato).
const PAGINE_PIN = ['/gradi', '/logs', '/impostazioni'];
const PIN_DURATA = 30 * 60 * 1000;
const pinValido = (x) => /^\d{4,8}$/.test(x);
const pinHash = () => getSetting('pinRiservato');
const segnoPin = (hash) => crypto.createHash('sha256').update(process.env.PIN_RISERVATO || hash).digest('hex');
const sbloccaPin = (req, hash) => {
  req.session.pin = { fino: Date.now() + PIN_DURATA, segno: segnoPin(hash) };
};

app.use(
  ah(async (req, res, next) => {
    // le rotte di Express non distinguono maiuscole e minuscole: il controllo nemmeno
    const p = req.path.toLowerCase();
    const pagina = PAGINE_PIN.find((x) => p === x || p.startsWith(x + '/'));
    // chi non è un ufficiale viene fermato dai controlli delle singole pagine
    if (!pagina || !req.user || req.user.ruolo !== 'ufficiale' || req.user.mustChangePassword) return next();
    const hash = await pinHash();
    const s = req.session.pin;
    if ((hash || process.env.PIN_RISERVATO) && s && s.fino > Date.now() && s.segno === segnoPin(hash)) {
      sbloccaPin(req, hash);
      return next();
    }
    if (req.method !== 'GET') {
      flash(req, 'Il PIN è scaduto: inseriscilo e ripeti la modifica.', 'err');
      return res.redirect(pagina);
    }
    res.render('pin', { title: 'PIN', nuovo: !hash && !process.env.PIN_RISERVATO, torna: pagina });
  })
);

app.post(
  '/pin',
  need('ufficiale'),
  ah(async (req, res) => {
    const torna = PAGINE_PIN.includes(req.body.torna) ? req.body.torna : '/impostazioni';
    const pin = String(req.body.pin || '').trim();
    const hash = await pinHash();
    if (!hash && !process.env.PIN_RISERVATO) {
      if (!pinValido(pin) || pin !== String(req.body.conferma || '').trim()) {
        flash(req, 'Il PIN deve avere da 4 a 8 cifre e coincidere con la conferma.', 'err');
        return res.redirect(torna);
      }
      const nuovo = await bcrypt.hash(pin, 10);
      await setSetting('pinRiservato', nuovo);
      await log(req, 'pin_modificato', 'Impostato il PIN delle pagine riservate');
      sbloccaPin(req, nuovo);
      return res.redirect(torna);
    }
    const chiave = 'pin:' + req.user._id;
    if (bloccato(chiave)) {
      flash(req, 'Troppi PIN errati. Riprova tra 5 minuti.', 'err');
      return res.redirect(torna);
    }
    if (process.env.PIN_RISERVATO ? pin !== process.env.PIN_RISERVATO.trim() : !(await bcrypt.compare(pin, hash))) {
      segnaErrore(chiave, 5);
      if (bloccato(chiave)) await log(req, 'pin_errato', '5 PIN errati di fila: accesso alle pagine riservate bloccato per 5 minuti');
      flash(req, 'PIN non corretto.', 'err');
      return res.redirect(torna);
    }
    tentativi.delete(chiave);
    sbloccaPin(req, hash);
    res.redirect(torna);
  })
);

app.post(
  '/impostazioni/pin',
  need('ufficiale'),
  ah(async (req, res) => {
    const pin = String(req.body.pin || '').trim();
    if (process.env.PIN_RISERVATO) flash(req, 'Il PIN è fissato su Render con PIN_RISERVATO: cambialo lì.', 'err');
    else if (!pinValido(pin) || pin !== String(req.body.conferma || '').trim()) flash(req, 'Il PIN deve avere da 4 a 8 cifre e coincidere con la conferma.', 'err');
    else {
      const nuovo = await bcrypt.hash(pin, 10);
      await setSetting('pinRiservato', nuovo);
      await log(req, 'pin_modificato', 'Cambiato il PIN delle pagine riservate');
      sbloccaPin(req, nuovo);
      flash(req, 'PIN cambiato. Gli altri ufficiali dovranno inserire quello nuovo.');
    }
    res.redirect('/impostazioni');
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
      data.minSettimana = (await minutiRange(da, piuGiorni(da, 7), req.user._id))[req.user._id] || 0;
      data.oreMinime = (await soglieOre()).minime;
    }
    if (r === 'finanziere') {
      const gest = await Gestione.find({ 'voci.utente': req.user._id }).sort({ settimana: -1 }).limit(2);
      data.gestioni = gest.map((g) => ({
        settimana: g.settimana,
        etichetta: g.etichetta,
        voce: g.voci.find((v) => String(v.utente) === String(req.user._id)),
      }));
      data.provvedimenti = await Provvedimento.find({ utente: req.user._id, attivo: true }).sort({ createdAt: -1 });
      data.direttive = await Link.find({ sezione: 'direttive' }).sort({ ordine: 1, titolo: 1 }).limit(4);
      data.nDirettive = await Link.countDocuments({ sezione: 'direttive' });
    } else if (r === 'ufficiale') {
      data.nFinanzieri = await User.countDocuments({ ruolo: 'finanziere', attivo: true });
      data.nProvvAttivi = await Provvedimento.countDocuments({ attivo: true });
      data.nRoblox = await User.countDocuments({ attivo: true, robloxStato: 'attesa' });
      data.nSupervisioni = await Modulo.countDocuments({ tipo: 'supervisione', stato: 'attesa' });
      data.inServizio = await Turno.countDocuments({ fine: null });
      data.ultimaGestione = await Gestione.findOne().sort({ settimana: -1 });
      data.mancanti = [];
      const collegati = new Set((await User.find({ discordId: { $ne: '' } })).map((x) => x.discordId));
      data.nIngressi = (await Ingresso.find({ stato: 'attesa' })).filter((i) => !collegati.has(i.discordId)).length;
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
    const mins = await minutiRange(da, piuGiorni(da, 7));
    const quadro = new Map((await quadroOre(da)).righe.map((x) => [String(x.u._id), x.c]));
    const ore = {};
    finanzieri.forEach((u) => {
      ore[u._id] = Math.round(((mins[u._id] || 0) / 60) * 2) / 2;
    });
    res.render('gestione-nuova', { title: 'Nuova gestione', finanzieri, ore, consigli: quadro, settimana: isoDay(da) });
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
    const bozza = await bozzaConsiglio(req.query, categorie);
    res.render('provvedimenti', { title: 'Provvedimenti', lista, finanzieri, categorie, gradi, bozza, botAttivo: bot.attivo() });
  })
);

app.post(
  '/provvedimenti',
  need('ufficiale'),
  ah(async (req, res) => {
    const { utente, categoria, motivo, dataScadenza, grado } = req.body;
    const cambio = {};
    const cat = mongoose.isValidObjectId(categoria) ? await Categoria.findById(categoria) : null;
    const u = mongoose.isValidObjectId(utente) ? await User.findById(utente) : null;
    if (!cat || !u || !(motivo || '').trim()) {
      flash(req, 'Seleziona finanziere, categoria e indica il motivo.', 'err');
      return res.redirect('/provvedimenti');
    }
    const settimanaOre = giornoValido(req.body.settimanaOre) ? req.body.settimanaOre : '';
    if (settimanaOre && (await Provvedimento.exists({ utente: u._id, settimanaOre, revocatoDa: null }))) {
      flash(req, `Per questa settimana ${nomeU(u)} ha già un provvedimento legato alle ore.`, 'err');
      return res.redirect('/ore?settimana=' + settimanaOre);
    }
    let extra = '';
    if (cat.tipo === 'promozione' || cat.tipo === 'degradazione') {
      const ng = mongoose.isValidObjectId(grado) ? await Grado.findById(grado) : null;
      if (!ng) {
        flash(req, 'Per promozioni e degradazioni scegli il nuovo grado.', 'err');
        return res.redirect('/provvedimenti');
      }
      cambio.gradoPrima = u.grado || null;
      cambio.gradoDopo = ng._id;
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
      // credenziali annullate: password casuale che nessuno conosce e sessioni aperte chiuse
      u.passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      u.mustChangePassword = true;
      u.versioneSessione = (u.versioneSessione || 0) + 1;
      u.credenzialiRevocate = true;
      await u.save();
      extra = ' [account disattivato]';
    }
    // chi ha già un avvertimento dato direttamente su Discord riceve quello successivo
    const importati = await importaDaDiscord(u._id);
    const conta = contaAvvertimento({ tipo: cat.tipo, categoria: cat.nome });
    const p = await Provvedimento.create({
      ...cambio,
      settimanaOre,
      finoA: String(req.body.finoA || '').trim().slice(0, 120),
      livello: conta ? (await contaAvvertimenti(u._id)) + 1 : 0,
      utente: u._id,
      categoria: cat.nome,
      tipo: cat.tipo,
      motivo: motivo.trim().slice(0, 1000) + extra,
      emessoDa: req.user._id,
      attivo: ['avvertimento', 'sospensione', 'restrizione', 'reparto'].includes(cat.tipo),
      dataScadenza: dataScadenza ? new Date(dataScadenza) : null,
    });
    await log(req, 'provvedimento_applicato', `${cat.nome} a ${nomeU(u)}: ${motivo.trim().slice(0, 200)}${extra}`, u._id);
    const sy = await syncRuoli(u);
    let esito = 'Provvedimento registrato.' + (cat.tipo === 'licenziamento' && sy.ok ? ' Tolti tutti i ruoli GdF su Discord.' : esitoSync(sy));
    if (cat.tipo === 'licenziamento') {
      esito += ' Credenziali annullate.';
      if (sy.skipped) esito += u.discordId ? ' Il bot non è collegato: togli i ruoli Discord a mano.' : " Manca l'ID Discord: togli i ruoli a mano.";
    }
    if (importati) esito += ` Aggiunti allo storico ${importati} provvedimenti che aveva già su Discord.`;
    let inviato = true;
    if (bot.attivo()) {
      const inv = await pubblicaProvvedimento(p._id);
      inviato = inv.ok;
      if (!inv.ok) esito += ` Scheda NON inviata su Discord (${inv.motivo}).`;
      else esito += inv.ping ? ' Scheda inviata su Discord.' : ' Scheda inviata su Discord senza ping: a questa persona manca l\'ID Discord.';
    }
    flash(req, esito, sy.ok === false || !inviato ? 'err' : 'ok');
    res.redirect(settimanaOre ? '/ore?settimana=' + settimanaOre : '/provvedimenti');
  })
);

async function pubblicaProvvedimento(id) {
  const p = await Provvedimento.findById(id).populate('utente emessoDa gradoPrima gradoDopo');
  if (!p || !p.utente) return { ok: false, motivo: 'provvedimento non trovato' };
  const r = await bot.inviaProvvedimento(p);
  await Provvedimento.findByIdAndUpdate(id, r.ok ? { inviatoDiscord: new Date(), erroreDiscord: '' } : { erroreDiscord: r.motivo });
  return r;
}

// solo per le schede che Discord ha rifiutato
app.post(
  '/provvedimenti/:id/discord',
  need('ufficiale'),
  ah(async (req, res) => {
    const p = mongoose.isValidObjectId(req.params.id) ? await Provvedimento.findById(req.params.id) : null;
    if (!p || !p.erroreDiscord) return res.redirect('/provvedimenti');
    const r = await pubblicaProvvedimento(p._id);
    flash(req, r.ok ? 'Scheda inviata su Discord.' : `Scheda non inviata (${r.motivo}).`, r.ok ? 'ok' : 'err');
    res.redirect('/provvedimenti');
  })
);

app.post(
  '/provvedimenti/:id/revoca',
  need('ufficiale'),
  ah(async (req, res) => {
    const p = await Provvedimento.findById(req.params.id).populate('utente');
    if (p && p.attivo) {
      await importaDaDiscord(p.utente._id);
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

// ---------- moduli di servizio: interventi, uso dell'arma, supervisioni ----------
app.locals.valore = valore;
app.locals.puoSupervisionare = puoSupervisionare;
const puoCompilare = (req, res, next) => {
  if (req.params.tipo !== 'supervisioni' || puoSupervisionare(req.user)) return next();
  res.status(403).render('errore', { msg: 'Le supervisioni può farle solo chi è da Finanziere in su.' });
};
const moduloDi = (req) => (Object.hasOwn(MODULI, req.params.tipo) ? MODULI[req.params.tipo] : null);
const nonTrovato = (res) => res.status(404).render('errore', { msg: 'Pagina non trovata.' });
async function apriModulo(req, def) {
  const m = def && mongoose.isValidObjectId(req.params.id) ? await Modulo.findById(req.params.id) : null;
  return m && m.tipo === def.tipo && (req.user.ruolo === 'ufficiale' || String(m.autore) === String(req.user._id)) ? m : null;
}
async function pubblicaModulo(m) {
  const r = await bot.inviaModulo(m);
  await Modulo.findByIdAndUpdate(m._id, r.ok ? { inviatoDiscord: new Date(), erroreDiscord: '', canaleDiscord: r.canale, messaggioDiscord: r.messaggio } : { erroreDiscord: r.motivo });
  return r;
}
async function paginaModulo(req, res, def, dati) {
  const allievi = def.valutata ? (await User.find({ attivo: true, ruolo: 'finanziere' }).populate('grado')).filter((u) => /^allievo/i.test(u.grado?.nome || '')).map(nomeU) : [];
  res.render('modulo-nuovo', { title: def.nuovo, def, chiave: req.params.tipo, dati, allievi });
}

app.get(
  '/moduli/:tipo',
  need('finanziere', 'ufficiale'),
  puoCompilare,
  ah(async (req, res) => {
    const def = moduloDi(req);
    if (!def) return nonTrovato(res);
    const filtro = { tipo: def.tipo };
    if (req.user.ruolo !== 'ufficiale') filtro.autore = req.user._id;
    res.render('moduli', { title: def.titolo, def, chiave: req.params.tipo, lista: await Modulo.find(filtro).sort({ createdAt: -1 }).limit(200) });
  })
);

app.get(
  '/moduli/:tipo/nuovo',
  need('finanziere', 'ufficiale'),
  puoCompilare,
  ah(async (req, res) => {
    const def = moduloDi(req);
    if (!def) return nonTrovato(res);
    const adesso = app.locals.oraCampo(new Date());
    await paginaModulo(req, res, def, def.iniziali(req.user, { nome: nomeU(req.user), adesso, oggi: adesso.slice(0, 10) }));
  })
);

app.post(
  '/moduli/:tipo',
  need('finanziere', 'ufficiale'),
  puoCompilare,
  ah(async (req, res) => {
    const def = moduloDi(req);
    if (!def) return nonTrovato(res);
    const { dati, errore } = leggi(def, req.body);
    if (errore) {
      // si torna al form con quello che era già scritto
      res.locals.flash = { type: 'err', text: errore };
      res.status(400);
      return paginaModulo(req, res, def, dati);
    }
    const anno = new Date().getFullYear();
    const cont = await Contatore.findOneAndUpdate({ _id: `${def.tipo}-${anno}` }, { $inc: { n: 1 } }, { upsert: true, new: true });
    const m = await Modulo.create({
      tipo: def.tipo,
      numero: `${anno}/${String(cont.n).padStart(4, '0')}`,
      autore: req.user._id,
      autoreNome: [req.user.grado?.nome, nomeU(req.user), req.user.matricola && `(${req.user.matricola})`].filter(Boolean).join(' '),
      autoreDiscord: req.user.discordId || '',
      dati,
      stato: def.valutata ? 'attesa' : '',
    });
    await log(req, `modulo_${def.tipo}`, `${def.uno} ${m.numero}: ${def.riassunto(dati)}`);
    const r = await pubblicaModulo(m);
    flash(req, `Registrazione ${m.numero} completata${r.ok ? ' e inviata su Discord.' : `, ma non inviata su Discord (${r.motivo}).`}`, r.ok ? 'ok' : 'err');
    res.redirect(`/moduli/${req.params.tipo}/${m._id}`);
  })
);

app.get(
  '/moduli/:tipo/:id',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    const def = moduloDi(req);
    const m = await apriModulo(req, def);
    if (!m) return nonTrovato(res);
    res.render('modulo', { title: `${def.uno} ${m.numero}`, def, chiave: req.params.tipo, m });
  })
);

// solo per i moduli che Discord non ha ancora ricevuto
app.post(
  '/moduli/:tipo/:id/discord',
  need('finanziere', 'ufficiale'),
  ah(async (req, res) => {
    const m = await apriModulo(req, moduloDi(req));
    if (!m) return nonTrovato(res);
    if (!m.inviatoDiscord) {
      const r = await pubblicaModulo(m);
      flash(req, r.ok ? 'Inviato su Discord.' : `Non inviato (${r.motivo}).`, r.ok ? 'ok' : 'err');
    }
    res.redirect(`/moduli/${req.params.tipo}/${m._id}`);
  })
);

app.post(
  '/moduli/:tipo/:id/esito',
  need('ufficiale'),
  ah(async (req, res) => {
    const def = moduloDi(req);
    const m = await apriModulo(req, def);
    if (!m || !def.valutata || !['accettata', 'rifiutata'].includes(req.body.esito)) return nonTrovato(res);
    const dopo = await decidi(m._id, req.body.esito, { nome: nomeU(req.user), discordId: req.user.discordId, utente: req.user._id });
    if (!dopo) flash(req, 'Questa supervisione è già stata valutata.', 'err');
    else {
      const r = await bot.aggiornaModulo(dopo);
      flash(req, `Supervisione ${req.body.esito}.${r.ok || r.skipped ? '' : ` Il messaggio su Discord non è stato aggiornato (${r.motivo}).`}`, r.ok || r.skipped ? 'ok' : 'err');
    }
    res.redirect(`/moduli/${req.params.tipo}/${m._id}`);
  })
);

// ---------- turni (shift) ----------
for (const [percorso, azione] of [['inizio', servizio.inizia], ['pausa', servizio.pausa], ['ripresa', servizio.riprendi], ['fine', servizio.termina]]) {
  app.post(
    '/turno/' + percorso,
    need('finanziere', 'ufficiale'),
    ah(async (req, res) => {
      const r = await azione(req.user);
      flash(req, r.testo, r.ok ? 'ok' : 'err');
      res.redirect('/');
    })
  );
}
app.get(
  '/turni',
  need('ufficiale'),
  ah(async (req, res) => {
    const aperti = await Turno.find({ fine: null }).populate({ path: 'utente', populate: { path: 'grado' } }).sort({ inizio: 1 });
    const da = lunedi();
    const mins = await minutiRange(da, piuGiorni(da, 7));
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

// ---------- portale ore ----------
app.locals.oreTesto = oreTesto;
app.locals.oraCampo = (d) => `${isoDay(new Date(d))}T${String(new Date(d).getHours()).padStart(2, '0')}:${String(new Date(d).getMinutes()).padStart(2, '0')}`;

const giornoValido = (x) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(new Date(x + 'T12:00:00').getTime());
const settimanaDa = (x) => {
  const oggi = lunedi();
  const da = giornoValido(x) ? lunedi(new Date(x + 'T12:00:00')) : oggi;
  return da > oggi ? oggi : da;
};
const datiSettimana = (da) => ({
  da,
  ultimo: piuGiorni(da, 6),
  settimana: isoDay(da),
  prima: isoDay(piuGiorni(da, -7)),
  dopo: isoDay(piuGiorni(da, 7)),
  inCorso: isoDay(da) === isoDay(lunedi()),
});
async function soglieOre() {
  return { minime: Number(await getSetting('oreMinime')) || 5, promo: Number(await getSetting('orePromozione')) || 10 };
}

// grado subito sopra; il passaggio a ufficiale non si propone mai da solo
function gradoDopo(gradi, g) {
  if (!g) return null;
  const n = gradi.find((x) => x.ordine > g.ordine);
  const uff = (x) => /^ufficiali/i.test(x.categoria);
  return n && (uff(g) || !uff(n)) ? n : null;
}

async function quadroOre(da) {
  const a = piuGiorni(da, 7);
  const settimana = isoDay(da);
  const [soglie, utenti, turni, provv, gradi, gestioni, archivio] = await Promise.all([
    soglieOre(),
    User.find({ attivo: true, ruolo: { $ne: 'prefettura' } }).populate('grado'),
    Turno.find({ inizio: { $gte: da, $lt: a } }),
    Provvedimento.find(),
    Grado.find().sort({ ordine: 1 }),
    Gestione.find({ settimana: { $gte: piuGiorni(da, -1), $lt: a } }).sort({ createdAt: 1 }),
    Azzeramento.find({ ripristinato: false }),
  ]);
  const perUtente = (lista) => {
    const m = new Map();
    for (const x of lista) m.set(String(x.utente), [...(m.get(String(x.utente)) || []), x]);
    return m;
  };
  const suoiTurni = perUtente(turni), suoiProvv = perUtente(provv);
  const voci = new Map();
  for (const g of gestioni) if (isoDay(lunedi(g.settimana)) === settimana) for (const v of g.voci) voci.set(String(v.utente), v);
  const azzerati = new Set();
  for (const z of archivio) for (const t of z.turni) if (new Date(t.inizio) >= da && new Date(t.inizio) < a) azzerati.add(String(t.utente));
  const ora = new Date();
  const righe = [];
  for (const u of utenti) {
    const id = String(u._id);
    const t = suoiTurni.get(id) || [], p = suoiProvv.get(id) || [], voce = voci.get(id) || null;
    if (!t.length && !voce && (u.ruolo === 'ufficiale' || u.createdAt >= a)) continue;
    const min = t.reduce((n, x) => n + minutiTurno(x, ora), 0);
    const validi = p.filter((x) => x.attivo && (!x.dataScadenza || x.dataScadenza > ora));
    const succ = gradoDopo(gradi, u.grado);
    const applicato = p.find((x) => x.settimanaOre === settimana && !x.revocatoDa);
    righe.push({
      u, min, voce,
      turni: t.length,
      aperto: t.some((x) => !x.fine),
      applicato: applicato ? applicato.categoria : '',
      gradoSuccessivo: succ,
      c: u.ruolo !== 'finanziere' ? null : consiglia({
        min, ...soglie,
        inCorso: settimana === isoDay(lunedi()),
        // sospensione che copre almeno una parte della settimana
        sospeso: p.some((x) => x.tipo === 'sospensione' && x.createdAt < a && (validi.includes(x) || (x.attivo ? x.dataScadenza : x.updatedAt) > da)),
        giustificato: ['Assente giustificato', 'Inattività Concordata'].includes(voce?.esito),
        nuovo: u.createdAt >= da,
        azzerate: azzerati.has(id),
        oreGestione: voce ? voce.ore : 0,
        avvertimenti: validi.filter(contaAvvertimento).length,
        promosso: p.some((x) => x.tipo === 'promozione' && ora - x.createdAt < 14 * 864e5),
        gradoSuccessivo: succ ? succ.nome : '',
      }),
    });
  }
  righe.sort((x, y) => y.min - x.min || (y.u.grado?.ordine || 0) - (x.u.grado?.ordine || 0));
  return { righe, soglie, nSettimana: turni.length };
}

// modulo dei provvedimenti già compilato quando si arriva da "Applica"
async function bozzaConsiglio(q, categorie) {
  const nomi = { avvertimento: 'Avvertimento', sospensione: 'Sospensione', promozione: 'Promozione', merito: 'Nota di Merito' };
  if (!Object.hasOwn(nomi, String(q.consiglio)) || !mongoose.isValidObjectId(q.utente) || !giornoValido(q.settimana)) return null;
  const da = settimanaDa(q.settimana);
  const { righe, soglie } = await quadroOre(da);
  const r = righe.find((x) => String(x.u._id) === String(q.utente));
  const cat = categorie.find((c) => c.nome === nomi[q.consiglio]) || categorie.find((c) => c.tipo === q.consiglio);
  if (!r || !cat) return null;
  const sett = `nella settimana dal ${app.locals.d(da)}`;
  return {
    utente: String(r.u._id),
    nome: nomeU(r.u),
    categoria: String(cat._id),
    grado: q.consiglio === 'promozione' && r.gradoSuccessivo ? String(r.gradoSuccessivo._id) : '',
    settimana: isoDay(da),
    motivo: ['promozione', 'merito'].includes(q.consiglio)
      ? `${oreTesto(r.min)} di servizio ${sett}, ben oltre il minimo di ${oreTesto(soglie.minime * 60)}.`
      : `${oreTesto(r.min)} di servizio ${sett}, sotto il minimo di ${oreTesto(soglie.minime * 60)}.`,
  };
}

app.get(
  '/ore',
  need('ufficiale'),
  ah(async (req, res) => {
    const da = settimanaDa(req.query.settimana);
    const q = await quadroOre(da);
    const archivio = await Azzeramento.find().sort({ createdAt: -1 }).limit(5).populate('autore', 'nome cognome username');
    res.render('ore', {
      title: 'Portale ore',
      ...datiSettimana(da),
      ...q,
      totale: q.righe.reduce((n, x) => n + x.min, 0),
      nTutti: await Turno.countDocuments({}),
      archivio,
    });
  })
);

app.get(
  '/ore/:utente',
  need('ufficiale'),
  ah(async (req, res) => {
    const u = mongoose.isValidObjectId(req.params.utente) ? await User.findById(req.params.utente).populate('grado') : null;
    if (!u || u.ruolo === 'prefettura') return res.redirect('/ore');
    const da = settimanaDa(req.query.settimana);
    const turni = await Turno.find({ utente: u._id, inizio: { $gte: da, $lt: piuGiorni(da, 7) } }).sort({ inizio: 1 });
    const min = (await minutiRange(da, piuGiorni(da, 7), u._id))[u._id] || 0;
    res.render('ore-persona', { title: `Turni di ${nomeU(u)}`, u, turni, min, soglie: await soglieOre(), ...datiSettimana(da) });
  })
);

app.post(
  '/ore/soglie',
  need('ufficiale'),
  ah(async (req, res) => {
    const minime = Number(req.body.minime), promo = Number(req.body.promo);
    if (!(minime >= 0.5) || !(promo > minime) || promo > 168) flash(req, 'Le ore per il premio devono essere più di quelle minime (al massimo 168).', 'err');
    else {
      await setSetting('oreMinime', String(minime));
      await setSetting('orePromozione', String(promo));
      await log(req, 'soglie_ore', `Soglie settimanali: minimo ${oreTesto(minime * 60)}, premio da ${oreTesto(promo * 60)}`);
      flash(req, 'Soglie salvate.');
    }
    res.redirect('/ore?settimana=' + isoDay(settimanaDa(req.body.settimana)));
  })
);

app.post(
  '/ore/azzera',
  need('ufficiale'),
  ah(async (req, res) => {
    const da = settimanaDa(req.body.settimana);
    const torna = '/ore?settimana=' + isoDay(da);
    if (String(req.body.conferma || '').trim().toUpperCase() !== 'AZZERA' || !['settimana', 'tutto'].includes(req.body.ambito)) {
      flash(req, 'Per azzerare i turni scrivi AZZERA nel campo di conferma.', 'err');
      return res.redirect(torna);
    }
    const tutto = req.body.ambito === 'tutto';
    const turni = await Turno.find(tutto ? {} : { inizio: { $gte: da, $lt: piuGiorni(da, 7) } });
    if (!turni.length) {
      flash(req, 'Non ci sono turni da azzerare.', 'err');
      return res.redirect(torna);
    }
    const ora = new Date();
    const descrizione = tutto ? 'Tutto lo storico' : `Settimana dal ${app.locals.d(da)}`;
    // prima l'archivio, poi la cancellazione: se qualcosa si interrompe non si perde nulla
    await Azzeramento.create({
      autore: req.user._id,
      descrizione,
      turni: turni.map((t) => ({
        ...(t.fine ? { _id: t._id } : {}),
        utente: t.utente,
        inizio: t.inizio,
        fine: t.fine || ora,
        durataMin: minutiTurno(t, ora),
        pausaMs: (t.pausaMs || 0) + (t.pausaDa ? Math.max(0, ora - t.pausaDa) : 0),
        chiusoDa: t.chiusoDa || null,
        corretto: !!t.corretto,
      })),
    });
    await Turno.deleteMany({ _id: { $in: turni.filter((t) => t.fine).map((t) => t._id) } });
    for (const t of turni.filter((x) => !x.fine)) {
      t.inizio = ora;
      t.pausaMs = 0;
      if (t.pausaDa) t.pausaDa = ora;
      await t.save();
    }
    await log(req, 'turni_azzerati', `${descrizione}: azzerati ${turni.length} turni`);
    flash(req, `Azzerati ${turni.length} turni. Se è stato un errore puoi ripristinarli qui sotto.`);
    res.redirect(torna);
  })
);

app.post(
  '/ore/azzeramenti/:id/ripristina',
  need('ufficiale'),
  ah(async (req, res) => {
    // la ricerca con "ripristinato: false" evita di rimettere gli stessi turni due volte
    const z = mongoose.isValidObjectId(req.params.id) ? await Azzeramento.findOneAndUpdate({ _id: req.params.id, ripristinato: false }, { ripristinato: true }) : null;
    if (!z) return res.redirect('/ore');
    const utenti = new Set((await User.find()).map((u) => String(u._id)));
    const presenti = await Turno.find();
    const rimessi = z.turni.filter((t) => utenti.has(String(t.utente)) && !presenti.some((x) => String(x._id) === String(t._id) || siAccavalla(x, t.utente, new Date(t.inizio), new Date(t.fine))));
    await Turno.insertMany(rimessi);
    const saltati = z.turni.length - rimessi.length;
    await log(req, 'turni_ripristinati', `${z.descrizione}: ripristinati ${rimessi.length} turni`);
    flash(req, `Ripristinati ${rimessi.length} turni.${saltati ? ` ${saltati} saltati perché si accavallano con turni nuovi o l'account non esiste più.` : ''}`);
    res.redirect('/ore');
  })
);

const siAccavalla = (x, utente, inizio, fine) => String(x.utente) === String(utente) && x.inizio < fine && (x.fine || new Date()) > inizio;
const leggiOra = (x) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(x || '') ? new Date(x) : null);

// restituisce un messaggio di errore, o '' se gli orari vanno bene
async function erroreTurno(utente, inizio, fine, escluso = '') {
  const ora = Date.now() + 60000;
  if (!inizio || Number.isNaN(inizio.getTime()) || (fine && Number.isNaN(fine.getTime()))) return 'Indica data e ora valide.';
  if (inizio > ora || (fine && fine > ora)) return 'Un turno non può essere nel futuro.';
  const f = fine || new Date();
  if (fine && fine <= inizio) return 'La fine deve venire dopo l\'inizio.';
  if (f - inizio > 24 * 36e5) return 'Un turno può durare al massimo 24 ore.';
  const altro = (await Turno.find({ utente })).find((x) => String(x._id) !== String(escluso) && siAccavalla(x, utente, inizio, f));
  return altro ? `Si accavalla con il turno iniziato il ${app.locals.dt(altro.inizio)}.` : '';
}
const paginaTurni = (utente, inizio) => `/ore/${utente}?settimana=${isoDay(settimanaDa(isoDay(inizio)))}`;
const testoTurno = (t) => `${app.locals.dt(t.inizio)} – ${t.fine ? app.locals.dt(t.fine) : 'in servizio'}`;

app.post(
  '/ore/:utente/turni',
  need('ufficiale'),
  ah(async (req, res) => {
    const u = mongoose.isValidObjectId(req.params.utente) ? await User.findById(req.params.utente) : null;
    if (!u || u.ruolo === 'prefettura') return res.redirect('/ore');
    const inizio = leggiOra(req.body.inizio), fine = leggiOra(req.body.fine);
    const errore = fine ? await erroreTurno(u._id, inizio, fine) : 'Indica data e ora valide.';
    if (errore) {
      flash(req, errore, 'err');
      return res.redirect('/ore/' + u._id);
    }
    const t = await Turno.create({ utente: u._id, inizio, fine, durataMin: Math.round((fine - inizio) / 60000), chiusoDa: req.user._id, corretto: true });
    await log(req, 'turno_aggiunto', `Aggiunto a ${nomeU(u)} il turno ${testoTurno(t)}`, u._id);
    flash(req, `Turno aggiunto: ${app.locals.fmtMin(t.durataMin)}.`);
    res.redirect(paginaTurni(u._id, inizio));
  })
);

app.post(
  '/ore/turni/:id',
  need('ufficiale'),
  ah(async (req, res) => {
    const t = mongoose.isValidObjectId(req.params.id) ? await Turno.findById(req.params.id) : null;
    const u = t && (await User.findById(t.utente));
    if (!u) return res.redirect('/ore');
    const inizio = leggiOra(req.body.inizio), fine = leggiOra(req.body.fine);
    const manca = !fine && (t.fine || req.body.fine);
    const errore = manca ? 'Indica data e ora valide.' : await erroreTurno(u._id, inizio, fine, t._id);
    if (errore) {
      flash(req, errore, 'err');
      return res.redirect(paginaTurni(u._id, t.inizio));
    }
    const prima = testoTurno(t), eraAperto = !t.fine;
    t.inizio = inizio;
    if (fine) fissaFine(t, fine);
    t.corretto = true;
    if (fine && eraAperto) t.chiusoDa = req.user._id;
    await t.save();
    if (fine && eraAperto) await discordRole(u, false);
    await log(req, 'turno_modificato', `Turno di ${nomeU(u)}: ${prima} → ${testoTurno(t)}`, u._id);
    flash(req, 'Turno modificato.');
    res.redirect(paginaTurni(u._id, inizio));
  })
);

app.post(
  '/ore/turni/:id/elimina',
  need('ufficiale'),
  ah(async (req, res) => {
    const t = mongoose.isValidObjectId(req.params.id) ? await Turno.findById(req.params.id) : null;
    if (!t) return res.redirect('/ore');
    const u = await User.findById(t.utente);
    await Turno.deleteOne({ _id: t._id });
    if (u && !t.fine) await discordRole(u, false);
    await log(req, 'turno_eliminato', `Tolto a ${nomeU(u)} il turno ${testoTurno(t)}`, t.utente);
    flash(req, 'Turno tolto.');
    res.redirect(paginaTurni(t.utente, t.inizio));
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
    u.versioneSessione = (u.versioneSessione || 0) + 1;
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
    await Foto.deleteOne({ utente: u._id });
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
    let pwd = '';
    if (u.attivo && u.credenzialiRevocate) {
      pwd = tempPassword();
      u.passwordHash = await bcrypt.hash(pwd, 10);
      u.mustChangePassword = true;
      u.credenzialiRevocate = false;
    }
    await u.save();
    await log(req, u.attivo ? 'utente_riattivato' : 'utente_disattivato', u.username, u._id);
    if (!u.attivo) {
      const aperto = await Turno.findOne({ utente: u._id, fine: null });
      if (aperto) await chiudiTurno(aperto, u, req.user._id);
    }
    const sy = await syncRuoli(u);
    flash(req, (u.attivo ? 'Utente riattivato.' : 'Utente disattivato.') + (pwd ? ` Nuova password temporanea per ${u.username}: ${pwd}.` : '') + esitoSync(sy), sy.ok === false ? 'err' : 'ok');
    res.redirect('/utenti');
  })
);

// ---------- ingressi da Discord ----------
// chi non è mai entrato nel portale, diviso per esito dell'invio delle credenziali
async function statoCredenziali(mioId) {
  const [utenti, ingressi] = await Promise.all([User.find({ attivo: true }).sort({ cognome: 1 }), Ingresso.find()]);
  const dm = new Map(ingressi.map((i) => [i.discordId, i.dmInviato]));
  const out = { mancanti: [], falliti: [], inviate: [] };
  for (const u of utenti) {
    if (!bot.maiEntrato(u) || String(u._id) === String(mioId)) continue;
    if (!isRoleId(u.discordId)) out.falliti.push({ u, motivo: "manca l'ID Discord nella scheda utente" });
    else if (u.credenzialiErrore) out.falliti.push({ u, motivo: u.credenzialiErrore });
    else if (u.credenzialiInviate || dm.get(u.discordId) === true) out.inviate.push({ u });
    else if (dm.get(u.discordId) === false) out.falliti.push({ u, motivo: 'messaggio non consegnato' });
    else out.mancanti.push({ u });
  }
  out.daInviare = [...out.mancanti, ...out.falliti.filter((x) => isRoleId(x.u.discordId))].map((x) => x.u._id);
  return out;
}

app.post(
  '/ingressi/credenziali/tutti',
  need('ufficiale'),
  ah(async (req, res) => {
    if (!bot.attivo()) flash(req, 'Il sito non è collegato a Discord.', 'err');
    else if (bot.invio.attivo) flash(req, 'Un invio è già in corso.', 'err');
    else {
      const { daInviare } = await statoCredenziali(req.user._id);
      if (!bot.inviaATutti(daInviare, req.user._id)) flash(req, 'Non c\'è nessuno a cui inviare le credenziali.', 'err');
    }
    res.redirect('/ingressi');
  })
);

app.post(
  '/ingressi/credenziali/:utente',
  need('ufficiale'),
  ah(async (req, res) => {
    const pronto = mongoose.isValidObjectId(req.params.utente) && bot.attivo() && !bot.invio.attivo;
    const r = pronto ? await bot.credenzialiA(req.params.utente) : null;
    if (!r) flash(req, bot.invio.attivo ? 'Aspetta la fine dell\'invio in corso.' : 'Questa persona è già entrata nel portale o non ha un ID Discord. Usa Reimposta password in Utenti.', 'err');
    else {
      await log(req, 'password_reimpostata', `Nuove credenziali per ${r.utente.username}`, r.utente._id);
      if (r.dm) flash(req, `Nuove credenziali inviate a ${nomeU(r.utente)}.`);
      else flash(req, `Messaggio privato non consegnato. Dai tu le credenziali: ${r.utente.username} / ${r.pwd}`, 'err');
    }
    res.redirect('/ingressi');
  })
);
app.get(
  '/ingressi',
  need('ufficiale'),
  ah(async (req, res) => {
    const tutti = await Ingresso.find().sort({ createdAt: -1 });
    const collegati = new Set((await User.find({ discordId: { $ne: '' } })).map((u) => u.discordId));
    const cred = await statoCredenziali(req.user._id);
    res.render('ingressi', {
      cred,
      invio: bot.invio,
      title: 'Ingressi Discord',
      attivo: bot.attivo(),
      stato: bot.stato,
      esterno: await bot.esterno(),
      attesa: tutti.filter((i) => i.stato === 'attesa' && !collegati.has(i.discordId)),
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

// ---------- accessi della Prefettura ----------
app.get(
  '/accessi-prefettura',
  need('ufficiale'),
  ah(async (req, res) => {
    let membri = [], errore = '';
    try {
      membri = await bot.membriPrefettura();
    } catch (e) {
      console.error('Accessi Prefettura:', e.message);
      errore = `Elenco non disponibile. ${e.message}`;
    }
    const utenti = await User.find();
    for (const m of membri) m.utente = utenti.find((u) => u.discordId === m.id) || null;
    const conRuolo = new Set(membri.map((m) => m.id));
    // se Discord non risponde non si può dire chi ha perso il ruolo
    const senza = errore ? [] : utenti.filter((u) => u.ruolo === 'prefettura' && u.attivo && !conRuolo.has(u.discordId));
    res.render('accessi-prefettura', { title: 'Accessi Prefettura', membri, senza, errore });
  })
);

app.post(
  '/accessi-prefettura',
  need('ufficiale'),
  ah(async (req, res) => {
    const id = String(req.body.membro || '');
    let r = { errore: 'Persona non valida.' };
    if (isRoleId(id) && bot.attivo()) {
      try {
        r = await bot.accessoPrefettura(id, req.user._id);
      } catch (e) {
        console.error('Accesso Prefettura:', e.message);
        r = { errore: 'Operazione non riuscita: riprova.' };
      }
    }
    if (r.errore) flash(req, r.errore, 'err');
    else if (r.dm) flash(req, `${r.nuovo ? 'Accesso creato e credenziali' : 'Nuove credenziali'} inviate in privato a ${nomeU(r.utente)}.`);
    else flash(req, `Messaggio privato non consegnato. Dai tu le credenziali: ${r.utente.username} / ${r.pwd}`, 'err');
    res.redirect('/accessi-prefettura');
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
      categorie: await Categoria.find().sort({ nome: 1 }),
      ruoli: await ruoliCfg(),
      canaleGestioni: await getSetting('canaleGestioni'),
      canaleProvvedimenti: await getSetting('canaleProvvedimenti'),
      canaliModuli: await Promise.all(Object.values(MODULI).map(async (m) => ({ k: m.setting, t: m.titolo, v: (await getSetting(m.setting)) || m.canale }))),
      ruoliSupervisione: (await ruoliPing()).join(' '),
      robloxObbligatorio: (await getSetting('robloxObbligatorio')) !== 'no',
      ruoliKeys: RUOLI_KEYS,
      discordSync: discordBase(),
    });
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
  '/impostazioni/roblox',
  need('ufficiale'),
  ah(async (req, res) => {
    const si = req.body.obbligatorio === 'si';
    await setSetting('robloxObbligatorio', si ? 'si' : 'no');
    await log(req, 'impostazioni_modificate', `Verifica Roblox ${si ? 'obbligatoria' : 'facoltativa'}`);
    flash(req, si ? 'Chi non ha indicato il suo Roblox ora è bloccato.' : 'Blocco tolto: il portale si apre anche senza Roblox.');
    res.redirect('/impostazioni');
  })
);

app.post(
  '/impostazioni/canale',
  need('ufficiale'),
  ah(async (req, res) => {
    const v = String(req.body.canaleGestioni || '').trim();
    const vp = String(req.body.canaleProvvedimenti || '').trim();
    const altri = Object.values(MODULI).map((m) => [m.setting, String(req.body[m.setting] || '').trim()]);
    const ping = String(req.body.ruoliSupervisione || '').split(/[\s,;]+/).filter(Boolean);
    if ([v, vp, ...altri.map((x) => x[1]), ...ping].some((x) => x && !isRoleId(x))) flash(req, 'Gli ID di canali e ruoli sono numeri di 17-20 cifre.', 'err');
    else {
      for (const [k, x] of altri) await setSetting(k, x);
      await setSetting('ruoliSupervisione', ping.join(' '));
      await setSetting('canaleGestioni', v);
      await setSetting('canaleProvvedimenti', vp);
      await log(req, 'impostazioni_modificate', 'Aggiornati i canali Discord');
      flash(req, 'Canali salvati.');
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
    if (!nome || !['avvertimento', 'sospensione', 'restrizione', 'reparto', 'altro'].includes(tipo)) {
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
    ['Sospensione da un Reparto', 'reparto'],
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
