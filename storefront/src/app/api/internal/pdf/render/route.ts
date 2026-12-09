import { assertPdfAuthorized, PdfAuthError } from "@lib/pdf/auth"
import { PdfRenderError, renderPdf } from "@lib/pdf/render"

/**
 * `POST /api/internal/pdf/render` — PDF dokladu pro backend (Potvrzení
 * objednávky/zakázky, list pro dílnu). Přístup stejně jako e-maily:
 * `authorization: Bearer <SERVICE_PAIR_SECRET>`. Kontrakt: `src/lib/pdf/render.ts`.
 */
export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export const POST = async (request: Request): Promise<Response> => {
  try {
    assertPdfAuthorized(request.headers.get("authorization") ?? undefined)
    const body = await request.json().catch(() => null)
    const bytes = await renderPdf(body)
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: { "content-type": "application/pdf", "content-length": String(bytes.length) },
    })
  } catch (error) {
    const status = error instanceof PdfAuthError || error instanceof PdfRenderError ? error.status : 500
    const type = error instanceof PdfAuthError ? error.type : status === 400 ? "invalid_body" : "render_error"
    return Response.json({ type, message: error instanceof Error ? error.message : String(error) }, { status })
  }
}
