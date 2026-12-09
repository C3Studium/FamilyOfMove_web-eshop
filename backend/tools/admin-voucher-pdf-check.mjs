// Stejný poukaz: PDF z Medusy (vystavení) vs z Rustu (Poslat e-mailem) — klíč souboru nese otisk bajtů.
import { connect } from "./admin-write-db.mjs"
// node tools/admin-voucher-pdf-check.mjs  (Medusa :9316 + Rust :9306 nad kopií admin5, mock :9317)
const tok = async (b) => (await (await fetch(`${b}/auth/user/emailpass`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@localhost.test", password: "local-admin-123" }) })).json()).token
const A = "http://localhost:9316", B = "http://localhost:9306"
const t = await tok(A)
const call = (base, p, body) => fetch(`${base}${p}`, { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json())
const db = await connect("postgres://eshop:eshop-local@127.0.0.1:55432/eshop_admin5_test")
const keys = async (id) => (await db.query("select data->>'pdfUrl' a, data->>'printPdfUrl' b, external_id from notification where template = 'gift-voucher' and data->>'voucherUrl' like $1 order by created_at", [`%${id}%`])).rows
let ok = 0, n = 0
for (const extra of [{ dedication: "Všechno nejlepší k narozeninám!", recipient_name: "Eva Nováková", value: 2500 }, { value: 300, valid_until: "2027-01-31" }]) {
  const v = (await call(A, "/admin/gift-vouchers", { kind: "electronic", buyer_name: "PDF zkouška", recipient_email: "pdf@zkouska.test", payment: "cash", paid: true, send: true, ...extra })).gift_voucher
  await new Promise((r) => setTimeout(r, 1500))
  await call(B, `/admin/gift-vouchers/${v.id}/actions`, { action: "send" })
  await new Promise((r) => setTimeout(r, 1500))
  const rows = await keys(v.id)
  const tail = (u) => decodeURIComponent(u ?? "").split("/").pop()
  for (const k of ["a", "b"]) {
    n++
    const same = rows.length === 2 && tail(rows[0][k]) === tail(rows[1][k])
    if (same) ok++
    console.log(same ? "SHODNĚ" : "LIŠÍ SE", k === "a" ? "poukaz" : "k tisku", rows.map((r) => tail(r[k])).join(" / "))
  }
  await call(A, `/admin/gift-vouchers/${v.id}/actions`, { action: "cancel" })
}
console.log(`PDF poukazů z adminu bajtově: ${ok}/${n}`)
await db.end()
