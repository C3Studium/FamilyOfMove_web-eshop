import { A6, prvkyStitku, type PodobaStitku, type Prvek } from "../../lib/shipping-label/blank-layout";
import { OBRAZKY_STITKU } from "../../lib/shipping-label/blank-images";

/**
 * Náhled štítku České pošty (stránka Štítky) — stejné rozložení, jaké má
 * štítek od pošty. Místo čárového kódu je jen popisek: kód vydává pošta.
 */
const PrvekNahledu = ({ prvek }: { prvek: Prvek }) => {
  /* PDF má počátek vlevo dole, SVG vlevo nahoře. */
  if (prvek.typ === "cara") {
    return <line x1={prvek.x1} y1={A6.h - prvek.y1} x2={prvek.x2} y2={A6.h - prvek.y2} stroke="#000" strokeWidth={0.6} />;
  }
  if (prvek.typ === "obrazek") {
    return (
      <image
        href={`data:image/png;base64,${OBRAZKY_STITKU[prvek.klic]}`}
        x={prvek.x}
        y={A6.h - prvek.y - prvek.h}
        width={prvek.w}
        height={prvek.h}
        preserveAspectRatio="none"
      />
    );
  }
  const y = A6.h - prvek.y;
  const presahuje = Boolean(prvek.max) && prvek.text.length * prvek.size * 0.52 > (prvek.max ?? 0);
  return (
    <text
      x={prvek.x}
      y={y}
      fontSize={prvek.size}
      fontWeight={prvek.bold ? 700 : 400}
      textAnchor={prvek.zarovnani === "stred" ? "middle" : prvek.zarovnani === "vpravo" ? "end" : "start"}
      transform={prvek.svisle ? `rotate(-90 ${prvek.x} ${y})` : undefined}
      {...(presahuje ? { textLength: prvek.max, lengthAdjust: "spacingAndGlyphs" as const } : {})}
    >
      {prvek.text}
    </text>
  );
};

export const NahledStitku = ({ stitek, index, misto }: { stitek: PodobaStitku; index: number; misto?: string }) => (
  /* Papír je bílý i v tmavém vzhledu. */
  <svg
    viewBox={`0 0 ${A6.w} ${A6.h}`}
    role="img"
    aria-label={`Náhled štítku ${index + 1} z ${stitek.parcels.length}`}
    data-testid="nahled-stitku"
    className="shadow-elevation-card-rest block w-full rounded-lg bg-white"
    fontFamily="Arial, 'Liberation Sans', Helvetica, sans-serif"
    fill="#000"
  >
    {prvkyStitku(stitek, index).map((prvek, i) => (
      <PrvekNahledu key={i} prvek={prvek} />
    ))}
    {misto && (
      <g>
        <rect x={40} y={275} width={A6.w - 80} height={110} rx={6} fill="none" stroke="#c4c4c8" strokeDasharray="4 4" />
        <text x={A6.w / 2} y={334} fontSize={11} fill="#6b6b73" textAnchor="middle">
          {misto}
        </text>
      </g>
    )}
  </svg>
);
