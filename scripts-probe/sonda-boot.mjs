// Sonda de diagnóstico do boot da SPA com mock (st4). Uso: node scripts-probe/sonda-boot.mjs
import { chromium } from "@playwright/test"
import { criarMockDb, despachar } from "../apps/web/e2e/marketingglobal-mock-api.ts"

const db = criarMockDb()
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const chamadas = []
page.on("console", (m) => {
  console.log(`[console.${m.type()}]`, m.text().slice(0, 240))
})
page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 400)))
page.on("requestfailed", (r) => console.log("[requestfailed]", r.url().slice(0, 160), r.failure()?.errorText ?? ""))
await page.route((u) => u.pathname.startsWith("/api/"), async (route) => {
  const req = route.request()
  const url = new URL(req.url())
  const pathname = url.pathname.replace(/^\/api/, "")
  chamadas.push(`${req.method()} ${pathname}${url.search}`)
  let corpo
  try { corpo = req.postDataJSON() } catch {}
  const resp = despachar(db, req.method(), pathname, url, corpo)
  if (!resp) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ message: "mock sem rota: " + pathname }) })
  return route.fulfill({ status: resp.status, contentType: "application/json", body: JSON.stringify(resp.body) })
})
await page.addInitScript(() => {
  localStorage.setItem("bg.refreshToken", "e2e-refresh")
  localStorage.setItem("bg.projetoId", "11")
})
await page.goto("http://localhost:5173/", { waitUntil: "domcontentloaded" })
await page.waitForTimeout(6000)
console.log("--- chamadas ao mock ---")
console.log(chamadas.join("\n") || "(nenhuma)")
console.log("--- URL atual ---", page.url())
const texto = await page.evaluate(() => document.body.innerText.slice(0, 900))
console.log("--- texto visível ---")
console.log(texto)
console.log("--- #root ---")
console.log(await page.evaluate(() => (document.getElementById("root")?.innerHTML ?? "sem #root").slice(0, 400)))
await browser.close()
