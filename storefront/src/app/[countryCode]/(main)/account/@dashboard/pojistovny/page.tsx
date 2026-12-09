import { Metadata } from "next"

import Insurance from "@modules/account/FomAccount/insurance"

export const metadata: Metadata = { title: "Pojišťovny" }

export default function AccountInsurancePage() {
  return <Insurance />
}
