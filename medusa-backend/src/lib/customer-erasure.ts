import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { customerPhotoDeps, removeCustomerPhoto } from "./customer-photo"

/**
 * Zrušení účtu = výmaz údajů účtu (čl. 17 GDPR; právní brief F4, 29. 11. 2026).
 *
 * Dřív se zákazník jen měkce smazal: řádek zůstal i s e-mailem, jménem,
 * telefonem a adresami a přihlášení dál existovalo (Přehled › Osiřelé účty ho
 * pak nabízel „obnovit"). Zásady ale slibují údaje účtu „do zrušení účtu".
 * Když účet zruší zákazník sám (Účet › Zrušit účet) nebo job za nepoužívání
 * (`jobs/privacy-retention`), je to žádost o výmaz, ne omyl — proto:
 *
 * 1. adresy v účtu se smažou,
 * 2. jméno, příjmení, telefon a firma se vymažou, e-mail se nahradí
 *    neexistující adresou (`smazany-<id>@eshop.invalid`),
 * 3. přihlášení (identita) se smaže — e-mail je volný pro novou registraci,
 * 4. profilová fotka se smaže i z úložiště,
 * 5. záznam se měkce smaže.
 *
 * Objednávky mají vlastní kopii jména, adres a e-mailu (doklady, které ukládá
 * zákon) — ty zůstávají. Mazání z nativní administrace Medusy tudy nejde a dál
 * se dá obnovit (`lib/orphaned-auth.ts`).
 */
export const erasedEmailFor = (customerId: string) =>
  `smazany-${customerId.replace(/[^A-Za-z0-9_-]/g, "")}@eshop.invalid`

export type ErasedCustomer = {
  email: string | null
  first_name: string | null
  metadata: Record<string, unknown> | null
}

/** Vymaže účet a vrátí, co bylo potřeba k potvrzovacímu e-mailu (před výmazem). */
export const eraseCustomerAccount = async (
  container: MedusaContainer,
  customerId: string
): Promise<ErasedCustomer> => {
  const customers = container.resolve(Modules.CUSTOMER)
  const auth = container.resolve(Modules.AUTH)

  const customer = await customers.retrieveCustomer(customerId, { relations: ["addresses"] })
  const before: ErasedCustomer = {
    email: customer.email ?? null,
    first_name: customer.first_name ?? null,
    metadata: (customer.metadata as Record<string, unknown>) ?? null,
  }

  // Nedostupné úložiště nesmí zastavit výmaz účtu; řádek pak zůstane a v deníku je stopa.
  await removeCustomerPhoto(customerPhotoDeps(container), customerId).catch((error) =>
    container
      .resolve(ContainerRegistrationKeys.LOGGER)
      .error(`[customer-erasure] Profilovou fotku ${customerId} se nepodařilo smazat: ${error?.message ?? error}`)
  )

  const addressIds = ((customer as any).addresses ?? []).map((address: any) => address.id).filter(Boolean)
  if (addressIds.length) await customers.deleteCustomerAddresses(addressIds)

  // Přihlášení: identita, která na zákazníka ukazuje, i e-mailová identita pod jeho adresou.
  const identities = await auth.listAuthIdentities({}, { relations: ["provider_identities"] } as any)
  const mine = (identities as any[]).filter(
    (identity) =>
      identity?.app_metadata?.customer_id === customerId ||
      (before.email &&
        (identity?.provider_identities ?? []).some(
          (provider: any) =>
            provider?.provider === "emailpass" &&
            String(provider?.entity_id ?? "").toLowerCase() === before.email!.toLowerCase()
        ) &&
        (!identity?.app_metadata?.customer_id || identity.app_metadata.customer_id === customerId))
  )
  if (mine.length) await auth.deleteAuthIdentities(mine.map((identity) => identity.id))

  await customers.updateCustomers(customerId, {
    email: erasedEmailFor(customerId),
    first_name: null,
    last_name: null,
    phone: null,
    company_name: null,
    // Medusa metadata slučuje — starý klíč zmizí jen s prázdnou hodnotou (viz paměť medusa-metadata-merge).
    metadata: {
      ...Object.fromEntries(Object.keys(before.metadata ?? {}).map((key) => [key, ""])),
      erased_at: new Date().toISOString(),
    },
  } as any)
  await customers.softDeleteCustomers([customerId])

  return before
}
