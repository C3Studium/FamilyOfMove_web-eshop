import { Metadata } from "next"

import Trainings from "@modules/account/FomAccount/trainings"

export const metadata: Metadata = { title: "Tréninky" }

export default function AccountTrainingsPage() {
  return <Trainings />
}
