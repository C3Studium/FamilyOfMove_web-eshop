import { redirect } from "next/navigation"

/* Profil i adresy jsou v novém účtu v Nastavení (prototyp fom-account #nastaveni). */
export default function AccountMovedPage() {
  redirect("/account/nastaveni")
}
