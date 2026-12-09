import { Metadata } from "next"
import { redirect } from "next/navigation"

import { getAccountSession, loadOrders } from "@modules/account/FomAccount/data"
import Orders from "@modules/account/FomAccount/orders"

export const metadata: Metadata = {
  title: "Moje objednávky",
  description: "Přehled předchozích objednávek a jejich stavu.",
}

export default async function AccountOrdersPage() {
  /* `null` = nikdo přihlášený (propadlá session) → přihlášení, ne 404. */
  const orders = await loadOrders(await getAccountSession(), 50)
  if (!orders) redirect("/account")
  return <Orders orders={orders} />
}
