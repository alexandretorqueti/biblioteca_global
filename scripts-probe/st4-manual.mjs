import { chromium } from "playwright-core"

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 375, height: 667 } })
page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 200)))

await page.route((u) => u.pathname.startsWith("/api/"), (route) => {
  const p = new URL(route.request().url()).pathname.replace(/^\/api/, "")
  let body = JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 })
  if (p === "/auth/refresh" || p === "/auth/login")
    body = JSON.stringify({ refreshToken: "r", usuario: { id: 1, nome: "Alexandre", username: "a", email: "a@b.c", telefone: null, cpf: null }, projetos: [{ id: 11, nome: "Marketing Global", slug: "marketingglobal", perfil: "admin" }] })
  if (p === "/auth/select-project")
    body = JSON.stringify({ accessToken: "a", projeto: { id: 11, nome: "Marketing Global", slug: "marketingglobal", perfil: "admin" } })
  route.fulfill({ status: 200, contentType: "application/json", body })
})
await page.addInitScript(() => {
  localStorage.setItem("bg.refreshToken", "e2e-refresh")
  localStorage.setItem("bg.projetoId", "11")
})
await page.goto("http://localhost:5173/app")
await page.getByTestId("project-option-marketingglobal").click().catch(() => {})
await page.locator("main").first().waitFor({ timeout: 20_000 })
await page.evaluate(() => window.dispatchEvent(new CustomEvent("bg:navigate", { detail: { path: "manual" } })))
await page.waitForTimeout(2500)

const rules = await page.evaluate(() => {
  const cont = [...document.querySelectorAll("div")].find((el) => {
    const st = getComputedStyle(el)
    return st.display === "flex" && st.flexDirection === "row" && st.flexWrap === "wrap" && el.children.length === 2 && st.width === "343px"
  })
  const out = []
  for (const sheet of document.styleSheets) {
    try {
      for (const r of sheet.cssRules) {
        if (r.cssText && r.cssText.includes("puuasx")) out.push(r.cssText.slice(0, 200))
      }
    } catch {}
  }
  return out
})
console.log("RULES:\n" + rules.join("\n---\n"))
const why = await page.evaluate(() => {
  const cont = [...document.querySelectorAll("div")].find((el) => {
    const st = getComputedStyle(el)
    return st.display === "flex" && st.flexDirection === "row" && st.flexWrap === "wrap" && el.children.length === 2 && st.width === "343px"
  })
  const k2 = cont.children[1]
  // k2 tem inline style com flex?
  return { inline: (k2.getAttribute("style") || "").slice(0, 200), cls: String(k2.className) }
})
console.log("WHY:", JSON.stringify(why, null, 1))
const fix = await page.evaluate(() => {
  // TESTE A: forçar basis 100% no filho2 do container columns
  const cont = [...document.querySelectorAll("div")].find((el) => {
    const st = getComputedStyle(el)
    return st.display === "flex" && st.flexDirection === "row" && st.flexWrap === "wrap" && el.children.length === 2 && st.width === "343px"
  })
  if (!cont) return "sem cont"
  const k2 = cont.children[1]
  const antes = { k2w: Math.round(k2.getBoundingClientRect().width), sw: document.documentElement.scrollWidth }
  k2.style.flexBasis = "100%"
  const dps = { k2w: Math.round(k2.getBoundingClientRect().width), sw: document.documentElement.scrollWidth }
  k2.style.flexBasis = ""
  // TESTE B: container com flexWrap nowrap?
  cont.style.flexWrap = "nowrap"
  const nwr = { sw: document.documentElement.scrollWidth, k2w: Math.round(k2.getBoundingClientRect().width) }
  cont.style.flexWrap = ""
  return { antes, dps, nwr }
})
console.log("FIX:", JSON.stringify(fix))
const out = await page.evaluate(() => {
  const doc = document.documentElement
  const res = [`doc sw=${doc.scrollWidth} cw=${doc.clientWidth}`]
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0 || r.right <= doc.clientWidth + 1) continue
    let no = el, esc = false
    while (no && no !== document.body) {
      if (/auto|scroll|hidden/.test(getComputedStyle(no).overflowX)) { esc = true; break }
      no = no.parentElement
    }
    if (esc) continue
    res.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 45)} right=${Math.round(r.right)} w=${Math.round(r.width)} sw=${el.scrollWidth} testid=${el.getAttribute("data-testid")} txt="${(el.textContent || "").trim().slice(0, 30)}"`)
    if (res.length > 14) break
  }
  return res
})
console.log(out.join("\n"))
await page.screenshot({ path: "/tmp/st4-manual.png", fullPage: true })
await browser.close()
