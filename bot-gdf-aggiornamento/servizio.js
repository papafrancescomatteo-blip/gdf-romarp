// Turni di servizio: stesse regole per il portale (server.js) e per i comandi Discord (comandi.js).
const { Turno, Provvedimento, User } = require('./models');

// ---------- settimane (ora italiana: TZ è impostata da server.js e bot.js) ----------
const lunedi = (d = new Date()) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
};
const piuGiorni = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n); // a calendario: regge anche i cambi di ora legale
  return x;
};
const fmtMin = (m) => `${Math.floor((m || 0) / 60)}h ${String((m || 0) % 60).padStart(2, '0')}m`;

// ---------- durata, pause escluse ----------
const msTurno = (t, ora = new Date()) => Math.max(0, ora - t.inizio - (t.pausaMs || 0) - (t.pausaDa ? Math.max(0, ora - t.pausaDa) : 0));
const minutiTurno = (t, ora = new Date()) => (t.fine ? t.durataMin : Math.round(msTurno(t, ora) / 60000));
const minutiRange = async (from, to, utente = null) => {
  const q = { inizio: { $gte: from, $lt: to } };
  if (utente) q.utente = utente;
  const out = {};
  for (const t of await Turno.find(q)) out[t.utente] = (out[t.utente] || 0) + minutiTurno(t);
  return out;
};

// ---------- ruolo "In servizio" su Discord ----------
// opzionale: serve DISCORD_BOT_TOKEN, DISCORD_GUILD_ID, DISCORD_ROLE_SERVIZIO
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

// ---------- azioni: restituiscono { ok, testo } ----------
const no = (testo) => ({ ok: false, testo });
const conRuolo = (testo, d, fatto, mancato) => (d.skipped ? { ok: true, testo } : d.ok ? { ok: true, testo: `${testo} ${fatto}` } : { ok: false, testo: `${testo} ${mancato}` });
const aperto = (u) => Turno.findOne({ utente: u._id, fine: null });

async function inizia(u) {
  if (await aperto(u)) return no('Sei già in servizio.');
  const sosp = await Provvedimento.findOne({
    utente: u._id,
    tipo: 'sospensione',
    attivo: true,
    $or: [{ dataScadenza: null }, { dataScadenza: { $gt: new Date() } }],
  });
  if (sosp) return no(`Sei sospeso dal servizio (${sosp.categoria}): non puoi iniziare un turno.`);
  const t = await Turno.create({ utente: u._id, inizio: new Date() });
  // sito e bot sono due programmi diversi: se partono insieme resta solo il primo turno
  const [primo] = await Turno.find({ utente: u._id, fine: null }).sort({ createdAt: 1, _id: 1 });
  if (primo && String(primo._id) !== String(t._id)) {
    await Turno.deleteOne({ _id: t._id });
    return no('Sei già in servizio.');
  }
  return conRuolo('Turno iniziato.', await discordRole(u, true), 'Ruolo "In servizio" assegnato su Discord.', 'Non sono riuscito ad assegnare il ruolo su Discord.');
}

async function pausa(u) {
  const t = await aperto(u);
  if (!t) return no('Non hai un turno in corso.');
  if (t.pausaDa || !(await Turno.findOneAndUpdate({ _id: t._id, fine: null, pausaDa: null }, { pausaDa: new Date() }))) return no('Sei già in pausa.');
  return conRuolo(`Turno in pausa. Finora hai fatto ${fmtMin(minutiTurno(t))}: il tempo di pausa non conta.`, await discordRole(u, false), 'Ruolo "In servizio" tolto.', 'Non sono riuscito a togliere il ruolo su Discord.');
}

async function riprendi(u) {
  const t = await aperto(u);
  if (!t) return no('Non hai un turno in corso.');
  if (!t.pausaDa) return no('Non sei in pausa.');
  const durata = Math.max(0, Date.now() - t.pausaDa);
  if (!(await Turno.findOneAndUpdate({ _id: t._id, fine: null, pausaDa: t.pausaDa }, { pausaDa: null, $inc: { pausaMs: durata } }))) return no('Non sei in pausa.');
  return conRuolo(`Sei di nuovo in servizio dopo ${fmtMin(Math.round(durata / 60000))} di pausa.`, await discordRole(u, true), 'Ruolo "In servizio" assegnato su Discord.', 'Non sono riuscito ad assegnare il ruolo su Discord.');
}

// chiude la pausa ancora aperta e fissa la durata
function fissaFine(t, fine) {
  if (t.pausaDa) t.pausaMs = (t.pausaMs || 0) + Math.max(0, fine - Math.max(t.pausaDa, t.inizio));
  t.pausaDa = null;
  t.fine = fine;
  t.durataMin = Math.max(0, Math.round((fine - t.inizio - (t.pausaMs || 0)) / 60000));
}
async function chiudiTurno(t, user, chiusoDa = null) {
  fissaFine(t, new Date());
  t.chiusoDa = chiusoDa;
  await t.save();
  return discordRole(user, false);
}
async function termina(u) {
  const t = await aperto(u);
  if (!t) return no('Non hai un turno in corso.');
  const d = await chiudiTurno(t, u, u._id);
  return conRuolo(`Turno concluso: ${fmtMin(t.durataMin)}.`, d, 'Ruolo "In servizio" rimosso.', 'Non sono riuscito a rimuovere il ruolo su Discord.');
}

// ---------- classifica della settimana ----------
async function classifica() {
  const da = lunedi();
  const mins = await minutiRange(da, piuGiorni(da, 7));
  const utenti = await User.find({ attivo: true, ruolo: { $ne: 'prefettura' } }).populate('grado');
  const righe = utenti
    .map((u) => ({ u, min: mins[u._id] || 0 }))
    .filter((r) => r.min > 0)
    .sort((a, b) => b.min - a.min);
  return { da, righe };
}

module.exports = { lunedi, piuGiorni, fmtMin, msTurno, minutiTurno, minutiRange, discordOn, discordRole, aperto, inizia, pausa, riprendi, termina, fissaFine, chiudiTurno, classifica };
