import { Button, Input, Text, toast } from "@medusajs/ui";
import type { ReactNode } from "react";
import { sdiletStitek, stahnoutStitek } from "../../lib/stitky";

/** Stránka Štítky — velké, jednoduché prvky (majitelka je starší paní). */

/**
 * Velké tlačítko s výběrem. Pevná modrá: modrá z adminu je pod bílým textem
 * málo kontrastní (ve tmavém 2,5 : 1).
 */
export const Vyber = ({
  vybrano,
  onClick,
  nazev,
  popis,
  ...rest
}: {
  vybrano: boolean;
  onClick: () => void;
  nazev: string;
  popis?: string;
  "aria-label"?: string;
}) => (
  <button
    type="button"
    aria-pressed={vybrano}
    onClick={onClick}
    className={`flex min-h-[56px] min-w-0 flex-col items-center justify-center rounded-lg px-1 py-1.5 ${
      vybrano ? "bg-[#1d4ed8] text-white" : "bg-ui-bg-base shadow-borders-base text-ui-fg-base hover:bg-ui-bg-base-hover"
    }`}
    {...rest}
  >
    <span className="text-base font-medium leading-tight">{nazev}</span>
    {popis && <span className={`whitespace-nowrap text-xs leading-tight ${vybrano ? "" : "text-ui-fg-subtle"}`}>{popis}</span>}
  </button>
);

export const Otazka = ({ nazev, chyba, children }: { nazev: string; chyba?: string; children: ReactNode }) => (
  <section className="flex flex-col gap-y-2">
    <Text size="large" weight="plus">
      {nazev}
    </Text>
    {children}
    {chyba && (
      <Text className="text-ui-fg-error" role="alert">
        {chyba}
      </Text>
    )}
  </section>
);

export const Pole = ({
  id,
  popisek,
  hodnota,
  onZmena,
  chyba,
  sirka = "",
  ...rest
}: {
  id: string;
  popisek: string;
  hodnota: string;
  onZmena: (v: string) => void;
  chyba?: string;
  sirka?: string;
} & Pick<React.InputHTMLAttributes<HTMLInputElement>, "inputMode" | "placeholder" | "maxLength">) => (
  <div className={`flex min-w-0 flex-col gap-y-1 ${sirka}`}>
    <label htmlFor={id}>
      <Text>{popisek}</Text>
    </label>
    <Input
      id={id}
      className="h-12 text-base"
      /* Prohlížeč by sem nabízel údaje majitelky, ne příjemce. */
      autoComplete="off"
      value={hodnota}
      aria-invalid={Boolean(chyba) || undefined}
      aria-describedby={chyba ? `${id}-chyba` : undefined}
      onChange={(e) => onZmena(e.target.value)}
      {...rest}
    />
    {chyba && (
      <Text id={`${id}-chyba`} className="text-ui-fg-error">
        {chyba}
      </Text>
    )}
  </div>
);

/** 1 Komu — 2 Balík — 3 Kontrola. Zpátky se dá vždy, dopředu jen tlačítkem dole. */
export const Kroky = ({ kroky, aktivni, zamceno, onKrok }: { kroky: string[]; aktivni: number; zamceno: boolean; onKrok: (i: number) => void }) => (
  <ol className="flex items-center gap-2" aria-label="Postup">
    {kroky.map((nazev, i) => {
      const hotovy = i < aktivni || zamceno;
      const ted = i === aktivni && !zamceno;
      return (
        <li key={nazev} className={`flex min-w-0 items-center gap-2 ${i < kroky.length - 1 ? "flex-1" : ""}`} aria-current={ted ? "step" : undefined}>
          <button
            type="button"
            disabled={zamceno || i >= aktivni}
            onClick={() => onKrok(i)}
            className="flex min-h-[44px] flex-col items-center gap-1 rounded-lg disabled:cursor-default sm:flex-row sm:gap-2"
          >
            <span
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base font-medium ${
                ted || hotovy ? "bg-[#1d4ed8] text-white" : "bg-ui-bg-subtle text-ui-fg-subtle shadow-borders-base"
              }`}
            >
              {hotovy ? "✓" : i + 1}
            </span>
            <span className={`text-sm sm:text-base ${ted ? "text-ui-fg-base font-medium" : "text-ui-fg-subtle"}`}>{nazev}</span>
          </button>
          {i < kroky.length - 1 && <span aria-hidden className="bg-ui-border-base mb-6 h-px min-w-2 flex-1 sm:mb-0" />}
        </li>
      );
    })}
  </ol>
);

export const PocetBaliku = ({ pocet, max, onZmena }: { pocet: number; max: number; onZmena: (n: number) => void }) => (
  <div className="flex items-center gap-3" role="group" aria-label="Počet balíků">
    <Button type="button" size="xlarge" variant="secondary" className="min-h-[56px] min-w-[64px] text-xl" aria-label="Ubrat balík" disabled={pocet <= 1} onClick={() => onZmena(pocet - 1)}>
      −
    </Button>
    <span className="min-w-[2ch] text-center text-2xl font-medium" aria-live="polite">
      {pocet}
    </span>
    <Button type="button" size="xlarge" variant="secondary" className="min-h-[56px] min-w-[64px] text-xl" aria-label="Přidat balík" disabled={pocet >= max} onClick={() => onZmena(pocet + 1)}>
      +
    </Button>
  </div>
);

/** Uložit / Sdílet — hotové PDF. */
export const UlozitSdilet = ({ pdf, soubor }: { pdf: string; soubor: string }) => {
  const stitek = { url: "", tracking_number: null, pdf_base64: pdf };
  const uloz = () => {
    if (!stahnoutStitek(stitek, soubor)) toast.error("Štítek se nepodařilo uložit.");
  };
  const sdilej = async () => {
    const vysledek = await sdiletStitek(stitek, soubor);
    if (vysledek === "unsupported") {
      uloz();
      toast.info("Sdílení na tomhle zařízení nejde — štítek se uložil.");
    } else if (vysledek === "error") {
      toast.error("Sdílení se nepodařilo.");
    }
  };
  return (
    <div className="grid grid-cols-2 gap-2">
      <Button type="button" size="xlarge" variant="primary" className="min-h-[56px] w-full" onClick={uloz}>
        Uložit
      </Button>
      <Button type="button" size="xlarge" variant="secondary" className="min-h-[56px] w-full" onClick={() => void sdilej()}>
        Sdílet
      </Button>
    </div>
  );
};

/** „1 500 Kč · VS 9796067100" — podle VS se dobírka najde na výpisu z účtu. */
export const popisDobirky = (castka: number, vs: string | null) =>
  `Dobírka ${castka.toLocaleString("cs-CZ")} Kč${vs ? ` · VS ${vs}` : ""}`;

export const sledovani = (cislo: string) =>
  `https://www.postaonline.cz/trackandtrace/-/zasilka/cislo?parcelNumbers=${encodeURIComponent(cislo)}`;

/** Číslo zásilky: odkaz na sledování + zkopírovat (třeba do zprávy zákazníkovi). */
export const CisloZasilky = ({ cislo }: { cislo: string }) => (
  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
    <a href={sledovani(cislo)} target="_blank" rel="noreferrer" className="text-ui-fg-interactive hover:text-ui-fg-interactive-hover font-mono text-base">
      {cislo}
    </a>
    <Button
      type="button"
      size="small"
      variant="transparent"
      onClick={() =>
        navigator.clipboard
          .writeText(cislo)
          .then(() => toast.success("Číslo je zkopírované"))
          .catch(() => toast.error("Číslo se nepodařilo zkopírovat."))
      }
    >
      Zkopírovat
    </Button>
  </span>
);
