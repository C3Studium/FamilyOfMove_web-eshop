import EditModeRemount from "@modules/common/components/cms-text/edit-remount"
import { ContactEmailsProvider } from "@lib/context/contact-emails"
import { texts } from "@lib/texts"
import { TextsProvider } from "@c3studium/valecms/texts"
import { getTexty } from "@lib/data/texty"
import { getContactEmails } from "@lib/data/site-copy"
import Image from "next/image"
import Link from "next/link"
import styles from "./style.module.scss"

export default async function Layout ({
  children,
  params,
}: {
  children: React.ReactNode
  params: Promise<{ countryCode: string }>
}) {
  const { countryCode } = await params
  // Kontaktní e-maily ze Studia — hlášky platby a poděkování v rychlém nákupu.
  const contactEmails = await getContactEmails()
  // Texty obchodu z administrace (Právní věci a texty → Texty obchodu)
  // pro klientské komponenty — věty u výrobku, v košíku a v pokladně.
  const texty = await getTexty()

  return (
    <ContactEmailsProvider emails={contactEmails}>
    <TextsProvider texts={texts} saved={{ texty }}>
      <section className={styles.shell}>
        <div className={styles.frame}>
          <header className={styles.brandHeader}>
            <Link
              href={`/${countryCode}`}
              className={styles.brand}
              aria-label="Family of Move — zpět do obchodu"
            >
              <Image
                src="/assets/icons/logo.svg"
                alt=""
                width={54}
                height={32}
              />
              <span>
                Family of Move
              </span>
            </Link>
          </header>
          <div className={styles.flow}>
            {/* Anotace pro Studio u stránek s `loading.tsx` — viz komponentu. */}
            <EditModeRemount>{children}</EditModeRemount>
          </div>
        </div>
      </section>
    </TextsProvider>
    </ContactEmailsProvider>
  )
}
