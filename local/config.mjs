// Lokální databáze a R2 — porty, přístupy, cesty. Nic z toho není tajné:
// všechno poslouchá jen na 127.0.0.1 a platí jen v tomhle počítači.
import path from "node:path"
import { fileURLToPath } from "node:url"

export const LOCAL_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_DIR = path.resolve(LOCAL_DIR, "..")
export const BACKEND_DIR = path.join(REPO_DIR, "medusa-backend")
export const STOREFRONT_DIR = path.join(REPO_DIR, "storefront")

/** Všechna data (databáze i soubory) — v .gitignore, `reset` je smaže. */
export const DATA_DIR = path.join(LOCAL_DIR, ".data")
export const PG_DATA_DIR = path.join(DATA_DIR, "postgres")
export const R2_DATA_DIR = path.join(DATA_DIR, "r2")
export const STATE_FILE = path.join(DATA_DIR, "stack.json")
export const PG_LOG_FILE = path.join(DATA_DIR, "postgres.log")

export const HOST = "127.0.0.1"

/*
 * Porty mimo obvyklé: 5432 bývá obsazený vlastním Postgresem, 9000 je backend,
 * sandbox (backend/sandbox) má 54329 — oba se dají pustit zároveň.
 */
export const PORTS = {
  postgres: Number(process.env.LOCAL_PG_PORT) || 55432,
  r2: Number(process.env.LOCAL_R2_PORT) || 9900,
}

export const PG = {
  user: "eshop",
  password: "eshop-local",
  /** Medusa (backend). */
  shopDb: "eshop",
  /** ValeCMS Studio (storefront) — vlastní databáze, ať se tabulky nepletou. */
  studioDb: "studio",
}

export const pgUrl = (database) =>
  `postgres://${PG.user}:${PG.password}@${HOST}:${PORTS.postgres}/${database}`

export const R2 = {
  accessKeyId: "local-r2",
  secretAccessKey: "local-r2-secret",
  /** Fotky výrobků, profilové fotky, doklady, právní PDF (backend). */
  shopBucket: "eshop-media",
  /** Doklady s osobními údaji (štítky, faktury, …) — bez veřejného čtení. */
  privateBucket: "eshop-private",
  /** Knihovna médií Studia (storefront). */
  studioBucket: "cms-media",
}

export const R2_URL = `http://${HOST}:${PORTS.r2}`
