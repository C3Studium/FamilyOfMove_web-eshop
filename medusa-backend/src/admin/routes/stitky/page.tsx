import { defineRouteConfig } from "@medusajs/admin-sdk";
import { TruckFast } from "@medusajs/icons";
import { Button, Container, Heading, Switch, Text, toast } from "@medusajs/ui";
import { QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { VELIKOSTI_BALIKU } from "../../../lib/shipping-label/sizes";
import { NahledStitku } from "../../components/nahled-stitku";
import { NavodTip } from "../../components/navod-tip";
import { CisloZasilky, Kroky, Otazka, PocetBaliku, Pole, popisDobirky, UlozitSdilet, Vyber } from "../../components/stitky/kousky";
import {
  adresatNaStitek,
  balikyNaStitek,
  chybaDobirky,
  chybyBaliku,
  chybyKomu,
  dobirkaNaStitek,
  krehkeNaStitek,
  maxBaliku,
  novyKlic,
  pozadavek,
  VYCHOZI,
  type Balik,
  type Stav,
} from "../../components/stitky/stav";
import { VyberVydejny } from "../../components/stitky/vydejna";
import { VytvoreneStitky, type DetailStitku, type RadekStitku } from "../../components/stitky/vytvorene";
import { ceskaChyba } from "../../lib/ceska-chyba";
import { adminQueryClient } from "../../lib/query-client";
import { sdk } from "../../lib/sdk";

/**
 * Štítky (30. 11. 2026, přání majitelka) — zásilka, která nešla přes obchod, ale
 * u České pošty být má. Tři kroky: Komu → Balík → Kontrola; posledním
 * tlačítkem se zásilka podá stejně jako objednávka (nevratné) a vrátí se
 * štítek s čárovým kódem → Uložit / Sdílet.
 *
 * „Jen prázdný štítek" poště nic neposílá: vybere se balík, adresa se dopíše
 * rukou a čárový kód doplní pošta.
 */

type Udaje = {
  labels: RadekStitku[];
  credentials_ready: boolean;
  test_environment: boolean;
  sender: { name: string; address: string };
  post_code: string;
};

const KROKY = ["Komu", "Balík", "Kontrola"];

/**
 * Dvojklik na „Pokračovat" by druhým kliknutím trefil „Vytvořit štítek"
 * dalšího kroku a zásilku nevratně zapsal bez kontroly. Chvíli po změně kroku
 * se proto hlavní tlačítko nebere.
 */
const PO_ZMENE_KROKU_MS = 800;

const kusu = (n: number, dva: string, pet: string) => `${n} ${n < 5 ? dva : pet}`;

const StitkyInner = () => {
  const queryClient = useQueryClient();
  const [stav, setStav] = useState<Stav>(VYCHOZI);
  const [krok, setKrok] = useState(0);
  const [prazdny, setPrazdny] = useState(false);
  const [ukazChyby, setUkazChyby] = useState(false);
  const [ukazany, setUkazany] = useState(0);
  const [vysledek, setVysledek] = useState<DetailStitku | null>(null);
  /* `null` = neví se (totéž vyplnění už jednou prošlo) — o e-mailu se nic netvrdí. */
  const [emailOdesel, setEmailOdesel] = useState<boolean | null>(null);
  const [hotovyPrazdny, setHotovyPrazdny] = useState<{ filename: string; pdf_base64: string } | null>(null);
  /* Jeden klíč = jedno vyplnění: dvojklik ani výpadek spojení nepodá dvakrát. */
  const klic = useRef(novyKlic());
  const nadpis = useRef<HTMLHeadingElement>(null);
  const prvni = useRef(true);
  const zmenaKroku = useRef(0);
  /* Zámek hned při kliknutí — `isPending` se překreslí až o chvilku později. */
  const odesila = useRef(false);
  const mocBrzy = () => Date.now() - zmenaKroku.current < PO_ZMENE_KROKU_MS;

  const udaje = useQuery<Udaje>({
    queryKey: ["shipping-labels"],
    queryFn: () => sdk.client.fetch("/admin/shipping-labels"),
  });

  /* Nový krok začíná nahoře — i na telefonu, kde je tlačítko až dole. */
  useEffect(() => {
    if (prvni.current) {
      prvni.current = false;
      return;
    }
    nadpis.current?.scrollIntoView({ block: "start" });
    nadpis.current?.focus({ preventScroll: true });
  }, [krok, prazdny, vysledek?.id]);

  const zmen = (cast: Partial<Stav>) => {
    setStav((s) => ({ ...s, ...cast }));
    setHotovyPrazdny(null);
  };
  const pocet = stav.baliky.length;
  const doBalikovny = stav.sluzba === "NB";
  const krehke = krehkeNaStitek(stav);
  const max = maxBaliku(stav.sluzba, prazdny);
  const index = Math.min(ukazany, pocet - 1);

  const nastavSluzbu = (sluzba: "DR" | "NB") => zmen({ sluzba, baliky: stav.baliky.slice(0, maxBaliku(sluzba, prazdny)) });
  const nastavPocet = (n: number) => {
    const baliky = stav.baliky.slice(0, n);
    /* Další balík přebírá velikost posledního — nejčastěji jsou stejné. */
    while (baliky.length < n) baliky.push({ velikost: baliky[baliky.length - 1].velikost, vaha: "" });
    zmen({ baliky });
    setUkazany(n - 1);
  };
  const zmenBalik = (i: number, cast: Partial<Balik>) => {
    zmen({ baliky: stav.baliky.map((b, j) => (j === i ? { ...b, ...cast } : b)) });
    setUkazany(i);
  };

  const komu = ukazChyby ? chybyKomu(stav) : {};
  const chybyBalik = ukazChyby && !prazdny ? chybyBaliku(stav) : [];

  const vytvor = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{ label: DetailStitku; email_sent?: boolean }>("/admin/shipping-labels", { method: "POST", body: pozadavek(stav, klic.current) }),
    onSuccess: async ({ label, email_sent }) => {
      zmenaKroku.current = Date.now();
      setVysledek(label);
      setEmailOdesel(email_sent ?? null);
      await queryClient.invalidateQueries({ queryKey: ["shipping-labels"] });
    },
    onError: (error) => toast.error(ceskaChyba(error, "Štítek se nepodařilo vytvořit.")),
    onSettled: () => {
      odesila.current = false;
    },
  });
  const vytvorPrazdny = useMutation({
    mutationFn: () =>
      sdk.client.fetch<{ filename: string; pdf_base64: string }>("/admin/shipping-labels/blank", {
        method: "POST",
        body: { service: stav.sluzba, parcels: balikyNaStitek(stav), fragile: krehke },
      }),
    onSuccess: setHotovyPrazdny,
    onError: (error) => toast.error(ceskaChyba(error, "Štítek se nepodařilo vytvořit.")),
    onSettled: () => {
      odesila.current = false;
    },
  });
  const posli = (mutace: { mutate: () => void }) => {
    if (odesila.current) return;
    odesila.current = true;
    mutace.mutate();
  };

  const jdiNa = (i: number) => {
    zmenaKroku.current = Date.now();
    setKrok(i);
    setUkazChyby(false);
  };
  const novy = () => {
    if (mocBrzy()) return;
    setStav(VYCHOZI);
    setVysledek(null);
    setHotovyPrazdny(null);
    setUkazany(0);
    setPrazdny(false);
    jdiNa(0);
    klic.current = novyKlic();
  };
  /* Pošta nic nepřijala (nebo v portálu nic není) → opravit a poslat pod novým klíčem. */
  const opravit = () => {
    setVysledek(null);
    klic.current = novyKlic();
    jdiNa(0);
  };
  const prepniPrazdny = (zapnout: boolean) => {
    setPrazdny(zapnout);
    setHotovyPrazdny(null);
    jdiNa(0);
    setStav((s) => ({ ...s, baliky: s.baliky.slice(0, maxBaliku(s.sluzba, zapnout)) }));
  };

  const pokracuj = (e: FormEvent) => {
    e.preventDefault();
    if (vysledek || mocBrzy()) return;
    if (prazdny) {
      if (!hotovyPrazdny) posli(vytvorPrazdny);
      return;
    }
    const chybi = krok === 0 ? Object.values(chybyKomu(stav)) : krok === 1 ? [...chybyBaliku(stav).flatMap((c) => Object.values(c)), chybaDobirky(stav)].filter(Boolean) : [];
    if (chybi.length) {
      setUkazChyby(true);
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>("[data-stitky-form] [aria-invalid='true'], [data-stitky-form] [role='alert']")
          ?.scrollIntoView({ block: "center" })
      );
      return;
    }
    if (krok < 2) return jdiNa(krok + 1);
    posli(vytvor);
  };

  const bezPristupu = udaje.data?.credentials_ready === false;

  const kam = (
    <Otazka nazev="Kam balík jede">
      <div className="grid grid-cols-2 gap-2">
        <Vyber vybrano={!doBalikovny} onClick={() => nastavSluzbu("DR")} nazev="Na adresu" />
        <Vyber vybrano={doBalikovny} onClick={() => nastavSluzbu("NB")} nazev="Do Balíkovny" />
      </div>
    </Otazka>
  );

  const krokKomu = (
    <>
      {kam}
      {doBalikovny && (
        <Otazka nazev="Výdejní místo" chyba={komu.vydejna}>
          <VyberVydejny vybrana={stav.vydejna} onVyber={(vydejna) => zmen({ vydejna })} />
        </Otazka>
      )}
      <Otazka nazev="Komu">
        <div className="grid gap-3 sm:grid-cols-6">
          <Pole id="stitek-jmeno" popisek="Jméno a příjmení" hodnota={stav.jmeno} onZmena={(jmeno) => zmen({ jmeno })} chyba={komu.jmeno} sirka="sm:col-span-3" maxLength={120} />
          <Pole id="stitek-firma" popisek="Firma (nepovinné)" hodnota={stav.firma} onZmena={(firma) => zmen({ firma })} sirka="sm:col-span-3" maxLength={120} />
          {!doBalikovny && (
            <>
              <Pole id="stitek-ulice" popisek="Ulice a číslo" hodnota={stav.ulice} onZmena={(ulice) => zmen({ ulice })} chyba={komu.ulice} sirka="sm:col-span-6" maxLength={120} />
              <Pole id="stitek-mesto" popisek="Město" hodnota={stav.mesto} onZmena={(mesto) => zmen({ mesto })} chyba={komu.mesto} sirka="sm:col-span-4" maxLength={80} />
              <Pole id="stitek-psc" popisek="PSČ" hodnota={stav.psc} onZmena={(psc) => zmen({ psc })} chyba={komu.psc} sirka="sm:col-span-2" inputMode="numeric" maxLength={6} />
            </>
          )}
          <Pole id="stitek-telefon" popisek="Telefon" hodnota={stav.telefon} onZmena={(telefon) => zmen({ telefon })} chyba={komu.telefon} sirka="sm:col-span-3" inputMode="tel" maxLength={30} />
          <Pole id="stitek-email" popisek={doBalikovny ? "E-mail" : "E-mail (nepovinné)"} hodnota={stav.email} onZmena={(email) => zmen({ email })} chyba={komu.email} sirka="sm:col-span-3" inputMode="email" maxLength={160} />
        </div>
      </Otazka>
    </>
  );

  const krokBalik = (
    <>
      {prazdny && kam}
      {max > 1 && (
        <Otazka nazev="Počet balíků">
          <PocetBaliku pocet={pocet} max={max} onZmena={nastavPocet} />
        </Otazka>
      )}
      {stav.baliky.map((balik, i) => (
        <Otazka key={i} nazev={pocet > 1 ? `Velikost — balík ${i + 1}` : "Velikost"} chyba={chybyBalik[i]?.velikost}>
          <div className="grid grid-cols-4 gap-2" data-testid={`velikost-${i + 1}`}>
            {VELIKOSTI_BALIKU.map(({ value, max: strana }) => (
              <Vyber
                key={value}
                vybrano={balik.velikost === value}
                onClick={() => zmenBalik(i, { velikost: balik.velikost === value ? null : value })}
                nazev={value}
                popis={`do ${strana} cm`}
                aria-label={`Velikost ${value}, nejdelší strana do ${strana} cm${pocet > 1 ? `, balík ${i + 1}` : ""}`}
              />
            ))}
          </div>
          <div className="max-w-[260px]">
            <Pole
              id={`stitek-vaha-${i + 1}`}
              popisek={`Váha v kg${pocet > 1 ? ` — balík ${i + 1}` : ""}${prazdny ? " (nepovinné)" : ""}`}
              hodnota={balik.vaha}
              onZmena={(vaha) => zmenBalik(i, { vaha })}
              chyba={chybyBalik[i]?.vaha}
              inputMode="decimal"
              maxLength={8}
            />
          </div>
        </Otazka>
      ))}
      <label className="bg-ui-bg-base shadow-borders-base flex min-h-[56px] items-center justify-between gap-4 rounded-lg px-4 py-2">
        <span className="min-w-0">
          <Text size="large" weight="plus">
            Křehké
          </Text>
          {doBalikovny ? (
            <Text className="text-ui-fg-subtle">Do Balíkovny křehké nejde, pošta ho nevezme.</Text>
          ) : krehke && pocet > 1 && !prazdny ? (
            <Text className="text-ui-fg-subtle">Znak vytiskne pošta jen na první balík. Na ostatní nalepte nálepku.</Text>
          ) : null}
        </span>
        <Switch checked={krehke} disabled={doBalikovny} onCheckedChange={(zapnuto) => zmen({ krehke: zapnuto })} aria-label="Křehké" />
      </label>
      {!prazdny && !doBalikovny && (
        <div className="max-w-[260px]">
          <Pole
            id="stitek-dobirka"
            popisek="Dobírka v Kč (nepovinné)"
            hodnota={stav.dobirka}
            onZmena={(dobirka) => zmen({ dobirka })}
            chyba={ukazChyby ? chybaDobirky(stav) : undefined}
            inputMode="numeric"
            maxLength={9}
          />
        </div>
      )}
      {!prazdny && (
        <div className="max-w-[260px]">
          <Pole id="stitek-hodnota" popisek="Hodnota v Kč (nepovinné)" hodnota={stav.hodnota} onZmena={(hodnota) => zmen({ hodnota })} inputMode="decimal" maxLength={9} />
        </div>
      )}
    </>
  );

  const shrnuti: { nazev: string; radky: string[]; krok: number }[] = [
    {
      nazev: doBalikovny ? "Do Balíkovny" : "Na adresu",
      radky: [
        [stav.jmeno, stav.firma].map((t) => t.trim()).filter(Boolean).join(", "),
        ...(doBalikovny ? [stav.vydejna?.name ?? "", stav.vydejna?.address ?? ""] : [stav.ulice, `${stav.psc} ${stav.mesto}`]),
        [stav.telefon, stav.email].map((t) => t.trim()).filter(Boolean).join(", "),
      ],
      krok: 0,
    },
    {
      nazev: pocet > 1 ? kusu(pocet, "balíky", "balíků") : "Balík",
      radky: [
        ...stav.baliky.map((b, i) => `${pocet > 1 ? `${i + 1}. ` : ""}velikost ${b.velikost ?? "?"}, ${b.vaha} kg`),
        krehke ? "Křehké" : "",
        dobirkaNaStitek(stav) ? `Dobírka ${dobirkaNaStitek(stav)?.toLocaleString("cs-CZ")} Kč — vybere ji pošta` : "",
        stav.hodnota.trim() ? `Hodnota ${stav.hodnota.trim()} Kč` : "",
      ],
      krok: 1,
    },
  ];

  const krokKontrola = (
    <>
      {shrnuti.map((cast) => (
        <div key={cast.krok} className="bg-ui-bg-base shadow-borders-base flex items-start justify-between gap-3 rounded-lg px-4 py-3" data-testid="shrnuti">
          <span className="min-w-0">
            <Text size="large" weight="plus">
              {cast.nazev}
            </Text>
            {cast.radky
              .filter((r) => r.trim())
              .map((r, i) => (
                <Text key={i} className="break-words">
                  {r}
                </Text>
              ))}
          </span>
          <Button type="button" size="large" variant="secondary" onClick={() => jdiNa(cast.krok)}>
            Upravit
          </Button>
        </div>
      ))}
      <Text className="text-ui-fg-subtle">
        Zásilka se zapíše u České pošty. Zrušit ji odsud nejde — když ji nakonec nepošlete, jen ji neodnesete na poštu.
      </Text>
      <Text className="text-ui-fg-subtle">
        {stav.email.trim()
          ? `Na ${stav.email.trim()} odejde e-mail s číslem zásilky a informací o osobních údajích.`
          : "Bez e-mailu řekněte příjemci po telefonu, že jeho údaje použijete k doručení a předáte je České poště. Podrobnosti najde na webu v Ochraně osobních údajů."}
      </Text>
      {udaje.data?.test_environment && <Text className="text-ui-fg-error">Pošta běží ve zkušebním režimu — štítek není platný.</Text>}
      {bezPristupu && <Text className="text-ui-fg-error">Chybí přístupy k České poště, štítek teď nejde vytvořit.</Text>}
    </>
  );

  const hotovo = vysledek && (
    <div className="flex flex-col gap-y-4" data-testid="vysledek-stitku" role="status">
      <Text size="xlarge" weight="plus" className={vysledek.state === "done" ? "" : "text-ui-fg-error"}>
        {vysledek.state === "done"
          ? vysledek.parcel_codes.length > 1
            ? "Štítky jsou hotové"
            : "Štítek je hotový"
          : vysledek.state === "failed"
            ? "Pošta zásilku nepřijala"
            : "Zkontrolujte zásilku v portálu pošty"}
      </Text>
      <Text className="break-words">{vysledek.title}</Text>
      {vysledek.error && <Text className="text-ui-fg-error">{vysledek.error}</Text>}
      {vysledek.parcel_codes.length > 0 && (
        <div className="flex flex-col gap-y-1">
          <Text className="text-ui-fg-subtle">{vysledek.parcel_codes.length > 1 ? "Čísla zásilek" : "Číslo zásilky"}</Text>
          {vysledek.parcel_codes.map((cislo) => (
            <CisloZasilky key={cislo} cislo={cislo} />
          ))}
        </div>
      )}
      {vysledek.cod_amount ? <Text>{popisDobirky(vysledek.cod_amount, vysledek.cod_vs)}</Text> : null}
      {vysledek.state === "done" && stav.email.trim() && emailOdesel !== null ? (
        <Text className={emailOdesel ? "text-ui-fg-subtle" : "text-ui-fg-error"}>
          {emailOdesel
            ? `E-mail s číslem zásilky odešel na ${stav.email.trim()}.`
            : "E-mail příjemci se nepodařilo odeslat. Pošlete mu prosím číslo zásilky sama."}
        </Text>
      ) : null}
      {vysledek.pdf_base64 && <UlozitSdilet pdf={vysledek.pdf_base64} soubor={vysledek.filename} />}
      {vysledek.state === "done" ? (
        <Button type="button" size="xlarge" variant="secondary" className="min-h-[56px] w-full" onClick={novy}>
          Nový štítek
        </Button>
      ) : (
        <Button type="button" size="xlarge" variant="secondary" className="min-h-[56px] w-full" onClick={opravit}>
          {vysledek.state === "failed" ? "Opravit a zkusit znovu" : "V portálu zásilka není — zkusit znovu"}
        </Button>
      )}
    </div>
  );

  const nahled = (
    /* Na telefonu jdou napřed kroky; u prázdného štítku je napřed náhled. */
    <div className={`min-w-0 ${prazdny ? "" : `order-last min-[1000px]:order-none ${krok === 0 ? "hidden min-[1000px]:block" : ""}`}`}>
      <div className="mx-auto flex w-full max-w-[260px] flex-col gap-y-3 min-[1000px]:sticky min-[1000px]:top-4 min-[1000px]:max-w-[400px]">
        <NahledStitku
          stitek={{
            service: stav.sluzba,
            sender: udaje.data?.sender ?? null,
            recipient: prazdny ? null : adresatNaStitek(stav),
            postCode: udaje.data?.post_code ?? "",
            parcels: balikyNaStitek(stav),
            fragile: krehke && (prazdny || index === 0),
            cod: prazdny ? null : dobirkaNaStitek(stav),
          }}
          index={index}
          misto={prazdny ? undefined : vysledek?.parcel_codes[index] ?? "čárový kód přidá pošta"}
        />
        {pocet > 1 && (
          <div className="flex items-center justify-between gap-2">
            <Button type="button" size="large" variant="secondary" aria-label="Předchozí štítek" disabled={index === 0} onClick={() => setUkazany(index - 1)}>
              ←
            </Button>
            <Text weight="plus" aria-live="polite">
              Štítek {index + 1} z {pocet}
            </Text>
            <Button type="button" size="large" variant="secondary" aria-label="Další štítek" disabled={index === pocet - 1} onClick={() => setUkazany(index + 1)}>
              →
            </Button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <Container className="divide-y p-0">
      <header className="px-6 py-5">
        <span className="inline-flex items-center gap-1">
          <Heading>Štítky</Heading>
          <NavodTip tema="stitky.novy" />
        </span>
        <Text className="text-ui-fg-subtle mt-1 max-w-2xl">
          {prazdny
            ? "Prázdný štítek: adresu dopíšete rukou, poště se nic neposílá. Čárový kód doplní pošta u přepážky."
            : "Balík, který nešel přes obchod. Vyplníte adresu a balík a zásilka se rovnou zapíše u České pošty."}
        </Text>
      </header>

      <div className="grid gap-8 px-6 py-6 min-[1000px]:grid-cols-[minmax(0,400px)_minmax(0,1fr)]">
        {nahled}
        <form noValidate onSubmit={pokracuj} data-stitky-form className="flex min-w-0 max-w-[560px] flex-col gap-y-6">
          <h2 ref={nadpis} tabIndex={-1} className="sr-only scroll-mt-32">
            {prazdny ? "Prázdný štítek" : vysledek ? "Hotovo" : KROKY[krok]}
          </h2>
          {!prazdny && <Kroky kroky={KROKY} aktivni={krok} zamceno={Boolean(vysledek)} onKrok={jdiNa} />}

          {vysledek ? (
            hotovo
          ) : (
            <>
              {prazdny ? krokBalik : krok === 0 ? krokKomu : krok === 1 ? krokBalik : krokKontrola}

              {prazdny && hotovyPrazdny ? (
                <div className="flex flex-col gap-y-3" role="status">
                  <Text size="large" weight="plus">
                    {pocet > 1 ? "Štítky jsou hotové" : "Štítek je hotový"}
                  </Text>
                  <UlozitSdilet pdf={hotovyPrazdny.pdf_base64} soubor={hotovyPrazdny.filename} />
                </div>
              ) : (
                <div className="flex gap-2">
                  {!prazdny && krok > 0 && (
                    <Button type="button" size="xlarge" variant="secondary" className="min-h-[56px]" disabled={vytvor.isPending} onClick={() => jdiNa(krok - 1)}>
                      Zpět
                    </Button>
                  )}
                  <Button
                    type="submit"
                    size="xlarge"
                    variant="primary"
                    className="min-h-[56px] flex-1"
                    isLoading={vytvor.isPending || vytvorPrazdny.isPending}
                    disabled={vytvor.isPending || vytvorPrazdny.isPending || (!prazdny && krok === 2 && bezPristupu)}
                  >
                    {!prazdny && krok < 2
                      ? "Pokračovat"
                      : pocet > 1
                        ? `Vytvořit ${kusu(pocet, "štítky", "štítků")}`
                        : prazdny
                          ? "Vytvořit prázdný štítek"
                          : "Vytvořit štítek"}
                  </Button>
                </div>
              )}

              {(prazdny || krok === 0) && (
                <Button type="button" variant="transparent" className="self-start" onClick={() => prepniPrazdny(!prazdny)}>
                  {prazdny ? "← Štítek se zápisem u pošty" : "Jen prázdný štítek bez zápisu u pošty"}
                </Button>
              )}
            </>
          )}
        </form>
      </div>

      <VytvoreneStitky radky={udaje.data?.labels ?? []} />
    </Container>
  );
};

const StitkyPage = () => (
  <QueryClientProvider client={adminQueryClient}>
    <StitkyInner />
  </QueryClientProvider>
);

export const config = defineRouteConfig({
  label: "Štítky",
  icon: TruckFast,
  // Hned za Reklamacemi (15), před Produkty (20).
  rank: 17,
});

export default StitkyPage;
