// Vlastní procesy celého testu: spuštění, čekání na port, zastavení.
//
// Zastavuje se jen to, co spustil tenhle test (PID z `spawn`), a stromem
// (`taskkill /T`), protože `medusa develop` pouští vlastní podproces. Obsazený port
// před startem: smí se uvolnit jen proces, jehož příkazová řádka patří tomuto
// worktree (stará instance celého testu) — cizí procesy (hlavní strom, další agenti)
// nikdy; pak test skončí s chybou.
import fs from "node:fs"
import path from "node:path"
import { spawn, execFileSync } from "node:child_process"
import { logDir, repo } from "./config.mjs"

const children = new Set()
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const killTree = (pid) => {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
    else process.kill(-pid, "SIGKILL")
  } catch {}
}

process.on("exit", () => {
  for (const c of children) killTree(c.pid)
})
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(130))

/** PID procesu, který na portu poslouchá (Windows netstat), jinak null. */
export const portOwner = (port) => {
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8" })
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/.exec(line)
      if (m && Number(m[1]) === port) return Number(m[2])
    }
  } catch {}
  return null
}

const commandLine = (pid) => {
  try {
    return execFileSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8" }).trim()
  } catch {
    return ""
  }
}

/** Uvolní port, jen když ho drží proces z tohoto worktree. */
export const freePort = async (port) => {
  const pid = portOwner(port)
  if (!pid) return
  const cmd = commandLine(pid)
  const mine = cmd.toLowerCase().includes(path.basename(repo).toLowerCase()) && cmd.toLowerCase().includes("valeecom-v2-wt")
  if (!mine) throw new Error(`Port ${port} drží cizí proces ${pid} (${cmd.slice(0, 160)}) — nesahám, uvolněte ho.`)
  console.log(`  (port ${port}: stará instance celého testu ${pid} — ukončuji)`)
  killTree(pid)
  for (let i = 0; i < 20 && portOwner(port); i++) await sleep(250)
}

/** Spustí proces na pozadí, výstup do logu. */
export const start = (name, cmd, args, { cwd, env }) => {
  const log = fs.createWriteStream(path.join(logDir, `${name}.log`), { flags: "w" })
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  p.stdout.pipe(log)
  p.stderr.pipe(log)
  p.name = name
  children.add(p)
  p.on("close", (code) => {
    children.delete(p)
    log.write(`\n[full-test] ${name} skončil (${code})\n`)
  })
  return p
}

export const stop = async (p) => {
  if (!p || p.exitCode !== null) return
  killTree(p.pid)
  for (let i = 0; i < 40 && p.exitCode === null; i++) await sleep(250)
}

/** Proces doběhne (příkaz), vrátí {code, log}. */
export const run = (name, cmd, args, { cwd, env, timeout = 15 * 60_000 }) =>
  new Promise((ok) => {
    const file = path.join(logDir, `${name}.log`)
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    children.add(p)
    let log = ""
    p.stdout.on("data", (d) => (log += d))
    p.stderr.on("data", (d) => (log += d))
    const t = setTimeout(() => killTree(p.pid), timeout)
    p.on("close", (code) => {
      clearTimeout(t)
      children.delete(p)
      fs.writeFileSync(file, log)
      ok({ code, log })
    })
  })

/** Čeká, až adresa odpoví (jakýmkoli stavem < 500), nebo proces skončí. */
export const waitHttp = async (url, { proc, timeout = 240_000, name = url } = {}) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    if (proc && proc.exitCode !== null) throw new Error(`${name} skončil dřív, než naběhl (log: ${path.join(logDir, `${proc.name}.log`)})`)
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) })
      if (r.status < 500) return Date.now() - t0
    } catch {}
    await sleep(1000)
  }
  throw new Error(`${name} nenaběhl do ${timeout / 1000} s`)
}
