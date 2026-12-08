import { chromium } from "playwright-core"
const { criarMockDb, despachar } = await import("../apps/web/e2e/marketingglobal-mock-api.ts")

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage({ viewport: { width: 375, height: 667 } })
page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 200)))

const db = criarMockDb()
await page.route((u) => u.pathname.startsWith("/api/"), (route) => {
  const req = route.request()
  const url = new URL(req.url())
  const pathname = url.pathname.replace(/^\/api/, "")
  let corpo
  try { corpo = req.postDataJSON() } catch { corpo = undefined }
  const r = despachar(db, req.method(), pathname, url, corpo)
  if (!r) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
  return route.fulfill({ status: r.status, contentType: "application/json", body: JSON.stringify(r.body) })
})
await page.addInitScript(() => {
  localStorage.setItem("bg.refreshToken", "e2e-refresh")
  localStorage.setItem("bg.projetoId", "11")
})
await page.goto("http://localhost:5173/app")
await page.waitForTimeout(100)
await page.getByTestId("project-option-marketingglobal").click().catch(() => {})
await page.locator("main").first().waitFor({ timeout: 20_000 })
await page.waitForTimeout(2000)
const mq = await page.evaluate(() => {
  const st = document.querySelector('style[data-emotion]') 
  const rules = []
  for (const sheet of document.styleSheets) {
    try {
      for (const r of sheet.cssRules) {
        if (r.cssText && r.cssText.includes("css-110keq2")) rules.push(r.cssText.slice(0, 200))
      }
    } catch {}
  }
  return { innerWidth: window.innerWidth, dpr: window.devicePixelRatio, rules: rules.slice(0,3) }
})
console.log(JSON.stringify(mq, null, 1))

await page.evaluate(() => {
  const doc = document.documentElement
  console.log("MM mq900:", matchMedia("(min-width:900px)").matches, "innerWidth:", innerWidth, "docW:", doc.clientWidth, "vw:", visualViewport?.width)
})
const maxc = await page.evaluate(() => {
  // measure max-content of each direct child of paper via probe clone
  const paper = document.querySelector('[data-testid="bloco-jobs-ativos"]')
  const out = []
  const probe = document.createElement("div")
  probe.style.cssText = "position:absolute;left:-99999px;top:0;width:max-content"
  document.body.appendChild(probe)
  for (const k of paper.children) {
    const c = k.cloneNode(true)
    probe.innerHTML = ""
    probe.appendChild(c)
    out.push(`${k.tagName} "${(k.textContent||"").trim().slice(0,30)}" maxc=${Math.round(c.getBoundingClientRect().width)}`)
  }
  // and deep: for the widest, break down
  probe.remove()
  return out
})
console.log("MAXC:", JSON.stringify(maxc, null, 1))
const culprit = await page.evaluate(() => {
  const paper = document.querySelector('[data-testid="bloco-jobs-ativos"]')
  const out = []
  paper.querySelectorAll("*").forEach((n) => {
    const sw = n.scrollWidth
    if (sw > 380) out.push(`${n.tagName}.${String(n.className).slice(0,30)} sw=${sw} cw=${n.clientWidth} disp=${getComputedStyle(n).display} "${(n.textContent||"").trim().slice(0,40)}"`)
  })
  return out.slice(0, 12)
})
console.log("CULPRIT:\n" + culprit.join("\n"))
const intrinsic = await page.evaluate(() => {
  const paper = document.querySelector('[data-testid="bloco-jobs-ativos"]')
  // clone em container de largura 0 para medir max-content real
  const probe = document.createElement("div")
  probe.style.cssText = "position:absolute;left:-99999px;top:0;width:max-content"
  const clone = paper.cloneNode(true)
  probe.appendChild(clone)
  document.body.appendChild(probe)
  const w = clone.getBoundingClientRect().width
  probe.remove()
  // e dentro do bloco, achar o filho com maior scrollWidth
  const kids = [...paper.children].map((k) => `${k.tagName} "${(k.textContent||"").trim().slice(0,25)}" sw=${k.scrollWidth} cw=${k.clientWidth}`)
  return { maxContent: w, kids }
})
console.log("INTRINSIC:", JSON.stringify(intrinsic, null, 1))
const forced = await page.evaluate(() => {
  const box = document.querySelector('[data-testid="bloco-jobs-ativos"]').parentElement
  box.style.width = "100%"
  box.style.maxWidth = "100%"
  const r1 = box.getBoundingClientRect().width
  box.style.width = ""
  box.style.maxWidth = ""
  // agora: forçar o stack a NÃO ter wrap e ver
  const stack = box.parentElement
  const prev = stack.style.flexWrap
  stack.style.flexWrap = "nowrap"
  const r2 = stack.getBoundingClientRect().width
  stack.style.flexWrap = prev
  return { boxForced100: r1, stackNowrap: r2, stackScroll: stack.scrollWidth }
})
console.log("FORCED:", JSON.stringify(forced))
const why = await page.evaluate(() => {
  const box = document.querySelector('[data-testid="bloco-jobs-ativos"]').parentElement
  const paper = box.firstElementChild
  // widest descendant by intrinsic (max-content) width
  let widest = null, widestW = 0
  paper.querySelectorAll("*").forEach((n) => {
    const clone = n.cloneNode(true)
    // measure via scrollWidth of a detached probe is unreliable; use offsetWidth of live node with width:auto
    if (n.scrollWidth > widestW && getComputedStyle(n).display !== "flex") { widest = n; widestW = n.scrollWidth }
  })
  const st = getComputedStyle(paper)
  return { paperW: paper.getBoundingClientRect().width, paperDisplay: st.display, paperFlexDir: st.flexDirection,
    widest: widest ? `${widest.tagName}.${String(widest.className).slice(0,30)} scrollW=${widestW} text="${(widest.textContent||"").trim().slice(0,50)}"` : null }
})
console.log("WHY:", JSON.stringify(why, null, 1))
const zoomInfo = await page.evaluate(() => {
  const b = document.body
  const st = getComputedStyle(b)
  return { bodyZoom: st.zoom, htmlZoom: getComputedStyle(document.documentElement).zoom,
    visualScale: window.visualViewport?.scale, bodyW: b.getBoundingClientRect().width,
    innerW: window.innerWidth, clientW: document.documentElement.clientWidth }
})
console.log("ZOOM:", JSON.stringify(zoomInfo))
const wrapInfo = await page.evaluate(() => {
  // find the widest intrinsic content: check each descendant's max-content contribution
  const bloco0 = document.querySelector('[data-testid="bloco-jobs-ativos"]')
  const stack = bloco0.parentElement.parentElement
  const out = []
  const walk = (n, depth) => {
    if (depth > 6) return
    for (const c of n.children) {
      const r = c.getBoundingClientRect()
      const st = getComputedStyle(c)
      out.push(`${" ".repeat(depth)}${c.tagName}.${String(c.className).slice(0,25)} w=${Math.round(r.width)} pos=${st.position} tr=${st.transform !== "none" ? st.transform.slice(0,40) : "-"} ml=${st.marginLeft} mr=${st.marginRight}`)
      walk(c, depth + 1)
    }
  }
  walk(stack, 0)
  return out.slice(0, 20)
})
console.log("TREE:\n" + wrapInfo.join("\n"))
const wrapInfo2 = await page.evaluate(() => {
  const bloco = document.querySelector('[data-testid="bloco-jobs-ativos"]')
  const box = bloco.parentElement // css-110keq2
  const stack = box.parentElement // css-1vm2pca
  const st = getComputedStyle(stack)
  const boxSt = getComputedStyle(box)
  const kids = [...stack.children].map((k) => { const r = k.getBoundingClientRect(); return `${k.tagName}.${String(k.className).slice(0,30)} w=${Math.round(r.width)} right=${Math.round(r.right)}` })
  return { stackW: stack.clientWidth, stackDisplay: st.display, stackDir: st.flexDirection, stackWrap: st.flexWrap,
    boxW: box.getBoundingClientRect().width, boxDisplay: boxSt.display, boxFlex: boxSt.flex, boxAlign: boxSt.alignSelf, boxMinW: boxSt.minWidth, kids }
})
console.log("WRAP:", JSON.stringify(wrapInfo2, null, 1))
const deep = await page.evaluate(() => {
  const bloco = document.querySelector('[data-testid="bloco-jobs-ativos"]')
  const out = []
  let el = bloco
  while (el && !el.hasAttribute("data-testid")) el = el.parentElement
  // walk the subtree and find elements whose scrollWidth > clientWidth
  bloco.querySelectorAll("*").forEach((n) => {
    if (n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX === "visible") {
      out.push(`${n.tagName.toLowerCase()}.${String(n.className).slice(0,40)} clientW=${n.clientWidth} scrollW=${n.scrollWidth} text="${(n.textContent||"").trim().slice(0,40)}"`)
    }
  })
  return out.slice(0, 10)
})
console.log("DEEP:\n" + deep.join("\n"))
const overflowKids = await page.evaluate(() => {
  const out = []
  for (const el of document.querySelectorAll("*")) {
    const st = getComputedStyle(el)
    if (st.whiteSpace !== "normal" && st.whiteSpace !== "normal ") continue
    const r = el.getBoundingClientRect()
    if (r.width === 0) continue
    // filho direto de algo com overflow visível cuja largura intrínseca estoura
    if (r.right > 376) {
      let no = el.parentElement, esc = false
      while (no && no !== document.body) {
        const p = getComputedStyle(no)
        if (/auto|scroll|hidden/.test(p.overflowX)) { esc = true; break }
        no = no.parentElement
      }
      if (!esc) out.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0,40)} "${(el.textContent||"").trim().slice(0,30)}" w=${Math.round(r.width)} scrollW=${el.scrollWidth}`)
    }
  }
  return out.slice(0, 15)
})
console.log("OVERFLOW-KIDS:\n" + overflowKids.join("\n"))
const parentStack = await page.evaluate(() => {
  const alvo = document.querySelector('[data-testid="bloco-jobs-ativos"]')
  const stack = alvo.parentElement.parentElement // Box css-110keq2 -> Stack
  const st = getComputedStyle(stack)
  const rules = []
  for (const sheet of document.styleSheets) {
    try { for (const r of sheet.cssRules) if (r.cssText && r.cssText.includes("css-1vm2pca")) rules.push(r.cssText.slice(0,150)) } catch {}
  }
  return { dir: st.flexDirection, wrap: st.flexWrap, cols: st.gridTemplateColumns, display: st.display, cls: String(stack.className), rules }
})
console.log(JSON.stringify(parentStack, null, 1))
const chain = await page.evaluate(() => {
  const out = []
  const alvo = document.querySelector('[data-testid="bloco-jobs-ativos"]')
  let el = alvo
  while (el && el !== document.documentElement) {
    const r = el.getBoundingClientRect()
    const st = getComputedStyle(el)
    out.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0,40)} w=${Math.round(r.width)} right=${Math.round(r.right)} display=${st.display} dir=${st.flexDirection} cols=${st.gridTemplateColumns}`)
    el = el.parentElement
  }
  return out
})
console.log(chain.join("\n"))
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
        `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)} right=${Math.round(r.right)} width=${Math.round(r.width)} minW=${st.minWidth} flex=${st.flex} ws=${st.whiteSpace} testid=${el.getAttribute("data-testid")}`,
      )
      if (out.length > 25) break
    }
  }
  return out
})
console.log(info.join("\n"))
await page.screenshot({ path: "/tmp/st4-dash-mobile.png", fullPage: true })
await browser.close()
