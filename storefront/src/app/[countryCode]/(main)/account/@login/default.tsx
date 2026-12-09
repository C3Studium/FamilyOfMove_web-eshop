import { getPageCopy } from "@lib/data/site-copy"
import FomAuth from "@modules/account/FomAccount/auth"
import { DEMO_ENABLED } from "@modules/account/FomAccount/demo-session"

/**
 * Co slot vykreslí na hlubší adrese účtu (/account/deti…), když nikdo není
 * přihlášený: Next tu nemá vlastní segment a bez `default` by slot chyběl.
 * Middleware odhlášené vrací na /account dřív; tohle chytá navigaci
 * v prohlížeči a propadlé přihlášení. Prostě přihlášení.
 */
export default async function LoginDefault() {
  const ucet = await getPageCopy("ucet")
  return <FomAuth view="prihlaseni" demo={DEMO_ENABLED} copy={ucet["ucet.formular"]} />
}
