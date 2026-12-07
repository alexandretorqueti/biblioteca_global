# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: marketingglobal-responsive.spec.ts >> Marketing Global — st4 revisão responsiva e pt-BR >> fluxo-chave mobile-first: criar brief → aprovar → recusar sem zoom/scroll
- Location: apps/web/e2e/marketingglobal-responsive.spec.ts:249:3

# Error details

```
Test timeout of 30000ms exceeded.
```

```
Error: locator.click: Test timeout of 30000ms exceeded.
Call log:
  - waiting for getByRole('dialog').getByLabel('Objetivo')

```

# Page snapshot

```yaml
- generic [ref=e1]:
  - generic [ref=e2]:
    - generic [ref=e3]:
      - banner [ref=e4]:
        - generic [ref=e5]:
          - button [ref=e6] [cursor=pointer]
          - paragraph [ref=e10]: Briefs
          - generic [ref=e11]:
            - button [ref=e12] [cursor=pointer]
            - button [ref=e15] [cursor=pointer]
            - generic [ref=e19]: admin
      - main [ref=e20]:
        - generic [ref=e23]:
          - generic [ref=e24]:
            - generic [ref=e25]:
              - heading [level=5] [ref=e26]: Briefs
              - paragraph [ref=e27]: Briefs de criação — unidade de trabalho aprovada para geração
            - button [ref=e28] [cursor=pointer]: Novo brief
          - generic [ref=e32]:
            - generic [ref=e33]:
              - heading [level=6] [ref=e34]: Lista de briefs
              - generic [ref=e36]:
                - textbox [ref=e40]:
                  - /placeholder: Filtrar registros...
                - group
            - table [ref=e42]:
              - rowgroup [ref=e43]:
                - row [ref=e44]:
                  - columnheader [ref=e45]:
                    - button [ref=e46] [cursor=pointer]: ID
                  - columnheader [ref=e49]:
                    - button [ref=e50] [cursor=pointer]: Titulo
                  - columnheader [ref=e53]:
                    - button [ref=e54] [cursor=pointer]: Tema
                  - columnheader [ref=e57]:
                    - button [ref=e58] [cursor=pointer]: Objetivo
                  - columnheader [ref=e61]:
                    - button [ref=e62] [cursor=pointer]: Formato
                  - columnheader [ref=e65]:
                    - button [ref=e66] [cursor=pointer]: Campanha
                  - columnheader [ref=e69]:
                    - button [ref=e70] [cursor=pointer]: Canal
                  - columnheader [ref=e73]:
                    - button [ref=e74] [cursor=pointer]: Prazo
                  - columnheader [ref=e77]:
                    - button [ref=e78] [cursor=pointer]: Agente Id
                  - columnheader [ref=e81]:
                    - button [ref=e82] [cursor=pointer]: Modelo Overrides
                  - columnheader [ref=e85]:
                    - button [ref=e86] [cursor=pointer]: Status
                  - columnheader [ref=e89]:
                    - button [ref=e90] [cursor=pointer]: Observacoes
                  - columnheader [ref=e93]:
                    - button [ref=e94] [cursor=pointer]: Criado por
                  - columnheader [ref=e97]:
                    - button [ref=e98] [cursor=pointer]: Criado Em
                  - columnheader [ref=e101]: Ações
              - rowgroup [ref=e102]:
                - row [ref=e103]:
                  - cell [ref=e104]: "5"
                  - cell [ref=e105]: Brief 5 — 5 erros que queimam orçamento em campanhas faceless
                  - cell [ref=e106]: atendimento virtual
                  - cell [ref=e107]: atrair
                  - cell [ref=e108]: video_60s
                  - cell [ref=e109]: Lançamento Atendente Virtual
                  - cell [ref=e110]: Global — YouTube
                  - cell [ref=e111]: 2026-12-12
                  - cell [ref=e112]: Roteirista
                  - cell [ref=e113]
                  - cell [ref=e114]: em_producao
                  - cell [ref=e115]: Mostrar a demo real do produto (Manual §3b).
                  - cell [ref=e116]: alexandre
                  - cell [ref=e117]: 2026-12-06T18:00:00.000Z
                  - cell [ref=e118]:
                    - generic [ref=e119]:
                      - button [ref=e120] [cursor=pointer]: Editar
                      - button [ref=e124] [cursor=pointer]: Excluir
                - row [ref=e128]:
                  - cell [ref=e129]: "6"
                  - cell [ref=e130]: Brief 6 — como operar atendimento virtual 24/7 sem equipe própria e reduzir custo por contato
                  - cell [ref=e131]: orçamento de mídia
                  - cell [ref=e132]: educar
                  - cell [ref=e133]: short
                  - cell [ref=e134]: Funil Orgânico IA
                  - cell [ref=e135]: Global — Instagram
                  - cell [ref=e136]: 2026-12-10
                  - cell [ref=e137]: Designer
                  - cell [ref=e138]
                  - cell [ref=e139]: aprovado_geracao
                  - cell [ref=e140]: Ritmo seco, 30s.
                  - cell [ref=e141]: alexandre
                  - cell [ref=e142]: 2026-12-06T18:00:00.000Z
                  - cell [ref=e143]:
                    - generic [ref=e144]:
                      - button [ref=e145] [cursor=pointer]: Editar
                      - button [ref=e149] [cursor=pointer]: Excluir
                - row [ref=e153]:
                  - cell [ref=e154]: "7"
                  - cell [ref=e155]: Brief 7 — 5 erros que queimam orçamento em campanhas faceless
                  - cell [ref=e156]: prova social
                  - cell [ref=e157]: provar
                  - cell [ref=e158]: carrossel
                  - cell [ref=e159]: Prova Social Clientes
                  - cell [ref=e160]: Global — LinkedIn
                  - cell [ref=e161]: 2026-12-15
                  - cell [ref=e162]: Roteirista
                  - cell [ref=e163]
                  - cell [ref=e164]: rascunho
                  - cell [ref=e165]
                  - cell [ref=e166]: motor
                  - cell [ref=e167]: 2026-12-06T18:00:00.000Z
                  - cell [ref=e168]:
                    - generic [ref=e169]:
                      - button [ref=e170] [cursor=pointer]: Editar
                      - button [ref=e174] [cursor=pointer]: Excluir
                - row [ref=e178]:
                  - cell [ref=e179]: "8"
                  - cell [ref=e180]: Por que seu funil vaza contatos (e ninguém percebe)
                  - cell [ref=e181]: funil
                  - cell [ref=e182]: atrair
                  - cell [ref=e183]: video_30s
                  - cell [ref=e184]: Funil Orgânico IA
                  - cell [ref=e185]: Global — YouTube
                  - cell [ref=e186]: 2026-12-09
                  - cell [ref=e187]: Roteirista
                  - cell [ref=e188]
                  - cell [ref=e189]: concluido
                  - cell [ref=e190]
                  - cell [ref=e191]: alexandre
                  - cell [ref=e192]: 2026-12-06T18:00:00.000Z
                  - cell [ref=e193]:
                    - generic [ref=e194]:
                      - button [ref=e195] [cursor=pointer]: Editar
                      - button [ref=e199] [cursor=pointer]: Excluir
                - row [ref=e203]:
                  - cell [ref=e204]: "9"
                  - cell [ref=e205]: "Case: 3 clientes em 14 dias com esteira faceless"
                  - cell [ref=e206]: bastidores
                  - cell [ref=e207]: vender
                  - cell [ref=e208]: video_60s
                  - cell [ref=e209]: Lançamento Atendente Virtual
                  - cell [ref=e210]: Global — YouTube
                  - cell [ref=e211]: 2026-12-18
                  - cell [ref=e212]: Renderizador
                  - cell [ref=e213]
                  - cell [ref=e214]: cancelado
                  - cell [ref=e215]
                  - cell [ref=e216]: alexandre
                  - cell [ref=e217]: 2026-12-06T18:00:00.000Z
                  - cell [ref=e218]:
                    - generic [ref=e219]:
                      - button [ref=e220] [cursor=pointer]: Editar
                      - button [ref=e224] [cursor=pointer]: Excluir
            - generic [ref=e229]:
              - paragraph [ref=e230]: Registros por página
              - generic [ref=e231]:
                - combobox [ref=e232] [cursor=pointer]: "10"
                - textbox: "10"
              - paragraph [ref=e233]: 1–5 de 5
              - generic [ref=e234]:
                - button [disabled]
                - button [disabled]
    - button [ref=e235] [cursor=pointer]
  - dialog [ref=e239]:
    - heading "Novo brief Fechar formulário" [level=2] [ref=e240]:
      - generic [ref=e241]: Novo brief
      - button "Fechar formulário" [ref=e242] [cursor=pointer]
    - generic [ref=e248]:
      - generic [ref=e249]:
        - generic [ref=e251]:
          - generic [ref=e252]:
            - text: Título
            - generic [ref=e253]: "*"
          - generic [ref=e254]:
            - textbox "Título" [ref=e255]: Brief E2E responsivo — ciclo aprovação completo com título longo para estressar 375px
            - group:
              - generic: Título *
        - generic [ref=e257]:
          - generic [ref=e258]:
            - text: Tema
            - generic [ref=e259]: "*"
          - generic [ref=e260]:
            - textbox "Tema" [active] [ref=e261]: atendimento virtual
            - group:
              - generic: Tema *
        - generic [ref=e263]:
          - generic:
            - text: Objetivo
            - generic: "*"
          - generic [ref=e264]:
            - combobox [ref=e265] [cursor=pointer]
            - textbox
            - group:
              - generic: Objetivo *
        - generic [ref=e267]:
          - generic:
            - text: Formato
            - generic: "*"
          - generic [ref=e268]:
            - combobox [ref=e269] [cursor=pointer]
            - textbox
            - group:
              - generic: Formato *
        - generic [ref=e272]:
          - generic: Campanha
          - generic [ref=e273]:
            - combobox "Campanha" [ref=e274]
            - button "Open" [ref=e276] [cursor=pointer]
            - group:
              - generic: Campanha
          - paragraph [ref=e279]: Selecione a campanha vinculada
        - generic [ref=e282]:
          - generic: Canal
          - generic [ref=e283]:
            - combobox "Canal" [ref=e284]
            - button "Open" [ref=e286] [cursor=pointer]
            - group:
              - generic: Canal
          - paragraph [ref=e289]: Canal de destino pretendido
        - generic [ref=e291]:
          - generic: Prazo
          - group "Prazo" [ref=e292]:
            - generic [ref=e293]:
              - generic [ref=e294]:
                - spinbutton "Day" [ref=e295]: DD
                - text: /
              - generic [ref=e296]:
                - spinbutton "Month" [ref=e297]: MM
                - text: /
              - spinbutton "Year" [ref=e299]: YYYY
            - button "Choose date" [ref=e301] [cursor=pointer]
            - group:
              - generic: Prazo
            - textbox [ref=e304]
          - paragraph [ref=e305]: "Data mínima: hoje"
        - generic [ref=e308]:
          - generic: Agente
          - generic [ref=e309]:
            - combobox "Agente" [ref=e310]
            - button "Open" [ref=e312] [cursor=pointer]
            - group:
              - generic: Agente
          - paragraph [ref=e315]: Agente executor do brief
        - group [ref=e317]:
          - paragraph [ref=e318]: Substituições de modelo
          - generic [ref=e320]:
            - generic [ref=e321]:
              - img [ref=e322] [cursor=pointer]
              - generic [ref=e324]: "{"
              - generic [ref=e325]: 0 items
            - generic [ref=e326]: "}"
          - paragraph [ref=e328]: JSON com substituições de modelo/prompt para este brief
        - generic [ref=e330]:
          - generic: Observações
          - generic [ref=e331]:
            - textbox "Observações" [ref=e332]
            - group:
              - generic: Observações
        - generic [ref=e334]:
          - generic: Criado por
          - generic [ref=e335]:
            - textbox "Criado por" [ref=e336]
            - group:
              - generic: Criado por
      - generic [ref=e337]:
        - button "Cadastrar" [ref=e338] [cursor=pointer]
        - button "Cancelar" [ref=e339] [cursor=pointer]
```

# Test source

```ts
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
  190 |   ).toBeLessThanOrEqual(medida.clientWidth + 1)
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
> 265 |     await dialog.getByLabel("Objetivo").click()
      |                                         ^ Error: locator.click: Test timeout of 30000ms exceeded.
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
  291 | 
  292 |     // recusar: modal de recusa com comentário obrigatório
  293 |     await expect(page.getByTestId("botao-recusar-105")).toBeVisible()
  294 |     await page.getByTestId("botao-recusar-105").click()
  295 |     await expect(page.getByTestId("recusa-modal-titulo")).toBeVisible()
  296 |     await capturar(page, "fluxo-6-modal-recusa")
  297 |     await page.getByTestId("recusa-texto").fill("Narração fora do sincronismo — regenerar slide final.")
  298 |     await page.getByTestId("botao-confirmar-recusa").click()
  299 |     await expect(page.getByTestId("feedback-acao").last()).toBeVisible({ timeout: 15_000 })
  300 |     await capturar(page, "fluxo-7-recusada-feedback")
  301 |     assertSemOverflow(await medirOverflow(page), "aprovacao após recusar (mobile)")
  302 | 
  303 |     // peça original sai da fila de revisão; derivada rev+1 entra no fluxo
  304 |     await expect(page.getByTestId("cartao-peca-105")).toHaveCount(0, { timeout: 15_000 })
  305 | 
  306 |     const decorridoMs = Date.now() - inicio
  307 |     expect(decorridoMs, "ciclo completo deve ficar abaixo de 60s").toBeLessThan(60_000)
  308 |   })
  309 | 
  310 |   test("dashboard renderiza KPIs e orçamento nos dois viewports", async ({ page }) => {
  311 |     for (const viewport of [MOBILE, DESKTOP]) {
  312 |       const db = criarMockDb()
  313 |       await abrirApp(page, db, viewport)
  314 |       await navegar(page, TELAS[0])
  315 |       await esperarEstavel(page)
  316 |       await expect(page.getByText("Contatos gerados", { exact: false }).first()).toBeVisible()
  317 |       assertSemOverflow(await medirOverflow(page), `dashboard ${String(viewport.width)}px`)
  318 |       await capturar(page, `kpi-${String(viewport.width)}`)
  319 |     }
  320 |   })
  321 | })
  322 | 
```