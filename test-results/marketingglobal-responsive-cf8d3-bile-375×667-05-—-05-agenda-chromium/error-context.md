# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: marketingglobal-responsive.spec.ts >> Marketing Global — st4 revisão responsiva e pt-BR >> as 11 telas — mobile 375×667 >> 05 — 05-agenda
- Location: apps/web/e2e/marketingglobal-responsive.spec.ts:213:9

# Error details

```
Error: scroll horizontal em 05-agenda (mobile): doc=454 janela=375 piores=button.MuiButtonBase-root MuiButton-root MuiButton-contained MuiBut right=442 | span.MuiButton-icon MuiButton-startIcon MuiButton-iconSizeSmall c right=382 | svg. right=382 | path. right=380

expect(received).toBeLessThanOrEqual(expected)

Expected: <= 376
Received:    454
```

# Page snapshot

```yaml
- generic [active] [ref=e1]:
  - generic [ref=e2]:
    - generic [ref=e3]:
      - banner [ref=e4]:
        - generic [ref=e5]:
          - button "Abrir menu" [ref=e6] [cursor=pointer]
          - paragraph [ref=e10]: Agenda
          - generic [ref=e11]:
            - button "Alternar tema claro/escuro" [ref=e12] [cursor=pointer]
            - button "Sair" [ref=e15] [cursor=pointer]
            - generic [ref=e19]: admin
      - navigation "Navegação principal"
      - main [ref=e20]:
        - generic [ref=e23]:
          - generic [ref=e24]:
            - generic [ref=e25]:
              - heading "Agenda" [level=5] [ref=e26]
              - paragraph [ref=e27]: Janela fixa por canal · ManualPack · marcar publicado (UC-04)
            - generic [ref=e28]:
              - group "Visão do calendário" [ref=e29]:
                - button "Mês" [pressed] [ref=e30] [cursor=pointer]
                - button "Semana" [ref=e31] [cursor=pointer]
              - button "Período anterior" [ref=e32] [cursor=pointer]
              - button "Hoje" [ref=e35] [cursor=pointer]
              - button "Próximo período" [ref=e36] [cursor=pointer]
              - button [ref=e39] [cursor=pointer]
              - button [ref=e43] [cursor=pointer]
          - generic [ref=e48]:
            - text: Lote por canal — próxima janela
            - generic [ref=e49]:
              - 'button "Janela: 19:00" [ref=e50] [cursor=pointer]': Postar aprovado · Global — YouTube
              - 'button "Janela: 18:30" [ref=e54] [cursor=pointer]': Postar aprovado · Global — Instagram
              - 'button "Janela: 20:00" [ref=e58] [cursor=pointer]': Postar aprovado · Global — TikTok
              - button "Canal sem janela padrão" [ref=e62] [cursor=pointer]: Postar aprovado · Global — LinkedIn
          - generic [ref=e66]:
            - generic [ref=e67]: dom
            - generic [ref=e68]: seg
            - generic [ref=e69]: ter
            - generic [ref=e70]: qua
            - generic [ref=e71]: qui
            - generic [ref=e72]: sex
            - generic [ref=e73]: sáb
            - generic [ref=e74]: "29"
            - generic [ref=e75]: "30"
            - generic [ref=e76]: "1"
            - generic [ref=e77]: "2"
            - generic [ref=e78]: "3"
            - generic [ref=e79]: "4"
            - generic [ref=e80]:
              - text: "5"
              - generic [ref=e82]:
                - generic "Peça 108 · rev 1 · Global — YouTube · 05/12, 22:00" [ref=e83]: Peça 108 · rev 1 · Publicada
                - generic [ref=e85]: https://youtube.com/watch?v=mock1
            - generic [ref=e86]:
              - text: "6"
              - generic [ref=e88]:
                - generic "Peça 102 · rev 2 · Global — TikTok · 06/12, 23:00" [ref=e89]: Peça 102 · rev 2 · Falha de publicação
                - button "Baixar pack da publicação 604" [ref=e91] [cursor=pointer]
                - button "Marcar como publicada a publicação 604" [ref=e94] [cursor=pointer]
            - generic [ref=e97]:
              - text: "7"
              - generic [ref=e99]:
                - generic "Peça 109 · rev 1 · Global — YouTube · 07/12, 22:00" [ref=e100]: Peça 109 · rev 1 · Agendada
                - button "Reagendar publicação 601" [ref=e102] [cursor=pointer]
                - button "Baixar pack da publicação 601" [ref=e105] [cursor=pointer]
                - button "Marcar como publicada a publicação 601" [ref=e108] [cursor=pointer]
            - generic [ref=e111]:
              - text: "8"
              - generic [ref=e113]:
                - generic "Peça 101 · rev 1 · Global — Instagram · 08/12, 21:30" [ref=e114]: Peça 101 · rev 1 · Manual pendente
                - button "Baixar pack da publicação 603" [ref=e116] [cursor=pointer]
                - button "Marcar como publicada a publicação 603" [ref=e119] [cursor=pointer]
            - generic [ref=e122]: "9"
            - generic [ref=e123]: "10"
            - generic [ref=e124]: "11"
            - generic [ref=e125]: "12"
            - generic [ref=e126]: "13"
            - generic [ref=e127]: "14"
            - generic [ref=e128]: "15"
            - generic [ref=e129]: "16"
            - generic [ref=e130]: "17"
            - generic [ref=e131]: "18"
            - generic [ref=e132]: "19"
            - generic [ref=e133]: "20"
            - generic [ref=e134]: "21"
            - generic [ref=e135]: "22"
            - generic [ref=e136]: "23"
            - generic [ref=e137]: "24"
            - generic [ref=e138]: "25"
            - generic [ref=e139]: "26"
            - generic [ref=e140]: "27"
            - generic [ref=e141]: "28"
            - generic [ref=e142]: "29"
            - generic [ref=e143]: "30"
            - generic [ref=e144]: "31"
            - generic [ref=e145]: "1"
            - generic [ref=e146]: "2"
          - separator [ref=e147]
          - text: "Só peça aprovada agenda (barreira no servidor) · publicada é imutável · sem optimistic UI: 409 mantém o item no lugar com o motivo."
    - button "Abrir HelpDesk" [ref=e148] [cursor=pointer]
  - 'tooltip "Janela: 20:00" [ref=e150]'
```

# Test source

```ts
  90  |     localStorage.setItem("bg.refreshToken", "e2e-refresh")
  91  |     localStorage.setItem("bg.projetoId", "11")
  92  |   })
  93  |   // /app em vez de /: o refresh→select-project assíncrono faria o
  94  |   // RootRedirect cair em /select antes do projeto estar definido; /app é a
  95  |   // rota final do sistema (RequireProject espera a hidratação).
  96  |   await page.goto("/app")
  97  |   // shell renderizada = projeto selecionado (o refresh→select-project é
  98  |   // assíncrono e pode cair em /select por um instante — clica para entrar).
  99  |   // card do projeto (CardActionArea com data-testid) OU botão "Acessar"
  100 |   // interno — ambos disparam selectProject; cobre hidratação lenta.
  101 |   const card = page.getByTestId("project-option-marketingglobal")
  102 |   const botao = page.getByRole("button", { name: "Acessar" })
  103 |   const emSelect = await card.isVisible({ timeout: 5_000 }).catch(() => false)
  104 |   if (emSelect) {
  105 |     await (await card.isVisible() ? card : botao).click({ timeout: 10_000 }).catch(async () => {
  106 |       await botao.click({ timeout: 10_000 })
  107 |     })
  108 |   } else {
  109 |     await expect(botao.first()).toBeVisible({ timeout: 20_000 })
  110 |     await botao.first().click()
  111 |   }
  112 |   // shell do sistema visível: drawer mobile fica keepMounted (oculto até
  113 |   // abrir) — a âncora estável é o <main> com o conteúdo da tela inicial.
  114 |   await expect(page.locator("main").first()).toBeVisible({ timeout: 20_000 })
  115 | }
  116 | 
  117 | async function navegar(page: Page, tela: Tela) {
  118 |   // O GeradorSistema do apps/web é não-controlado (sem react-router interno):
  119 |   // a navegação entre telas do menu usa o evento `bg:navigate` (contrato do
  120 |   // componente, packages/ui/src/components/GeradorSistema.tsx).
  121 |   await page.evaluate((rota: string) => {
  122 |     window.dispatchEvent(new CustomEvent("bg:navigate", { detail: { path: rota } }))
  123 |   }, tela.rota)
  124 |   const { testid, texto, css } = tela.ancora
  125 |   if (testid) await expect(page.getByTestId(testid).first()).toBeVisible({ timeout: 15_000 })
  126 |   else if (texto) await expect(page.getByText(texto, { exact: false }).first()).toBeVisible({ timeout: 15_000 })
  127 |   else if (css) await expect(page.locator(css).first()).toBeVisible({ timeout: 15_000 })
  128 |   // dá fôlego para dados assíncronos e reflow completarem
  129 |   await page.waitForTimeout(400)
  130 | }
  131 | 
  132 | interface MedidaOverflow {
  133 |   scrollWidth: number
  134 |   clientWidth: number
  135 |   piores: string[]
  136 | }
  137 | 
  138 | async function medirOverflow(page: Page): Promise<MedidaOverflow> {
  139 |   return page.evaluate(() => {
  140 |     const doc = document.documentElement
  141 |     const largura = doc.clientWidth
  142 |     const piores: string[] = []
  143 |     for (const el of Array.from(document.querySelectorAll("body *"))) {
  144 |       const rect = el.getBoundingClientRect()
  145 |       if (rect.width === 0 || rect.height === 0) continue
  146 |       if (rect.right > largura + 1 || rect.left < -1) {
  147 |         // ignora quem está dentro de um container com scroll horizontal próprio
  148 |         let no: HTMLElement | null = el as HTMLElement
  149 |         let emScroller = false
  150 |         while (no && no !== document.body) {
  151 |           const estilo = getComputedStyle(no)
  152 |           if (/auto|scroll/.test(estilo.overflowX)) {
  153 |             emScroller = true
  154 |             break
  155 |           }
  156 |           no = no.parentElement
  157 |         }
  158 |         if (emScroller) continue
  159 |         const classe = typeof (el as HTMLElement).className === "string" ? (el as HTMLElement).className.slice(0, 60) : ""
  160 |         piores.push(`${el.tagName.toLowerCase()}.${classe} right=${Math.round(rect.right)}`)
  161 |         if (piores.length >= 6) break
  162 |       }
  163 |     }
  164 |     return { scrollWidth: doc.scrollWidth, clientWidth: largura, piores }
  165 |   })
  166 | }
  167 | 
  168 | async function esperarEstavel(page: Page) {
  169 |   await page.waitForFunction(
  170 |     () => {
  171 |       const el = document.querySelector('[data-testid="carregando"]')
  172 |       return el === null
  173 |     },
  174 |     { timeout: 15_000 },
  175 |   )
  176 |   await expect
  177 |     .poll(async () => page.evaluate(() => document.fonts.status), { timeout: 10_000 })
  178 |     .toBe("loaded")
  179 | }
  180 | 
  181 | async function capturar(page: Page, nome: string) {
  182 |   fs.mkdirSync(DIR_EVIDENCIAS, { recursive: true })
  183 |   await page.screenshot({ path: path.join(DIR_EVIDENCIAS, `${nome}.png`), fullPage: true })
  184 | }
  185 | 
  186 | function assertSemOverflow(medida: MedidaOverflow, contexto: string) {
  187 |   expect(
  188 |     medida.scrollWidth,
  189 |     `scroll horizontal em ${contexto}: doc=${String(medida.scrollWidth)} janela=${String(medida.clientWidth)} piores=${medida.piores.join(" | ")}`,
> 190 |   ).toBeLessThanOrEqual(medida.clientWidth + 1)
      |     ^ Error: scroll horizontal em 05-agenda (mobile): doc=454 janela=375 piores=button.MuiButtonBase-root MuiButton-root MuiButton-contained MuiBut right=442 | span.MuiButton-icon MuiButton-startIcon MuiButton-iconSizeSmall c right=382 | svg. right=382 | path. right=380
  191 | }
  192 | 
  193 | // ---------------------------------------------------------------------------
  194 | // Testes
  195 | // ---------------------------------------------------------------------------
  196 | 
  197 | test.describe("Marketing Global — st4 revisão responsiva e pt-BR", () => {
  198 |   test("scan automático não encontra strings de UI fora do pt-BR", () => {
  199 |     const raizProjeto = path.resolve(AQUI, "..", "..", "..", "projects", "marketingglobal")
  200 |     const ocorrencias = escanear(raizProjeto)
  201 |     expect(
  202 |       ocorrencias.map((o) => `${o.arquivo}:${o.num} [${o.palavras.join(", ")}] "${o.texto}"`),
  203 |       "texto de UI não pt-BR",
  204 |     ).toEqual([])
  205 |   })
  206 | 
  207 |   for (const viewport of [
  208 |     { rotulo: "mobile", ...MOBILE },
  209 |     { rotulo: "desktop", ...DESKTOP },
  210 |   ] as const) {
  211 |     test.describe(`as 11 telas — ${viewport.rotulo} ${String(viewport.width)}×${String(viewport.height)}`, () => {
  212 |       for (const [indice, tela] of TELAS.entries()) {
  213 |         test(`${String(indice + 1).padStart(2, "0")} — ${tela.nome}`, async ({ page }) => {
  214 |           const db = criarMockDb()
  215 |           await abrirApp(page, db, viewport)
  216 |           await navegar(page, tela)
  217 |           await esperarEstavel(page)
  218 |           assertSemOverflow(await medirOverflow(page), `${tela.nome} (${viewport.rotulo})`)
  219 |           if (viewport.rotulo === "mobile") {
  220 |             // alvos de toque ≥ 24×24 (WCAG 2.2 AA) — ignora invisíveis e inline de texto
  221 |             const pequenos = await page.evaluate(() => {
  222 |               const alvos = Array.from(
  223 |                 document.querySelectorAll<HTMLElement>(
  224 |                   'button, a, input[type="checkbox"], input[type="radio"], [role="button"], [role="checkbox"], [role="switch"]',
  225 |                 ),
  226 |               )
  227 |               return alvos
  228 |                 .filter((el) => {
  229 |                   const rect = el.getBoundingClientRect()
  230 |                   if (rect.width === 0 || rect.height === 0) return false
  231 |                   if (el.getAttribute("aria-hidden") === "true") return false
  232 |                   if (getComputedStyle(el).visibility === "hidden") return false
  233 |                   return rect.height < 24 || rect.width < 24
  234 |                 })
  235 |                 .slice(0, 8)
  236 |                 .map(
  237 |                   (el) =>
  238 |                     `${el.tagName.toLowerCase()}[${String(el.getAttribute("data-testid") ?? el.textContent?.trim().slice(0, 24) ?? "")}] ${String(Math.round(el.getBoundingClientRect().width))}×${String(Math.round(el.getBoundingClientRect().height))}`,
  239 |                 )
  240 |             })
  241 |             expect(pequenos, `alvos de toque < 24px em ${tela.nome}`).toEqual([])
  242 |           }
  243 |           await capturar(page, `${viewport.rotulo}-${tela.nome}`)
  244 |         })
  245 |       }
  246 |     })
  247 |   }
  248 | 
  249 |   test("fluxo-chave mobile-first: criar brief → aprovar → recusar sem zoom/scroll", async ({ page }) => {
  250 |     const db = criarMockDb()
  251 |     const inicio = Date.now()
  252 |     await abrirApp(page, db, MOBILE)
  253 | 
  254 |     // viewport correto p/ mobile (sem zoom forçado)
  255 |     const meta = await page.getAttribute('meta[name="viewport"]', "content")
  256 |     expect(meta ?? "", "meta viewport deve existir com width=device-width").toContain("width=device-width")
  257 | 
  258 |     // ---- criar brief --------------------------------------------------------
  259 |     await navegar(page, { rota: "briefs", nome: "briefs", ancora: { texto: "Novo brief" } })
  260 |     await page.getByRole("button", { name: /Novo brief/i }).click()
  261 |     const dialog = page.getByRole("dialog")
  262 |     await expect(dialog).toBeVisible()
  263 |     await dialog.getByLabel("Título").fill("Brief E2E responsivo — ciclo aprovação completo com título longo para estressar 375px")
  264 |     await dialog.getByLabel("Tema").fill("atendimento virtual")
  265 |     await dialog.getByLabel("Objetivo").click()
  266 |     await page.getByRole("option", { name: "Atrair", exact: true }).click()
  267 |     await dialog.getByLabel("Formato").click()
  268 |     await page.getByRole("option", { name: "Vídeo 60s", exact: true }).click()
  269 |     await capturar(page, "fluxo-1-novo-brief")
  270 |     await dialog.getByRole("button", { name: /Cadastrar/i }).click()
  271 |     await expect(
  272 |       page.getByRole("row", { name: /Brief E2E responsivo/ }).or(page.getByText("Brief E2E responsivo", { exact: false })).first(),
  273 |     ).toBeVisible({ timeout: 15_000 })
  274 |     assertSemOverflow(await medirOverflow(page), "briefs após criação (mobile)")
  275 |     await capturar(page, "fluxo-2-brief-criado")
  276 | 
  277 |     // ---- ciclo de aprovação --------------------------------------------------
  278 |     await navegar(page, { rota: "aprovacao", nome: "aprovacao", ancora: { testid: "tela-aprovacao" } })
  279 |     await esperarEstavel(page)
  280 |     await expect(page.getByTestId("cartao-peca-102")).toBeVisible()
  281 |     await capturar(page, "fluxo-3-aprovacao-lista")
  282 | 
  283 |     // aprovar: selecionar peça 102 e usar o botão de lote
  284 |     await page.getByTestId("checkbox-peca-102").click()
  285 |     await expect(page.getByTestId("botao-aprovar-selecionadas")).toBeEnabled()
  286 |     await capturar(page, "fluxo-4-peca-selecionada")
  287 |     await page.getByTestId("botao-aprovar-selecionadas").click()
  288 |     await expect(page.getByTestId("feedback-acao")).toBeVisible({ timeout: 15_000 })
  289 |     await capturar(page, "fluxo-5-aprovada-feedback")
  290 |     assertSemOverflow(await medirOverflow(page), "aprovacao após aprovar (mobile)")
```