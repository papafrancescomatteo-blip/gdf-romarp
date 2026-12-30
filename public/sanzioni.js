(function () {
  const C = window.CalcoloSanzioni;
  const $ = (id) => document.getElementById(id);
  const codici = JSON.parse($('codici').textContent);
  const mappa = new Map(codici.map((c) => [c.id, c]));
  const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const indice = codici.map((c) => ({ c, t: norm(`${c.codice} art ${c.art} ${c.titolo}`) }));
  const scelte = []; // { id, importo, km, danno }
  let recidive = [];
  let mostraTutti = false;

  // crea un elemento: el('p', { class: 'x' }, 'testo', altroNodo)
  function el(tag, attr, ...figli) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attr || {})) {
      if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v === true ? '' : v);
    }
    n.append(...figli.filter((f) => f !== null && f !== undefined && f !== ''));
    return n;
  }
  const forbice = (c) => {
    if (c.rinvio) return `Ammenda: vedi ${c.rinvio}`;
    if (c.libero) return 'Importo da nota';
    if (!c.max) return 'Nessuna ammenda';
    return c.min === c.max ? C.euro(c.min) : `${C.euro(c.min)} – ${C.euro(c.max)}`;
  };
  const dettagli = (c) =>
    [
      forbice(c),
      c.punti ? `${c.punti} ${c.punti === 1 ? 'punto' : 'punti'}` : '',
      c.ergastolo || c.pena ? C.pena({ ergastolo: c.ergastolo, penaMin: c.pena?.[0], penaMax: c.pena?.[1] }) : '',
      c.querela ? 'a querela' : '',
    ]
      .filter(Boolean)
      .join(' · ');

  // ---------- ricerca ----------
  function disegnaLista() {
    const parole = norm($('cerca').value).split(/\s+/).filter(Boolean);
    const libro = $('libro').value;
    const trovati = indice.filter((x) => (!libro || x.c.tipo === libro) && parole.every((p) => x.t.includes(p))).map((x) => x.c);
    const visibili = mostraTutti ? trovati : trovati.slice(0, 12);
    $('conta').textContent = trovati.length ? `${trovati.length} violazioni` : 'Nessuna violazione trovata: prova con una parola sola.';
    const righe = visibili.map((c) => {
      const presa = scelte.some((s) => s.id === c.id);
      return el(
        'li',
        {},
        el('div', {}, el('b', {}, c.titolo), el('small', {}, `${c.codice} · ${dettagli(c)}`)),
        el('button', { type: 'button', class: 'sec', 'aria-label': `${presa ? 'Togli' : 'Aggiungi'} ${c.titolo}`, onclick: () => (presa ? togli(c.id) : aggiungi(c.id)) }, presa ? 'Togli' : 'Aggiungi')
      );
    });
    if (visibili.length < trovati.length) {
      righe.push(el('li', {}, el('button', { type: 'button', class: 'sec', onclick: () => { mostraTutti = true; disegnaLista(); } }, `Mostra tutte (${trovati.length})`)));
    }
    $('lista').replaceChildren(...righe);
  }

  function aggiungi(id, altro) {
    if (!scelte.some((s) => s.id === id)) scelte.push({ id, ...altro });
    aggiorna();
  }
  function togli(id) {
    const i = scelte.findIndex((s) => s.id === id);
    if (i >= 0) scelte.splice(i, 1);
    aggiorna();
  }

  // ---------- riepilogo ----------
  const contesto = () => ({ notte: C.isNotte($('fatto').value), recidive });
  const calcola = () => C.calcola(mappa, scelte, contesto());

  function campo(s, chiave, etichetta, attr) {
    const id = `${chiave}-${s.id}`;
    const inp = el('input', {
      type: 'number', id, step: 1, value: s[chiave] ?? attr.min, ...attr,
      oninput: (e) => { s[chiave] = e.target.value; numeri(); },
    });
    return el('div', { class: 'campo' }, el('label', { for: id }, etichetta), inp);
  }

  // ricostruisce le righe scelte (quando cambiano le violazioni o la recidiva)
  function aggiorna() {
    const t = calcola();
    $('scelte').replaceChildren(
      ...(t.voci.length ? [] : [el('p', { class: 'muted' }, 'Nessuna violazione scelta. Cercala nell’elenco e premi Aggiungi.')]),
      ...t.voci.map((v) => {
        const c = mappa.get(v.id);
        const s = scelte.find((x) => x.id === v.id);
        const fisso = v.recidiva || /^MAX automatico/i.test(c.calcolo || '');
        const vel = C.VELOCITA[c.id];
        const campi = [];
        if (!fisso && vel) campi.push(campo(s, 'km', 'Km/h oltre il limite', { min: vel.da, max: vel.a }));
        else if (!fisso && c.libero) campi.push(campo(s, 'importo', 'Importo da nota (€)', { min: 0, max: 10000000 }));
        else if (!fisso && c.min !== c.max) campi.push(campo(s, 'importo', `Importo (${forbice(c)})`, { min: c.min, max: c.max }));
        if (c.id === 'SCS-005') campi.push(campo(s, 'danno', 'Danno documentato (€)', { min: 0, max: 100000000 }));
        if (c.rinvio && !scelte.some((x) => x.id === c.rinvio)) {
          campi.push(el('button', { type: 'button', class: 'sec', onclick: () => aggiungi(c.rinvio) }, `Aggiungi anche ${c.rinvio}`));
        }
        return el(
          'div',
          { class: 'voce' },
          el('div', { class: 'voce-t' }, el('div', {}, el('b', {}, c.titolo), el('small', {}, c.codice)), el('strong', { 'data-imp': v.id })),
          ...campi,
          el('small', { 'data-mot': v.id }),
          c.nota && !fisso ? el('details', {}, el('summary', {}, 'Come decidere l’importo'), el('p', {}, c.nota)) : null,
          el('button', { type: 'button', class: 'togli', 'aria-label': `Togli ${c.titolo}`, onclick: () => togli(c.id) }, 'Togli')
        );
      })
    );
    numeri();
    disegnaLista();
  }

  // aggiorna solo i numeri, senza toccare i campi in cui si sta scrivendo
  function numeri() {
    const t = calcola();
    for (const v of t.voci) {
      document.querySelector(`[data-imp="${v.id}"]`).textContent = C.euro(v.importo);
      document.querySelector(`[data-mot="${v.id}"]`).textContent = v.motivi.join(' · ');
    }
    const righe = [];
    const riga = (a, b, cls) => righe.push(el('div', { class: cls || null }, el('dt', {}, a), el('dd', {}, b)));
    if (t.cds && t.cp) {
      riga('Codice della Strada', C.euro(t.cds));
      riga('Codice Penale', C.euro(t.cp));
    }
    riga('Totale', C.euro(t.totale), 'grande');
    if (t.punti) riga('Punti patente', `−${t.punti}`);
    if (t.penaMax || t.ergastolo) riga('Pena detentiva', C.pena(t));
    $('tot').replaceChildren(...righe);
    $('extra').replaceChildren(
      ...(t.accessorie.length ? [el('p', {}, el('b', {}, 'Sanzioni accessorie')), el('ul', {}, ...t.accessorie.map((a) => el('li', {}, a)))] : []),
      ...(t.querela.length ? [el('p', { class: 'avviso' }, `Serve la querela della persona offesa: ${t.querela.join(', ')}.`)] : [])
    );
    $('notte').hidden = !contesto().notte;
    $('invia').disabled = $('copia').disabled = !t.voci.length;
  }

  // ---------- precedenti ----------
  let attesa;
  let richiesta = 0;
  async function cercaPrecedenti() {
    const nome = $('trasgressore').value.trim();
    const n = ++richiesta;
    let p = { n: 0, codici: [] };
    let errore = false;
    if (nome.length >= 3) {
      try {
        const r = await fetch('/sanzioni/precedenti?nome=' + encodeURIComponent(nome));
        if (!r.ok) throw new Error(r.status);
        p = await r.json();
      } catch (e) {
        errore = true;
      }
    }
    if (n !== richiesta) return; // è già partita una ricerca più recente
    const prima = recidive.join();
    recidive = p.codici;
    $('prec').hidden = !p.n && !errore;
    $('prec').textContent = errore
      ? 'Precedenti non disponibili ora: la recidiva verrà comunque controllata alla registrazione.'
      : `${p.n} ${p.n === 1 ? 'verbale' : 'verbali'} negli ultimi 24 mesi, ${p.punti} punti decurtati. Sulle violazioni ripetute scatta il massimo.`;
    if (prima !== recidive.join()) aggiorna();
  }

  // ---------- eventi ----------
  const ricerca = () => { mostraTutti = false; disegnaLista(); };
  $('cerca').addEventListener('input', ricerca);
  $('cerca').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  $('libro').addEventListener('change', ricerca);
  $('fatto').addEventListener('input', numeri);
  $('trasgressore').addEventListener('input', () => { clearTimeout(attesa); attesa = setTimeout(cercaPrecedenti, 350); });
  $('addVel').addEventListener('click', () => {
    const km = Math.round(Number($('rilevata').value) - Number($('limite').value));
    const id = $('limite').value && $('rilevata').value ? C.codiceVelocita(km) : null;
    if (!id) {
      $('conta').textContent = 'Inserisci limite e velocità rilevata: la seconda deve superare la prima.';
      return;
    }
    for (const v of Object.keys(C.VELOCITA)) {
      const i = scelte.findIndex((s) => s.id === v);
      if (i >= 0) scelte.splice(i, 1);
    }
    aggiungi(id, { km });
  });
  $('copia').addEventListener('click', async () => {
    const f = $('fs');
    const testo = C.testo(
      { fatto: f.fatto.value, luogo: f.luogo.value, trasgressore: f.trasgressore.value, targa: f.targa.value.toUpperCase(), descrizione: f.descrizione.value, agenteNome: f.dataset.agente },
      calcola()
    );
    try {
      await navigator.clipboard.writeText(testo);
      $('copia').textContent = 'Testo copiato';
    } catch (e) {
      $('copia').textContent = 'Copia non riuscita';
    }
    setTimeout(() => { $('copia').textContent = 'Copia testo'; }, 2000);
  });
  $('fs').addEventListener('submit', () => {
    $('voci').value = JSON.stringify(scelte);
    $('invia').disabled = true; // evita il doppio invio
  });
  window.addEventListener('pageshow', numeri);

  const ora = new Date();
  ora.setMinutes(ora.getMinutes() - ora.getTimezoneOffset());
  if (!$('fatto').value) $('fatto').value = ora.toISOString().slice(0, 16);
  aggiorna();
  if ($('trasgressore').value) cercaPrecedenti();
})();
