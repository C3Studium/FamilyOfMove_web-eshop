import AccountSkeleton from "@modules/account/FomAccount/AccountSkeleton"

// Kostra přehledu uvnitř Shellu (lišta stojí); podstránky mají vlastní kostru.
export default function Loading() {
  return <AccountSkeleton kind="prehled" />
}
