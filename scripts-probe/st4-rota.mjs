import { chromium } from "playwright-core"

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 375, height: 667 } })
page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 200)))

// usa o dev server (source) para refletir edições em tempo real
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

const rota = process.argv[2] ?? "agenda"
await page.evaluate((r) => window.dispatchEvent(new CustomEvent("bg:navigate", { detail: { path: r } })), rota)
await page.waitForTimeout(2500)

const flexInfo = await page.evaluate(() => {
  // o container css-puuasx: medir filhos e conteúdo intrínseco
  const cont = document.querySelector('[class*="puuasx"], .css-puuasx')
  if (!cont) return "sem container"
  const st = getComputedStyle(cont)
  const st2 = getComputedStyle(cont)
  // procurar regras que definem grid-template ou column-width neste container
  const regras = []
  for (const sheet of document.styleSheets) {
    try {
      for (const r of sheet.cssRules) {
        if (r.cssText && (r.cssText.includes("puuasx") || (r.selectorText||"").includes("puuasx"))) regras.push(r.cssText.slice(0, 160))
      }
    } catch {}
  }
  const kids = [...cont.children].map((k) => {
    const kr = k.getBoundingClientRect()
    const ks = getComputedStyle(k)
    // clone p/ max-content
    const probe = document.createElement("div")
    probe.style.cssText = "position:absolute;left:-99999px;top:0;width:max-content"
    const clone = k.cloneNode(true)
    probe.appendChild(clone)
    document.body.appendChild(probe)
    const maxc = Math.round(clone.getBoundingClientRect().width)
    probe.remove()
    return `w=${Math.round(kr.width)} right=${Math.round(kr.right)} basis=${ks.flexBasis} minW=${ks.minWidth} maxc=${maxc} "${(k.textContent||"").trim().slice(0,25)}"`
  })
  // verificar se o build servido tem a correção
  const temCorrecao = document.documentElement.innerHTML.includes("break-all") || [...document.styleSheets].some((sh) => { try { return [...sh.cssRules].some((r) => r.cssText && r.cssText.includes("break-all")) } catch { return false } })
  // TESTE: k2 com width 100% — o container quebra a linha?
  const k2 = cont.children[1]
  k2.style.width = "100%"
  const k2r = k2.getBoundingClientRect()
  const contR = cont.getBoundingClientRect()
  k2.style.width = ""
  return { k2w: Math.round(k2r.width), k2right: Math.round(k2r.right), contw: Math.round(contR.width), k2top: Math.round(k2r.top), conttop: Math.round(contR.top) }
  // eslint-disable-next-line no-unreachable
  const _x = (() => {
  const folhas = []
  const andar = (n, prof) => {
    if (prof > 8) return
    for (const c of n.children) {
      const p2 = document.createElement("div")
      p2.style.cssText = "position:absolute;left:-99999px;top:0;width:min-content"
      const c2 = c.cloneNode(true)
      p2.appendChild(c2)
      document.body.appendChild(p2)
      const w = Math.round(c2.getBoundingClientRect().width)
      p2.remove()
      if (w > 120) {
        const cr = c.getBoundingClientRect()
        folhas.push(`${" ".repeat(prof)}${c.tagName}.${String(c.className).slice(0,20)} minc=${w} live-w=${Math.round(cr.width)} right=${Math.round(cr.right)} "${(c.textContent||"").trim().slice(0,20)}"`)
        if (prof < 3) andar(c, prof + 1)
      }
    }
  }
  andar(k2, 0)
  return { folhas: folhas.slice(0, 14) }
  const _unused = (() => {
  const probe = document.createElement("div")
  probe.style.cssText = "position:absolute;left:-99999px;top:0;width:min-content"
  const clone = k2.cloneNode(true)
  probe.appendChild(clone)
  document.body.appendChild(probe)
  const minc = Math.round(clone.getBoundingClientRect().width)
  probe.remove()
  // e o que tem min-content grande dentro?
  const minchos = []
  k2.querySelectorAll("*").forEach((n) => {
    const p2 = document.createElement("div")
    p2.style.cssText = "position:absolute;left:-99999px;top:0;width:min-content"
    const c2 = n.cloneNode(true)
    p2.appendChild(c2)
    document.body.appendChild(p2)
    const w = Math.round(c2.getBoundingClientRect().width)
    p2.remove()
    if (w > 150) minchos.push(`${n.tagName}.${String(n.className).slice(0,20)} minc=${w} "${(n.textContent||"").trim().slice(0,25)}"`)
  })
  return { temCorrecao, k2minc: minc, minchos: minchos.slice(0, 4) }
  })()
})
console.log("CONT:", JSON.stringify(flexInfo, null, 1))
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
await page.screenshot({ path: `/tmp/st4-${rota}.png`, fullPage: true })
await browser.close()
