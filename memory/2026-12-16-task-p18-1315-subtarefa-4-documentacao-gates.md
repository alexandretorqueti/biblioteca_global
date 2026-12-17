# 2026-12-16 — Busca automática de endereço por CEP (task-p18-1315) — Subtarefa 4: documentação e gates finais

## Escopo desta subtarefa

Atualizar a documentação do repositório descrevendo o mecanismo de auto-preenchimento
por CEP implementado nas subtarefas 1–3 e registrar a decisão. **Zero alteração de
código-fonte** nesta subtarefa.

## Documentação entregue

1. **`MANUAL_DESENVOLVIMENTO.md` §5.1** (nova subseção sob "Convenção de annotations"):
   - onde vive cada peça do mecanismo (api-client `cep-client.ts`; UI `cepLookup.ts`;
     `DynamicForm` props `cepLookup`/`cepFieldMapping`; `GeradorSistemaRuntime.cepLookup`;
     injeção em `apps/web/ProjectContext.tsx`);
   - como a injeção funciona (runtime → GeradorSistema → Cadastro → DynamicForm; sem
     `cepLookup` o comportamento anterior é idêntico — props opcionais, API pública preservada);
   - casos de borda: CEP incompleto não dispara; CEP inexistente/falha de rede = `null` sem
     lançar (campos seguem vazios/editáveis, submissão nunca bloqueada); sobrescrita em
     edição exige diálogo de confirmação; `numero`/`observacoes`/`complemento` intocáveis;
     dedupe por mesmo CEP; descarte de respostas fora de ordem por contador de versão;
     placeholder "+55" nunca conta como valor do usuário.
2. **`POC_DEFINICOES.md` §7.5** (nova subseção): resumo executivo do mecanismo com
   remissão ao manual (fonte detalhada única, sem duplicação).

## Decisões registradas

- **D1 — ViaCEP público, sem auth e sem backend da plataforma:** o CEP é dado público;
  consultar ViaCEP direto do browser evita expor segredo/rota nova e mantém o mecanismo
  genérico para qualquer projeto com campo `cep` (a config só expõe `mask/validator`).
- **D2 — UI continua sem HTTP (regra do monorepo):** a busca viaja por injeção de
  dependência (`cepLookup` no runtime), nunca por `fetch` dentro de `packages/ui`.
  Mesma regra já documentada no manual §3 e PoC §7.4.
- **D3 — Campos editáveis sempre:** qualquer falha (rede, CEP inexistente, 404) degrada
  para `null` e o formulário permanece utilizável manualmente; a submissão nunca é
  bloqueada pela busca.
- **D4 — Sobrescrita em edição exige confirmação:** campos já preenchidos (dados prévios
  de edição) nunca são sobrescritos silenciosamente; diálogo MUI decide. Em criação,
  preenche somente campos vazios.
- **D5 — Publication permanece suspensa** (decisão 15/08 do Alexandre); nada foi publicado.

## Gates executados (worktree task-p18-1315/2261/a1, 2026-12-16)

- `npm run test`: **exit 0** — 451 arquivos / 6748 passed / 18 skipped (inclui as specs
  `cep-client.spec.ts`, `DynamicForm.cep.test.tsx`, `cepLookup.test.ts`,
  `GeradorSistema.cep.test.tsx`).
- `npm run build`: **exit 0** (todos os workspaces; só aviso de chunk >500 kB, não-bloqueante).
- `git diff --check`: **exit 0**, limpo.
- `npm run typecheck`: **exit 2 — PRÉ-EXISTENTE, fora do escopo desta subtarefa**: único
  erro em `projects/nicapetshop/__tests__/nicapetshop-validacoes-recusa.functional.spec.ts:279`
  (`annotations.pet.idade?.min` — TS18048). Introduzido no commit `2dab0b5d` (macro-nicapetshop-9/S2),
  anterior à base desta tarefa; a tarefa p18-1315 não tocou em `projects/nicapetshop`
  (diff vazio). Correção conhecida: `annotations.pet?.idade` (mesma família do gate 2252).
  NÃO corrigido aqui: fora do escopo da subtarefa 4 e de outro projeto (regra de escopo).
- `npm run lint`: **exit 1 — 1544 problemas (1539 errors, 5 warnings), TODOS pré-existentes**
  (baseline `da649815~1` idêntico; os `any` em `ProjectContext.tsx:127` e
  `GeradorSistema.tsx:258/262/621` existem na base antes da tarefa; zero problemas nos
  arquivos criados/alterados pela tarefa: `cep-client.ts`, `cepLookup.ts`, specs novas).

## Lições

1. A especificação de produto (POC) e o manual divergem quando detalhes ficam só num
   lugar: manter o detalhe em um ponto (manual) e remissão no outro evita drift.
2. Documentar por camada (transporte → lógica pura → componente → injeção) espelha a
   arquitetura do monorepo e facilita auditoria linha-a-linha posterior.
