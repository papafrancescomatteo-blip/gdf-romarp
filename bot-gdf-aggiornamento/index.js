// Bot Discord separato, da tenere acceso su un hosting. Usa lo stesso database del sito.
// Crea account e matricole a chi riceve il ruolo base; le gestioni le pubblica il sito quando vengono salvate.
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
process.env.TZ = 'Europe/Rome'; // le settimane del servizio seguono l'ora italiana
const mongoose = require('mongoose');
const { Client, GatewayIntentBits, Events, Partials, ActivityType } = require('discord.js');
const creaBot = require('./bot-discord');
const comandi = require('./comandi');

const mancano = ['DISCORD_BOT_TOKEN', 'DISCORD_GUILD_ID', 'MONGODB_URI', 'SITE_URL'].filter((k) => !process.env[k]);
if (mancano.length) {
  console.error('Mancano nel file .env: ' + mancano.join(', '));
  process.exit(1);
}

const bot = creaBot();
async function giro() {
  try {
    await bot.controlla();
    await bot.segnala();
  } catch (e) {
    console.error('Controllo non riuscito:', e.message);
  }
}

// appena cambia un ruolo controlla subito; più eventi vicini fanno un controllo solo
let timer = null;
const presto = () => {
  clearTimeout(timer);
  timer = setTimeout(giro, 3000);
};

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  partials: [Partials.GuildMember], // senza, i cambi di ruolo dei membri non in memoria non arrivano
  presence: { activities: [{ name: 'Guardia di Finanza Roma RP', type: ActivityType.Watching }] },
});
client.once(Events.ClientReady, async (c) => {
  console.log(`Bot online come ${c.user.tag}`);
  try {
    await comandi.registra(c);
    console.log('Comandi del servizio pronti.');
  } catch (e) {
    console.error('Comandi non registrati: invita di nuovo il bot con lo scope "applications.commands".', e.message);
  }
});
client.on(Events.InteractionCreate, (i) => comandi.gestisci(i, bot));
client.on(Events.GuildMemberAdd, presto);
client.on(Events.GuildMemberUpdate, presto);
client.on(Events.Error, (e) => console.error('Discord:', e.message));

async function avvia() {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log('Database collegato.');
  await bot.precaricaRuoli();
  await client.login(process.env.DISCORD_BOT_TOKEN);
  await giro();
  setInterval(giro, 60 * 1000);
}

avvia().catch((e) => {
  const m = String(e.message);
  if (/disallowed intents/i.test(m)) console.error('Attiva "Server Members Intent" nel Developer Portal di Discord (pagina Bot).');
  else if (/invalid token/i.test(m)) console.error('DISCORD_BOT_TOKEN non valido.');
  else if (/whitelist|ENOTFOUND|ECONNREFUSED|timed out|authentication failed|bad auth/i.test(m)) console.error('Database non raggiungibile: controlla MONGODB_URI e, su MongoDB Atlas, Network Access.', m);
  else console.error('Avvio non riuscito:', m);
  process.exit(1);
});
