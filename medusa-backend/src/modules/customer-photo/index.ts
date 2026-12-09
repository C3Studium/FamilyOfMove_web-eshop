import { Module } from "@medusajs/framework/utils"
import CustomerPhotoModuleService from "./service"

/** Profilová fotka zákazníka (účet) — pravidla v `lib/customer-photo.ts`. */
export const CUSTOMER_PHOTO_MODULE = "customerPhoto"

export default Module(CUSTOMER_PHOTO_MODULE, {
  service: CustomerPhotoModuleService,
})
