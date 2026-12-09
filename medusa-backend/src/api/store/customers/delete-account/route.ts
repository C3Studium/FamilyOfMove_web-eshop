import type {
  AuthenticatedMedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http";
import { eraseCustomerAccount } from "../../../../lib/customer-erasure";
import { sendCustomerEmail } from "../../../../lib/customer-email";
import { customerLocaleOf } from "../../../../lib/customer-locale";
import { formatEmailDate } from "../../../../lib/email-locale";

export const POST = async (
  req: AuthenticatedMedusaRequest,
  res: MedusaResponse
) => {
  const customerId = req.auth_context?.actor_id;

  if (!customerId) {
    return res.status(401).json({ success: false, message: "Unauthorized." });
  }

  /*
   * Zrušení účtu zákazníkem = výmaz údajů účtu (právní brief F4, 29. 11. 2026):
   * adresy, jméno, telefon, přihlášení pryč, e-mail nahrazený, záznam měkce
   * smazaný. Objednávky si nesou vlastní kopii údajů (doklady). Dřív jen měkce
   * smazaný řádek se všemi údaji — e-mail níž přitom slibuje, že údaje jsou
   * odstraněné a že jde založit nový účet. Viz `lib/customer-erasure.ts`.
   */
  let customer: {
    email?: string | null;
    first_name?: string | null;
    metadata?: Record<string, unknown> | null;
  } | null = null;
  try {
    customer = await eraseCustomerAccount(req.scope, customerId);
  } catch (e) {
    return res.status(500).json({
      success: false,
      message: "Failed to delete customer.",
    });
  }

  // The farewell mail, to the address the account had before the erasure.
  // Keyed per customer and day: a double click today does not send twice.
  // Best-effort — a mail problem must not fail the deletion.
  if (customer?.email) {
    try {
      await sendCustomerEmail(req.scope, {
        template: "account-deleted",
        to: customer.email,
        key: `account-deleted:${customerId}:${new Date().toISOString().slice(0, 10)}`,
        // Jazyk z registrace (customer.metadata.locale), jinak česky.
        locale: customerLocaleOf(customer),
        data: {
          customerName: customer.first_name || "",
          email: customer.email,
          // Česky beze změny („2. 11. 2026"), jinak podle jazyka zákazníka.
          deletionDate: formatEmailDate(new Date(), customerLocaleOf(customer) ?? "cs"),
        },
      });
    } catch {
      // Logged by sendCustomerEmail's own path; deletion already succeeded.
    }
  }

  return res.status(200).json({
    success: true,
    message: "Customer deleted.",
  });
};
