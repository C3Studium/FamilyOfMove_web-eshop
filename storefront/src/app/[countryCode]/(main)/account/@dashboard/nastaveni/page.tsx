import { Metadata } from "next"

import Settings from "@modules/account/FomAccount/settings"

export const metadata: Metadata = { title: "Nastavení" }

export default function AccountSettingsPage() {
  return <Settings />
}
