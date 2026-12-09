/**
 * Koho obchod odmítá (`src/lib/util/blocked-bots.ts`).
 *
 *   node --import ./scripts/lib/ts-register.mjs --test scripts/blocked-bots.test.mjs
 *
 * Hlídá hlavně opačnou stranu: náhledy odkazů a vyhledávače se odmítnout nesmí.
 */
import assert from "node:assert/strict"
import { test } from "node:test"

const { isBlockedBot, isPhotoBlockedBot, BLOCKED_BOTS, NO_PHOTO_BOTS } = await import("../src/lib/util/blocked-bots.ts")

test("robot Mety na trénování je odmítnutý celý", () => {
  assert.equal(isBlockedBot("meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)"), true)
  assert.equal(isBlockedBot("META-ExternalAgent/1.1"), true)
  assert.equal(isPhotoBlockedBot("meta-externalagent/1.1"), true)
})

test("vyhledávací robot Mety čte stránky, fotky ne", () => {
  assert.equal(isBlockedBot("Mozilla/5.0 (compatible; meta-webindexer/1.1)"), false)
  assert.equal(isPhotoBlockedBot("Mozilla/5.0 (compatible; meta-webindexer/1.1)"), true)
})

test("ostatní roboti AI dostanou stránky i fotky", () => {
  for (const ua of ["Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)", "ClaudeBot/1.0", "PerplexityBot/1.0", "OAI-SearchBot/1.0"]) {
    assert.equal(isBlockedBot(ua), false, ua)
    assert.equal(isPhotoBlockedBot(ua), false, ua)
  }
})

test("náhledy odkazů, vyhledávače a lidé projdou", () => {
  for (const ua of [
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; SeznamBot/4.0; +https://o-seznam.cz/)",
    "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
    "WhatsApp/2.23.20.0",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1 [FBAN/FBIOS;FBAV/1.0]",
    "",
    null,
    undefined,
  ]) { assert.equal(isBlockedBot(ua), false, String(ua)); assert.equal(isPhotoBlockedBot(ua), false, String(ua)) }
})

test("seznam je krátký a bez facebookexternalhit", () => {
  assert.deepEqual([...BLOCKED_BOTS], ["meta-externalagent"])
  assert.deepEqual([...NO_PHOTO_BOTS], ["meta-webindexer"])
})
