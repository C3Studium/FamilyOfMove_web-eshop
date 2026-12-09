/**
 * The FoM print graphics (crowns, sparkles, arrows, targets…) as SVG strings. The street scene rasterises them
 * once per theme (stroke = ink, yellow ones = marker yellow) and places them in 3D.
 * class="it y" marks a yellow one; .f = filled with ink, .fy = filled yellow.
 */
export const GRAPHICS: Record<string, string> = {
  arrow: '<svg class="it" viewBox="0 0 90 50" width="90"><path d="M4 40 C 20 8, 52 4, 80 18"/><path d="M68 8 L 81 18 L 66 24"/></svg>',
  arrowY: '<svg class="it y" viewBox="0 0 70 70" width="62"><path d="M8 8 C 40 6, 56 26, 52 60"/><path d="M42 50 L 52 61 L 61 49"/></svg>',
  circle: '<svg class="it y" viewBox="0 0 120 60" width="110"><path d="M10 34 C 8 10, 100 4, 112 26 C 120 46, 40 58, 16 46 C 4 38, 30 18, 70 14"/></svg>',
  star: '<svg class="it" viewBox="0 0 40 40" width="26"><path d="M20 3 V 37 M3 20 H 37 M8 8 L 32 32 M32 8 L 8 32"/></svg>',
  barcode: '<svg class="it" viewBox="0 0 90 40" width="80" style="--o:.18">'+[2,6,8,13,15,16,21,25,27,28,33,36,40,42,43,48,52,54,58,59,63,66,70,72,73,78,82,85].map((x: number, i: number)=>`<rect class="f" x="${x}" y="0" width="${i%3?1:2}" height="30"/>`).join('')+'<text x="0" y="39" font-size="7" font-family="DM Sans" fill="#111" stroke="none" letter-spacing="2">FOM-2012-MERCH</text></svg>',
  dots: '<svg class="it" viewBox="0 0 70 70" width="64" style="--o:.2">'+Array.from({length:49},(_: unknown, i: number)=>{const x=i%7,y=(i/7)|0,r=1+((x+y)%7)/3.2;return `<circle class="f" cx="${5+x*10}" cy="${5+y*10}" r="${r.toFixed(1)}"/>`}).join('')+'</svg>',
  reg: '<svg class="it" viewBox="0 0 40 40" width="30" style="--o:.3"><circle cx="20" cy="20" r="11"/><path d="M20 0 V 40 M0 20 H 40"/></svg>',
  crop: '<svg class="it" viewBox="0 0 60 60" width="44" style="--o:.3"><path d="M0 18 H 18 V 0 M42 60 V 42 H 60"/></svg>',
  squig: '<svg class="it y" viewBox="0 0 120 20" width="110"><path d="M2 12 C 12 2, 20 2, 26 10 S 40 18, 48 10 S 62 2, 70 10 S 84 18, 92 10 S 106 2, 118 10"/></svg>',
  mark: '<svg class="it" viewBox="22 22 212 212" width="54" style="--o:.14"><g class="mk" style="stroke-width:10"><path d="M34,128 L128,34 L128,128 L222,128 L128,222 Z"/><path d="M65.33,159.33 L93.53,131.13"/><path d="M96.67,190.67 L128,159.33 L159.33,190.67"/></g></svg>',
  x: '<svg class="it y" viewBox="0 0 30 30" width="22"><path d="M4 4 L 26 26 M26 4 L 4 26"/></svg>',
  crown: '<svg class="it dd y" viewBox="0 0 60 44" width="46"><path pathLength="1" d="M6 38 L 3 10 L 18 24 L 30 4 L 42 24 L 57 10 L 54 38 Z"/></svg>',
  crownK: '<svg class="it dd" viewBox="0 0 60 44" width="34"><path pathLength="1" d="M6 38 L 4 12 L 18 26 L 30 6 L 42 26 L 56 12 L 54 38 Z M10 32 H 50"/></svg>',
  sparkle: '<svg class="it dd y" viewBox="0 0 40 40" width="26"><path pathLength="1" d="M20 3 C 21 15, 25 19, 37 20 C 25 21, 21 25, 20 37 C 19 25, 15 21, 3 20 C 15 19, 19 15, 20 3 Z"/></svg>',
  bolt: '<svg class="it dd y" viewBox="0 0 30 50" width="20"><path pathLength="1" d="M18 2 L 4 28 H 15 L 10 48 L 26 18 H 15 Z"/></svg>',
  swoosh: '<svg class="it dd" viewBox="0 0 90 40" width="70"><path pathLength="1" d="M4 34 C 26 30, 52 18, 70 6 M60 6 L 71 5 L 68 16"/></svg>',
  loop: '<svg class="it dd y" viewBox="0 0 90 40" width="72"><path pathLength="1" d="M4 30 C 20 30, 28 6, 40 10 C 52 14, 36 34, 30 26 C 24 18, 50 6, 66 14 C 76 19, 80 26, 86 22"/></svg>',
  ring: '<svg class="it dd" viewBox="0 0 50 40" width="36"><path pathLength="1" d="M8 22 C 6 8, 40 4, 44 18 C 47 32, 14 38, 9 26 C 6 18, 22 10, 34 12"/></svg>',
  dashes: '<svg class="it dd" viewBox="0 0 40 30" width="26"><path pathLength="1" d="M6 24 L 12 6 M18 26 L 22 10 M28 24 L 34 8"/></svg>',
  heart: '<svg class="it dd y" viewBox="0 0 40 36" width="24"><path pathLength="1" d="M20 32 C 6 22, 2 14, 8 8 C 13 3, 19 6, 20 11 C 21 6, 27 3, 32 8 C 38 14, 34 22, 20 32 Z"/></svg>',
  smile: '<svg class="it dd" viewBox="0 0 40 40" width="26"><path pathLength="1" d="M20 4 C 32 4, 37 14, 36 22 C 35 32, 26 37, 18 36 C 8 34, 3 26, 4 18 C 5 9, 12 4, 21 5 M13 15 V 17 M26 15 V 17 M12 24 C 16 30, 25 30, 28 24"/></svg>',
  target: '<svg class="it" viewBox="0 0 60 60" width="54" style="--o:.26"><circle cx="30" cy="30" r="26"/><circle cx="30" cy="30" r="15"/><circle class="f" cx="30" cy="30" r="3"/><path d="M30 0 V 10 M30 50 V 60 M0 30 H 10 M50 30 H 60"/></svg>',
  grid: '<svg class="it" viewBox="0 0 90 90" width="80" style="--o:.16">'+Array.from({length:10},(_: unknown, i: number)=>`<path d="M${i*10} 0 V 90 M0 ${i*10} H 90"/>`).join('')+'</svg>',
  arc: '<svg class="it y" viewBox="0 0 220 90" width="200"><path d="M4 86 C 50 -20, 160 -20, 216 86" stroke-dasharray="3 7"/><circle class="fy" cx="4" cy="86" r="4"/><path d="M206 74 L 216 86 L 200 84"/></svg>',
  axes: '<svg class="it" viewBox="0 0 70 70" width="60" style="--o:.3"><path d="M10 60 V 6 M10 60 H 66 M10 60 L 36 40"/><path d="M6 12 L 10 6 L 14 12 M60 56 L 66 60 L 60 64"/><text class="f" x="2" y="4" font-size="7" font-family="DM Sans">y</text><text class="f" x="62" y="70" font-size="7" font-family="DM Sans">x</text><text class="f" x="38" y="38" font-size="7" font-family="DM Sans">z</text></svg>',
  spark: '<svg class="it y" viewBox="0 0 40 40" width="30"><path d="M20 2 V 14 M20 26 V 38 M2 20 H 14 M26 20 H 38 M8 8 L 14 14 M26 26 L 32 32 M32 8 L 26 14 M14 26 L 8 32"/></svg>',
};
