// Comportamenti comuni a tutte le pagine: menu su telefono, ricerca nelle tabelle, conferma di eliminazione.
(function () {
  document.documentElement.classList.add('js');
  document.addEventListener('DOMContentLoaded', function () {
    var lato = document.querySelector('.side'), apri = document.querySelector('.apri-menu');
    if (lato && apri) {
      apri.addEventListener('click', function () {
        var ap = lato.classList.toggle('aperto');
        apri.setAttribute('aria-expanded', ap);
        apri.textContent = ap ? 'Chiudi' : 'Menu';
      });
    }

    document.querySelectorAll('input[data-filtra]').forEach(function (campo) {
      var righe = document.querySelectorAll(campo.dataset.filtra + ' tbody tr');
      campo.addEventListener('input', function () {
        var q = campo.value.trim().toLowerCase();
        righe.forEach(function (r) {
          r.hidden = !!q && r.dataset.cerca.toLowerCase().indexOf(q) < 0;
        });
      });
    });

    document.querySelectorAll('form[data-elimina]').forEach(function (f) {
      f.addEventListener('submit', function (e) {
        var u = f.dataset.elimina;
        var c = prompt('Eliminazione DEFINITIVA di ' + u + ': turni, provvedimenti e voci nelle gestioni vengono cancellati.\nPer confermare scrivi lo username: ' + u);
        if (c === null) e.preventDefault();
        else f.elements.conferma.value = c;
      });
    });
  });
})();
