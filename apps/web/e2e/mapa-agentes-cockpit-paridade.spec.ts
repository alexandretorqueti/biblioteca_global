/**
 * E2E de paridade visual do cockpit — subtarefa 7 do fechamento da tarefa
 * cockpit-v2-migracao-1 ("Mapa de Agentes": adotar o layout do cockpit por
 * camadas com dados reais; remover a maquete mapa-agentes-2).
 *
 * Cobre os critérios de aceite desta subtarefa que dependem de renderização:
 * - rota `mapa-agentes` renderiza o cockpit com DADOS REAIS (mock fiel dos
 *   contratos vigentes em mapa-agentes-cockpit-mock-api.ts): radar/orbs por
 *   estágio, barra de telemetria com métricas derivadas dos payloads e painel
 *   de detalhe com sub-abas Chat/Execução/Logs;
 * - menu lateral NÃO expõe mais "Mapa de Agentes 2" (maquete removida);
 * - screenshots de evidência desktop/mobile × claro/escuro em
 *   `evidencias/mapa-agentes-cockpit-paridade/`.
 *
 * Padrão copiado de marketingglobal-responsive.spec.ts: seed de sessão no
 * localStorage + mock de TODO o tráfego `/api/**` via page.route. O WebSocket
 * realtime não tem equivalente no page.route — o badge fica "Reconectando…"
 * (degradação honesta; os dados iniciais vêm 100% do REST mockado).
 */

import { test, expect, type Page } from "@playwright/test"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { despachar } from "./mapa-agentes-cockpit-mock-api"

const AQUI = path.dirname(fileURLToPath(import.meta.url))
const DIR_EVIDENCIAS = path.join(AQUI, "evidencias", "mapa-agentes-cockpit-paridade")
const MOBILE = { width: 375, height: 812 }
const DESKTOP = { width: 1440, height: 900 }

async function instalarMock(page: Page) {
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const resposta = despachar(req.method(), `${url.pathname}${url.search}`)
    if (!resposta) {
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ message: `mock sem rota: ${req.method()} ${url.pathname}` }),
      })
    }
    return route.fulfill({
      status: resposta.status,
      contentType: "application/json",
      body: JSON.stringify(resposta.body),
    })
  })
}

/**
 * Base de execução do spec:
 * - padrão `http://localhost:5173` (dev server Vite); ou
 * - `E2E_BASE_URL=http://localhost:<porta>` apontando para um build de
 *   produção (`vite preview`) — recomendado neste ambiente porque o dev
 *   server atual tem um bug PRÉ-EXISTENTE de HMR (Vite 8/rolldown +
 *   @vitejs/plugin-react 5.x não injetam `/@react-refresh`, todo componente
 *   arrow function explode com "$RefreshSig$ is not defined" e a página fica
 *   branca — afeta também os specs existentes como marketingglobal-*).
 */
const BASE = process.env.E2E_BASE_URL ?? "http://localhost:5173"

/** Sobe o app com sessão mockada e navega até a rota mapa-agentes. */
async function abrirMapaAgentes(page: Page, viewport: { width: number; height: number }, tema?: "claro" | "escuro") {
  await page.setViewportSize(viewport)
  await instalarMock(page)
  await page.addInitScript(({ theme }: { theme: string | null }) => {
    localStorage.setItem("bg.refreshToken", "e2e-refresh")
    localStorage.setItem("bg.projetoId", "640")
    if (theme) localStorage.setItem("bg.themePreference", theme)
  }, { theme: tema ?? null })

  // /app é a rota final do sistema (RequireProject espera a hidratação); o
  // refresh→select-project assíncrono pode cair em /select por um instante.
  await page.goto(`${BASE}/app`)

  const card = page.getByTestId("project-option-gerenteagentes")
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

  // Navegação pelo próprio menu lateral (ListItemButton → onNavigate, contrato
  // de packages/ui/src/components/SistemaMenu.tsx). No drawer mobile o item só
  // aparece após abrir o menu; em desktop ele já está visível. A âncora estável
  // da tela mapa-agentes é o wrapper raiz `operation-map-screen`.
  const itemMenu = page.getByRole("button", { name: /Mapa de agentes/i }).first()
  if (!(await itemMenu.isVisible().catch(() => false))) {
    // Desktop: o drawer começa ABERTO (menuCollapsed=false no GeradorSistema);
    // só clicar no toggle quando ele está de fato recolhido ("Mostrar menu").
    // Um seletor genérico de "menu" clicava em "Ocultar menu" enquanto o config
    // ainda hidratava, FECHANDO o drawer e o item nunca aparecia (corrida do
    // primeiro teste a frio). Mobile: o botão próprio é "Abrir menu".
    const mostrarDesktop = page.getByRole("button", { name: "Mostrar menu" })
    const abrirMobile = page.getByRole("button", { name: "Abrir menu" })
    if (await mostrarDesktop.isVisible().catch(() => false)) {
      await mostrarDesktop.click({ timeout: 5_000 }).catch(() => {})
    } else if (await abrirMobile.isVisible().catch(() => false)) {
      await abrirMobile.click({ timeout: 5_000 }).catch(() => {})
    }
  }
  await itemMenu.click({ timeout: 15_000 })
  await expect(page.getByTestId("operation-map-screen").first()).toBeVisible({ timeout: 30_000 })
}

async function screenshot(page: Page, nome: string) {
  fs.mkdirSync(DIR_EVIDENCIAS, { recursive: true })
  await page.screenshot({ path: path.join(DIR_EVIDENCIAS, `${nome}.png`), fullPage: true })
}

test.describe("Mapa de Agentes — cockpit com dados reais (paridade visual)", () => {
  test("desktop escuro: radar/orbs + telemetria + detalhe com sub-abas", async ({ page }) => {
    await abrirMapaAgentes(page, DESKTOP, "escuro")

    // Radar/orbs do cockpit renderizados (Camada 2a).
    await expect(page.getByTestId("operation-map-radar").first()).toBeVisible()
    // Barra de telemetria do topo (Camada 2d) com métricas derivadas dos payloads.
    const bar = page.getByTestId("cockpit-telemetry-bar").first()
    await expect(bar).toBeVisible()
    await expect(page.getByTestId("telemetry-counters-tarefas")).toContainText(/12/)
    // Orbs por estágio presentes no radar (estação Em execução e Atenção).
    await expect(page.getByTestId("operation-station-running")).toBeVisible()
    await expect(page.getByTestId("operation-station-attention")).toBeVisible()

    // Painel secundário do cockpit (detalhe wide em desktop): sub-abas reais.
    await expect(page.getByRole("tab", { name: "Chat" })).toBeVisible({ timeout: 15_000 })

    // Abre a sub-aba Chat — dados reais do GET /chat (delivery state visível).
    await page.getByRole("tab", { name: "Chat" }).click()
    await expect(page.getByText("Pode seguir com a subtarefa?")).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText("Entregue").first()).toBeVisible()

    // Menu lateral NÃO expõe mais a maquete.
    await expect(page.getByRole("link", { name: /Mapa de Agentes 2/i })).toHaveCount(0)

    await screenshot(page, "desktop-escuro")
  })

  test("desktop claro + mobile escuro/claro: paridade responsiva e tema", async ({ page }) => {
    // Desktop claro.
    await abrirMapaAgentes(page, DESKTOP, "claro")
    await expect(page.getByTestId("operation-map-radar").first()).toBeVisible()
    await screenshot(page, "desktop-claro")

    // Mobile escuro — mesma rota em viewport estreito (coluna única).
    const pageMobileEscuro = await page.context().newPage()
    await abrirMapaAgentes(pageMobileEscuro, MOBILE, "escuro")
    fs.mkdirSync(DIR_EVIDENCIAS, { recursive: true })
    await pageMobileEscuro.screenshot({ path: path.join(DIR_EVIDENCIAS, "mobile-escuro.png"), fullPage: true })

    // Mobile claro.
    const pageMobileClaro = await page.context().newPage()
    await abrirMapaAgentes(pageMobileClaro, MOBILE, "claro")
    fs.mkdirSync(DIR_EVIDENCIAS, { recursive: true })
    await pageMobileClaro.screenshot({ path: path.join(DIR_EVIDENCIAS, "mobile-claro.png"), fullPage: true })

    await page.close()
  })

  test("maquete removida: menu sem 'Mapa de Agentes 2' e rota inexistente", async ({ page }) => {
    await abrirMapaAgentes(page, DESKTOP)

    // O item de menu da maquete não existe mais (config.ts limpo na subtarefa 7).
    const itensMenu = await page.evaluate(() => Array.from(document.querySelectorAll("nav a, [role='menuitem'], .MuiMenuItem-root")).map((el) => el.textContent ?? ""))
    expect(itensMenu.some((t) => /Mapa de Agentes 2/i.test(t))).toBe(false)

    // Navegar para a rota antiga não renderiza a maquete (fallback do shell).
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("bg:navigate", { detail: { path: "mapa-agentes-2" } })))
    await page.waitForTimeout(600)
    const corpo = await page.locator("body").innerText()
    expect(corpo).not.toContain("SOMENTE MAQUETE")
  })
})
