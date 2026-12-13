# Tarefa 1269 — Subtarefa 7 (S7): Validação integrada E2E da jornada de cupons

**Data:** 2026-12-12 · **Branch de trabalho:** `motor-v3-work/subtask-task-p16-1269-2134-a1` (worktree 2134/a1)
**Escopo:** suíte funcional E2E real (Nest + MySQL `projeto_<id>`, PSP forjado) cobrindo TODA a matriz C9 + gates do monorepo.

## O que foi feito

### 1. Suíte E2E nova
`apps/api/src/modules/vitrine-publica/__tests__/vitrine-cupons-jornada.functional.spec.ts` — 12 casos sequenciais (`cupons-1..12`), Nest bootado com `AppModule` + overrides (gateway de billing forjado em memória, transporte do console/bridge forjados, `rawBody: true` para o webhook), MySQL REAL no database físico `projeto_<id>` do token. Nenhuma chamada de rede sai do processo. Relógio falso DETERMINÍSTICO sem fake timers (datas passadas/futuras nos stubs e seeds — `vi.setSystemTime` quebraria a subida assíncrona Nest/mysql2).

Cobertura da matriz C9 (requisito → caso):

| Item C9 | Caso | Prova principal |
|---|---|---|
| (a) matriz de desconto: setup 100%+mensalidade parcial | cupons-6 (PARC) | cobra só o resto; plano `[0, 24.000]` |
| (a) mensalidade 100% duração < ciclo (anual 6×metade) | cupons-3 | `plano_precos_meses` 12 linhas: 6×15.000 + 6×30.000 |
| (a) expirado / inativo / inválido | cupons-2 | enum `motivo` exato, pedido segue criado |
| (a) esgotado (max_usos) | cupons-7 | 2º pedido sem desconto, `motivo=esgotado` |
| (a) auto-cupom (e-mail e usuario_id) | cupons-2, cupons-8 | `motivo=auto_cupom` na criação; vínculo tardio ⇒ 403 no checkout |
| (b) parcela TOTAL zero pula PSP | cupons-6 | spy do gateway: zero chamadas; venda `pago` origem `cupom`; worker kickado |
| (c) plano persistido + snapshot congelado no uso | cupons-3, cupons-4 | edição posterior do cupom NÃO altera o uso antigo; venda nova usa regras novas |
| (d) vesting 30d default + env configurável | cupons-5, cupons-9 | `liberado_em = venda+30d`; `VITRINE_CUPOM_VESTING_DIAS=5` ⇒ +5d |
| (e) estorno remove crédito (webhook refund E ação admin); redelivery idempotente | cupons-9, cupons-10 | créditos `cancelado`; redelivery não recria; estorno repetido não re-cancela |
| (f) resgate pendente→aprovado→pago com comprovante (assets) visível ao dono | cupons-11 | fila admin, aprovadoPor do TOKEN, histórico com valor/data/status/comprovante |
| (f) resgate > saldo; corrida; recusado não debita | cupons-11 | 2×1.500 simultâneos ⇒ exatamente 1 aprovado (FOR UPDATE); recusa devolve saldo |
| (g) contrato strict + identidade do token + isolamento | cupons-1,2,10,11,12 | chaves extras ⇒ 400; payload forjado (`operadorId`) ignorado; dono B não lê cupom de A; admin de OUTRO projeto barrado; `DATABASE()` ≠ core |

### 2. Dois defeitos REAIS de produto encontrados e corrigidos pelo E2E

1. **`validade` ISO → HTTP 500 no CRUD de cupons** (`apps/api/src/modules/crud/escopo/vitrine-ia.escopo.ts`): a coluna `datetime` do Drizzle exige instância `Date`; o CRUD genérico repassava a string ISO do contrato direto ao INSERT (`value.toISOString is not a function` em `MySqlDateTime.mapToDriverValue`). Correção: conversão string→Date no hook `transformarPreGravacao` do ramo `cupons` (data inválida passa intacta para o Zod/erro do banco já filtrados no contrato). Cobre create e update (ambos passam pelo hook). Os unit specs da st5 não pegaram porque usavam `Date` no fake.

2. **Superfície `vitrine/admin/*` de cupons acessível a admin de OUTRO projeto** (C8 violado): `ProjectScopeGuard` valida apenas o vínculo usuário↔projeto do token; os services de cupons/estorno resolvem o database server-side no projeto da vitrine (`VitrinePublicaService.obterDbProjeto`). Resultado: admin de outro projeto logado recebia **200 com a fila de resgates da vitrine**. Correção no padrão canônico da pricing-ssot R3 (`garantirProjetoVitrine` em `vitrine-planos-admin`): guard novo `apps/api/src/modules/vitrine-publica/vitrine-admin-projeto.guard.ts` (`VitrineAdminProjetoGuard`) — exige `authClaims.projetoId` (claim do TOKEN, nunca do payload) igual ao id do projeto da vitrine resolvido no core; aplicada em `vitrine-cupons-admin.controller.ts` e `vitrine-cupons-estorno.controller.ts`. A sentinela de guards da st5 (`vitrine-cupons-admin.spec.ts › stack de guards completa`) foi atualizada para a stack de 4 guards com o motivo documentado; o teste «controller público sem guards» permanece intacto. O E2E (cupons-12) prova o 403.

### 3. Correção de baseline (fora do escopo vitrine, necessária para o gate raiz verde)
`projects/gerenteagentes/api/__tests__/motor-ingest.controller.read-routes.spec.ts`: o contrato do ingest ganhou o campo `urgente` (commit 3b6c2f82 «modo urgente») e a spec ainda esperava 7 chaves. Hunk canônico aplicado exatamente como no commit 1d7078ff («baseline verde task-p17-1276») — lista passa a 8 chaves. (Pré-existente na base deste worktree; documentado em memória 2026-12-12 b5298.)

## Comportamentos confirmados (contrato vigente, não defeitos)
- Transição de resgate em estado inesperado ⇒ **409 Conflict** (`ConflictException` da máquina de estados da st5), não 400; 400 fica reservado ao contrato strict/paginação.
- `planoPrecosMeses` é persistido no **checkout** (momento da cobrança), não na criação do pedido — assertivos posicionados depois do checkout.
- Saldo derivado: `total = créditos ativos − resgates {pendente,aprovado,pago}`; `recusado` NÃO debita (clamp a 0 com warn log).
- Assets: `url`/`hash`/`origem` são campos de FLUXO — o endpoint CRUD os rejeita por design; o E2E semeia a linha do comprovante via insert direto no database do projeto.
- Checkout POST responde **201**; rotas admin de transição/estorno respondem **200** (`@HttpCode` explícito).

## Como verificar

```bash
# container autoritativo dos gates (stack GREEN): biblioteca-green-api-1 (node v22.23.5)
ssh serveria 'docker exec biblioteca-green-api-1 bash -lc \
  "cd /data/workspace/projects/agentes/gerenteagentes/worktrees/task-p16-1269/2134/a1 && \
   set -a && . /data/workspace/projects/codigofonte/biblioteca-global/.env && set +a && \
   npx vitest run --config <config-tmp-da-suíte> "'
# Obs.: a spec é `*.functional.spec.ts` → EXCLUÍDA do `npm test` raiz por design.
# Execução local: config vitest temporária na RAIZ do worktree (include único da spec,
# environment node, maxWorkers 1). Criada e REMOVIDA nesta entrega (lição b5296/st10).
```

### Resultados dos gates (todos em 2026-12-12, no container green)

| Gate | Resultado |
|---|---|
| E2E da jornada (config tmp, run9) | **12/12 passed, EXIT 0** (`/tmp/cupons-run9.log`) |
| Suíte raiz completa (`npm test`) | **405 arquivos · 6377 passed · 6 skipped · 0 falhas · EXIT 0** (`/tmp/cupons-gate-test2.log`) |
| `npm run typecheck` | **36 erros == baseline**; listas ordenadas idênticas antes/depois das edições (`diff tc-lista-B tc-lista-C` vazio); **interseção com arquivos tocados VAZIA** |
| `tsc -p database` | **EXIT 0** |
| eslint nos 7 arquivos tocados | **EXIT 0** (0 erros, 0 warnings) |
| `npm run build` | **EXIT 0** |
| `git diff --check` | limpo |

## Arquivos alterados
- **NOVO** `apps/api/src/modules/vitrine-publica/__tests__/vitrine-cupons-jornada.functional.spec.ts` (E2E, 12 casos)
- **NOVO** `apps/api/src/modules/vitrine-publica/vitrine-admin-projeto.guard.ts` (guard C8)
- `apps/api/src/modules/crud/escopo/vitrine-ia.escopo.ts` (fix `validade` string→Date)
- `apps/api/src/modules/vitrine-publica/vitrine-cupons-admin.controller.ts` (+guard)
- `apps/api/src/modules/vitrine-publica/vitrine-cupons-estorno.controller.ts` (+guard)
- `apps/api/src/modules/vitrine-publica/__tests__/vitrine-cupons-admin.spec.ts` (sentinela de guards: stack 4, motivo)
- `projects/gerenteagentes/api/__tests__/motor-ingest.controller.read-routes.spec.ts` (baseline `urgente`, hunk 1d7078ff)
- este documento

## Limitações honestas
- O E2E exercita a UI do GeradorSistema apenas via contratos (as telas da st6 são validadas pelos specs jsdom próprios); sem browser real (policy localhost do tool OpenClaw — mesma limitação documentada na 1266/st5).
- PSP/bridge/forjados em memória (padrão das specs funcionais da vitrine): nenhum contato de rede com Mercado Pago — a assinatura do webhook é gerada com a mesma deriving-key do serviço.
- `npm run typecheck` global segue com os 36 erros de baseline (specs `vitrine-pedidos.*`, `audit-log-imutabilidade`, `marketingglobal-escopo`), todos fora dos arquivos tocados aqui — mesma contagem/interseção exigida como gate.
