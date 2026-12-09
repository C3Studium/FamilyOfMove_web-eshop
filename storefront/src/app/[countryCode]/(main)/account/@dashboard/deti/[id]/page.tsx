import { Metadata } from "next"

import Kids from "@modules/account/FomAccount/kids"

export const metadata: Metadata = { title: "Děti" }

export default async function AccountKidPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <Kids id={id} />
}
