import fs from "node:fs"
import path from "node:path"

import { toNumber } from "../amount"

describe("toNumber — částka z Medusy na číslo", () => {
  it("číslo a řetězec", () => {
    expect(toNumber(1250)).toBe(1250)
    expect(toNumber("1250.5")).toBe(1250.5)
    expect(toNumber(-3)).toBe(-3)
  })

  it("BigNumber v každé podobě, jak ho Medusa vrací", () => {
    expect(toNumber({ value: "990", numeric_: 990 })).toBe(990)
    expect(toNumber({ numeric_: 42 })).toBe(42)
    expect(toNumber({ numeric: 7 })).toBe(7)
    expect(toNumber({ raw_: { value: "15", precision: 20 } })).toBe(15)
    expect(toNumber({ raw: { value: "2" } })).toBe(2)
  })

  it("co nejde přečíst, je 0 — nikdy NaN ani nekonečno", () => {
    for (const value of [undefined, null, "", "abc", NaN, Infinity, -Infinity, {}, [], { value: "x" }]) {
      expect(toNumber(value)).toBe(0)
    }
  })
})

/**
 * Pojistka: převod existuje JEDNOU. Nová kopie `toNumber` kdekoli v src
 * (mimo lib/amount.ts) tenhle test shodí — importujte `lib/amount`.
 */
describe("toNumber je jen v lib/amount.ts", () => {
  const SRC = path.resolve(__dirname, "..", "..")
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry)
      if (fs.statSync(full).isDirectory()) {
        if (entry !== "__tests__" && entry !== "node_modules") walk(full)
      } else if (/\.(ts|tsx)$/.test(entry)) files.push(full)
    }
  }
  walk(SRC)

  it("žádný jiný soubor si ho nepíše sám", () => {
    const own = files.filter(
      (file) =>
        !file.endsWith(path.join("lib", "amount.ts")) &&
        /(const|function)\s+toNumber\s*(=|\()/.test(fs.readFileSync(file, "utf8"))
    )
    expect(own.map((file) => path.relative(SRC, file))).toEqual([])
  })
})
