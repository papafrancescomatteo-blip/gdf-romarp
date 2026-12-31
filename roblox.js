// Dati pubblici di Roblox: account e foto dell'avatar. Nessuna chiave necessaria.
// La biografia non è più nelle risposte pubbliche, quindi la proprietà dell'account la conferma un ufficiale.
const chiama = async (url, opz = {}) => {
  const r = await fetch(url, { ...opz, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Roblox ha risposto ${r.status}`);
  return r;
};
const json = async (url, opz) => (await chiama(url, opz)).json();
const attesa = (ms) => new Promise((r) => setTimeout(r, ms));

const nomeValido = (x) => /^\w{3,20}$/.test(x);

// { id, nome, visualizzato, creato } oppure null se non esiste. Lancia un errore se Roblox non risponde
async function cerca(nome) {
  if (!nomeValido(nome)) return null;
  const r = await json('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [nome], excludeBannedUsers: true }),
  });
  const u = r.data && r.data[0];
  if (!u) return null;
  const p = await json(`https://users.roblox.com/v1/users/${Number(u.id)}`);
  return { id: String(u.id), nome: u.name, visualizzato: u.displayName, creato: p.created };
}

// indirizzo dell'immagine a mezzo busto; quando l'avatar è appena cambiato Roblox la prepara in qualche secondo
async function urlFoto(id) {
  for (let i = 0; i < 4; i++) {
    const r = await json(`https://thumbnails.roblox.com/v1/users/avatar-bust?userIds=${Number(id)}&size=420x420&format=Png&isCircular=false`);
    const f = r.data && r.data[0];
    if (f && f.state === 'Completed' && /^https:\/\/[a-z0-9-]+\.rbxcdn\.com\//.test(f.imageUrl)) return f.imageUrl;
    if (!f || f.state !== 'Pending') break;
    await attesa(1500);
  }
  return '';
}

// scarica la foto: resta quella anche se poi l'avatar cambia
async function scatta(id) {
  const url = await urlFoto(id);
  if (!url) throw new Error('foto non disponibile');
  const r = await chiama(url);
  const tipo = String(r.headers.get('content-type')).toLowerCase().split(';')[0];
  const dati = Buffer.from(await r.arrayBuffer());
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(tipo) || !dati.length || dati.length > 1500000) throw new Error('immagine non valida');
  return { tipo, dati };
}

module.exports = { nomeValido, cerca, urlFoto, scatta };
