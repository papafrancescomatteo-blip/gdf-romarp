// Comandi Discord del servizio. Li riceve il bot sull'hosting (bot.js): il sito da solo non può rispondere.
const { User, Turno } = require('./models');
const { getSetting } = require('./comune');
const servizio = require('./servizio');
const moduli = require('./moduli');

const sotto = (name, description) => ({ type: 1, name, description });
const COMANDI = [
  { name: 'inizia', description: 'Entra in servizio', options: [sotto('servizio', 'Inizia il tuo turno')] },
  {
    name: 'servizio',
    description: 'Gestisci il turno in corso',
    options: [sotto('pausa', 'Metti in pausa il turno'), sotto('riprendi', 'Riprendi il turno dopo la pausa')],
  },
  { name: 'fine', description: 'Esci dal servizio', options: [sotto('servizio', 'Termina il tuo turno')] },
  {
    name: 'leaderboard',
    description: 'Ore di servizio',
    options: [sotto('servizio', 'Classifica delle ore di questa settimana'), sotto('personale', 'Le tue ore: le vedi solo tu')],
  },
];

const COLORI = { ok: 0x1b6b43, err: 0xa42a22, giallo: 0xf6c81c };
const pulisci = (s) => String(s || '').replace(/([\\*_~`|>#[\]])/g, '\\$1');
const nome = (u) => pulisci(`${u.nome} ${u.cognome}`.trim() || u.username);
const scheda = (description, color, title) => ({ embeds: [{ ...(title ? { title } : {}), description, color }], allowedMentions: { parse: [] } });

async function classifica() {
  const { da, righe } = await servizio.classifica();
  const titolo = `Classifica del servizio, settimana dal ${da.toLocaleDateString('it-IT')}`;
  if (!righe.length) return scheda('Nessuno ha ancora fatto servizio questa settimana.', COLORI.giallo, titolo);
  const testo = righe.slice(0, 15).map((r, i) => `**${['🥇', '🥈', '🥉'][i] || i + 1 + '.'} ${nome(r.u)}**${r.u.matricola ? ` (${pulisci(r.u.matricola)})` : ''}: ${servizio.fmtMin(r.min)}`);
  return scheda(testo.join('\n'), COLORI.giallo, titolo);
}

async function personale(u) {
  const { righe } = await servizio.classifica();
  const posto = righe.findIndex((r) => String(r.u._id) === String(u._id));
  const min = posto < 0 ? 0 : righe[posto].min;
  const minime = (Number(await getSetting('oreMinime')) || 5) * 60;
  const turni = await Turno.find({ utente: u._id });
  const t = turni.find((x) => !x.fine);
  return scheda(
    [
      `**Stato:** ${!t ? 'fuori servizio' : t.pausaDa ? 'in pausa' : 'in servizio'}${t ? `, turno di ${servizio.fmtMin(servizio.minutiTurno(t))}` : ''}`,
      `**Questa settimana:** ${servizio.fmtMin(min)}`,
      min >= minime ? '**Minimo settimanale:** raggiunto' : `**Al minimo settimanale mancano:** ${servizio.fmtMin(minime - min)}`,
      `**Posizione:** ${posto < 0 ? 'non ancora in classifica' : `${posto + 1}° su ${righe.length}`}`,
      `**Totale:** ${servizio.fmtMin(turni.reduce((n, x) => n + servizio.minutiTurno(x), 0))} in ${turni.length} ${turni.length === 1 ? 'turno' : 'turni'}`,
    ].join('\n'),
    COLORI.giallo,
    `Servizio di ${nome(u)}`
  );
}

const AZIONI = { 'inizia servizio': servizio.inizia, 'servizio pausa': servizio.pausa, 'servizio riprendi': servizio.riprendi, 'fine servizio': servizio.termina };
const inCorso = new Set(); // un comando alla volta per persona: due clic veloci non si accavallano

async function rispondi(chiave, discordId) {
  if (chiave === 'leaderboard servizio') return classifica();
  const u = await User.findOne({ discordId, attivo: true }).populate('grado');
  if (!u || u.ruolo === 'prefettura') return scheda('Il tuo Discord non è collegato a un account del portale. Chiedi al Comando.', COLORI.err);
  if (chiave === 'leaderboard personale') return personale(u);
  if (inCorso.has(discordId)) return scheda('Aspetta: sto ancora eseguendo il comando precedente.', COLORI.err);
  inCorso.add(discordId);
  try {
    const r = await AZIONI[chiave](u);
    return scheda(r.testo, r.ok ? COLORI.ok : COLORI.err);
  } finally {
    inCorso.delete(discordId);
  }
}

// pulsanti Accetta e Rifiuta sotto le supervisioni
async function valuta(i, bot) {
  const [, esito, id] = /^modulo:(accettata|rifiutata):([0-9a-f]{24})$/.exec(i.customId) || [];
  if (!esito) return;
  const avvisa = (testo) => i.followUp({ ...scheda(testo, COLORI.err), flags: 64 });
  try {
    await i.deferUpdate();
    const u = await User.findOne({ discordId: i.user.id });
    const suoi = i.member?.roles;
    const haRuolo = (await moduli.ruoliPing()).some((r) => (suoi?.cache ? suoi.cache.has(r) : Array.isArray(suoi) && suoi.includes(r)));
    // ufficiale sul portale oppure con uno dei ruoli avvisati; un account disattivato non può mai
    if (u ? !u.attivo || (u.ruolo !== 'ufficiale' && !haRuolo) : !haRuolo) return await avvisa('Solo gli ufficiali possono valutare una supervisione.');
    const nomeChi = u ? `${u.nome} ${u.cognome}`.trim() || u.username : i.member?.displayName || i.user.username;
    const m = await moduli.decidi(id, esito, { nome: nomeChi, discordId: i.user.id, utente: u?._id });
    if (!m) return await avvisa('Questa supervisione è già stata valutata.');
    // se il sito non ha ancora salvato dove si trova il messaggio, lo dice il pulsante
    if (!m.messaggioDiscord) Object.assign(m, { canaleDiscord: i.channelId, messaggioDiscord: i.message.id });
    const r = await bot.aggiornaModulo(m);
    if (!r.ok) await avvisa(`Supervisione ${esito}, ma non sono riuscito ad aggiornare il messaggio.`);
  } catch (e) {
    console.error('Pulsante non riuscito:', e.message);
    if (i.deferred) await avvisa('Qualcosa non ha funzionato. Riprova tra poco o usa il portale.').catch(() => {});
  }
}

async function gestisci(i, bot) {
  if (i.isButton?.()) return valuta(i, bot);
  if (!i.isChatInputCommand() || !COMANDI.some((c) => c.name === i.commandName) || i.guildId !== process.env.DISCORD_GUILD_ID) return;
  try {
    const chiave = `${i.commandName} ${i.options.getSubcommand()}`;
    // Discord aspetta 3 secondi: prima si conferma, poi si lavora. Solo la classifica è visibile a tutti (64 = privato)
    await i.deferReply(chiave === 'leaderboard servizio' ? {} : { flags: 64 });
    await i.editReply(await rispondi(chiave, i.user.id));
  } catch (e) {
    console.error('Comando non riuscito:', e.message);
    if (i.deferred) await i.editReply(scheda('Qualcosa non ha funzionato. Riprova tra poco o usa il portale.', COLORI.err)).catch(() => {});
  }
}

// crea o aggiorna solo questi comandi, senza toccare altri eventuali comandi del bot
async function registra(client) {
  for (const c of COMANDI) await client.application.commands.create(c, process.env.DISCORD_GUILD_ID);
}

module.exports = { COMANDI, gestisci, registra };
