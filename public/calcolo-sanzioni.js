// Calcolo delle sanzioni. Lo stesso file gira nel browser (anteprima) e sul server (importo che fa fede).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CalcoloSanzioni = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // eccesso di velocità: importo minimo + scatti, fino al massimo della forbice
  const VELOCITA = {
    'SCS-017': { da: 1, a: 10, extra: (k) => (k - 1) * 100 },
    'SCS-018': { da: 11, a: 20, extra: (k) => (k - 10) * 270 },
    'SCS-019': { da: 21, a: 50, extra: (k) => Math.floor((k - 20) / 10) * 960 },
    'SCS-020': { da: 51, a: 400, extra: (k) => Math.floor((k - 50) / 10) * 3000 },
  };
  const DANNO_MINIMO = 4001;
  const num = (x) => {
    const n = Number(x);
    return Number.isFinite(n) ? n : 0;
  };
  const limita = (n, min, max) => Math.min(max, Math.max(min, n));
  const euroTondi = (n) => Math.round(n * 100) / 100;

  const codiceVelocita = (km) => Object.keys(VELOCITA).find((c) => km >= VELOCITA[c].da && km <= VELOCITA[c].a) || null;

  // orario notturno: dalle 22:00 alle 07:00. Legge l'ora scritta nel campo, senza fusi orari di mezzo.
  const isNotte = (fatto) => {
    const m = /T(\d{2}):(\d{2})/.exec(fatto || '');
    if (!m) return false;
    const h = Number(m[1]);
    return h >= 22 || h < 7;
  };

  function calcolaVoce(c, scelta, ctx) {
    const s = scelta || {};
    const motivi = [];
    let base;
    if (c.tipo === 'cds') {
      const recidiva = (ctx.recidive || []).includes(c.id);
      const v = VELOCITA[c.id];
      if (recidiva) {
        base = c.max;
        motivi.push('recidiva entro 24 mesi: massimo edittale');
      } else if (/^MAX automatico/i.test(c.calcolo)) {
        base = c.max;
        motivi.push('massimo automatico');
      } else if (v) {
        const km = limita(Math.round(num(s.km)) || v.da, v.da, v.a);
        base = Math.min(c.max, c.min + v.extra(km));
        motivi.push(`${km} km/h oltre il limite`);
      } else base = limita(num(s.importo) || c.min, c.min, c.max);
      let importo = base;
      if (ctx.notte) {
        importo += base * 0.25;
        motivi.push('orario notturno: +25%');
      }
      const danno = num(s.danno);
      if (c.id === 'SCS-005' && danno >= DANNO_MINIMO) {
        importo += danno * 0.5;
        motivi.push('+50% del danno documentato');
      }
      return { base, importo: euroTondi(importo), motivi, recidiva };
    }
    if (c.rinvio) {
      base = 0;
      motivi.push(`ammenda prevista dal Codice della Strada (${c.rinvio})`);
    } else if (c.libero) {
      base = limita(num(s.importo), 0, 10000000);
      motivi.push('importo da nota del Codice Penale');
    } else base = limita(num(s.importo) || c.min, c.min, c.max);
    return { base, importo: euroTondi(base), motivi, recidiva: false };
  }

  // scelte: [{ id, importo?, km?, danno? }] · ctx: { notte, recidive: [id] }
  function calcola(codici, scelte, ctx) {
    const mappa = codici instanceof Map ? codici : new Map(codici.map((c) => [c.id, c]));
    const visti = new Set();
    const t = { voci: [], cds: 0, cp: 0, totale: 0, punti: 0, penaMin: 0, penaMax: 0, ergastolo: false, accessorie: [], querela: [] };
    for (const s of scelte || []) {
      const c = s && mappa.get(s.id);
      if (!c || visti.has(c.id)) continue;
      visti.add(c.id);
      const r = calcolaVoce(c, s, ctx || {});
      t.voci.push({ id: c.id, tipo: c.tipo, codice: c.codice, titolo: c.titolo, punti: c.punti || 0, ...r });
      t[c.tipo] += r.importo;
      t.punti += c.punti || 0;
      if (c.pena) {
        t.penaMin += c.pena[0];
        t.penaMax += c.pena[1];
      }
      if (c.ergastolo) t.ergastolo = true;
      for (const a of c.accessorie || []) if (!t.accessorie.includes(a)) t.accessorie.push(a);
      if (c.querela) t.querela.push(c.codice);
    }
    t.cds = euroTondi(t.cds);
    t.cp = euroTondi(t.cp);
    t.totale = euroTondi(t.cds + t.cp);
    return t;
  }

  const euro = (n) =>
    '€ ' + num(n).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?=,))/g, '.');
  const durata = (mesi) => {
    const a = Math.floor(mesi / 12);
    const m = mesi % 12;
    const p = [];
    if (a) p.push(a === 1 ? '1 anno' : `${a} anni`);
    if (m) p.push(m === 1 ? '1 mese' : `${m} mesi`);
    return p.join(' e ') || '0 mesi';
  };
  const pena = (t) => {
    if (t.ergastolo) return 'Ergastolo';
    return t.penaMax ? `da ${durata(t.penaMin)} a ${durata(t.penaMax)}` : 'Nessuna';
  };

  // testo del verbale, pronto da incollare
  function testo(v, t) {
    const r = [];
    r.push(`GUARDIA DI FINANZA ROMA RP`);
    r.push(`VERBALE DI CONTESTAZIONE${v.numero ? ' N. ' + v.numero : ' (BOZZA)'}`);
    r.push('');
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(v.fatto || '');
    r.push(`Data e ora: ${m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}` : '—'}`);
    r.push(`Luogo: ${v.luogo || '—'}`);
    r.push(`Trasgressore: ${v.trasgressore || '—'}`);
    if (v.targa) r.push(`Veicolo: ${v.targa}`);
    r.push(`Verbalizzante: ${v.agenteNome || '—'}`);
    r.push('');
    r.push('VIOLAZIONI CONTESTATE');
    for (const x of t.voci) r.push(`- ${x.codice} ${x.titolo}: ${euro(x.importo)}${x.motivi.length ? ` (${x.motivi.join('; ')})` : ''}`);
    r.push('');
    r.push(`TOTALE DA PAGARE: ${euro(t.totale)}`);
    if (t.punti) r.push(`Punti decurtati: ${t.punti}`);
    if (t.penaMax || t.ergastolo) r.push(`Pena detentiva: ${pena(t)}`);
    if (t.accessorie.length) r.push(`Sanzioni accessorie: ${t.accessorie.join('; ')}`);
    if (t.querela.length) r.push(`Procedibile a querela: ${t.querela.join(', ')}`);
    if (v.descrizione) r.push('', 'FATTI', v.descrizione);
    return r.join('\n');
  }

  return { calcola, calcolaVoce, codiceVelocita, isNotte, euro, durata, pena, testo, VELOCITA };
});
