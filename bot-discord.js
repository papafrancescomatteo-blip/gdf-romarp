// Bot Discord del portale: account automatici per chi riceve il ruolo base e invio delle gestioni in un canale.
// Usa solo l'API REST (nessuna libreria): ogni minuto legge i membri del server.
// Serve "Server Members Intent" attivo nel Developer Portal di Discord.
const bcrypt = require('bcryptjs');
const { User, Grado, Log, Ingresso } = require('./models');
const { getSetting, setSetting, syncRuoli, isRoleId, ruoliCfg, AVVERTIMENTI, contaAvvertimento, normMatricola, prossimaMatricola, tempPassword, slug } = require('./comune');
const moduli = require('./moduli');
const RUOLI = require('./dati/ruoli-discord.json');

const API = 'https://discord.com/api/v10';
const attesa = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = function creaBot() {
  const attivo = () => !!(process.env.DISCORD_BOT_TOKEN && process.env.DISCORD_GUILD_ID);
  const guild = () => `/guilds/${process.env.DISCORD_GUILD_ID}`;
  const stato = { ultimo: null, errore: '' };

  async function api(metodo, percorso, corpo) {
    for (let prova = 0; ; prova++) {
      const r = await fetch(API + percorso, {
        method: metodo,
        headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`, ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
        body: corpo ? JSON.stringify(corpo) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      const dati = await r.json().catch(() => ({}));
      if (r.status === 429 && prova < 3) {
        await attesa(Math.min(10, Number(dati.retry_after) || 1) * 1000);
        continue;
      }
      return { ok: r.ok, status: r.status, dati };
    }
  }

  // un lavoro alla volta: evita matricole o account doppi
  let coda = Promise.resolve();
  const inCoda = (fn) => (coda = coda.then(fn, fn));

  // ---------- dati iniziali (una sola volta, poi si modificano dal sito) ----------
  async function precaricaRuoli() {
    if ((await getSetting('ruoliDiscordPrecaricati')) || !(await Grado.countDocuments())) return;
    const perNome = new Map(RUOLI.gradi.map((g) => [slug(g.nome), g]));
    for (const g of await Grado.find()) {
      const r = perNome.get(slug(g.nome));
      if (!r) continue;
      if (!g.discordRoleId) g.discordRoleId = r.ruolo;
      if (!g.discordSezioneId) g.discordSezioneId = RUOLI.sezioni[r.sezione];
      await g.save();
    }
    if (!(await getSetting('roleBase'))) await setSetting('roleBase', RUOLI.ruoloBase);
    if (!(await getSetting('canaleGestioni'))) await setSetting('canaleGestioni', RUOLI.canaleGestioni);
    await setSetting('ruoliDiscordPrecaricati', '1');
  }

  // ---------- lettura del membro ----------
  const nick = (m) => m.nick || m.user.global_name || m.user.username;

  // "GF-12 | Mario Rossi", "[Allievo] Mario Rossi", "Mario Rossi | Finanziere" → nome, cognome, matricola
  function leggiNick(m, gradi) {
    const testo = nick(m).normalize('NFKC');
    const mat = /\bGF[-\s]?(\d{1,4})\b/i.exec(testo);
    const nomiGrado = new Set(gradi.map((g) => slug(g.nome)));
    const parti = testo
      .replace(/\bGF[-\s]?\d{1,4}\b/gi, '|')
      .split(/[|•·/()[\]{}]|\s[-–—]\s/)
      .map((p) => p.replace(/[^\p{L}'’\s-]/gu, ' ').replace(/\s+/g, ' ').replace(/^[-'’\s]+|[-'’\s]+$/g, ''))
      .filter((p) => p && !nomiGrado.has(slug(p)));
    const scelta = parti.filter((p) => p.includes(' ')).pop() || parti.pop() || m.user.username;
    const [nome, ...resto] = scelta.split(' ');
    return { nome: nome.slice(0, 40), cognome: resto.join(' ').slice(0, 60), matricola: mat ? normMatricola(mat[1]) : '' };
  }

  function gradoDaRuoli(m, gradi) {
    const suoi = gradi.filter((g) => g.discordRoleId && m.roles.includes(g.discordRoleId)).sort((a, b) => b.ordine - a.ordine);
    return suoi[0] || gradi.find((g) => slug(g.nome) === 'allievo-finanziere') || null;
  }

  async function usernameLibero(m) {
    const base = m.user.username.toLowerCase().replace(/[^a-z0-9._]/g, '').slice(0, 30) || 'utente';
    for (let i = 1; ; i++) {
      const u = i === 1 ? base : base + i;
      if (!(await User.exists({ username: u }))) return u;
    }
  }

  // ---------- messaggio privato ----------
  const ERRORI_DM = { 50007: 'messaggi privati chiusi', 50278: 'non è nel server Discord', 10013: 'ID Discord inesistente', 50035: 'ID Discord non valido' };
  async function inviaCredenziali(u, pwd) {
    const r = await mandaCredenziali(u, pwd);
    // tutti gli invii passano da qui: l'esito resta sull'account
    await User.findByIdAndUpdate(u._id, r.ok ? { credenzialiInviate: new Date(), credenzialiErrore: '' } : { credenzialiErrore: r.motivo });
    return r.ok;
  }
  async function mandaCredenziali(u, pwd) {
    const esito = (r) => ({
      ok: r.ok,
      stop: r.status === 401 || r.status === 429 || r.dati.code === 40003, // inutile insistere con gli altri
      motivo: r.ok ? '' : r.status === 401 ? 'token del bot non valido' : r.status === 429 || r.dati.code === 40003 ? 'Discord ha chiesto di rallentare' : ERRORI_DM[r.dati.code] || `Discord ha risposto ${r.status}`,
    });
    try {
      return await scriviCredenziali(u, pwd, esito);
    } catch (e) {
      return { ok: false, stop: false, motivo: 'errore di rete' };
    }
  }
  async function scriviCredenziali(u, pwd, esito) {
    const sito = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
    const canale = await api('POST', '/users/@me/channels', { recipient_id: u.discordId });
    if (!canale.ok) return esito(canale);
    const r = await api('POST', `/channels/${canale.dati.id}/messages`, {
      embeds: [
        {
          title: u.ruolo === 'prefettura' ? 'Accesso della Prefettura al portale GdF Roma RP' : 'Benvenuto nella Guardia di Finanza Roma RP',
          color: 0xf4d74a,
          description: 'Queste sono le tue credenziali per il portale. Al primo accesso dovrai scegliere una nuova password.',
          fields: [
            ...(u.ruolo === 'prefettura' ? [] : [{ name: 'Matricola', value: u.matricola || '—', inline: true }]),
            { name: 'Username', value: '`' + u.username + '`', inline: true },
            { name: 'Password temporanea', value: '`' + pwd + '`', inline: true },
            ...(sito ? [{ name: 'Portale', value: sito + '/login' }] : []),
          ],
          footer: { text: 'Non condividere queste credenziali con nessuno.' },
        },
      ],
    });
    return esito(r);
  }

  // ---------- invio a chi non è mai entrato ----------
  const invio = { attivo: false, fatti: 0, totale: 0, consegnati: 0, errore: '' };
  const maiEntrato = (u) => u.attivo && u.mustChangePassword && u.ruolo !== 'prefettura';
  function inviaATutti(ids, autore) {
    if (invio.attivo || !ids.length) return false;
    Object.assign(invio, { attivo: true, fatti: 0, totale: ids.length, consegnati: 0, errore: '' });
    inCoda(async () => {
      try {
        for (const id of ids) {
          const u = await User.findById(id);
          // riletto adesso: nel frattempo può essere entrato o essere stato licenziato
          if (u && maiEntrato(u) && isRoleId(u.discordId)) {
            const pwd = tempPassword();
            const passwordHash = await bcrypt.hash(pwd, 10);
            const r = await mandaCredenziali(u, pwd);
            if (r.ok) {
              // la password cambia solo se il messaggio è arrivato e la persona non è entrata intanto
              await User.findOneAndUpdate({ _id: u._id, mustChangePassword: true }, { passwordHash, versioneSessione: (u.versioneSessione || 0) + 1, credenzialiInviate: new Date(), credenzialiErrore: '' });
              await Ingresso.findOneAndUpdate({ discordId: u.discordId }, { dmInviato: true });
              invio.consegnati++;
            } else await User.findByIdAndUpdate(u._id, { credenzialiErrore: r.motivo });
            if (r.stop) {
              invio.errore = `Invio interrotto: ${r.motivo}. Riprova più tardi: chi ha già ricevuto il messaggio non lo riceverà di nuovo.`;
              break;
            }
            await attesa(1500); // tanti messaggi privati di fila farebbero bloccare il bot
          }
          invio.fatti++;
        }
        await Log.create({ azione: 'credenziali_inviate', descrizione: `Credenziali consegnate a ${invio.consegnati} persone su ${invio.totale}`, autore });
      } catch (e) {
        console.error('Invio credenziali:', e.message);
        invio.errore = 'Invio interrotto da un errore. Premi di nuovo per continuare con chi manca.';
      }
      invio.attivo = false;
    });
    return true;
  }
  async function credenzialiA(id) {
    const u = await User.findById(id);
    if (!u || !maiEntrato(u) || !isRoleId(u.discordId)) return null;
    const pwd = tempPassword();
    u.passwordHash = await bcrypt.hash(pwd, 10);
    u.versioneSessione = (u.versioneSessione || 0) + 1;
    await u.save();
    const dm = await inviaCredenziali(u, pwd);
    await Ingresso.findOneAndUpdate({ discordId: u.discordId }, { dmInviato: dm });
    return { utente: u, pwd, dm };
  }

  // ---------- account ----------
  async function creaAccount(m, ingresso, autore) {
    const gradi = await Grado.find();
    const dati = leggiNick(m, gradi);
    const libera = dati.matricola && !(await User.exists({ matricola: dati.matricola }));
    const pwd = tempPassword();
    const u = await User.create({
      username: await usernameLibero(m),
      nome: dati.nome,
      cognome: dati.cognome,
      ruolo: 'finanziere', // gli ufficiali si promuovono a mano dalla pagina Utenti
      discordId: m.user.id,
      matricola: libera ? dati.matricola : await prossimaMatricola(),
      grado: gradoDaRuoli(m, gradi)?._id || null,
      passwordHash: await bcrypt.hash(pwd, 10),
    });
    ingresso.stato = 'creato';
    ingresso.dmInviato = false;
    await ingresso.save();
    await Log.create({ azione: 'utente_creato', descrizione: `Creato ${u.username} (${u.matricola}) dal ruolo Discord`, autore: autore || null, bersaglio: u._id });
    await syncRuoli(u);
    ingresso.dmInviato = await inviaCredenziali(u, pwd).catch(() => false);
    await ingresso.save();
    return { utente: u, dm: ingresso.dmInviato };
  }

  async function leggiMembri() {
    const tutti = [];
    let dopo = '0';
    for (;;) {
      const r = await api('GET', `${guild()}/members?limit=1000&after=${dopo}`);
      if (!r.ok) {
        const motivi = {
          401: 'Token del bot non valido: controlla DISCORD_BOT_TOKEN su Render.',
          403: 'Discord nega la lista dei membri: attiva "Server Members Intent" nel Developer Portal (pagina Bot).',
          404: 'Server non trovato: controlla DISCORD_GUILD_ID e che il bot sia stato invitato.',
        };
        throw new Error(motivi[r.status] || `Discord ha risposto ${r.status}.`);
      }
      tutti.push(...r.dati);
      if (r.dati.length < 1000) return tutti;
      dopo = r.dati[r.dati.length - 1].user.id;
    }
  }

  async function controlla() {
    if (!attivo()) return;
    try {
      const ruolo = await getSetting('roleBase');
      if (!ruolo) throw new Error('Manca il ruolo base in Impostazioni.');
      const membri = (await leggiMembri()).filter((m) => !m.user.bot && m.roles.includes(ruolo));
      // prima lettura con questo ruolo: chi lo ha già va approvato a mano, niente messaggi a tutti
      const prima = (await getSetting('ingressiRuolo')) !== ruolo;
      const noti = new Map((await Ingresso.find()).map((i) => [i.discordId, i]));
      const gradi = await Grado.find();
      const errori = [];
      for (const m of membri) {
        try {
          const esistente = noti.get(m.user.id);
          noti.delete(m.user.id);
          const collegato = await User.exists({ discordId: m.user.id });
          if (esistente) {
            if (collegato && esistente.stato === 'attesa') {
              esistente.stato = 'collegato';
              await esistente.save();
            }
            continue;
          }
          const n = leggiNick(m, gradi);
          const chiave = slug(`${n.nome} ${n.cognome}`);
          const omonimo = (await User.find({ discordId: '' })).some((u) => slug(`${u.nome} ${u.cognome}`) === chiave);
          // il record unico fa da prenotazione: due istanze del sito non creano lo stesso account
          let ingresso;
          try {
            ingresso = await Ingresso.create({ discordId: m.user.id, nome: `${n.nome} ${n.cognome}`.trim(), username: m.user.username, stato: collegato ? 'collegato' : 'attesa' });
          } catch (e) {
            if (e.code === 11000) continue;
            throw e;
          }
          if (!collegato && !prima && !omonimo) await creaAccount(m, ingresso);
        } catch (e) {
          console.error('Ingresso Discord:', e.message);
          errori.push(nick(m));
        }
      }
      // chi ha perso il ruolo esce dall'elenco: se lo riceve di nuovo vale come nuovo ingresso
      for (const i of noti.values()) await Ingresso.deleteOne({ _id: i._id });
      if (prima) await setSetting('ingressiRuolo', ruolo);
      stato.errore = errori.length ? `Account non creati, da fare a mano: ${errori.join(', ')}.` : '';
    } catch (e) {
      stato.errore = e.message;
      console.error('Bot Discord:', e.message);
    }
    stato.ultimo = new Date();
  }

  // ---------- azioni dalla pagina Ingressi ----------
  async function approva(id, autore) {
    const i = await Ingresso.findById(id);
    if (!i || !['attesa', 'ignorato'].includes(i.stato)) return { errore: 'Ingresso già gestito.' };
    if (await User.exists({ discordId: i.discordId })) return { errore: 'Questo utente Discord è già collegato a un account.' };
    const r = await api('GET', `${guild()}/members/${i.discordId}`);
    if (!r.ok) return { errore: 'Utente non trovato nel server Discord.' };
    return creaAccount(r.dati, i, autore);
  }

  async function nuoveCredenziali(id) {
    const i = await Ingresso.findById(id);
    const u = i && (await User.findOne({ discordId: i.discordId }));
    if (!u) return null;
    const pwd = tempPassword();
    u.passwordHash = await bcrypt.hash(pwd, 10);
    u.mustChangePassword = true;
    u.versioneSessione = (u.versioneSessione || 0) + 1;
    await u.save();
    i.dmInviato = await inviaCredenziali(u, pwd).catch(() => false);
    await i.save();
    return { utente: u, pwd, dm: i.dmInviato };
  }

  // ---------- accessi della Prefettura: solo su richiesta, uno alla volta ----------
  async function membriPrefettura() {
    if (!attivo()) throw new Error('Il sito non è collegato a Discord.');
    const gradi = await Grado.find();
    return (await leggiMembri())
      .filter((m) => !m.user.bot && m.roles.includes(RUOLI.ruoloPrefettura))
      .map((m) => {
        const n = leggiNick(m, gradi);
        return { id: m.user.id, username: m.user.username, nome: `${n.nome} ${n.cognome}`.trim() };
      });
  }

  async function accessoPrefettura(discordId, autore) {
    const r = await api('GET', `${guild()}/members/${discordId}`);
    if (!r.ok) return { errore: r.status === 404 ? 'Questa persona non è più nel server Discord.' : `Discord ha risposto ${r.status}: riprova.` };
    if (!r.dati.roles.includes(RUOLI.ruoloPrefettura)) return { errore: 'Questa persona non ha più il ruolo Prefettura.' };
    let u = await User.findOne({ discordId });
    if (u && u.ruolo !== 'prefettura') return { errore: `Ha già un account da ${u.ruolo}: cambia il tipo di accesso da Utenti.` };
    if (u && !u.attivo) return { errore: 'Il suo account è disattivato: riattivalo da Utenti.' };
    const pwd = tempPassword();
    const passwordHash = await bcrypt.hash(pwd, 10);
    const nuovo = !u;
    if (nuovo) {
      const n = leggiNick(r.dati, await Grado.find());
      u = await User.create({ username: await usernameLibero(r.dati), nome: n.nome, cognome: n.cognome, ruolo: 'prefettura', discordId, passwordHash });
    } else {
      Object.assign(u, { passwordHash, mustChangePassword: true, versioneSessione: (u.versioneSessione || 0) + 1 });
      await u.save();
    }
    await Log.create({ azione: nuovo ? 'utente_creato' : 'password_reimpostata', descrizione: `${nuovo ? 'Creato accesso Prefettura' : 'Nuove credenziali Prefettura'} per ${u.username}`, autore, bersaglio: u._id });
    return { utente: u, pwd, nuovo, dm: await inviaCredenziali(u, pwd) };
  }

  // ---------- gestioni settimanali ----------
  const pulisci = (s) => String(s || '').replace(/\s+/g, ' ').replace(/([\\*_~`|>#[\]])/g, '\\$1');

  // g con voci.utente (e relativo grado) già popolati
  async function inviaGestione(g, autore) {
    if (!attivo()) return { ok: false, motivo: 'bot non collegato' };
    const canale = await getSetting('canaleGestioni');
    if (!canale) return { ok: false, motivo: 'canale non impostato' };
    const righe = [...g.voci]
      .filter((v) => v.utente)
      .sort((a, b) => (b.utente.grado?.ordine || 0) - (a.utente.grado?.ordine || 0))
      .map((v) => {
        const u = v.utente;
        const chi = [u.grado?.nome, u.nome, u.cognome].filter(Boolean).join(' ');
        return `**${pulisci(u.matricola || '—')}** ${pulisci(chi)}\n${String(v.ore).replace('.', ',')} ore · ${v.esito}${v.note ? ` · ${pulisci(v.note)}` : ''}`;
      });
    const blocchi = [''];
    for (const r of righe) {
      const i = blocchi.length - 1;
      if (blocchi[i].length + r.length > 3800) blocchi.push(r);
      else blocchi[i] += (blocchi[i] ? '\n\n' : '') + r;
    }
    const data = new Date(g.settimana).toLocaleDateString('it-IT');
    try {
      for (const [n, testo] of blocchi.entries()) {
        const r = await api('POST', `/channels/${canale}/messages`, {
          embeds: [
            {
              title: `Gestione settimanale del ${data}${g.etichetta ? ` · ${g.etichetta}` : ''}${blocchi.length > 1 ? ` (${n + 1}/${blocchi.length})` : ''}`.slice(0, 256),
              color: 0xf4d74a,
              description: testo || 'Nessuna voce.',
              footer: { text: `Compilata da ${autore}` },
            },
          ],
          allowed_mentions: { parse: [] },
        });
        if (!r.ok) {
          const motivi = { 401: 'token del bot non valido', 403: 'il bot non può scrivere nel canale', 404: 'canale non trovato' };
          return { ok: false, motivo: motivi[r.status] || `Discord ha risposto ${r.status}` };
        }
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, motivo: 'errore di rete' };
    }
  }

  // ---------- schede dei provvedimenti ----------
  const SCHEDE = {
    avvertimento: ['Avvertimento', 0xf1c40f],
    sospensione: ['Sospensione', 0xff8c00],
    restrizione: ['Sospensione dalla guida', 0xff8c00],
    reparto: ['Sospensione da un reparto', 0xff8c00],
    promozione: ['Promozione', 0x00e600],
    degradazione: ['Degradazione', 0xe74c3c],
    licenziamento: ['Licenziamento', 0xc0392b],
    merito: ['Nota di merito', 0x3498db],
  };

  // p con utente, emessoDa, gradoPrima e gradoDopo già popolati
  async function inviaProvvedimento(p) {
    if (!attivo()) return { ok: false, motivo: 'bot non collegato' };
    const canale = (await getSetting('canaleProvvedimenti')) || (await getSetting('canaleGestioni'));
    if (!canale) return { ok: false, motivo: 'canale non impostato' };
    const cfg = await ruoliCfg();
    const nome = (x) => pulisci(x ? `${x.nome} ${x.cognome}`.trim() || x.username : '—') || '—';
    const persona = (x) => (x && isRoleId(x.discordId) ? `<@${x.discordId}>` : nome(x));
    const grado = (g) => (!g ? '—' : isRoleId(g.discordRoleId) ? `<@&${g.discordRoleId}>` : pulisci(g.nome));
    const quando = (x) => new Date(x).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Rome' }).replace(',', '');
    const [titolo, colore] = SCHEDE[p.tipo] || [p.categoria, 0x95a5a6];
    const campi = [
      ['Agente', persona(p.utente)],
      ['Superiore', persona(p.emessoDa)],
      ['Generalità', nome(p.utente)],
      ['Motivo', pulisci(String(p.motivo).replace(/ \[(?:[^\]]* → [^\]]*|account disattivato)\]$/, '')) || '—'],
    ];
    if (contaAvvertimento(p) && p.livello) {
      const id = cfg[AVVERTIMENTI[Math.min(p.livello, AVVERTIMENTI.length) - 1]];
      campi.push(['Tipo di Avvertimento', isRoleId(id) && p.livello <= AVVERTIMENTI.length ? `<@&${id}>` : `${p.livello}° avvertimento`]);
    }
    if (p.tipo === 'promozione' || p.tipo === 'degradazione') campi.push(['Grado Precedente', grado(p.gradoPrima)], ['Grado Successivo', grado(p.gradoDopo)]);
    const fine = p.finoA ? pulisci(p.finoA) : p.dataScadenza ? new Date(p.dataScadenza).toLocaleDateString('it-IT', { timeZone: 'Europe/Rome' }) : '';
    if (['sospensione', 'restrizione', 'reparto'].includes(p.tipo)) campi.push(['Inizio Sospensione', quando(p.createdAt)], ['Fine Sospensione', fine || 'Da definire']);
    else {
      campi.push(['Data del Provvedimento', quando(p.createdAt)]);
      if (fine) campi.push(['Scadenza', fine]);
    }
    const sito = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
    const icona = sito.startsWith('https://') ? { icon_url: sito + '/logo-128.png' } : {};
    const ping = isRoleId(p.utente?.discordId) ? p.utente.discordId : '';
    try {
      const r = await api('POST', `/channels/${canale}/messages`, {
        // la menzione dentro la scheda non avvisa nessuno: il ping vero sta nel testo del messaggio
        ...(ping ? { content: `<@${ping}>` } : {}),
        embeds: [
          {
            author: { name: 'GdF | Portale', ...icona },
            title: `${titolo} - GdF Roma RP`.slice(0, 256),
            color: colore,
            fields: campi.map(([n, v]) => ({ name: '`' + n + ':`', value: v.slice(0, 1024) })),
            footer: { text: `Azione registrata da ${p.emessoDa ? `${p.emessoDa.nome} ${p.emessoDa.cognome}`.trim() || p.emessoDa.username : 'portale'}`, ...icona },
          },
        ],
        allowed_mentions: { parse: [], users: ping ? [ping] : [] },
      });
      if (r.ok) return { ok: true, ping: !!ping };
      const motivi = { 401: 'token del bot non valido', 403: 'il bot non può scrivere nel canale', 404: 'canale non trovato' };
      return { ok: false, motivo: motivi[r.status] || `Discord ha risposto ${r.status}` };
    } catch (e) {
      return { ok: false, motivo: 'errore di rete' };
    }
  }

  // ---------- moduli di servizio ----------
  const motivo = (r) =>
    ({ 401: 'token del bot non valido', 403: 'il bot non può vedere il canale o scriverci', 404: 'canale non trovato' })[r.status] || `Discord ha risposto ${r.status}`;

  async function inviaModulo(m) {
    if (!attivo()) return { ok: false, motivo: 'bot non collegato' };
    const def = moduli.daTipo(m.tipo);
    try {
      let canale = (await getSetting(def.setting)) || def.canale;
      const info = await api('GET', `/channels/${canale}`);
      if (!info.ok) return { ok: false, motivo: motivo(info) };
      const daValutare = def.valutata && m.stato === 'attesa';
      const ping = daValutare ? await moduli.ruoliPing() : [];
      let primo = '';
      for (const [n, scheda] of moduli.schede(m).entries()) {
        const messaggio = { embeds: [scheda], allowed_mentions: { parse: [], roles: n ? [] : ping } };
        if (!n && daValutare) {
          messaggio.content = ping.map((x) => `<@&${x}>`).join(' ');
          const pulsante = (label, style, esito) => ({ type: 2, style, label, custom_id: `modulo:${esito}:${m._id}` });
          messaggio.components = [{ type: 1, components: [pulsante('Accetta', 3, 'accettata'), pulsante('Rifiuta', 4, 'rifiutata')] }];
        }
        let r;
        if (!n && [15, 16].includes(info.dati.type)) {
          // canale forum: il titolo della scheda diventa il titolo del post
          const etichetta = info.dati.flags & 16 ? (info.dati.available_tags || []).find((t) => !t.moderated) : null;
          r = await api('POST', `/channels/${canale}/threads`, { name: scheda.title.slice(0, 100), message: messaggio, ...(etichetta ? { applied_tags: [etichetta.id] } : {}) });
          if (r.ok) canale = r.dati.id;
        } else r = await api('POST', `/channels/${canale}/messages`, messaggio);
        if (!r.ok) return { ok: false, motivo: motivo(r) };
        if (!n) primo = r.dati.message?.id || r.dati.id;
      }
      return { ok: true, canale, messaggio: primo };
    } catch (e) {
      console.error('Modulo su Discord:', e.message);
      return { ok: false, motivo: 'errore di rete' };
    }
  }

  // dopo la valutazione: esito nella scheda e via i pulsanti
  async function aggiornaModulo(m) {
    if (!attivo() || !m.messaggioDiscord) return { ok: false, skipped: true };
    try {
      const r = await api('PATCH', `/channels/${m.canaleDiscord}/messages/${m.messaggioDiscord}`, { embeds: moduli.schede(m).slice(0, 1), components: [], allowed_mentions: { parse: [] } });
      return r.ok ? { ok: true } : { ok: false, motivo: motivo(r) };
    } catch (e) {
      return { ok: false, motivo: 'errore di rete' };
    }
  }

  // ---------- bot separato (bot.js su un hosting) ----------
  // Il bot separato lascia un segnale a ogni controllo: finché è recente il sito non controlla gli ingressi.
  const segnala = () => setSetting('botEsterno', JSON.stringify({ ultimo: Date.now(), errore: stato.errore }));
  async function esterno() {
    try {
      const s = JSON.parse(await getSetting('botEsterno'));
      return Date.now() - s.ultimo < 3 * 60 * 1000 ? s : null;
    } catch (e) {
      return null;
    }
  }

  return {
    attivo,
    esterno,
    segnala,
    stato,
    precaricaRuoli,
    invio,
    maiEntrato,
    inviaATutti,
    credenzialiA: (id) => inCoda(() => credenzialiA(id)),
    inviaGestione,
    inviaProvvedimento,
    inviaModulo,
    aggiornaModulo,
    controlla: () => inCoda(controlla),
    approva: (id, autore) => inCoda(() => approva(id, autore)),
    membriPrefettura,
    accessoPrefettura: (id, autore) => inCoda(() => accessoPrefettura(id, autore)),
    nuoveCredenziali: (id) => inCoda(() => nuoveCredenziali(id)),
    avvia() {
      if (!attivo()) return;
      const giro = async () => {
        try {
          if (!(await esterno())) await this.controlla();
        } catch (e) {
          console.error('Bot Discord:', e.message);
        }
      };
      giro();
      setInterval(giro, 60 * 1000);
    },
  };
};
