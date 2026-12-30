// Consiglio settimanale in base alle ore di servizio. È solo un suggerimento: decide sempre un ufficiale.
const ore = (min) => {
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return m ? `${h}h ${String(m).padStart(2, '0')}m` : `${h}h`;
};

/* s = { min, minime, promo (in ore), inCorso, sospeso, giustificato, nuovo, azzerate, oreGestione,
         avvertimenti (attivi), promosso (di recente), gradoSuccessivo (nome o '') }
   → { stato: 'sopra' | 'ok' | 'sotto' | 'neutro', titolo, perche, azione (tipo di provvedimento o ''), esito (proposta per la gestione) } */
function consiglia(s) {
  const minime = s.minime * 60, promo = s.promo * 60;
  if (s.min >= promo) {
    const base = { stato: 'sopra', esito: 'Eccellente' };
    if (s.avvertimenti) return { ...base, titolo: 'Nota di merito', perche: 'Ha ancora avvertimenti attivi: niente promozione', azione: 'merito' };
    if (s.promosso) return { ...base, titolo: 'Nota di merito', perche: 'Promosso da meno di 14 giorni', azione: 'merito' };
    if (!s.gradoSuccessivo) return { ...base, titolo: 'Nota di merito', perche: 'Nessun grado successivo da proporre', azione: 'merito' };
    return { ...base, titolo: 'Promozione', perche: `Proposta: ${s.gradoSuccessivo}`, azione: 'promozione' };
  }
  if (s.min >= minime) return { stato: 'ok', titolo: 'A posto', perche: '', azione: '', esito: 'Regolare' };

  const neutro = (titolo, perche, esito = '') => ({ stato: 'neutro', titolo, perche, azione: '', esito });
  if (s.sospeso) return neutro('Sospeso', 'Non poteva fare servizio');
  if (s.giustificato) return neutro('Assenza giustificata', 'Segnata nella gestione', 'Assente giustificato');
  if (s.azzerate) return neutro('Ore azzerate', 'I turni di questa settimana sono stati azzerati');
  if (s.oreGestione >= s.minime) return neutro('Da verificare', `In gestione risultano ${String(s.oreGestione).replace('.', ',')} ore`);
  if (s.nuovo) return neutro('Nuovo arrivato', 'Entrato durante la settimana');
  if (s.inCorso) return neutro(`Mancano ${ore(minime - s.min)}`, 'Settimana ancora in corso');

  const esito = s.min ? 'Insufficiente' : 'Assente ingiustificato';
  if (s.avvertimenti >= 4) return { stato: 'sotto', titolo: 'Sospensione', perche: 'Ha già 4 avvertimenti attivi', azione: 'sospensione', esito };
  return { stato: 'sotto', titolo: `${s.avvertimenti + 1}° avvertimento`, perche: `${ore(minime - s.min)} sotto il minimo`, azione: 'avvertimento', esito };
}

module.exports = { consiglia, ore };
