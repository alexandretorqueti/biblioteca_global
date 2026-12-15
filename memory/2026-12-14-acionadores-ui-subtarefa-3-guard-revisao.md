# 2026-12-14 — Acionadores de geração na UI (task acionadores-ui-geracao-20261214) — Subtarefa 3

## Confirmação do guard `solicitarNovaRevisao` (zero mudança de backend)

Evidência linha-a-linha em `apps/api/src/modules/orquestrador/geracao.service.ts`
(números na base desta task, commit `5a465479` + worktree):

| Linha | Código | Leitura |
| --- | --- | --- |
| 255 | `async solicitarNovaRevisao(args)` | delega a `solicitarNovaRevisaoInterna` + liga-worker (subtarefa 1) |
| 277 | `if (["fila", "gerando"].includes(origem.status)) throw …` | ÚNICO bloqueio de origem. `falho` **passa** — não há guard contra peça falho |
| 282 | `const rev = origem.rev + 1` | derivação de revisão (nunca sobrescreve) |
| 283 | `const instrucao = args.comentario?.trim()` | comentário **opcional** — sem `throw` quando ausente; `instrucao` indefinido ⇒ `prompt` indefinido ⇒ pipeline usa prompt padrão do brief ("retry sem alteração") |
| 284-290 | `prompt = args.prompt?.trim() \|\| (instrucao ? "Correção solicitada na recusa: ${instrucao}. …" : undefined)` | injeção de instrução **só quando há comentário** |

Controller (`geracao.controller.ts:184-213`): `comentario: textoOpcional(body?.comentario, …)`
— ausente no body vira `undefined`, sem validação obrigatória. `BodyRevisao` declara
`comentario?: unknown`. Ou seja: o "obrigatório" do comentário em recusa é guard do
FRONT (subtarefa 1, `podeRecusar`), não do backend — exatamente como a spec da task previu.

**Conclusão: NENHUM ajuste de guard foi necessário.** O botão "Regenerar" de peça
`falho` tem aterrissagem pronta no backend.

## Specs entregues (regressão (d))

`apps/api/src/modules/orquestrador/__tests__/geracao-e2e.spec.ts` (4 casos novos,
reaproveitando o harness real fila/worker/pipelines):

1. **Regenerar de `falho` sem comentário** via `POST /geracao/revisao` (controller real):
   rev+1 criada (`fila`, `pecaOrigemId` apontando para a origem), job `imagem` rev 2 em
   `fila`, prompt do job SEM "Correção solicitada na recusa", origem `falho`
   byte-a-byte intacta (snapshot deep-equal) e kanban com as duas revs.
2. **Guard inalterado**: origem `fila` e `gerando` continuam recusadas com os mesmos
   motivos (`está "fila"` / `está "gerando"`); origem de outro brief recusada
   (`não pertence ao brief`); zero writes nos três casos.
3. **Regressão aprovação/recusa (aprovada)**: `pronta→em_revisao→aprovada` pela máquina
   §10 ok; recusa de peça `aprovada` com comentário → rev+1 com instrução injetada no
   prompt do job; rev1 permanece `aprovada` com artefatos; storage imutável (a segunda
   gravação na mesma chave lançaria "storage imutável"). Obs: conteúdo idêntico do stub
   faz a biblioteca de assets deduplicar por hash — a rev2 pode apontar para o mesmo
   asset URL sem violar imutabilidade.
4. **Regressão recusa de `pronta` direta** (sem transição prévia, espelha `podeRecusar`
   da UI): rev+1 com instrução; origem preservada em `pronta`.

Cobertura vizinha (não duplicada aqui): recusa de `em_revisao` com comentário — UC-02
e2e neste mesmo arquivo; aprovação via HTTP `POST /fluxo/peca/transicao` (auditoria,
rollback, RBAC) — `apps/api/src/modules/fluxo/__tests__/fluxo-transicao.spec.ts:353+`.

## Validação

- `npx vitest run …/geracao-e2e.spec.ts` → 19/19 verdes (15 pré-existentes + 4 novos).
- `npm run build && npm run test` (suita completa do monorepo) — resultado registrado
  na resposta da subtarefa.
