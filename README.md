# Portale Guardia di Finanza Roma RP

Node.js + Express + MongoDB (Atlas), deploy su Render.

## Ruoli
- **Finanziere**: direttive operative, propria matricola/grado, ultime 2 gestioni, avvertimenti/sospensioni, link supervisione allievi.
- **Ufficiale**: gestisce link (linee guida/direttive), gestioni settimanali, matricole e gradi, provvedimenti, utenti, registro attività, impostazioni.
- **Prefettura**: sola lettura di linee guida, direttive, ultime 3 gestioni e foglio matricole.

## Funzioni principali
- **Turni (shift)**: pulsante Inizia/Termina turno con timer; le ore alimentano in automatico le gestioni settimanali. Chi ha una sospensione attiva non può iniziare il turno.
- **Ruolo Discord automatico**: con `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, `DISCORD_ROLE_SERVIZIO` il bot assegna/toglie il ruolo "In servizio". Il bot deve avere il permesso *Gestisci ruoli* e il suo ruolo sopra quello di servizio. Ogni utente ha un ID Discord impostato dagli ufficiali (pagina Utenti).
- **Matricole** nel formato `GF-xx`, assegnate in automatico se lasciate vuote.
- **Provvedimenti**: promozione/degradazione cambiano il grado, il licenziamento disattiva l'account, la sospensione blocca i turni.
- **Spalline**: file in `public/gradi/` chiamati come il grado (`finanziere-scelto.png`), collegati in automatico.

- **Fascicolo personale** di ogni militare (clic sul nome nel foglio matricole o in Utenti) ed **esportazione del foglio matricole** in CSV per Excel.

## Avvio in locale
```
cp .env.example .env   # compila MONGODB_URI
npm install
npm start
```
Al primo avvio viene creato un ufficiale (`ADMIN_USERNAME`/`ADMIN_PASSWORD`, oppure password casuale stampata nei log) che deve cambiare password al primo accesso.

## Deploy su Render
1. Carica la cartella su GitHub.
2. Render → New → Web Service (o Blueprint con `render.yaml`).
3. Build: `npm install` · Start: `npm start`.
4. Variabili: `MONGODB_URI`, `SESSION_SECRET`, `NODE_ENV=production`, opzionali `ADMIN_USERNAME`/`ADMIN_PASSWORD`.
5. Su MongoDB Atlas, in Network Access, consenti l'accesso da Render (0.0.0.0/0 se non hai IP fissi).

## Spalline
Metti le immagini in `public/gradi/` (vanno committate su GitHub: il disco di Render non è persistente) e imposta il percorso dalla pagina **Gradi**.

## Struttura del menu
- **Documenti**: Direttive operative (`/direttive`), Normativa (`/normativa`, solo ufficiali e prefettura): «Regolamento FdO» e «Codici e normativa legale».
- **Personale**: Foglio matricole, Gestioni settimanali, Provvedimenti.
- **Servizio** e **Amministrazione** (solo ufficiali): turni, utenti, gradi e spalline, registro, impostazioni.

## Portale sanzioni e verbali
- **Portale sanzioni** (`/sanzioni`, finanzieri e ufficiali): si cercano le violazioni e il sito calcola importo, punti, pena e sanzioni accessorie, poi registra il verbale numerato (`2026/0001`).
- **Verbali** (`/verbali`): ogni finanziere vede i propri, gli ufficiali tutti e possono annullarli.
- I codici stanno in `dati/codici.json`: per cambiare un importo si modifica lì. Codice della Strada dall'Allegato A della delibera SCS, Codice Penale dal foglio di Roma RP.
- Regole in `public/calcolo-sanzioni.js`, solo per il Codice della Strada: +25% tra le 22:00 e le 07:00, massimo edittale se la stessa persona ha già la stessa violazione negli ultimi 24 mesi, scatti per km/h, +50% del danno (da € 4.001) per SCS-005. Il server rifà sempre il calcolo prima di salvare.

## Schede dei provvedimenti
Ogni provvedimento registrato pubblica una scheda su Discord con il ping della persona (canale in Impostazioni, altrimenti quello delle gestioni). Avvertimenti e sospensioni dati a mano su Discord vengono importati nello storico, così il conteggio continua dal numero giusto.

## Accessi della Prefettura
In **Accessi Prefettura** gli ufficiali vedono chi ha il ruolo Prefettura su Discord (`ruoloPrefettura` in `dati/ruoli-discord.json`, usato solo in lettura). Account e credenziali partono solo premendo il pulsante della singola persona.

## Tessera e verifica Roblox
Al primo accesso finanzieri e ufficiali indicano il proprio account Roblox: il sito scarica la foto dell'avatar e la mette sulla tessera in home e nel fascicolo. Un ufficiale conferma in **Verifiche Roblox** (gli ufficiali valgono subito). Il blocco si toglie da Impostazioni, che resta raggiungibile dagli ufficiali anche se Roblox non risponde. Il codice sta in `roblox.js` e usa solo dati pubblici.

## Moduli di servizio
**Verbali di intervento**, **Uso dell'arma** e **Supervisione allievi** (`/moduli/...`) si compilano dal portale e arrivano nei canali Discord scelti in Impostazioni. Ogni finanziere vede i propri, gli ufficiali tutti. Le supervisioni le compila solo chi è da Finanziere in su (non gli allievi), avvisano gli ufficiali e hanno i pulsanti Accetta e Rifiuta, gestiti dal bot sull'hosting; si possono valutare anche dal portale. Campi e testi stanno in `moduli.js`. Per il ping serve il permesso *Menziona @everyone, @here e tutti i ruoli*, oppure ruoli menzionabili.

## Comandi Discord del servizio
`/inizia servizio`, `/servizio pausa`, `/servizio riprendi`, `/fine servizio`, `/leaderboard servizio` e `/leaderboard personale`. Li gestisce il bot sull'hosting (`bot.js` con `comandi.js` e `servizio.js`): se è spento funzionano solo i pulsanti del portale. Le regole dei turni stanno in `servizio.js`, usato anche dal sito.

## Portale ore
Gli ufficiali vedono le ore di ogni settimana, aggiungono, correggono o tolgono turni e possono azzerarli tutti (con ripristino). Sotto le ore minime (5) viene consigliato un avvertimento, dalle ore premio (10) una promozione o una nota di merito: le soglie si cambiano nella pagina e nulla si applica da solo.

## PIN delle pagine riservate
Gradi, Registro attività e Impostazioni chiedono un PIN unico per tutti gli ufficiali. Lo sceglie il primo ufficiale che apre una di queste pagine e si cambia da Impostazioni. È salvato cifrato nel database: non scriverlo mai nel codice. Se viene dimenticato, imposta `PIN_RISERVATO` su Render.

## Bot Discord
Servono `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID` e l'interruttore **Server Members Intent** attivo (Developer Portal → Bot). Il bot è in `bot-discord.js` e usa l'API REST.
- **Bot separato** (`bot.js`): si carica su un hosting insieme a `bot-discord.js`, `comune.js`, `models.js` e `dati/ruoli-discord.json`. Finché è acceso, il sito smette di controllare gli ingressi; se si spegne, riprende il sito.
- **Ingressi** (`/ingressi`, ufficiali): ogni minuto il sito cerca chi ha ricevuto il ruolo base, crea account e matricola e manda le credenziali in privato. Nome e matricola si leggono dal soprannome, il grado dai ruoli (altrimenti Allievo Finanziere).
- Chi aveva già il ruolo al primo collegamento, o ha lo stesso nome di un account esistente, va approvato a mano.
- **Gestioni**: ogni gestione salvata viene pubblicata nel canale scelto in Impostazioni.
- **ID iniziali** di ruoli, sezioni e canale: `dati/ruoli-discord.json`, caricati una sola volta al primo avvio. Dopo si modificano dal sito.

## Ruoli Discord automatici
Servono `DISCORD_BOT_TOKEN` e `DISCORD_GUILD_ID` (il ruolo "In servizio" usa anche `DISCORD_ROLE_SERVIZIO`).
- **Gradi**: per ogni grado si indica l'ID del ruolo Discord. Promozioni, degradazioni e cambi di grado dalle Matricole tolgono il ruolo vecchio e danno quello nuovo.
- **Impostazioni → Ruoli Discord automatici**: ruolo base (finanzieri/ufficiali in organico), 4 livelli di avvertimento (si assegna solo quello del numero di avvertimenti attivi), sospensione dal servizio, dalla guida e da un reparto. Il ruolo del provvedimento si dà all'applicazione e si toglie alla revoca o alla scadenza (controllo ogni 10 minuti). Un licenziamento o la disattivazione dell'utente tolgono tutti i ruoli gestiti.
- Il portale cambia solo i ruoli che gestisce: gli altri ruoli dell'utente restano intatti. Il ruolo del bot deve stare sopra a quelli da assegnare.
- Pulsanti "Sincronizza ruoli" nella pagina Utenti e nel fascicolo, e "Sincronizza ora tutti" in Impostazioni.
