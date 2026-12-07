import { chromium } from "playwright-core"

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
page.on("console", (msg) => console.log("[console]", msg.type(), msg.text().slice(0, 300)))
page.on("pageerror", (err) => console.log("[pageerror]", String(err).slice(0, 500)))
page.on("requestfailed", (req) => console.log("[reqfail]", req.url().slice(0, 120), req.failure()?.errorText))

await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
  const req = route.request()
  const url = new URL(req.url())
  const pathname = url.pathname.replace(/^\/api/, "")
  console.log("[mock]", req.method(), pathname)
  let corpo = "ok"
  if (pathname === "/auth/refresh" || pathname === "/auth/login") {
    corpo = JSON.stringify({
      refreshToken: "mock-refresh",
      usuario: { id: 1, nome: "Alexandre", username: "alexandre", email: "a@b.c", telefone: null, cpf: null },
      projetos: [{ id: 11, nome: "Marketing Global", slug: "marketingglobal", perfil: "admin" }],
    })
  } else if (pathname === "/auth/select-project") {
    corpo = JSON.stringify({ accessToken: "mock-access", projeto: { id: 11, nome: "Marketing Global", slug: "marketingglobal", perfil: "admin" } })
  } else {
    corpo = JSON.stringify({ items: [], total: 0, page: 1, pageSize: 20 })
  }
  await route.fulfill({ status: 200, contentType: "application/json", body: corpo })
})

await page.addInitScript(() => {
  localStorage.setItem("bg.refreshToken", "e2e-refresh")
  localStorage.setItem("bg.projetoId", "11")
})
await page.goto("http://localhost:5173/")
await page.waitForTimeout(8000)
console.log("[url final]", page.url())
console.log("[title]", await page.title())
const texto = await page.evaluate(() => document.body.innerText.slice(0, 1500))
console.log("[body text]", texto)
await page.screenshot({ path: "/tmp/st4-debug.png", fullPage: true })
await browser.close()
