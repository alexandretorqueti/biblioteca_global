/**
 * E2E de revisão responsiva + pt-BR — Marketing Global (macro #11, st4).
 *
 * Cobre os dois viewports da subtarefa:
 *  - mobile 375×667 (iPhone SE) e desktop 1440×900 para as 11 telas do
 *    projeto, com screenshots de evidência em `evidencias/marketingglobal-responsive/`;
 *  - fluxo-chave mobile-first: criar brief → aprovar → recusar (ciclo completo
 *    sem zoom nem scroll horizontal, meta < 1 min);
 *  - asserção de ausência de scroll horizontal no documento;
 *  - asserção de alvo de toque ≥ 24×24 CSS px (WCAG 2.2 AA, SC target-size);
 *  - scan automático de strings de UI (scripts/scan-strings-ptbr.mjs).
 *
 * Sessão: seed de `bg.refreshToken`/`bg.projetoId` no localStorage (tokenStore
 * da SPA) + mock de TODO o tráfego `/api/**` via page.route — nenhum backend
 * real é necessário. Navegação entre telas pelo evento `bg:navigate` que o
 * GeradorSistema escuta (packages/ui/src/components/GeradorSistema.tsx).
 */

import { test, expect, type Page, type Route } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { criarMockDb, despachar, type MockDb } from "./marketingglobal-mock-api"
import { escanear } from "../../../scripts/scan-strings-ptbr.mjs"

const AQUI = path.dirname(fileURLToPath(import.meta.url))
const DIR_EVIDENCIAS = path.join(AQUI, "evidencias", "marketingglobal-responsive")
const MOBILE = { width: 375, height: 667 }
const DESKTOP = { width: 1440, height: 900 }

type Ancora = { testid?: string; texto?: string; css?: string }

interface Tela {
  rota: string
  nome: string
  ancora: Ancora
}

/** As 11 telas do escopo da st4 (paths do menu no config.ts do projeto). */
const TELAS: Tela[] = [
  { rota: "dashboard", nome: "01-dashboard", ancora: { testid: "dashboard-screen" } },
  { rota: "briefs", nome: "02-briefs", ancora: { texto: "Novo brief" } },
  { rota: "producao", nome: "03-producao", ancora: { testid: "producao-screen" } },
  { rota: "aprovacao", nome: "04-aprovacao", ancora: { testid: "tela-aprovacao" } },
  { rota: "agenda", nome: "05-agenda", ancora: { testid: "agenda-screen" } },
  { rota: "assets", nome: "06-biblioteca", ancora: { testid: "tela-biblioteca" } },
  { rota: "contas", nome: "07-contas", ancora: { testid: "tela-contas" } },
  { rota: "configuracoes", nome: "08-configuracoes", ancora: { texto: "Nova configuração" } },
  { rota: "agentes_config", nome: "09-agentes", ancora: { texto: "Novo agente" } },
  { rota: "provedores_modelos", nome: "10-provedores", ancora: { texto: "Novo provedor" } },
  { rota: "manual", nome: "11-manual", ancora: { testid: "manual-screen" } },
]

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function instalarMock(page: Page, db: MockDb) {
  // Só rotas de API (`/api/...`); predicado evita capturar módulos `/src/api/*` do Vite.
  await page.route((url) => url.pathname.startsWith("/api/"), async (route: Route) => {
    const req = route.request()
    const url = new URL(req.url())
    const pathname = url.pathname.replace(/^\/api/, "")
    let corpo: Record<string, unknown> | undefined
    try {
      corpo = req.postDataJSON() as Record<string, unknown> | undefined
    } catch {
      corpo = undefined
    }
    const resposta = despachar(db, req.method(), pathname, url, corpo)
    if (!resposta) {
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ message: `mock sem rota: ${req.method()} ${pathname}` }),
      })
    }
    return route.fulfill({
      status: resposta.status,
      contentType: "application/json",
      body: JSON.stringify(resposta.body),
    })
  })
}

async function abrirApp(page: Page, db: MockDb, viewport: { width: number; height: number }) {
  page.setViewportSize(viewport)
  await instalarMock(page, db)
  await page.addInitScript(() => {
    localStorage.setItem("bg.refreshToken", "e2e-refresh")
    localStorage.setItem("bg.projetoId", "11")
  })
  // /app em vez de /: o refresh→select-project assíncrono faria o
  // RootRedirect cair em /select antes do projeto estar definido; /app é a
  // rota final do sistema (RequireProject espera a hidratação).
  await page.goto("/app")
  // shell renderizada = projeto selecionado (o refresh→select-project é
  // assíncrono e pode cair em /select por um instante — clica para entrar).
  // card do projeto (CardActionArea com data-testid) OU botão "Acessar"
  // interno — ambos disparam selectProject; cobre hidratação lenta.
  const card = page.getByTestId("project-option-marketingglobal")
  const botao = page.getByRole("button", { name: "Acessar" })
  const emSelect = await card.isVisible({ timeout: 5_000 }).catch(() => false)
  if (emSelect) {
    await (await card.isVisible() ? card : botao).click({ timeout: 10_000 }).catch(async () => {
      await botao.click({ timeout: 10_000 })
    })
  } else {
    await expect(botao.first()).toBeVisible({ timeout: 20_000 })
    await botao.first().click()
  }
  // shell do sistema visível: drawer mobile fica keepMounted (oculto até
  // abrir) — a âncora estável é o <main> com o conteúdo da tela inicial.
  await expect(page.locator("main").first()).toBeVisible({ timeout: 20_000 })
}

async function navegar(page: Page, tela: Tela) {
  // O GeradorSistema do apps/web é não-controlado (sem react-router interno):
  // a navegação entre telas do menu usa o evento `bg:navigate` (contrato do
  // componente, packages/ui/src/components/GeradorSistema.tsx).
  await page.evaluate((rota: string) => {
    window.dispatchEvent(new CustomEvent("bg:navigate", { detail: { path: rota } }))
  }, tela.rota)
  const { testid, texto, css } = tela.ancora
  if (testid) await expect(page.getByTestId(testid).first()).toBeVisible({ timeout: 15_000 })
  else if (texto) await expect(page.getByText(texto, { exact: false }).first()).toBeVisible({ timeout: 15_000 })
  else if (css) await expect(page.locator(css).first()).toBeVisible({ timeout: 15_000 })
  // dá fôlego para dados assíncronos e reflow completarem
  await page.waitForTimeout(400)
}

interface MedidaOverflow {
  scrollWidth: number
  clientWidth: number
  piores: string[]
}

async function medirOverflow(page: Page): Promise<MedidaOverflow> {
  return page.evaluate(() => {
    const doc = document.documentElement
    const largura = doc.clientWidth
    const piores: string[] = []
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      if (rect.right > largura + 1 || rect.left < -1) {
        // ignora quem está dentro de um container com scroll horizontal próprio
        let no: HTMLElement | null = el as HTMLElement
        let emScroller = false
        while (no && no !== document.body) {
          const estilo = getComputedStyle(no)
          if (/auto|scroll/.test(estilo.overflowX)) {
            emScroller = true
            break
          }
          no = no.parentElement
        }
        if (emScroller) continue
        const classe = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className.slice(0, 60) : ""
        piores.push(`${el.tagName.toLowerCase()}.${classe} right=${Math.round(rect.right)}`)
        if (piores.length >= 6) break
      }
    }
    return { scrollWidth: doc.scrollWidth, clientWidth: largura, piores }
  })
}

async function esperarEstavel(page: Page) {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="carregando"]')
      return el === null
    },
    { timeout: 15_000 },
  )
  await expect
    .poll(async () => page.evaluate(() => document.fonts.status), { timeout: 10_000 })
    .toBe("loaded")
}

async function capturar(page: Page, nome: string) {
  fs.mkdirSync(DIR_EVIDENCIAS, { recursive: true })
  await page.screenshot({ path: path.join(DIR_EVIDENCIAS, `${nome}.png`), fullPage: true })
}

function assertSemOverflow(medida: MedidaOverflow, contexto: string) {
  expect(
    medida.scrollWidth,
    `scroll horizontal em ${contexto}: doc=${String(medida.scrollWidth)} janela=${String(medida.clientWidth)} piores=${medida.piores.join(" | ")}`,
  ).toBeLessThanOrEqual(medida.clientWidth + 1)
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

test.describe("Marketing Global — st4 revisão responsiva e pt-BR", () => {
  test("scan automático não encontra strings de UI fora do pt-BR", () => {
    const raizProjeto = path.resolve(AQUI, "..", "..", "..", "projects", "marketingglobal")
    const ocorrencias = escanear(raizProjeto)
    expect(
      ocorrencias.map((o) => `${o.arquivo}:${o.num} [${o.palavras.join(", ")}] "${o.texto}"`),
      "texto de UI não pt-BR",
    ).toEqual([])
  })

  for (const viewport of [
    { rotulo: "mobile", ...MOBILE },
    { rotulo: "desktop", ...DESKTOP },
  ] as const) {
    test.describe(`as 11 telas — ${viewport.rotulo} ${String(viewport.width)}×${String(viewport.height)}`, () => {
      for (const [indice, tela] of TELAS.entries()) {
        test(`${String(indice + 1).padStart(2, "0")} — ${tela.nome}`, async ({ page }) => {
          const db = criarMockDb()
          await abrirApp(page, db, viewport)
          await navegar(page, tela)
          await esperarEstavel(page)
          assertSemOverflow(await medirOverflow(page), `${tela.nome} (${viewport.rotulo})`)
          if (viewport.rotulo === "mobile") {
            // alvos de toque ≥ 24×24 (WCAG 2.2 AA) — ignora invisíveis e inline de texto
            const pequenos = await page.evaluate(() => {
              const alvos = Array.from(
                document.querySelectorAll<HTMLElement>(
                  'button, a, input[type="checkbox"], input[type="radio"], [role="button"], [role="checkbox"], [role="switch"]',
                ),
              )
              return alvos
                .filter((el) => {
                  const rect = el.getBoundingClientRect()
                  if (rect.width === 0 || rect.height === 0) return false
                  if (el.getAttribute("aria-hidden") === "true") return false
                  if (getComputedStyle(el).visibility === "hidden") return false
                  return rect.height < 24 || rect.width < 24
                })
                .slice(0, 8)
                .map(
                  (el) =>
                    `${el.tagName.toLowerCase()}[${String(el.getAttribute("data-testid") ?? el.textContent?.trim().slice(0, 24) ?? "")}] ${String(Math.round(el.getBoundingClientRect().width))}×${String(Math.round(el.getBoundingClientRect().height))}`,
                )
            })
            expect(pequenos, `alvos de toque < 24px em ${tela.nome}`).toEqual([])
          }
          await capturar(page, `${viewport.rotulo}-${tela.nome}`)
        })
      }
    })
  }

  test("fluxo-chave mobile-first: criar brief → aprovar → recusar sem zoom/scroll", async ({ page }) => {
    const db = criarMockDb()
    const inicio = Date.now()
    await abrirApp(page, db, MOBILE)

    // viewport correto p/ mobile (sem zoom forçado)
    const meta = await page.getAttribute('meta[name="viewport"]', "content")
    expect(meta ?? "", "meta viewport deve existir com width=device-width").toContain("width=device-width")

    // ---- criar brief --------------------------------------------------------
    await navegar(page, { rota: "briefs", nome: "briefs", ancora: { texto: "Novo brief" } })
    await page.getByRole("button", { name: /Novo brief/i }).click()
    const dialog = page.getByRole("dialog")
    await expect(dialog).toBeVisible()
    await dialog.getByLabel("Título").fill("Brief E2E responsivo — ciclo aprovação completo com título longo para estressar 375px")
    await dialog.getByLabel("Tema").fill("atendimento virtual")
    await dialog.getByLabel("Objetivo").click()
    await page.getByRole("option", { name: "Atrair", exact: true }).click()
    await dialog.getByLabel("Formato").click()
    await page.getByRole("option", { name: "Vídeo 60s", exact: true }).click()
    await capturar(page, "fluxo-1-novo-brief")
    await dialog.getByRole("button", { name: /Cadastrar/i }).click()
    await expect(
      page.getByRole("row", { name: /Brief E2E responsivo/ }).or(page.getByText("Brief E2E responsivo", { exact: false })).first(),
    ).toBeVisible({ timeout: 15_000 })
    assertSemOverflow(await medirOverflow(page), "briefs após criação (mobile)")
    await capturar(page, "fluxo-2-brief-criado")

    // ---- ciclo de aprovação --------------------------------------------------
    await navegar(page, { rota: "aprovacao", nome: "aprovacao", ancora: { testid: "tela-aprovacao" } })
    await esperarEstavel(page)
    await expect(page.getByTestId("cartao-peca-102")).toBeVisible()
    await capturar(page, "fluxo-3-aprovacao-lista")

    // aprovar: selecionar peça 102 e usar o botão de lote
    await page.getByTestId("checkbox-peca-102").click()
    await expect(page.getByTestId("botao-aprovar-selecionadas")).toBeEnabled()
    await capturar(page, "fluxo-4-peca-selecionada")
    await page.getByTestId("botao-aprovar-selecionadas").click()
    await expect(page.getByTestId("feedback-acao")).toBeVisible({ timeout: 15_000 })
    await capturar(page, "fluxo-5-aprovada-feedback")
    assertSemOverflow(await medirOverflow(page), "aprovacao após aprovar (mobile)")

    // recusar: modal de recusa com comentário obrigatório
    await expect(page.getByTestId("botao-recusar-105")).toBeVisible()
    await page.getByTestId("botao-recusar-105").click()
    await expect(page.getByTestId("recusa-modal-titulo")).toBeVisible()
    await capturar(page, "fluxo-6-modal-recusa")
    await page.getByTestId("recusa-texto").fill("Narração fora do sincronismo — regenerar slide final.")
    await page.getByTestId("botao-confirmar-recusa").click()
    await expect(page.getByTestId("feedback-acao").last()).toBeVisible({ timeout: 15_000 })
    await capturar(page, "fluxo-7-recusada-feedback")
    assertSemOverflow(await medirOverflow(page), "aprovacao após recusar (mobile)")

    // peça original sai da fila de revisão; derivada rev+1 entra no fluxo
    await expect(page.getByTestId("cartao-peca-105")).toHaveCount(0, { timeout: 15_000 })

    const decorridoMs = Date.now() - inicio
    expect(decorridoMs, "ciclo completo deve ficar abaixo de 60s").toBeLessThan(60_000)
  })

  test("manual — abas Telas/Fluxo de campanha alternam e renderizam (desktop)", async ({ page }) => {
    const db = criarMockDb()
    await abrirApp(page, db, DESKTOP)
    await navegar(page, TELAS[TELAS.length - 1])
    await esperarEstavel(page)

    const telaTab = page.getByRole("tab", { name: "Telas" })
    const fluxoTab = page.getByRole("tab", { name: "Fluxo de campanha" })
    await expect(telaTab).toBeVisible()
    await expect(fluxoTab).toBeVisible()
    await expect(telaTab).toHaveAttribute("aria-selected", "true")

    // aba padrão (Telas) — evidência do manual com as abas visíveis
    await capturar(page, "desktop-11-manual")

    // alternar para "Fluxo de campanha": painel troca e o conteúdo do fluxo renderiza
    await fluxoTab.click()
    await expect(fluxoTab).toHaveAttribute("aria-selected", "true")
    const painel = page.getByRole("tabpanel")
    await expect(painel).toBeVisible()
    await expect(painel.getByText("Da configuração ao retorno", { exact: false }).first()).toBeVisible({
      timeout: 10_000,
    })
    await expect(painel.getByText("Etapas do fluxo", { exact: false }).first()).toBeVisible()
    assertSemOverflow(await medirOverflow(page), "manual aba Fluxo de campanha (desktop)")
    await capturar(page, "desktop-11-manual-fluxo")

    // voltar para "Telas" sem quebrar
    await telaTab.click()
    await expect(page.getByTestId("manual-screen")).toBeVisible()
    await expect(page.getByRole("tabpanel").getByText("O fluxo, em sete passos", { exact: false }).first()).toBeVisible({
      timeout: 10_000,
    })
  })

  test("dashboard renderiza KPIs e orçamento nos dois viewports", async ({ page }) => {
    for (const viewport of [MOBILE, DESKTOP]) {
      const db = criarMockDb()
      await abrirApp(page, db, viewport)
      await navegar(page, TELAS[0])
      await esperarEstavel(page)
      await expect(page.getByText("Contatos gerados", { exact: false }).first()).toBeVisible()
      assertSemOverflow(await medirOverflow(page), `dashboard ${String(viewport.width)}px`)
      await capturar(page, `kpi-${String(viewport.width)}`)
    }
  })
})
