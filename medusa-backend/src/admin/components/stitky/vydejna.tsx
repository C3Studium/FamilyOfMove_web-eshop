import { Badge, Button, FocusModal, Input, Text } from "@medusajs/ui";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { sdk } from "../../lib/sdk";
import type { Vydejna } from "./stav";

/**
 * Výdejní místo Balíkovny: hledání podle města nebo PSČ, nebo oficiální mapa
 * České pošty (stejná jako v pokladně).
 */
const MAPA = "https://b2c.cpost.cz/locations/?type=BALIKOVNY";
const MAPA_ORIGIN = "https://b2c.cpost.cz";

const DRUHY = { posta: "Pošta", vydejna: "Výdejna", depo: "Depo", box: "Box" } as const;

type Misto = Vydejna & { kind: keyof typeof DRUHY };

const Mapa = ({ open, onOpenChange, onVyber }: { open: boolean; onOpenChange: (o: boolean) => void; onVyber: (v: Vydejna) => void }) => {
  useEffect(() => {
    if (!open) return;
    const listener = (event: MessageEvent) => {
      if (event.origin !== MAPA_ORIGIN) return;
      const data = event.data as { message?: string; point?: Record<string, unknown> } | null;
      if (data?.message !== "pickerResult" || !data.point?.zip || !data.point?.name) return;
      onVyber({ zip: String(data.point.zip), name: String(data.point.name), address: String(data.point.address ?? "") });
      onOpenChange(false);
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [open, onOpenChange, onVyber]);

  return (
    <FocusModal open={open} onOpenChange={onOpenChange}>
      <FocusModal.Content>
        <FocusModal.Header>
          <FocusModal.Title className="txt-compact-medium-plus">Výdejní místo na mapě</FocusModal.Title>
        </FocusModal.Header>
        <FocusModal.Body className="min-h-0 flex-1 p-0">
          {open && <iframe title="Mapa výdejních míst Balíkovny" src={MAPA} allow="geolocation" className="h-full w-full border-0" />}
        </FocusModal.Body>
      </FocusModal.Content>
    </FocusModal>
  );
};

export const VyberVydejny = ({ vybrana, onVyber }: { vybrana: Vydejna | null; onVyber: (v: Vydejna | null) => void }) => {
  const [dotaz, setDotaz] = useState("");
  const [hledat, setHledat] = useState("");
  const [mapa, setMapa] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setHledat(dotaz.trim()), 250);
    return () => clearTimeout(t);
  }, [dotaz]);

  const mista = useQuery<{ points: Misto[]; unavailable: boolean }>({
    queryKey: ["balikovna-points", hledat],
    queryFn: () => sdk.client.fetch("/admin/shipping-labels/points", { query: { q: hledat } }),
    enabled: hledat.length >= 2 && !vybrana,
    placeholderData: keepPreviousData,
    staleTime: 10 * 60_000,
    retry: false,
  });

  if (vybrana) {
    return (
      <div className="bg-ui-bg-base shadow-borders-base flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3" data-testid="vybrana-vydejna">
        <span className="min-w-0">
          <Text size="large" weight="plus">
            {vybrana.name}
          </Text>
          <Text className="text-ui-fg-subtle">{vybrana.address || vybrana.zip}</Text>
        </span>
        <Button type="button" size="large" variant="secondary" onClick={() => onVyber(null)}>
          Změnit
        </Button>
      </div>
    );
  }

  const nalezena = hledat.length >= 2 ? mista.data?.points ?? [] : [];
  const nedostupne = mista.isError || Boolean(mista.data?.unavailable);
  return (
    <div className="flex flex-col gap-y-2">
      <Input
        id="stitek-vydejna"
        className="h-12 text-base"
        autoComplete="off"
        aria-label="Hledat výdejní místo podle města nebo PSČ"
        placeholder="Napište město nebo PSČ"
        value={dotaz}
        onChange={(e) => setDotaz(e.target.value)}
        /* Enter v hledání nesmí odeslat celý krok. */
        onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
      />
      {hledat.length >= 2 && (
        <div aria-live="polite">
          {nalezena.length > 0 ? (
            <ul className="bg-ui-bg-base shadow-borders-base max-h-[340px] divide-y overflow-y-auto rounded-lg" data-testid="nalezena-mista">
              {nalezena.map((misto) => (
                <li key={misto.zip}>
                  <button
                    type="button"
                    className="hover:bg-ui-bg-base-hover flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-2 text-left"
                    onClick={() => onVyber({ zip: misto.zip, name: misto.name, address: misto.address })}
                  >
                    <span className="min-w-0">
                      <Text weight="plus">{misto.name}</Text>
                      <Text size="small" className="text-ui-fg-subtle">
                        {misto.address}
                      </Text>
                    </span>
                    <Badge size="xsmall" className="shrink-0">
                      {DRUHY[misto.kind]}
                    </Badge>
                  </button>
                </li>
              ))}
            </ul>
          ) : mista.isFetching ? (
            <Text className="text-ui-fg-subtle">Hledám…</Text>
          ) : (
            <Text className="text-ui-fg-subtle">
              {nedostupne ? "Seznam pošty teď nejde načíst — vyberte místo na mapě." : "Nic jsme nenašli. Zkuste jiné město, nebo mapu."}
            </Text>
          )}
        </div>
      )}
      <Button type="button" size="large" variant="secondary" className="self-start" onClick={() => setMapa(true)}>
        Vybrat na mapě
      </Button>
      <Mapa open={mapa} onOpenChange={setMapa} onVyber={onVyber} />
    </div>
  );
};
