// Funzioni usate sia dal sito (server.js) sia dal bot sull'hosting (bot.js).
const crypto = require('crypto');
const { User, Grado, Provvedimento, Setting } = require('./models');

const getSetting = async (key) => (await Setting.findOne({ key }))?.value || '';
const setSetting = (key, value) => Setting.findOneAndUpdate({ key }, { value }, { upsert: true });
const tempPassword = () => crypto.randomBytes(5).toString('hex');
const slug = (x) =>
  String(x || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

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

// ---------- sincronizzazione automatica dei ruoli Discord ----------
// Serve solo DISCORD_BOT_TOKEN + DISCORD_GUILD_ID. I ruoli si configurano da Impostazioni (base, avvertimento,
// sospensione, restrizione) e da Gradi (un ruolo per grado). Il ruolo "In servizio" resta gestito dai turni.
const discordBase = () => !!(process.env.DISCORD_BOT_TOKEN && process.env.DISCORD_GUILD_ID);
const isRoleId = (x) => /^\d{17,20}$/.test(x || '');
const RUOLI_KEYS = {
  roleBase: 'Ruolo base',
  roleAvvertimento: '1° avvertimento',
  roleAvvertimento2: '2° avvertimento',
  roleAvvertimento3: '3° avvertimento',
  roleAvvertimento4: '4° avvertimento',
  roleSospensione: 'Sospensione dal servizio',
  roleRestrizione: 'Sospensione dalla guida',
  roleReparto: 'Sospensione da un reparto',
};
const AVVERTIMENTI = ['roleAvvertimento', 'roleAvvertimento2', 'roleAvvertimento3', 'roleAvvertimento4'];
const TIPO_KEY = { sospensione: 'roleSospensione', restrizione: 'roleRestrizione', reparto: 'roleReparto' };
// vale come avvertimento anche una sospensione che lo comprende, es. "Sospensione dal Serv. + Avv."
const contaAvvertimento = (p) => p.tipo === 'avvertimento' || (p.tipo === 'sospensione' && /\bavv/i.test(p.categoria));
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
      let avvertimenti = 0;
      for (const p of att) {
        if (p.dataScadenza && p.dataScadenza < new Date()) continue;
        if (contaAvvertimento(p)) avvertimenti += 1;
        const k = TIPO_KEY[p.tipo];
        if (k && isRoleId(cfg[k])) voluti.add(cfg[k]);
      }
      // un solo ruolo, quello del numero raggiunto; se manca il suo ID vale il livello più alto configurato sotto
      const livello = AVVERTIMENTI.slice(0, avvertimenti).filter((x) => isRoleId(cfg[x])).pop();
      if (livello) voluti.add(cfg[livello]);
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

module.exports = { getSetting, setSetting, tempPassword, slug, normMatricola, prossimaMatricola, discordBase, isRoleId, RUOLI_KEYS, ruoliCfg, syncRuoli };
