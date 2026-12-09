import { Metadata } from "next"

import Kids from "@modules/account/FomAccount/kids"

export const metadata: Metadata = { title: "Děti" }

export default function AccountKidsPage() {
  return <Kids />
}
