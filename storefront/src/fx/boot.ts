/**
 * Skript do <head>: režim z cookie `fom_fx` (nebo `?fx=`) na <html> ještě před
 * prvním vykreslením — slabý stroj nikdy nevykreslí ani jeden snímek plné verze.
 *
 *   data-fx-mode   high | default | lite | static
 *   data-tier      high | mid | low   (motion/tier, společný čas)
 *   data-fx        "reduced" pro lite / static (všechna pravidla `reduced-fx`)
 *
 * Musí odpovídat `readCookie` v ./core (verze, formát).
 */
import { FX_VERSION } from "./core"

export const FX_BOOT_JS = `(function(){try{var d=document.documentElement,q=(location.search.match(/[?&]fx=(high|default|lite|static)\\b/)||[])[1],c=document.cookie.match(/(?:^|;\\s*)fom_fx=(\\d+)\\.(high|default|lite|static)\\./),m=q||(c&&+c[1]===${FX_VERSION}?c[2]:null);if(!m)return;d.dataset.fxMode=m;d.dataset.tier=m==="high"?"high":m==="default"?"mid":"low";if(m==="lite"||m==="static")d.dataset.fx="reduced"}catch(e){}})()`
