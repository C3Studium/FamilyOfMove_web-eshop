"use client";
import { shippingClassOfProduct } from "@lib/util/shipping-kinds";
import { useEffect, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { HttpTypes } from "@medusajs/types";
import InfoDesc from "./components/info";
import Desc from "./components/desc";
import Shipment from "./components/delivery";
import LocalizedClientLink from "@modules/common/components/localized-client-link";
import { editableItem } from "@modules/common/components/cms-text";
import { itemValue } from "@lib/util/site-copy";
import type { CopyBlock } from "@lib/util/site-copy";

const disclosureVariants = {
    closed: { height: 0, opacity: 0, y: -6 },
    open: { height: "auto", opacity: 1, y: 0 },
};

const disclosureIconVariants = {
    closed: { rotate: 0, scale: 1 },
    open: { rotate: 45, scale: 1.04 },
};

export default function Details({
    product,
    texts,
}: {
    product: HttpTypes.StoreProduct
    /** Blok `global.produkt` — odstavec o doručení (`doprava.*`). */
    texts?: CopyBlock
}) {
    /* Popisek otevřený hned (15. 11. 2026) — detaily mají teď vlastní pás
       nad recenzemi a dlouhý popis se tam čte pohodlně. */
    const [open, setOpen] = useState<number[]>([0]);

    const toggleOpen = (idx: number) => {
        setOpen(prev =>
            prev.includes(idx)
                ? prev.filter(i => i !== idx)
                : [...prev, idx]
        );
    };

    /*
     * Rozměry a materiál (15. 11. 2026). Administrace ukládá rozměry jako
     * volný text do `metadata.dimensions` („výška 12 cm, ø 9 cm" — výrobky
     * se do tří čísel nevejde), web ale četl nativní výšku/šířku/hloubku,
     * které se nikde nevyplňují — zákazník viděl „N/A" a uložené rozměry nikdy.
     * Nativní čísla zůstávají jako záloha pro starší výrobky.
     */
    const metadata = (product.metadata ?? {}) as Record<string, unknown>;
    const textoveRozmery =
        typeof metadata.dimensions === "string" ? metadata.dimensions.trim() : "";
    const ciselneRozmery = [
        product.height ? `výška ${product.height} cm` : "",
        product.width ? `šířka ${product.width} cm` : "",
        product.length ? `hloubka ${product.length} cm` : "",
    ].filter(Boolean).join(", ");
    const descriptions = [
        { title: "Rozměry", content: textoveRozmery || ciselneRozmery },
        { title: "Materiál", content: product.material?.trim() ?? "" },
        { title: "Hmotnost", content: product.weight ? `${product.weight} g` : "" },
        /* Velikost zásilky (17. 11. 2026, vývojář) — podle ní se počítá
           poštovné; nastavuje se v adminu (Produkty+ / Vlastnosti prodeje). */
        {
            title: "Velikost zásilky",
            content: {
                male: "Malá zásilka",
                velke: "Velká zásilka",
                poukaz: "Poukaz — posíláme dopisem",
            }[shippingClassOfProduct(metadata)],
        },
    ].filter((item) => item.content);

    /* Fotky k popisu z administrace (`metadata.detail_images`). */
    const detailImages = Array.isArray(metadata.detail_images)
        ? (metadata.detail_images as unknown[]).filter(
              (url): url is string => typeof url === "string" && /^(https?:\/\/|\/)/.test(url)
          )
        : [];

    /* Dopravci podle Dopravy a platby (lib/legal/documents/doprava-a-platba) —
       jen Česká pošta a osobní odběr. Vrácení je zákonné právo (§ 1829 OZ),
       ne vstřícnost, a výjimka pro zakázku (§ 1837 písm. d) OZ) se musí říct.
       Proto jde do CMS (`global.produkt`, položky `doprava.*`) jen první
       odstavec — jak se balí a posílá. Vrácení a cena dopravy zůstávají
       v kódu: jedno je poučení o právu, druhé slib o ceně před objednáním. */
    const shipping = [
        {
            title: itemValue(texts, "doprava.nadpis")?.trim() || "Jak to k vám dorazí",
            content:
                itemValue(texts, "doprava.text")?.trim() ||
                "Výrobky pečlivě zabalíme a pošleme Českou poštou — na výdejní místo nebo do boxu Balíkovny, které si vyberete, nebo k vám domů (křehké kusy jako křehký balík). Vyzvednout si ji můžete i osobně v provozovně.",
            editTitle: editableItem(texts, "doprava.nadpis"),
            editContent: editableItem(texts, "doprava.text"),
        },
        {
            title: "Vrácení zboží",
            content: (
                <>
                    Do 14 dnů od převzetí můžete zboží vrátit bez udání důvodu —{" "}
                    <LocalizedClientLink href="/odstoupeni-od-smlouvy">poučení o odstoupení</LocalizedClientLink>.
                    Neplatí to pro zboží vyrobené na zakázku.
                </>
            ),
        },
        {
            title: "Cena dopravy",
            content: "Odvíjí se od velikosti zásilky (malá / velká) a u křehkých kusů se připočítá příplatek za křehké. Přesnou částku uvidíte v pokladně ještě před dokončením objednávky.",
        }
    ];

    // "Výroba" used to render product.description verbatim — identical to "Popisek" — and
    // sections rendered a literal "N/A" when their data was unset (spec §3.3). A panel is now
    // only offered when it has something to say.
    const details = [
        (product.description || detailImages.length > 0) && {
            title: "Popisek",
            component: (
                <InfoDesc
                    description={product.description ?? ""}
                    images={detailImages}
                    title={product.title}
                />
            )
        },
        descriptions.length > 0 && {
            title: "Rozměry a materiál",
            component: <Desc details={descriptions} />
        },
        {
            title: "Doprava a vrácení",
            component: <Shipment shipping={shipping} />
        },
    ].filter(Boolean) as { title: string; component: React.ReactNode }[];

    useEffect(() => {
        const handleOpenDescription = () => {
            setOpen((prev) => (prev.includes(0) ? prev : [0, ...prev]));
        };

        window.addEventListener("open-product-details-desc", handleOpenDescription);
        return () => {
            window.removeEventListener("open-product-details-desc", handleOpenDescription);
        };
    }, []);

    return (
        <section className="detailsProduct" id="product-details">
            <div className="details__title">
                <h2>Detaily</h2>
            </div>
            <div className="details__content">
                <ul className="details__content__list">
                    {details.map((detail, idx) => (
                        <li className="details__content__list__item" key={idx}>
                            <motion.button
                                type="button"
                                className="details__content__list__item__main"
                                onClick={() => toggleOpen(idx)}
                                aria-expanded={open.includes(idx)}
                                aria-controls={`product-detail-panel-${idx}`}
                                initial="closed"
                                animate={open.includes(idx) ? "open" : "closed"}
                            >
                                <h3>{detail.title}</h3>
                                <motion.span
                                    className="details__content__list__item__main__button"
                                    variants={disclosureIconVariants}
                                    transition={transition}
                                    aria-hidden="true"
                                >
                                    <i />
                                    <i />
                                </motion.span>
                            </motion.button>
                            <AnimatePresence initial={false}>
                                {open.includes(idx) && (
                                    <motion.div
                                        id={`product-detail-panel-${idx}`}
                                        className="details__content__list__item__inner"
                                        variants={disclosureVariants}
                                        initial="closed"
                                        animate="open"
                                        exit="closed"
                                        transition={transition2}
                                    >
                                        {detail.component}
                                    </motion.div>
                                )}
                            </AnimatePresence>
                        </li>
                    ))}
                </ul>
            </div>
        </section>
    );
}


/* Hoisted from JSX: these motion objects are static, so allocating them per
   render only gave framer-motion new references to re-diff. Values are unchanged. */
const transition = { duration: .52, ease: [0.76, 0, 0.24, 1] as [number, number, number, number] }
const transition2 = {
                                            duration: 0.62,
                                            ease: [0.76, 0, 0.24, 1] as [number, number, number, number],
                                        }
