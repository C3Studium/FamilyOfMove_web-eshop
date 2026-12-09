import { Metadata } from "next"

import { getAccountSession, loadOrders } from "@modules/account/FomAccount/data"
import Overview from "@modules/account/FomAccount/overview"

export const metadata: Metadata = {
  title: "Můj účet",
  description: "Tréninky, platby, potvrzení pro pojišťovnu a objednávky na jednom místě.",
}

export default async function AccountOverviewPage() {
  const orders = (await loadOrders(await getAccountSession(), 10)) ?? []
  return <Overview orders={orders} />
}
