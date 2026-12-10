# Ingest de tarefas por token de serviço (task-p2-1267)

**Decisão aprovada pelo Alexandre em 2026-12-10:** IAs que precisam criar tarefa no
Motor passam a usar um **token de serviço** próprio — nunca o JWT de usuário nem o
`JWT_SECRET` (que jamais é distribuído às IAs). Padrão no estilo dos guards existentes
da plataforma (`ProvisionGuard` / `TenantIngestGuard`,
`apps/api/src/modules/provision/provision.guard.ts`).

## Autenticação

Todas as rotas abaixo exigem o header:

```
Authorization: Bearer <MOTOR_TASK_INGEST_TOKEN>
```

- O valor esperado vem do `EnvService` (variável de ambiente `MOTOR_TASK_INGEST_TOKEN`),
  comparado com `safeCompare` (tempo constante).
- **Variável não configurada → 503** em qualquer rota (a rota nunca fica aberta sem chave).
- Token ausente/inválido → **401**. O token nunca é logado nem ecoado em respostas.

## Rotas (prefixo global `/api`)

| Rota | Método | Função |
| --- | --- | --- |
| `/api/gerenteagentes/motor/tarefas` | POST | Cria tarefa no projeto gerenciado; idempotente por `external_id` |
| `/api/gerenteagentes/motor/tarefas/:externalId` | GET | Status calculado (somente leitura) |
| `/api/gerenteagentes/motor/como-criar-tarefa` | GET | Contrato JSON do fluxo (descoberta) |

### POST `/api/gerenteagentes/motor/tarefas`

Body: `{ managedProjectId, titulo, descricao?, tipo?, external_id?, autoStart?, funcionalidadeId? }`

- `managedProjectId` (obrigatório): id do projeto em `projetos_captados` (ativo, com agente
  vinculado). O controller resolve o tenant internamente e reusa as validações do
  `GerenteAgentesService.criarTarefa` — a tarefa nasce no pipeline igual às criadas pela UI.
- `titulo` obrigatório; `tipo` ∈ `desenvolvimento | automacao | verificacao` (default
  `desenvolvimento`); `external_id` ≤ 64 chars é a **chave de idempotência**;
  `autoStart` default `false` (iniciar é ação humana pela UI).
- Respostas: **201** `{ created: true, ...tarefa }` · **200** `{ created: false, ...tarefa }`
  quando o `external_id` já existia (não duplica) · **400** validação · **401/503** auth.
- Auditoria: ator registrado como `motor-ingest`.

### GET `/api/gerenteagentes/motor/tarefas/:externalId`

Somente leitura: `terminal_status` de `task_runtime_facts` + contagem de subtarefas por
status (`subtarefas_por_status`, `total_subtarefas`) + projeção simplificada de `status`.
**404** se o `external_id` não existe; **401/503** conforme auth.

### GET `/api/gerenteagentes/motor/como-criar-tarefa`

Devolve o contrato estático (mesmas rotas/campos/exemplos, com placeholders — nunca
contém segredo). **401/503** conforme auth.

## Limite do token (regra aprovada)

Este token **apenas cria e consulta tarefas**. Cancelar, deletar tarefa ou disparar
deploy continuam exclusivos do fluxo autenticado de usuário (UI). Não há rota de
cancel/delete/deploy montada neste guard.

## Infraestrutura

- `docker-compose.yml` (raiz), serviço `api`: `MOTOR_TASK_INGEST_TOKEN` interpolado do
  ambiente com default vazio (`${MOTOR_TASK_INGEST_TOKEN:-}`). Sem valor, as rotas ficam
  em 503 por design.
- `.env.example` (raiz): apenas placeholder (`DEFINA-EM-PRODUCAO`); o valor real vive só
  no `.env` do host e **nunca é versionado**.
- Deploy blue-green: `deploy.sh` e `projects/gerenteagentes/scripts/deploy-blue-green.sh`
  fazem `set -a; . ./.env; set +a` antes do `docker compose -p biblioteca-blue|green up`,
  então a mesma interpolação chega idêntica aos dois slots (validado em 2026-12-10 com
  simulação de interpolação do compose para os dois projects).
- Nota de gap conhecido: `TENANT_INGEST_TOKEN` não está no compose (não copiado aqui);
  esta variável nova chega de fato ao container da api nos dois slots.

## Código de referência

- Guard: `projects/gerenteagentes/api/motor-ingest.guard.ts` (`MotorTaskIngestGuard`)
- Controller: `projects/gerenteagentes/api/motor-ingest.controller.ts`
- Service (idempotência/status): `projects/gerenteagentes/api/gerenteagentes.service.ts`
- Env: `apps/api/src/config/env.service.ts` → getter `motorTaskIngestToken` (null quando ausente)
- Testes: `apps/api/__tests__/motor-ingest.*.spec.ts`,
  `projects/gerenteagentes/api/__tests__/*ingest*`
