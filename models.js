const mongoose = require('mongoose');
const { Schema } = mongoose;

// esiti delle gestioni settimanali: giudizio sulla settimana oppure decisione presa
const ESITI = [
  'Eccellente',
  'Regolare',
  'Da migliorare',
  'Insufficiente',
  'Assente giustificato',
  'Assente ingiustificato',
  'Avvertimento Inattività',
  'Avvertimento+Messaggio DM',
  'Degradazione',
  'Inattività Concordata',
  'Licenziamento',
  'Messaggio DM',
  'N/A',
  'Nota di Merito',
  'Promozione',
  'Sospensione',
];

const User = mongoose.model(
  'User',
  new Schema(
    {
      username: { type: String, unique: true, required: true, lowercase: true, trim: true },
      passwordHash: { type: String, required: true },
      mustChangePassword: { type: Boolean, default: true },
      versioneSessione: { type: Number, default: 0 }, // aumenta a ogni cambio password e chiude le sessioni aperte
      credenzialiInviate: { type: Date, default: null }, // ultimo messaggio privato consegnato dal bot
      credenzialiErrore: { type: String, default: '' }, // perché l'ultimo invio non è riuscito
      credenzialiRevocate: { type: Boolean, default: false }, // dopo un licenziamento: la vecchia password non esiste più
      nome: { type: String, trim: true, default: '' },
      cognome: { type: String, trim: true, default: '' },
      ruolo: { type: String, enum: ['finanziere', 'ufficiale', 'prefettura'], default: 'finanziere' },
      matricola: { type: String, trim: true, default: '' },
      grado: { type: Schema.Types.ObjectId, ref: 'Grado', default: null },
      attivo: { type: Boolean, default: true },
      discordId: { type: String, trim: true, default: '' },
      ruoliPortale: { type: [String], default: [] }, // ruoli dei provvedimenti che il portale conosce già
      robloxId: { type: String, default: '' },
      robloxNome: { type: String, default: '' },
      robloxStato: { type: String, enum: ['', 'attesa', 'verificato'], default: '' }, // attesa: manca la conferma di un ufficiale
      robloxIl: { type: Date, default: null }, // quando è stata rilasciata la tessera
      robloxFoto: { type: Date, default: null }, // quando è stata scattata la foto
      robloxRifiutato: { type: Boolean, default: false },
    },
    { timestamps: true }
  )
);

const Grado = mongoose.model(
  'Grado',
  new Schema({
    nome: { type: String, required: true, trim: true },
    ordine: { type: Number, default: 0 }, // più alto = grado più alto
    immagine: { type: String, default: '' }, // es. /gradi/finanziere.png
    categoria: { type: String, default: '' }, // es. Ufficiali Superiori
    discordRoleId: { type: String, default: '' }, // ruolo Discord assegnato a chi ha questo grado
    discordSezioneId: { type: String, default: '' }, // ruolo separatore della sezione, es. Ispettori GdF
  })
);

const Link = mongoose.model(
  'Link',
  new Schema(
    {
      sezione: { type: String, enum: ['direttive', 'linee_guida', 'legale'], required: true },
      titolo: { type: String, required: true, trim: true },
      url: { type: String, required: true, trim: true },
      descrizione: { type: String, default: '', trim: true },
      ordine: { type: Number, default: 0 },
    },
    { timestamps: true }
  )
);

const Gestione = mongoose.model(
  'Gestione',
  new Schema(
    {
      settimana: { type: Date, required: true }, // lunedì della settimana
      etichetta: { type: String, default: '', trim: true },
      creataDa: { type: Schema.Types.ObjectId, ref: 'User' },
      inviataDiscord: { type: Date, default: null },
      voci: [
        {
          utente: { type: Schema.Types.ObjectId, ref: 'User' },
          ore: { type: Number, default: 0 },
          esito: { type: String, enum: ESITI },
          note: { type: String, default: '' },
        },
      ],
    },
    { timestamps: true }
  )
);

const Categoria = mongoose.model(
  'Categoria',
  new Schema({
    nome: { type: String, required: true, trim: true },
    tipo: { type: String, enum: ['avvertimento', 'sospensione', 'restrizione', 'reparto', 'promozione', 'merito', 'degradazione', 'licenziamento', 'altro'], default: 'avvertimento' },
  })
);

const Provvedimento = mongoose.model(
  'Provvedimento',
  new Schema(
    {
      utente: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      categoria: { type: String, required: true },
      tipo: { type: String, enum: ['avvertimento', 'sospensione', 'restrizione', 'reparto', 'promozione', 'merito', 'degradazione', 'licenziamento', 'altro'], default: 'avvertimento' },
      motivo: { type: String, default: '' },
      emessoDa: { type: Schema.Types.ObjectId, ref: 'User' },
      dataScadenza: { type: Date, default: null },
      finoA: { type: String, default: '' }, // fine scritta a parole, es. "Fino al conseguimento del porto d'armi"
      livello: { type: Number, default: 0 }, // numero dell'avvertimento al momento dell'emissione
      gradoPrima: { type: Schema.Types.ObjectId, ref: 'Grado', default: null },
      gradoDopo: { type: Schema.Types.ObjectId, ref: 'Grado', default: null },
      settimanaOre: { type: String, default: '' }, // lunedì (AAAA-MM-GG) se nasce da un consiglio del portale ore
      inviatoDiscord: { type: Date, default: null },
      erroreDiscord: { type: String, default: '' },
      attivo: { type: Boolean, default: true },
      revocatoDa: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
  )
);

const Log = mongoose.model(
  'Log',
  new Schema(
    {
      azione: { type: String, required: true },
      descrizione: { type: String, default: '' },
      autore: { type: Schema.Types.ObjectId, ref: 'User' },
      bersaglio: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true }
  )
);

const Turno = mongoose.model(
  'Turno',
  new Schema(
    {
      utente: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
      inizio: { type: Date, required: true },
      fine: { type: Date, default: null },
      durataMin: { type: Number, default: 0 }, // pause escluse
      pausaDa: { type: Date, default: null }, // inizio della pausa in corso
      pausaMs: { type: Number, default: 0 }, // pause già concluse
      chiusoDa: { type: Schema.Types.ObjectId, ref: 'User', default: null },
      corretto: { type: Boolean, default: false }, // aggiunto o modificato a mano dal portale ore
    },
    { timestamps: true }
  )
);

// turni tolti da un azzeramento: restano qui per poterli ripristinare
const Azzeramento = mongoose.model(
  'Azzeramento',
  new Schema(
    {
      autore: { type: Schema.Types.ObjectId, ref: 'User' },
      descrizione: { type: String, default: '' },
      turni: { type: [Schema.Types.Mixed], default: [] },
      ripristinato: { type: Boolean, default: false },
    },
    { timestamps: true }
  )
);

const Setting = mongoose.model(
  'Setting',
  new Schema({ key: { type: String, unique: true }, value: String })
);

const Verbale = mongoose.model(
  'Verbale',
  new Schema(
    {
      numero: { type: String, unique: true, required: true }, // es. 2026/0001
      trasgressore: { type: String, required: true, trim: true },
      chiave: { type: String, required: true, index: true }, // nome normalizzato, per trovare i precedenti
      targa: { type: String, default: '', trim: true },
      luogo: { type: String, default: '', trim: true },
      fatto: { type: String, required: true }, // data e ora locali del fatto, AAAA-MM-GGTHH:MM
      descrizione: { type: String, default: '' },
      agente: { type: Schema.Types.ObjectId, ref: 'User', index: true },
      agenteNome: { type: String, default: '' }, // resta leggibile anche se l'account viene eliminato
      codici: { type: [String], index: true },
      esito: { type: Schema.Types.Mixed, required: true }, // risultato del calcolo al momento dell'emissione
      annullato: { type: Boolean, default: false },
      annullatoDa: { type: Schema.Types.ObjectId, ref: 'User', default: null },
      motivoAnnullo: { type: String, default: '' },
    },
    { timestamps: true }
  )
);

// persone con il ruolo base su Discord già viste dal bot
const Ingresso = mongoose.model(
  'Ingresso',
  new Schema(
    {
      discordId: { type: String, required: true, unique: true },
      nome: { type: String, default: '' },
      username: { type: String, default: '' },
      stato: { type: String, enum: ['attesa', 'creato', 'collegato', 'ignorato'], default: 'attesa' },
      dmInviato: { type: Boolean, default: null },
    },
    { timestamps: true }
  )
);

// verbali di intervento, report sull'uso dell'arma e supervisioni (campi descritti in moduli.js)
const Modulo = mongoose.model(
  'Modulo',
  new Schema(
    {
      tipo: { type: String, enum: ['intervento', 'arma', 'supervisione'], required: true, index: true },
      numero: { type: String, required: true }, // es. 2026/0001, uno per tipo
      autore: { type: Schema.Types.ObjectId, ref: 'User', index: true },
      autoreNome: { type: String, default: '' }, // resta leggibile anche se l'account viene eliminato
      autoreDiscord: { type: String, default: '' },
      dati: { type: Schema.Types.Mixed, required: true },
      stato: { type: String, enum: ['', 'attesa', 'accettata', 'rifiutata'], default: '' }, // solo supervisioni
      decisoNome: { type: String, default: '' },
      decisoDiscord: { type: String, default: '' },
      decisoIl: { type: Date, default: null },
      canaleDiscord: { type: String, default: '' }, // dove si trova il messaggio (nei forum è il post)
      messaggioDiscord: { type: String, default: '' },
      inviatoDiscord: { type: Date, default: null },
      erroreDiscord: { type: String, default: '' },
    },
    { timestamps: true }
  )
);

// foto della tessera, separata dagli utenti per non appesantire le altre pagine
const Foto = mongoose.model('Foto', new Schema({ utente: { type: Schema.Types.ObjectId, ref: 'User', unique: true, required: true }, tipo: String, dati: Buffer }));

const Contatore = mongoose.model('Contatore', new Schema({ _id: String, n: { type: Number, default: 0 } }));

module.exports = { User, Grado, Link, Gestione, Categoria, Provvedimento, Log, Setting, Turno, Azzeramento, Verbale, Modulo, Foto, Contatore, Ingresso, ESITI };
