/**
 * Záložka prohlížeče v administraci (19. 11. 2026, vývojář): název
 * „Admin – Demo Shop" místo „Medusa" a ikona.
 *
 * Medusa skládá titulek sama přes react-helmet („Stránka - Medusa") a ikonu
 * nemá žádnou (`data:,` zástupce) — medusa-config.js při sestavení adminu
 * vymění zástupce za ADMIN_FAVICON_HREF a vloží ADMIN_TITLE_JS, který
 * „Medusa" v titulku průběžně přepisuje.
 */

export const ADMIN_TITLE = "Admin – Demo Shop"

/** Ikona 64 × 64 PNG — nahraďte logem obchodu. */
export const ADMIN_FAVICON_HREF = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAACXBIWXMAAAsTAAALEwEAmpwYAAABaklEQVR4nO1bvYmGQBTcFl5iZGpgDx9oAWID1mEL8ioQDAU7sQADwS7EQIzn8EA4uB89kdPbnYEBA4PdYd5zcN8aOA4Dx2G2h7ZtoapOcN3rJwFUFSLiBNe9UoCfHJAkye02vZrrng47QD+8YAu+25/Ze8EWUAClA8ASEPYAsAkKvwLgZ1CZA7DB7AUFW8AcoMwBYA4Q5gD8eQ4YxxFlWZ5i3/f/vwcMw3D611VVVZetgwLoQxzgeR7CMDzEpmnsEyCKItwBCqB0AFgC8oAe4Ps+0jTdZVEUsLIE5CCzLMOVoAD6EAcEQYA8z3dZ1zWsFCBiDohwB+gAZQngET3g9XphmqZDnOfZPgfILxjH8WXroABKB+CWEliW5X0s7Qy7rrtsHTwXUJ4LgOcCwoMRcEBCOCABDkgoBySwwewFBVvAHKDMAWAOEOYAMAcIcwCYA3QnBySuX5oSy0kB9AsHtK5fnXUV5u4F3I033n9yBxA1ycUAAAAASUVORK5CYII="

export const ADMIN_TITLE_JS = `(function () {
  var NAZEV = "Admin – Demo Shop";
  function oprav() {
    var t = document.title || "";
    var novy = t === "Medusa" || !t ? NAZEV : t.replace(/\\s+-\\s+Medusa$/, " · " + NAZEV);
    if (novy !== t) document.title = novy;
  }
  oprav();
  new MutationObserver(oprav).observe(document.head, { subtree: true, childList: true, characterData: true });
})();`
