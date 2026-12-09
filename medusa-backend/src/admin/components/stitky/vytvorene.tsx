import { Button, Heading, Text, toast } from "@medusajs/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { ceskaChyba } from "../../lib/ceska-chyba";
import { sdk } from "../../lib/sdk";
import { CisloZasilky, popisDobirky, UlozitSdilet } from "./kousky";

export type RadekStitku = {
  id: string;
  state: "sending" | "done" | "failed" | "unknown";
  title: string;
  parcel_codes: string[];
  cod_amount: number | null;
  cod_vs: string | null;
  error: string | null;
  created_at: string;
  filename: string;
};

export type DetailStitku = RadekStitku & {
  pdf_base64: string | null;
  parts: { index: number; total: number; tracking_number: string | null; pdf_base64: string }[];
};

/**
 * Vytvořené štítky — pošta štítek znovu nevydá, tady jde kdykoli znovu uložit.
 * Odmítnuté zásilky (nic nevzniklo) se neukazují.
 */
export const VytvoreneStitky = ({ radky }: { radky: RadekStitku[] }) => {
  const [otevreny, setOtevreny] = useState<DetailStitku | null>(null);
  const otevri = useMutation({
    mutationFn: (id: string) => sdk.client.fetch<{ label: DetailStitku }>(`/admin/shipping-labels/${id}`).then((r) => r.label),
    onSuccess: setOtevreny,
    onError: (e) => toast.error(ceskaChyba(e, "Štítek se nepodařilo načíst.")),
  });
  const ukazat = radky.filter((r) => r.state !== "failed");
  if (!ukazat.length) return null;
  return (
    <section className="px-6 py-5" data-testid="vytvorene-stitky">
      <Heading level="h2">Vytvořené štítky</Heading>
      <ul className="mt-2 divide-y">
        {ukazat.map((radek) => {
          const jeOtevreny = otevreny?.id === radek.id;
          return (
            <li key={radek.id} className="flex flex-col gap-y-3 py-3">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="min-w-0">
                  <Text weight="plus" className="break-words">
                    {radek.title}
                  </Text>
                  <Text size="small" className="text-ui-fg-subtle">
                    {new Date(radek.created_at).toLocaleString("cs-CZ", { dateStyle: "medium", timeStyle: "short" })}
                  </Text>
                  {radek.parcel_codes.map((cislo) => (
                    <CisloZasilky key={cislo} cislo={cislo} />
                  ))}
                  {radek.cod_amount ? <Text size="small">{popisDobirky(radek.cod_amount, radek.cod_vs)}</Text> : null}
                  {radek.state !== "done" && (
                    <Text size="small" className="text-ui-fg-error max-w-2xl">
                      {radek.error ?? "Zkontrolujte zásilku v portálu pošty."}
                    </Text>
                  )}
                </div>
                {radek.state === "done" && (
                  <Button size="large" variant="secondary" isLoading={otevri.isPending && otevri.variables === radek.id} onClick={() => (jeOtevreny ? setOtevreny(null) : otevri.mutate(radek.id))}>
                    {jeOtevreny ? "Zavřít" : "Štítek"}
                  </Button>
                )}
              </div>
              {jeOtevreny && otevreny?.pdf_base64 && (
                <div className="max-w-[560px]">
                  <UlozitSdilet pdf={otevreny.pdf_base64} soubor={otevreny.filename} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
};
