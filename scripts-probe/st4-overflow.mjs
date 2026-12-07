import { chromium } from "playwright-core"

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 375, height: 667 } })
page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 200)))

const mock = (pathname) => {
  if (pathname === "/auth/refresh" || pathname === "/auth/login")
    return JSON.stringify({
      refreshToken: "mock-refresh",
      usuario: { id: 1, nome: "Alexandre", username: "alex", email: "a@b.c", telefone: null, cpf: null },
      projetos: [{ id: 11, nome: "Marketing Global", slug: "marketingglobal", perfil: "admin" }],
    })
  if (pathname === "/auth/select-project")
    return JSON.stringify({ accessToken: "mock-access", projeto: { id: 11, nome: "Marketing Global", slug: "marketingglobal", perfil: "admin" } })
  return JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 })
}

await page.route((u) => u.pathname.startsWith("/api/"), (route) =>
  route.fulfill({ status: 200, contentType: "application/json", body: mock(new URL(route.request().url()).pathname.replace(/^\/api/, "")) }),
)
await page.addInitScript(() => {
  localStorage.setItem("bg.refreshToken", "e2e-refresh")
  localStorage.setItem("bg.projetoId", "11")
})
await page.goto("http://localhost:5173/app")
await page.getByTestId("project-option-marketingglobal").click().catch(() => {})
await page.locator("main").first().waitFor({ timeout: 20_000 })
await page.waitForTimeout(1500)

const info = await page.evaluate(() => {
  const out = []
  const doc = document.documentElement
  out.push(`doc scrollWidth=${doc.scrollWidth} clientWidth=${doc.clientWidth}`)
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) continue
    if (r.right > doc.clientWidth + 1) {
      let no = el
      let scroller = false
      while (no && no !== document.body) {
        if (/auto|scroll/.test(getComputedStyle(no).overflowX)) { scroller = true; break }
        no = no.parentElement
      }
      if (scroller) continue
      const st = getComputedStyle(el)
      out.push(
        `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 50)} right=${Math.round(r.right)} width=${Math.round(r.width)} minW=${st.minWidth} flex=${st.flex} ws=${st.whiteSpace}`,
      )
      if (out.length > 25) break
    }
  }
  return out
})
console.log(info.join("\n"))
await page.screenshot({ path: "/tmp/st4-dash-mobile.png", fullPage: true })
await browser.close()
