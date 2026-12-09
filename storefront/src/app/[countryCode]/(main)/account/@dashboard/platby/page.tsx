import { Metadata } from "next"

import Payments from "@modules/account/FomAccount/payments"

export const metadata: Metadata = { title: "Platby" }

export default function AccountPaymentsPage() {
  return <Payments />
}
