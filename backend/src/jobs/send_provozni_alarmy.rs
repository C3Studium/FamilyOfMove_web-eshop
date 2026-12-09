//! `send-provozni-alarmy` (0 0,4,8,12,16 * * *) — souhrn chyb vývojáři za
//! poslední okno. Přepis `backend/src/jobs/send-provozni-alarmy.ts` +
//! `lib/provozni-hlidka/souhrn-chyb.ts` (`posliSouhrnChyb`).
//!
//! Prázdné okno: jen značka konce okna, žádný e-mail. Bez vývojářské adresy:
//! nic (ani značka — fronta počká na adresu).

use anyhow::Result;

use crate::provoz::{
    hlidka,
    notify::{self, Audience, MerchantNotification},
    settings, Ctx,
};

pub async fn run(ctx: &Ctx) -> Result<()> {
    posli_souhrn_chyb(ctx).await.map(|_| ())
}

/// `posliSouhrnChyb(container, kdy)` → počet věcí v souhrnu.
pub async fn posli_souhrn_chyb(ctx: &Ctx) -> Result<usize> {
    let kdy = ctx.now();
    let (od, polozky) = hlidka::nevyrizene(ctx, kdy).await?;
    let skupiny = hlidka::seskup(&polozky);
    if skupiny.is_empty() {
        hlidka::oznac_odeslano(ctx, od, kdy, 0, polozky.len()).await?;
        tracing::info!("[provoz] souhrn chyb: za poslední okno nic, e-mail se neposílá");
        return Ok(0);
    }
    let (dev, owner) = settings::notification_addresses(&ctx.db, &ctx.env).await;
    if notify::resolve_recipient(Audience::Dev, &dev, &owner).is_none() {
        tracing::warn!(
            "[provoz] souhrn chyb ({}) se neodesílá: chybí vývojářská adresa (Nastavení → E-maily, ani env DEV_NOTIFICATION_EMAIL).",
            skupiny.len()
        );
        return Ok(0);
    }
    // `kdy.toISOString().slice(0, 13)` — hodina v UTC.
    let hodina = crate::db::iso(kdy)[..13].to_string();
    notify::notify_merchant(
        ctx,
        &MerchantNotification {
            key: format!("mn:hlidkachyby:{hodina}"),
            title: hlidka::predmet_fronty(&skupiny, od, kdy),
            description: Some(hlidka::text_fronty(&skupiny, od, kdy)),
            audience: Some(Audience::Dev),
            urgent: true,
            souhrn: true,
            ..Default::default()
        },
    )
    .await?;
    hlidka::oznac_odeslano(ctx, od, kdy, skupiny.len(), polozky.len()).await?;
    tracing::warn!("[provoz] souhrn chyb odeslán: {}, {} hlášení", hlidka::pocet_veci(skupiny.len()), polozky.len());
    Ok(skupiny.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::testkit::{self, Kit};
    use serde_json::json;

    #[tokio::test]
    async fn queued_alarms_become_one_digest_then_window_closes() {
        let kit = Kit::start(&[]).await;
        let ctx = kit.ctx_at("2026-12-05T12:00:00Z");
        testkit::store(&ctx, json!({"dev_notification_email": "dev@obchod.test"})).await;
        // Dvě hlášení téže věci a jedno jiné, v posledních 4 h.
        for (klic, min) in [("a", 30), ("b", 60), ("a", 90)] {
            testkit::exec(
                &ctx,
                &format!(
                    "insert into activity_event (id, kind, action, status, actor, summary, detail, created_at)
                     values ('ae_t{klic}{min}', 'alarm', 'alarm:ve-fronte', 'chyba', 'systém', 'T {klic}',
                             '{{\"klic\":\"{klic}\",\"titulek\":\"Nefunguje: {klic}\",\"popis\":\"popis {klic} {min}\"}}',
                             '2026-12-05T08:00:00Z'::timestamptz + interval '{min} minutes')"
                ),
            )
            .await;
        }
        assert_eq!(posli_souhrn_chyb(&ctx).await.unwrap(), 2);
        let mails = kit.emails();
        assert_eq!(mails.len(), 1);
        let m = &mails[0];
        assert_eq!(m["template"], "merchant-notification");
        assert_eq!(m["to"], "dev@obchod.test");
        assert_eq!(m["data"]["subject"], "Provoz: 2 věci k řešení (5. 12. 2026 09:00–13:00)");
        assert!(m["data"]["description"].as_str().unwrap().contains("1. Nefunguje: a  ×2\n   poprvé 09:30, naposledy 10:30\n\n   popis a 90"));
        let rows = testkit::notifications(&ctx).await;
        assert_eq!(
            rows.iter().map(|r| (r["channel"].as_str().unwrap(), r["idempotency_key"].as_str().unwrap(), r["status"].as_str().unwrap())).collect::<Vec<_>>(),
            vec![("feed", "mn:hlidkachyby:2026-12-05T12", "success"), ("email", "mn:hlidkachyby:2026-12-05T12:email", "success")]
        );
        // Značka konce okna → druhý běh nic nepošle.
        let marks = testkit::rows(&ctx, "select detail from activity_event where action = 'alarm:souhrn-odeslan'").await;
        assert_eq!(marks[0]["detail"], json!({"od": "2026-12-05T08:00:00.000Z", "do": "2026-12-05T12:00:00.000Z", "pocet": 2, "hlaseni": 3}));
        assert_eq!(posli_souhrn_chyb(&ctx).await.unwrap(), 0);
        assert_eq!(kit.emails().len(), 1);
    }
}
