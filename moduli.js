// Moduli di servizio: verbale di intervento, uso dell'arma, supervisione allievi.
// Ogni modulo è descritto una volta sola: da qui nascono il form, l'archivio e la scheda su Discord.
const { Modulo, Log } = require('./models');
const { getSetting, isRoleId } = require('./comune');

const SI_NO = ['Sì', 'No'];
const PERICOLO = ['Basso', 'Medio', 'Alto'];

const MODULI = {
  interventi: {
    tipo: 'intervento',
    titolo: 'Verbali di intervento',
    uno: 'Verbale di intervento',
    nuovo: 'Nuovo verbale',
    sotto: 'Il verbale viene inviato nell\'archivio verbali su Discord.',
    scheda: 'Verbale Forze di Polizia',
    colore: 0x0b4a8f,
    setting: 'canaleIntervento',
    canale: '1441317236374638592',
    gruppi: [
      {
        t: 'Ufficio e redazione',
        c: [
          { k: 'corpo', n: 'Corpo / Ente', r: 1 },
          { k: 'ufficio', n: 'Ufficio / Reparto', r: 1 },
          { k: 'data', n: 'Data redazione', x: 'data', r: 1 },
          { k: 'luogo', n: 'Luogo redazione', r: 1 },
        ],
      },
      {
        t: 'Persone',
        c: [
          { k: 'nOperatori', n: 'Numero di operatori', x: 'numero', r: 1 },
          { k: 'operatori', n: 'Generalità e matricole operatori', x: 'area', max: 1500, r: 1, aiuto: 'Uno per riga.' },
          { k: 'nPersone', n: 'Numero di persone coinvolte', x: 'numero', r: 1 },
          { k: 'persone', n: 'Nome e cognome - recapito mail - ruolo di ogni persona', x: 'area', max: 1500, aiuto: 'Una per riga.' },
        ],
      },
      {
        t: 'Fatti',
        c: [
          { k: 'oggetto', n: 'Oggetto - attivazione', r: 1, s: ['Intervento su chiamata', 'Intervento d\'iniziativa', 'Disposizione della Prefettura'] },
          { k: 'fatti', n: 'Descrizione dei fatti', x: 'area', max: 3500, righe: 10, r: 1 },
          { k: 'dichiarazioni', n: 'Dichiarazioni rese dalle persone coinvolte / testimoni', x: 'area', max: 1500 },
          { k: 'atti', n: 'Atti svolti', x: 'area', max: 1500, r: 1 },
          { k: 'esiti', n: 'Provvedimenti adottati / esiti', x: 'area', max: 1500, r: 1 },
        ],
      },
      {
        t: 'Chiusura',
        c: [
          { k: 'destinazione', n: 'Il verbale viene', r: 1, s: ['Trattenuto agli atti dell\'ufficio', 'Rilasciato in copia', 'Trasmesso alla Prefettura'] },
          { k: 'copia', n: 'Copia rilasciata a' },
          { k: 'firma', n: 'Operatore/i', r: 1 },
          { k: 'firmaPersona', n: 'La persona coinvolta firma', x: 'scelta', o: SI_NO, r: 1 },
        ],
      },
    ],
    iniziali: (u, h) => ({ corpo: 'Guardia di Finanza', data: h.oggi, operatori: [h.nome, u.matricola].filter(Boolean).join(' - '), nOperatori: '1', firma: `Firmato: ${u.matricola || h.nome}` }),
    riassunto: (d) => `${d.oggetto}, ${d.luogo}`,
  },

  arma: {
    tipo: 'arma',
    titolo: 'Uso dell\'arma da fuoco',
    uno: 'Report uso dell\'arma',
    nuovo: 'Nuovo report',
    sotto: 'Va compilato ogni volta che si spara. Il report viene inviato su Discord.',
    scheda: '📝 NUOVO REPORT ARMA',
    colore: 0xa42a22,
    setting: 'canaleArma',
    canale: '1465445324700254351',
    gruppi: [
      {
        t: 'Info generali',
        c: [
          { k: 'operatore', n: 'Operatore', r: 1 },
          { k: 'matricola', n: 'Matricola operatore', r: 1 },
          { k: 'quando', n: 'Data e ora', x: 'dataora', r: 1 },
          { k: 'luogo', n: 'Luogo', r: 1 },
        ],
      },
      {
        t: 'Dettagli balistici',
        c: [
          { k: 'uso', n: 'Tipo uso', x: 'multi', r: 1, o: ['Colpo al bersaglio (sospetto)', 'Colpo d\'avvertimento (verso l\'aria o verso terra)', 'Accidentale'] },
          { k: 'bodycam', n: 'Bodycam', x: 'scelta', o: SI_NO, r: 1 },
          { k: 'feriti', n: 'Feriti', x: 'multi', r: 1, o: ['Sospetto', 'Operatore', 'Civile', 'Nessuno'] },
        ],
      },
      {
        t: 'Valutazione',
        c: [
          { k: 'minaccia', n: 'Minaccia', x: 'multi', r: 1, o: ['Arma da Fuoco', 'Coltello', 'Altro', 'Nessuno'] },
          { k: 'pericolo', n: 'Pericolo', x: 'scelta', o: PERICOLO, r: 1 },
        ],
      },
      { t: 'Dinamica', c: [{ k: 'dinamica', n: 'Dinamica dell\'evento', x: 'area', max: 3000, righe: 8, r: 1 }] },
    ],
    iniziali: (u, h) => ({ operatore: h.nome, matricola: u.matricola, quando: h.adesso }),
    riassunto: (d) => `${d.operatore}, ${d.luogo}`,
    testo(m) {
      const d = m.dati, c = campi(MODULI.arma), v = (k) => scrivi(d[k]) || 'N/D';
      const caselle = (k, etichetta = (x) => x) => c.find((x) => x.k === k).o.map((o) => `> [${[].concat(d[k]).includes(o) ? 'x' : ' '}] ${etichetta(o)}`);
      const pallini = { Basso: '🟢', Medio: '🟡', Alto: '🔴' };
      return [
        ['> **INFO GENERALI**', `> 👤 **Operatore:** ${v('operatore')}`, `> 📅 **Data e Ora:** ${valore({ x: 'dataora' }, d.quando)}`, `> 📍 **Luogo:** ${v('luogo')}`, `> 🪪 **Matricola Operatore:** ${v('matricola')}`].join('\n'),
        ['> **DETTAGLI BALISTICI**', '> 🎯 **Tipo Uso:**', ...caselle('uso'), '> 🎥 **Bodycam:**', ...caselle('bodycam'), '> 🩸 **Feriti:**', ...caselle('feriti')].join('\n'),
        ['> **VALUTAZIONE**', '> ⚠️ **Minaccia:**', ...caselle('minaccia'), '> ', '> 🚨 **Pericolo:**', ...caselle('pericolo', (o) => `${pallini[o]} **${o.toUpperCase()}**`)].join('\n'),
        `**DINAMICA DELL'EVENTO:**\n${v('dinamica')}`,
        `**Firma:** ${persona(m.autoreDiscord, m.autoreNome)}`,
      ];
    },
  },

  supervisioni: {
    tipo: 'supervisione',
    titolo: 'Supervisione allievi',
    uno: 'Supervisione',
    nuovo: 'Nuova supervisione',
    sotto: 'La supervisione arriva agli ufficiali su Discord, che la accettano o la rifiutano.',
    colore: 0xf6c81c,
    setting: 'canaleSupervisione',
    canale: '1513926286848950582',
    valutata: true,
    gruppi: [
      {
        t: 'Allievo',
        c: [
          { k: 'allievo', n: 'Nome e cognome allievo', r: 1, max: 80 },
          { k: 'data', n: 'Data', x: 'data', r: 1 },
          { k: 'inizio', n: 'Ora inizio', x: 'ora', r: 1 },
          { k: 'fine', n: 'Ora fine', x: 'ora', r: 1 },
        ],
      },
      {
        t: 'Supervisore',
        c: [
          { k: 'nome', n: 'Nome supervisore', r: 1 },
          { k: 'cognome', n: 'Cognome supervisore', r: 1 },
          { k: 'grado', n: 'Grado supervisore', r: 1 },
        ],
      },
    ],
    iniziali: (u, h) => ({ data: h.oggi, nome: u.nome, cognome: u.cognome, grado: u.grado?.nome || '' }),
    controlla: (d) => (d.inizio === d.fine ? 'L\'ora di fine deve essere diversa da quella di inizio.' : ''),
    riassunto: (d) => d.allievo,
    titoloScheda: (m) => `${m.dati.allievo} ${m.dati.data.split('-').reverse().join('-')}`,
    testo(m) {
      const riga = (n, k) => `**${n}**: ${scrivi(m.dati[k]) || 'N/D'}`;
      const righe = [riga('Nome supervisore', 'nome'), riga('Cognome supervisore', 'cognome'), riga('Grado supervisore', 'grado'), riga('Ora inizio', 'inizio'), riga('Ora fine', 'fine'), `**Firma Supervisore**: ${persona(m.autoreDiscord, m.autoreNome)}`];
      if (m.stato !== 'attesa') righe.push('', `**Esito**: ${m.stato === 'accettata' ? '✅ Accettata' : '❌ Rifiutata'} da ${persona(m.decisoDiscord, m.decisoNome)}`);
      return [righe.join('\n')];
    },
  },
};
// ufficiali generali, superiori e inferiori
const RUOLI_PING = ['1201538944836325477', '1249828719112228936', '1249829641783607479'];

// supervisiona chi è da Finanziere in su: non gli allievi né chi non ha ancora un grado
const puoSupervisionare = (u) => u.ruolo === 'ufficiale' || (u.ruolo === 'finanziere' && !!u.grado?.nome && !/^allievo/i.test(u.grado.nome));

const campi = (def) => def.gruppi.flatMap((g) => g.c);
const daTipo = (tipo) => Object.values(MODULI).find((x) => x.tipo === tipo);

// ---------- testo per Discord ----------
// lascia gli a capo e gli elenchi, toglie il resto della formattazione
const scrivi = (s) =>
  String(s || '')
    .replace(/\r\n?/g, '\n')
    .replace(/([\\*_~`|[\]])/g, '\\$1')
    .replace(/^(\s*)(#|>|-#)/gm, '$1\\$2');
const persona = (id, nome) => (isRoleId(id) ? `<@${id}>` : scrivi(nome) || 'N/D');

function valore(c, v) {
  if (Array.isArray(v)) return v.join(', ');
  if (!v) return 'N/D';
  if (c.x === 'data') return v.split('-').reverse().join('/');
  if (c.x === 'dataora') return v.replace(/^(\d{4})-(\d{2})-(\d{2})T/, '$3/$2/$1 ');
  return v;
}

// una scheda contiene al massimo 4096 caratteri: i testi lunghi proseguono in un'altra
function blocchi(parti, max = 3900) {
  const out = [''];
  for (let p of parti) {
    if (out[out.length - 1].length + p.length + 2 > max && out[out.length - 1]) out.push('');
    while (p.length > max) {
      const a = Math.max(p.lastIndexOf('\n', max), p.lastIndexOf(' ', max));
      const taglio = a > max / 2 ? a : max;
      out[out.length - 1] = p.slice(0, taglio);
      out.push('');
      p = p.slice(taglio).trimStart();
    }
    out[out.length - 1] += (out[out.length - 1] ? '\n\n' : '') + p;
  }
  return out;
}

function schede(m) {
  const def = daTipo(m.tipo);
  const parti = def.testo ? def.testo(m) : campi(def).map((c) => `**${c.n}**\n${scrivi(valore(c, m.dati[c.k]))}`);
  const titolo = def.titoloScheda ? def.titoloScheda(m) : def.scheda;
  const colore = m.stato === 'accettata' ? 0x1b6b43 : m.stato === 'rifiutata' ? 0xa42a22 : def.colore;
  return blocchi(parti).map((description, i) => ({
    title: (titolo + (i ? ' (continua)' : '')).slice(0, 256),
    description,
    color: colore,
    footer: { text: `${def.uno} ${m.numero} · ${m.autoreNome}`.slice(0, 200) },
    timestamp: new Date(m.createdAt).toISOString(),
  }));
}

// ---------- dati dal form ----------
function leggi(def, body) {
  const dati = {}, errori = [];
  for (const c of campi(def)) {
    const grezzo = typeof body[c.k] === 'string' ? body[c.k].trim() : '';
    let v = grezzo.slice(0, c.max || 200);
    if (c.x === 'multi') v = c.o.filter((o, i) => body[`${c.k}_${i}`]);
    else if (c.x === 'scelta') v = c.o.includes(v) ? v : '';
    else if (c.x === 'numero') v = /^\d{1,3}$/.test(v) ? v : '';
    else if (c.x === 'data') v = giornoVero(v) ? v : '';
    else if (c.x === 'dataora') v = /^.{10}T([01]\d|2[0-3]):[0-5]\d$/.test(v) && giornoVero(v.slice(0, 10)) ? v : '';
    else if (c.x === 'ora') v = /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : '';
    dati[c.k] = v;
    if (c.r && !v.length) errori.push(c.n);
    if (c.x === 'multi' && v.length > 1 && v.includes('Nessuno')) return { dati, errore: `${c.n}: «Nessuno» non può stare insieme ad altre scelte.` };
  }
  return { dati, errore: errori.length ? `Da compilare: ${errori.join(', ')}.` : def.controlla ? def.controlla(dati) : '' };
}
const giornoVero = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

// ---------- valutazione delle supervisioni ----------
const ruoliPing = async () => {
  const scelti = (await getSetting('ruoliSupervisione')).split(/[\s,;]+/).filter(isRoleId);
  return scelti.length ? scelti : RUOLI_PING;
};
// restituisce il modulo aggiornato, o null se qualcuno ha già deciso
async function decidi(id, stato, chi) {
  const prima = await Modulo.findOneAndUpdate({ _id: id, tipo: 'supervisione', stato: 'attesa' }, { stato, decisoNome: chi.nome, decisoDiscord: chi.discordId || '', decisoIl: new Date() });
  if (!prima) return null;
  const m = await Modulo.findById(id);
  await Log.create({ azione: `supervisione_${stato}`, descrizione: `Supervisione ${m.numero} di ${m.dati.allievo} ${stato} da ${chi.nome}`, autore: chi.utente || null });
  return m;
}

module.exports = { MODULI, puoSupervisionare, RUOLI_PING, campi, daTipo, valore, schede, leggi, ruoliPing, decidi };
