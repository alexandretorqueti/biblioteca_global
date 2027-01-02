# Contratos de API — Gerente Agentes

**Versão:** 1.7 (2027-01-01)
**Base URL:** `/api/gerenteagentes` (API da plataforma)
**Auth:** JWT de usuário autenticado (escopo do projeto via token)

> **Nota v1.7 (2027-01-01):** adicionado o campo **aditivo** `awaitingUrgentTask`
> em `tarefas-com-status` (por tarefa) e no `task` do `motor-detail` (§3.4) —
> motivo "aguardando tarefa urgente" derivado no motor (lock `urgente-*` vivo ×
> retenção por dreno no by-status), para o badge do Mapa de agentes explicar por
> que uma tarefa despausada não anda (task-p2-1450 caso 1420, subtarefa 2/2622).

> **Nota v1.6 (2026-12-30):** adicionada a [§11 Calibração da Revisão de Plano](#11-calibração-da-revisão-de-plano) —
> GET `relatorios/calibracao-revisao-plano` (contadores por período sobre
> `task_plan_reviews`: totais/percentuais por veredito, distribuição de tipos de
> mudança, duração média, quebra por modelo; filtros `dias` OU `desde`/`ate`) e o
> campo **aditivo** `task.planReview` no `motor-detail` (§3.4) para o badge
> "plano revisado (n→m)" / "revisão pulada" no Mapa de agentes
> (funcionalidade 9 — revisao-de-plano-analista, task-p2-1402/2499).

> **Nota v1.5 (2026-12-07):** adicionadas a [§8.9](#89-desvincular-tarefa-do-bloco) e a
> [§8.10](#810-excluir-funcionalidade) (task-p2-1229) — DELETE
> `funcionalidades/:id/tarefas/:taskId/vincular` (desvínculo de UMA tarefa do bloco,
> espelho do §8.3) e DELETE `funcionalidades/:id` (exclusão física da
> funcionalidade, com motivos canônicos `funcionalidade_tem_tarefas` /
> `ambiente_teste_ativo`). O shape de `tarefas_vinculadas` (§8.2) ganhou o campo
> **aditivo** `codigo` (`tarefas.external_id`), exibido à esquerda de cada tarefa
> vinculada na tela de funcionalidades.

> **Nota v1.5 (2026-12-07):** adicionada a [§9 Calibração de Modelos (V8)](#9-calibração-de-modelos-v8) —
> GET `relatorios/calibracao-modelos`: agregação somente leitura de
> `motor_subtask_reviews` por modelo e faixa de dezena de confiança declarada
> (sobrevivência pós-merge + citações válidas), consumida pela tela
> `CalibracaoModelosScreen` (nav *Relatórios → Calibração de Modelos*). v1
> apenas expõe — política automática (§9 do desenho `REVISAO-ANALISTA-SUBTAREFAS.md`)
> fica fora de escopo. Referência: [docs/PAINEL-CALIBRACAO-MODELOS.md](docs/PAINEL-CALIBRACAO-MODELOS.md).

> **Nota v1.6 (2026-12-30):** adicionada a [§5.4 Verificação de presença em produção](#54-verificação-de-presença-em-produção-motor-v3)
> (task-p2-1428, Botão Confirmar Deploy) — GET `motor/task/:id/deploy-verification`
> no motor e nova semântica do `POST /api/gerenteagentes/tarefas/:id/confirm-deploy`:
> promoção para `deployed` só com evidência A/B/C de que as entregas já estão em
> produção; caso contrário `400 "Tarefa ainda não deployada"`. Comportamento,
> hierarquia de evidências e limitações: [docs/BOTAO-CONFIRMAR-DEPLOY-VERIFICACAO.md](docs/BOTAO-CONFIRMAR-DEPLOY-VERIFICACAO.md).

> **Nota v1.4 (2026-12-06):** `POST /api/gerenteagentes/tarefas` passa a aceitar
> o campo **opcional** `funcionalidadeId` (vínculo a funcionalidade — [§8](#8-funcionalidades-gf2)
> — já na criação da tarefa; ver §3.1). Semântica `NULL` = sem vínculo, fluxo de
> deploy inalterado. A UI do Mapa de agentes (diálogo *Nova tarefa*) ganhou o
> campo **Funcionalidades** coberto por `screens/__tests__/OperationMapScreen.novaTarefaFuncionalidade.test.tsx`.

> **Nota v1.4 (2026-12-06):** adicionada a [§8.6.1](#861-pausarretomar-tarefas-do-bloco-playpause) —
> POST `funcionalidades/:id/pause` e `funcionalidades/:id/play`: play/pause em
> lote das tarefas vinculadas ao bloco (títulos das tarefas já listados em §8.2/§8.4
> via `tarefas_vinculadas`), reaproveitando a ponte unitária com o motor.

> **Nota v1.3 (2026-12-01):** adicionada a [§8 Funcionalidades (GF2)](#8-funcionalidades-gf2) — CRUD de
> funcionalidades (blocos de tarefas que deployam juntos), vínculo de tarefa
> existente e toggle de `deploy_autorizado`, sem validação de pré-condições
> (GF10). Ver [docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md](docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md) §9.

> **Nota v1.2 (2026-08-21):** agentes são mantidos exclusivamente pelo Console
> OpenClaw. O CRUD expõe apenas o resource virtual `__openclaw_agentes__` para
> leitura; não existe tabela local de agentes. O schema de `tarefas` perdeu
> `agenteId`/`repoPath`/`buildCommand`/`unitTestCommand` — esses campos
> (ambiente de execução + agente) vivem agora em `projetos_captados` (1 projeto, 1 ambiente,
> 1 agente). A execução real é feita pelo **motor do console OpenClaw** — ver
> [§6](#6-integração-com-console-openclaw).

---

## Sumário

1. [Captação (Isa)](#1-captação-isa)
2. [Gestão de Projetos](#2-gestão-de-projetos)
3. [Gestão de Tarefas](#3-gestão-de-tarefas)
4. [Chats](#4-chats)
5. [Execução (Motor)](#5-execução-motor)
6. [Integração com Console OpenClaw](#6-integração-com-console-openclaw)
7. [Status](#7-status)
8. [Funcionalidades (GF2)](#8-funcionalidades-gf2)
9. [Calibração de Modelos (V8)](#9-calibração-de-modelos-v8)
10. [Verificações Pós-Deploy](#10-verificações-pós-deploy--motor-v3-detalhe-com-tarefas-corretivas)
11. [Calibração da Revisão de Plano](#11-calibração-da-revisão-de-plano)
    - Anexo: [CRUD genérico — nomes de filtros e `orderBy`](#crud-genérico--nomes-de-filtros-e-orderby-crudservicecolunadatabela)
    - §12: [Tarefas com Status Derivado — via canônica](#12-tarefas-com-status-derivado--via-canônica-get-apiprojeto-tarefas-com-status)

---

## 1. Captação (Isa)

### 1.1 Contatos

**POST /api/gerenteagentes/contatos**
Cria um novo contato.

```json
// Request
{
  "nome": "João Silva",
  "email": "joao@exemplo.com",
  "telefone": "+55 11 99999-9999",
  "origem": "site"
}

// Response 201
{
  "id": 1,
  "nome": "João Silva",
  "email": "joao@exemplo.com",
  "telefone": "+55 11 99999-9999",
  "origem": "site",
  "createdAt": "2026-08-18T14:30:00Z",
  "updatedAt": "2026-08-18T14:30:00Z"
}
```

**GET /api/gerenteagentes/contatos**
Lista todos os contatos.

**GET /api/gerenteagentes/contatos/:id**
Retorna um contato específico.

**PUT /api/gerenteagentes/contatos/:id**
Atualiza um contato.

**DELETE /api/gerenteagentes/contatos/:id**
Remove um contato.

### 1.2 Projetos Captados

**POST /api/gerenteagentes/projetos-captados**
Cria um novo projeto a partir da captação da Isa.

O projeto carrega também o **ambiente de execução** (`repoPath`,
`buildCommand`, `unitTestCommand`) e o **agente responsável** (`agenteId`) —
a fonte única usada pelo motor quando uma tarefa do projeto é iniciada.

```json
// Request
{
  "nome": "Sistema de Gestão",
  "slug": "sistema-gestao",
  "descricao": "Sistema web para gestão de clientes",
  "regras": "Usar React + TypeScript. Banco MySQL.",
  "contatoId": 1,
  "agenteId": 1,
  "repoPath": "/data/workspace/projects/sistema-gestao",
  "buildCommand": "npm run build",
  "unitTestCommand": "npm run test"
}

// Response 201
{
  "id": 1,
  "nome": "Sistema de Gestão",
  "slug": "sistema-gestao",
  "descricao": "Sistema web para gestão de clientes",
  "regras": "Usar React + TypeScript. Banco MySQL.",
  "contatoId": 1,
  "agenteId": 1,
  "repoPath": "/data/workspace/projects/sistema-gestao",
  "buildCommand": "npm run build",
  "unitTestCommand": "npm run test",
  "ativo": true,
  "plataformaProjetoId": null,
  "createdAt": "2026-08-18T14:30:00Z",
  "updatedAt": "2026-08-18T14:30:00Z"
}
```

**GET /api/gerenteagentes/projetos-captados**
Lista todos os projetos.

**GET /api/gerenteagentes/projetos-captados/:id**
Retorna um projeto específico.

**PUT /api/gerenteagentes/projetos-captados/:id**
Atualiza um projeto.

**DELETE /api/gerenteagentes/projetos-captados/:id**
Remove um projeto (soft delete: `ativo = false`).

### 1.3 Definições

**POST /api/gerenteagentes/projetos-captados/:projetoId/definicoes**
Adiciona uma definição ao projeto.

```json
// Request
{
  "texto": "O sistema deve ter autenticação por email e senha",
  "seq": 1
}

// Response 201
{
  "id": 1,
  "projetoId": 1,
  "texto": "O sistema deve ter autenticação por email e senha",
  "seq": 1,
  "createdAt": "2026-08-18T14:30:00Z",
  "updatedAt": "2026-08-18T14:30:00Z"
}
```

**GET /api/gerenteagentes/projetos-captados/:projetoId/definicoes**
Lista todas as definições do projeto (ordenadas por `seq`).

**PUT /api/gerenteagentes/definicoes/:id**
Atualiza uma definição.

**DELETE /api/gerenteagentes/definicoes/:id**
Remove uma definição.

### 1.4 Chats de Captação

**POST /api/gerenteagentes/chats**
Cria um novo chat de captação.

```json
// Request
{
  "contatoId": 1,
  "projetoId": 1
}

// Response 201
{
  "id": 1,
  "contatoId": 1,
  "projetoId": 1,
  "status": "aberto",
  "createdAt": "2026-08-18T14:30:00Z",
  "updatedAt": "2026-08-18T14:30:00Z"
}
```

**POST /api/gerenteagentes/chats/:chatId/mensagens**
Adiciona uma mensagem ao chat.

```json
// Request
{
  "role": "user",
  "texto": "Olá, quero um sistema de gestão"
}

// Response 201
{
  "id": 1,
  "chatId": 1,
  "role": "user",
  "texto": "Olá, quero um sistema de gestão",
  "createdAt": "2026-08-18T14:30:00Z"
}
```

**GET /api/gerenteagentes/chats/:chatId/mensagens**
Lista todas as mensagens do chat (ordenadas por `createdAt`).

### 1.5 Agentes (Console OpenClaw)

**GET** `/api/__openclaw_agentes__` — proxy somente leitura para
`GET /api/agents` do Console OpenClaw. O retorno usa o ID estável do console:

```json
{ "id": "biblioteca-global", "name": "Biblioteca Global" }
```

POST, PUT e DELETE não são suportados. `projetos_captados.agenteId` guarda
diretamente esse `id` string; não existe FK nem tabela local de agentes.

---

## 2. Gestão de Projetos

### 2.1 Listagem e Detalhe

**GET /api/gerenteagentes/projetos-captados**
Lista projetos com contagem de tarefas e status.

```json
// Response 200
{
  "projetos": [
    {
      "id": 1,
      "nome": "Sistema de Gestão",
      "slug": "sistema-gestao",
      "descricao": "...",
      "contato": { "id": 1, "nome": "João Silva", "email": "joao@exemplo.com" },
      "agente": { "id": 1, "nome": "programador-senior", "modelo": "ollama/qwen3.6" },
      "repoPath": "/data/workspace/projects/sistema-gestao",
      "buildCommand": "npm run build",
      "unitTestCommand": "npm run test",
      "ativo": true,
      "plataformaProjetoId": null,
      "tarefasCount": 5,
      "tarefasConcluidas": 2,
      "createdAt": "2026-08-18T14:30:00Z"
    }
  ]
}
```

**GET /api/gerenteagentes/projetos-captados/:id**
Retorna projeto com definições e estatísticas.

### 2.2 Start de Projeto (Geração Macro)

**POST /api/gerenteagentes/projetos-captados/:id/start**
Dispara a geração de tarefas macro pelo analista forte.

```json
// Response 202
{
  "geracaoId": 1,
  "status": "pending",
  "message": "Geração de tarefas iniciada"
}
```

**GET /api/gerenteagentes/projetos-captados/:id/geracoes**
Lista histórico de gerações do projeto.

### 2.3 Chat do Projeto

**GET /api/gerenteagentes/projetos-captados/:id/chat**
Lista mensagens do chat do projeto.

**POST /api/gerenteagentes/projetos-captados/:id/chat**
Adiciona mensagem ao chat do projeto (admin ↔ analista).

```json
// Request
{
  "role": "user",
  "texto": "Preciso alterar o requisito de autenticação"
}

// Response 201
{
  "id": 1,
  "projetoId": 1,
  "role": "user",
  "texto": "Preciso alterar o requisito de autenticação",
  "createdAt": "2026-08-18T14:30:00Z"
}
```

### 2.4 Iniciar Desenvolvimento

**POST /api/gerenteagentes/projetos-captados/:id/desenvolvimento**
Provisiona o app do projeto na plataforma (vincula `plataformaProjetoId`).
Idempotente: se já houver `plataformaProjetoId`, retorna o vínculo existente.

```json
// Response 200
{
  "projetoId": 1,
  "plataformaProjetoId": 640,
  "usuarioId": 12,
  "perfil": "admin",
  "criado": true,
  "message": "Desenvolvimento iniciado - projeto provisionado na plataforma"
}
```

---

## 3. Gestão de Tarefas

### 3.1 CRUD de Tarefas

**POST /api/gerenteagentes/tarefas**
Cria uma nova tarefa (draft) pela rota específica do Gerente de Agentes.
`managedProjectId` é `projetos_captados.id`; ele não é o
`core.projetos.id` presente no token. A rota também aceita `projeto_id` como
compatibilidade temporária com o cadastro hierárquico.

> **Mudança v1.1:** a tarefa **não** carrega `agenteId`, `repoPath`,
> `buildCommand` nem `unitTestCommand`. Esses dados vivem em
> `projetos_captados` (1 projeto, 1 ambiente, 1 agente) e são resolvidos pelo
> motor via `tarefa.projetoId` no momento do start.

```json
// Request — com vínculo opcional a uma funcionalidade (v1.4)
{
  "managedProjectId": 2,
  "titulo": "Implementar autenticação",
  "descricao": "Criar sistema de login com email/senha",
  "dependsOnTaskIds": [12, 13],
  "dependsOnTaskId": 12,
  "autoStart": false,
  "funcionalidadeId": 1
}

// Request — sem vínculo (comportamento idêntico ao anterior à v1.4)
{
  "managedProjectId": 2,
  "titulo": "Implementar autenticação",
  "descricao": "Criar sistema de login com email/senha",
  "dependsOnTaskIds": [12, 13],
  "dependsOnTaskId": 12,
  "autoStart": false
}

// Response 201
{
  "id": 1,
  "projetoId": 1,
  "titulo": "Implementar autenticação",
  "descricao": "Criar sistema de login com email/senha",
  "status": "draft",
  "maxRework": 3,
  "hardTimeoutMs": null,
  "dependsOnTaskIds": [12, 13],
  "dependsOnTaskId": 12,
  "funcionalidadeId": 1,
  "autoStart": false,
  "bootRetryCount": 0,
  "createdAt": "2026-08-18T14:30:00Z",
  "updatedAt": "2026-08-18T14:30:00Z"
}
```

**`funcionalidadeId` (opcional, v1.4):** vínculo da tarefa a uma funcionalidade
(bloco de deploy — [§8](#8-funcionalidades-gf2)) **já na criação**, gravado em
`tarefas.funcionalidade_id` na mesma transação do INSERT da tarefa. Semântica:

- **Ausente ou `null`** → `funcionalidade_id = NULL`: tarefa **sem vínculo**,
  segue o fluxo de deploy atual (lote padrão), sem retenção. O controller
  normaliza `undefined → null` e o comportamento é **inalterado** em relação
  à v1.3;
- **ID válido da mesma funcionalidade do projeto gerenciado** → ID persistido
  (equivalente a criar sem vínculo e depois chamar a rota de vinculação §8.3);
- **ID inexistente** → **404** (`Funcionalidade não encontrada`); nenhuma tarefa é criada;
- **Funcionalidade de outro projeto** (`projectSlug` divergente do
  `managedProjectId`) → **400** (`Funcionalidade pertence ao projeto "X", não a "Y"`);
  nenhuma tarefa é criada;
- **ID não inteiro seguro ou não positivo** → **400** (`funcionalidadeId inválido`).

A validação ocorre **antes** de abrir a transação de criação: em caso de falha,
nenhum INSERT acontece.

> **Marcador de validação (`VALIDATION_ERROR`):** respostas **400** de validação
> de entrada (ex.: `managedProjectId` inválido, `funcionalidadeId` inválido,
> título ausente, tipo fora do enum) retornam o corpo
> `{ "code": "VALIDATION_ERROR", "message": <mensagem canônica>, "details"?: ... }`
> (`ApiError`, `packages/shared/src/entity.ts`; o status HTTP permanece **400** e o
> corpo **não** contém a propriedade `statusCode`) e **não** geram tarefa
> de detecção automática de erro. Falhas inesperadas ou de infraestrutura
> permanecem sem o marcador `VALIDATION_ERROR` e continuam reportáveis pela
> política central da plataforma (`erroReportavel`,
> `packages/shared/src/error-report.ts`).

**GET /api/gerenteagentes/tarefas?projetoId=:managedProjectId**
Lista tarefas do projeto gerenciado.

`dependsOnTaskIds` é a lista canônica de dependências. Durante a transição,
`dependsOnTaskId` continua aceito como alias singular e é devolvido como a
primeira dependência. Cada ID deve existir no mesmo `managedProjectId`; a API
rejeita IDs repetidos, autorreferência e ciclos. A edição usa o mesmo contrato
no `PUT`; enviar uma lista vazia remove todas as dependências. Dados antigos de
`depends_on_task_id` são migrados para `tarefa_dependencias` sem perda.

**GET /api/gerenteagentes/tarefas/:id**
Retorna tarefa específica com subtarefas e bloqueios.

**PUT /api/gerenteagentes/tarefas/:id**
Atualiza tarefa (apenas draft/planned).

**DELETE /api/gerenteagentes/tarefas/:id**
Remove tarefa (apenas draft/planned).

### 3.2 Ações de Tarefa

**POST /api/gerenteagentes/tarefas/:id/start**
Inicia a execução da tarefa (draft → planned). A API resolve o agente e o
ambiente de execução do **projeto** (`projetos_captados`) e encaminha a tarefa
ao motor — ver [§6.2](#62-iniciar-tarefa-start).

```json
// Response 202
{
  "id": 1,
  "status": "planned",
  "message": "Tarefa iniciada no motor",
  "motorId": "task-biblioteca-1"
}
```

**POST /api/gerenteagentes/tarefas/:id/pause**
Pausa a tarefa (running → paused).

**POST /api/gerenteagentes/tarefas/:id/resume**
Retoma a tarefa (paused → running).

**POST /api/gerenteagentes/tarefas/:id/reversoes**
Registra formalmente a reversão de uma tarefa já entregue (fato registrado —
não executa deploy, rollback nem qualquer mutação git/enqueue). Papéis:
`admin`, `gerente`, `operador`. O `tarefa_id` vem da URL (`:id`).

Corpo:
```json
{
  "motivo": "string obrigatória não-vazio (preservada exatamente como recebida; até 65535 bytes)",
  "subtarefa_id": "opcional — inteiro positivo; ausente/null = reversão da tarefa inteira",
  "commit_sha": "opcional — hexadecimal ≤64 caracteres"
}
```

Validações: tarefa deve existir (senão `404`); motivo obrigatório e sha validado como hex quando informado (senão `400` com mensagem explícita, sem gravar nada).
Idempotência por conteúdo: payload idêntico repetido NÃO duplica linha — responde o registro existente com `duplicado: true`; payload diferente cria novo registro.
O campo `registrador` é resolvido do usuário autenticado (email/username/id) — não faz parte do corpo.

```json
// Response 201 (criado)
{
  "id": 1,
  "tarefaId": 1298,
  "subtarefaId": null,
  "motivo": "Entrega revertida via infra.sh em 2026-12-24",
  "commitSha": "abc123...",
  "registrador": "alexandre@globaltecnologia.net",
  "createdAt": "2026-12-25T03:00:00.000Z",
  "duplicado": false
}
```

Persistência: tabela `reversoes_registradas` (migration 0144); log estruturado do evento (`evento: reversao_registrada`) sem incluir o texto livre do motivo.

### 3.3 Subtarefas

**GET /api/gerenteagentes/tarefas/:id/subtarefas**
Lista subtarefas da tarefa (tabela local; a fonte da verdade da execução é o
motor — ver [§6](#6-integração-com-console-openclaw)).

```json
// Response 200
{
  "subtarefas": [
    {
      "id": 1,
      "tarefaId": 1,
      "seq": 1,
      "titulo": "Criar schema de banco",
      "scope": "Criar tabelas users e sessions",
      "acceptanceCriteria": ["tabelas criadas", "migrations aplicadas"],
      "descricao": "Criar tabelas users e sessions",
      "status": "verified",
      "resultado": "Schema criado com sucesso",
      "duracaoSegundos": 45,
      "iniciadaEm": "2026-08-18T14:30:00Z",
      "finalizadaEm": "2026-08-18T14:30:45Z"
    }
  ]
}
```

### 3.4 Detalhe no Motor (proxy)

**GET /api/gerenteagentes/tarefas/:id/motor-detail**
Proxy para o motor: task + subtasks + events + currentSubTask. O motor é a
fonte da verdade da execução; a tabela `subtarefas` local é secundária
(Fase 3 ainda não sincroniza).

```json
// Response 200
{
  "motorId": "task-biblioteca-1",
  "exists": true,
  "task": { "id": "task-biblioteca-1", "status": "running", "...": "..." },
  "subtasks": [
    {
      "id": 1,
      "titulo": "Criar schema",
      "status": "verified",
      "deliverCount": 2,
      "deliveryHistory": [
        {
          "id": 1,
          "deliverNumber": 1,
          "model": "openai/gpt-5.6-sol",
          "eventType": "delivery_started",
          "reason": null,
          "createdAt": "2026-09-03T14:00:00Z"
        },
        {
          "id": 2,
          "deliverNumber": 1,
          "model": "openai/gpt-5.6-sol",
          "eventType": "gate_rejected",
          "reason": "Build failed: TypeScript error in schema.ts",
          "createdAt": "2026-09-03T14:05:00Z"
        },
        {
          "id": 3,
          "deliverNumber": 2,
          "model": "openai/gpt-5.6-sol",
          "eventType": "delivery_started",
          "reason": null,
          "createdAt": "2026-09-03T14:10:00Z"
        },
        {
          "id": 4,
          "deliverNumber": 2,
          "model": "openai/gpt-5.6-sol",
          "eventType": "completed",
          "reason": null,
          "createdAt": "2026-09-03T14:15:00Z"
        }
      ]
    }
  ],
  "currentSubTask": { "id": 2 },
  "events": [ { "type": "subtask_started", "at": "2026-08-18T14:30:00Z" } ],
  "errors": [],
  "models": []
}
```

**Campos de `deliveryHistory` por subtarefa:**

| Campo | Tipo | Descrição |
|-------|------|-----------|
| `id` | number | ID do registro no histórico |
| `deliverNumber` | number | Número da entrega (1, 2, 3...) — incrementa a cada tentativa |
| `model` | string \| null | Modelo usado nesta entrega |
| `eventType` | string | Tipo do evento: `delivery_started`, `gate_rejected`, `return_for_rework`, `blocked`, `completed` |
| `reason` | string \| null | Motivo/erro (presente em `gate_rejected`, `return_for_rework`, `blocked`) |
| `createdAt` | string | Timestamp ISO do evento |

**Tipos de evento:**
- `delivery_started`: Entrega iniciada (programador chamado)
- `gate_rejected`: Gate vermelho (build/test falhou)
- `return_for_rework`: Retorno para rework (correção criada após falha repetida)
- `blocked`: Tarefa/subtarefa bloqueada (ambiente, sistema, etc.)
- `completed`: Entrega bem-sucedida (gate verde, subtarefa verificada)

// Response 200 (tarefa nunca enviada ao motor)
{
  "motorId": "task-biblioteca-1",
  "exists": false,
  "message": "Tarefa ainda não foi enviada ao motor (clique em Iniciar)."
}
```

**Campo aditivo `task.planReview` (funcionalidade 9, task-p2-1402/2499):** o
objeto `task` do motor-detail passou a incluir `planReview` — o resumo da
**última** linha de `task_plan_reviews` da tarefa (`ORDER BY id DESC LIMIT 1`),
normalizado por `normalizarPlanReviewResumo` (`api/calibracao-revisao-plano.ts`).
Alimenta o badge "plano revisado (n→m)" / "revisão de plano pulada" no detalhe
da tarefa do Mapa de agentes. `null` quando a tarefa nunca foi revisada **ou**
quando a tabela ainda não existe (banco pré-migration 0158) — a consulta é
aditiva e degrada em silêncio, nunca derruba o detalhe. Shape:

```json
// task.planReview (exemplo 'alterado'; campos ausentes podem vir null/undefined)
{
  "id": 12,
  "taskId": 345,
  "veredito": "alterado",
  "modelo": "llama-cpu-qwen4/qwen4-35b-a3b-cpu",
  "provider": "llama-cpu-qwen4",
  "sessaoId": "plan-review-345",
  "skipAssinatura": null,
  "justificativas": "Fusão das subtarefas 3+4; nova subtarefa de verificação em 5.",
  "duracaoMs": 91200,
  "subtarefasAntes": 6,
  "subtarefasDepois": 5,
  "changeTypesSummary": { "fusao": 1, "divisao": 0, "adicao": 1, "remocao": 0, "ajuste_escopo_criterio": 1 },
  "criadoEm": "2026-12-30T01:00:00.000Z"
}
```

O snapshot WS `task_detail` (`taskDetailSnapshotSchema`) valida `task` como
registro aberto (`z.record`), portanto o campo aditivo não quebra o contrato
do realtime.

Cobertura: `api/__tests__/calibracao-revisao-plano.spec.ts` (módulo puro),
`api/__tests__/gerenteagentes.service.calibracao-revisao-plano.spec.ts`
(service/controller + `task.planReview` presente com revisão e `null` sem
revisão/tabela), com `gerenteagentes.service.motor-detail.spec.ts` e
`task-detail-snapshot.schema.spec.ts` intactos.

**Campo aditivo `awaitingUrgentTask` — "aguardando tarefa urgente" (task-p2-1450
caso 1420, subtarefa 2/2622):** quando o dispatch de uma tarefa fica retido pelo
dreno/swap do deploy enquanto uma **urgente viva** segura `motor_deploy_lock`
(`locked_by='urgente-<external_id>'`), `tarefas-com-status` (por tarefa) e
`motor-detail` (`task.awaitingUrgentTask`) passam a trazer o motivo derivado;
caso contrário o campo é `null` (nunca omitido em ramos novos — consumidores
antigos ignoram o campo extra e o shape anterior permanece válido).

```json
// awaitingUrgentTask (null quando não há urgente viva segurando dreno)
{
  "reasonCode": "awaiting_urgent_task",
  "waitingForTaskId": "task-p2-1413-deploy-fix",
  "lockedBy": "urgente-task-p2-1413-deploy-fix",
  "since": "2026-12-30T15:58:00.000Z",
  "urgentTitle": "Corrigir dreno do deploy da urgente"
}
```

**Fonte única:** o motivo é DERIVADO NO MOTOR —
`motor-v3/src/status/UrgentDrainWaitVisibility.ts` (`fetchAwaitingUrgentWait`,
critério de vida da urgente sempre via `DeployRepository.urgentLockOwnerActive`)
e exposto como campo aditivo `urgentDrainWaits` em
`GET /api/motor/tasks/by-status` (subtarefa 1/2621). O service
(`api/awaiting-urgent-task-view.ts` + `projeccaoAguardandoUrgentePorTarefa`)
apenas normaliza o wire e cruza com `capacityWaitQueue` (retenção
`deploy_drain`/`deploy_swap`) para saber QUAIS tarefas exibem o aviso — nenhuma
regra é re-derivada na API. Level-triggered: ao liberar o lock, o motor para de
projetar e o campo vira `null` sozinho, sem estado extra.

Cobertura: `api/__tests__/gerenteagentes.service.awaiting-urgent-task.spec.ts`
(motivo presente com dreno+lock urgente e `null` sem lock/motor legado, shape
anterior intacto, fail-open com by-status offline, paridade de rótulo/códigos e
de `buildAwaitingUrgentProjection` com `motor-v3/src/status/UrgentDrainWaitVisibility`),
com `gerenteagentes.service.motor-detail.spec.ts`,
`gerenteagentes.service.subtask-count.spec.ts` e
`construir-snapshot-mapa.spec.ts` intactos (o snapshot WS não faz HTTP por
tarefa — inalterado).


---

## 4. Chats

### 4.1 Chat da Tarefa

**GET /api/gerenteagentes/tarefas/:id/chat**
Lista mensagens do chat da tarefa.

**POST /api/gerenteagentes/tarefas/:id/chat**
Adiciona mensagem ao chat da tarefa (admin ↔ analista).

```json
// Request
{
  "role": "user",
  "texto": "Pode usar bcrypt para hash de senha"
}

// Response 201
{
  "id": 1,
  "tarefaId": 1,
  "role": "user",
  "texto": "Pode usar bcrypt para hash de senha",
  "createdAt": "2026-08-18T14:30:00Z"
}
```

---

## 5. Execução (Motor)

### 5.1 Cache de Status (tempo real)

**GET /api/gerenteagentes/tasks/by-status**
Retorna o cache do `TaskStatusPollerService` (alimentado por polling do
endpoint `GET /api/tasks/by-status` do motor, intervalo de 5 s, com
incremental `?since=<timestamp>`).

```json
// Response 200
{
  "tasks": {
    "running": [
      { "id": "task-biblioteca-1", "agentId": "programador-senior", "title": "Implementar autenticação", "status": "running" }
    ],
    "completed": [
      { "id": "task-biblioteca-0", "agentId": "programador-senior", "title": "Scaffold do repo", "status": "completed" }
    ]
  },
  "timestamp": "2026-08-18T14:31:05Z",
  "projetoId": 640
}
```

> Os fluxos legados de polling de `tarefas/pending` e `PATCH
> /tarefas/:id/status` **não existem** como endpoints desta API — o estado da
> execução vive no motor (console OpenClaw) e chega aqui somente via cache do
> poller (§5.1) e via proxy de detalhe (§3.4).

### 5.2 Bloqueios

A tabela `bloqueios` (resource `bloqueios`) é mantida pelo CRUD genérico
(campos: `tarefaId`, `subtarefaId`, `blockReason`, `blockCommand`,
`blockExitCode`, `blockExcerpt`, `blockedAt`) e preenchida pelo
encaminhamento de eventos do motor — sem endpoint dedicado neste módulo.

### 5.3 Durações por atividade

**GET `/api/gerenteagentes/tarefas/:id/duracoes`**

Leitura tenant-scoped das durações observadas para uma tarefa. A resposta
agrega, sem alterar dados, análise, desenvolvimento, testes, deploy, fila e
pausas. Sobreposições são unidas e janelas pausadas são descontadas das demais
atividades; sessões abertas podem trazer `emAndamento: true` e sessões
estimadas podem trazer `estimado: true`.

O bloco `desenvolvimento_ia` traz além dos `intervalos` consolidados uma lista
`subtarefas` com a duração individual de cada subtarefa que possui intervalo de
desenvolvimento: `seq`, `titulo`, `status`, `segundos`, `inicio`, `fim` (ISO),
flags `estimado`/`emAndamento` (omitidas quando falsas) e `modelo` quando
disponível (sessões dev). A mesma deduplicação do bloco é aplicada entre
subtarefas/sessões — cada instante conta uma única vez (a sobreposição é
atribuída a quem começou primeiro) — de modo que a soma dos `segundos` coincide
com o `segundos` do bloco e o tempo de pausa permanece descontado.

```json
{
  "tarefaId": 123,
  "geradoEm": "2026-11-18T12:00:00.000Z",
  "atividades": [
    { "tipo": "analise_ia", "rotulo": "IA analisando", "segundos": 600,
      "intervalos": [{ "inicio": "...", "fim": "...", "detalhe": "modelo X" }] },
    { "tipo": "desenvolvimento_ia", "rotulo": "IA programando", "segundos": 1200, "intervalos": [],
      "subtarefas": [
        { "seq": 1, "titulo": "Backend: expor durações", "status": "verified", "segundos": 900,
          "inicio": "...", "fim": "...", "modelo": "openai/gpt-x" },
        { "seq": 2, "titulo": "Front: tooltip", "status": "running", "segundos": 300,
          "inicio": "...", "fim": "...", "emAndamento": true }
      ] },
    { "tipo": "testes", "rotulo": "Testes", "segundos": 600, "intervalos": [] },
    { "tipo": "deploy", "rotulo": "Deploy", "segundos": 240, "intervalos": [] },
    { "tipo": "fila", "rotulo": "Fila/espera", "segundos": 900, "intervalos": [] },
    { "tipo": "pausa", "rotulo": "Pausada", "segundos": 0, "intervalos": [] }
  ],
  "totalSegundos": 3540
}
```

O endpoint retorna `404` para tarefa inexistente e não executa operações de
escrita.

### 5.4 Verificação de presença em produção (Motor v3)

Contrato completo do comportamento, da hierarquia de evidências R5 e das
limitações conhecidas em
[docs/BOTAO-CONFIRMAR-DEPLOY-VERIFICACAO.md](docs/BOTAO-CONFIRMAR-DEPLOY-VERIFICACAO.md).
Adição registrada aqui por ser mudança de contrato da API (task-p2-1428,
tarefa *Botão Confirmar Deploy*).

**GET `/api/motor/task/:id/deploy-verification`** *(rota interna do motor — a UI nunca fala com o motor; consumida pelo gate do §3.2/confirm-deploy)*
Somente leitura. `:id` aceita external_id ou id numérico do motor.
Verifica se as entregas da tarefa já estão em produção seguindo a hierarquia:
**(A)** batch succeeded vinculado à tarefa (`deploy_requests.status='succeeded'`
+ `deploy_batches.status='succeeded'`) → prova canônica que dispensa git;
**(B)** ancestralidade de algum commit de entrega contra o ref de produção
(`git merge-base --is-ancestor`); **(C)** conteúdo idêntico dos arquivos alterados
contra o ref de produção. Ref inatingível **nunca** conta como "em produção".

```json
// Response 200 (exemplo com recusa legítima)
{
  "emProducao": false,
  "evidencias": [{ "tipo": "ref_producao", "detalhe": "origin/main:a1b2c3d4e5f6" }],
  "faltantes": [
    { "arquivo": "src/api/x.ts", "motivo": "conteúdo diverge do ref de produção" }
  ]
}
```

| Status | Corpo | Significado |
|---|---|---|
| 200 | `{ emProducao, evidencias[], faltantes[] }` | Verificação concluída; `false` é resposta legítima, não erro. |
| 404 | `{ error, code: 'task_not_found', exists: false }` | Tarefa inexistente no motor. |
| 503 | `{ error, code, emProducao: null }` | Bloqueio honesto (`config_repo_ausente`, `ref_producao_inacessivel`, `git_indisponivel`) — a API nunca promove por omissão. |

**Nova semântica de POST `/api/gerenteagentes/tarefas/:id/confirm-deploy`** (§3.2):
após exigir status `completed` no motor (inalterado), a API consulta a rota acima e:
- `emProducao=true` → promove para `deployed`; o evento `deploy_confirmed` e a resposta passam a carregar o bloco **aditivo** `verificacao: { emProducao: true, evidencias[] }`;
- `emProducao=false` → `400 "Tarefa ainda não deployada"` + sufixo opcional `— faltantes: <arquivo|commit>: <motivo>; ...` (máx. 12); nada é gravado nem promovido;
- falha de transporte/resposta inválida/status != 200 do motor → `400 "Não foi possível verificar o deploy: <motivo>"`.

A UI (Mapa de agentes) exibe a recusa como aviso visível (`MuiAlert`) preservando o status `completed` e o botão; no sucesso mantém o update otimista para `deployed`. Cobertura: `motor-v3/test/deploy-task-deploy-verification.test.ts`, `api/__tests__/gerenteagentes.service.confirm-deploy-realtime.spec.ts`, `screens/__tests__/OperationMapScreen.detailPanel.test.tsx`.

---

## 6. Integração com Console OpenClaw

O motor de execução roda dentro do **container do OpenClaw** (porta interna
`6283`), exposto via proxy Nginx Proxy Manager. A API da biblioteca (NestJS)
e o motor trocam HTTP diretamente — a UI **nunca** fala com o motor.

### 6.1 Configuração (env da API)

| Variável | Default | Descrição |
|---|---|---|
| `MOTOR_DEV_URL` | `http://192.168.1.16` | Base URL do motor (via proxy NPM, IP do host) |
| `MOTOR_URL_HOST` | `api.tarefas.localhost` | Host header para roteamento virtual do NPM. Vazio/omitido quando `MOTOR_DEV_URL` já é a URL direta do motor. |

### 6.2 Iniciar Tarefa (start)

Fluxo interno de `POST /api/gerenteagentes/tarefas/:id/start`:

1. Valida que a tarefa está em `draft` ou `planned`.
2. Resolve o `projetos_captados` de `tarefa.projetoId` → **ambiente de
   execução** (`repoPath`, `buildCommand`, `unitTestCommand`).
3. Usa `projetos_captados.agenteId` diretamente como `agentId` do OpenClaw
   (fallback: `programador-senior`).
4. **`POST /api/tasks`** no motor, com ID determinístico
   `task-biblioteca-<id da tarefa>`:

   ```json
   {
     "id": "task-biblioteca-1",
     "agentId": "programador-senior",
     "title": "Implementar autenticação",
     "description": "Criar sistema de login com email/senha",
     "repoPath": "/data/workspace/projects/sistema-gestao",
     "buildCommand": "npm run build",
     "unitTestCommand": "npm run test"
   }
   ```

5. No Motor v3, **`POST /api/motor/task/task-biblioteca-1/resume`** publica o
   comando durável `TASK_RESUME_REQUESTED`, que é o único autorizado a obter o
   claim e iniciar a análise. `TASK_ENQUEUED` apenas registra uma entrega e não
   inicia análise.
6. Atualiza `tarefas.status = 'planned'` e responde com `motorId`.

Falha de rede/rejeição do motor → `400` com mensagem
`Motor indisponível…` / `Motor rejeitou…` — a tarefa **não** muda de status.

### 6.3 Detalhe da Tarefa (proxy)

`GET /api/gerenteagentes/tarefas/:id/motor-detail` → **`GET /api/task/<motorId>/detail`**
no motor (§3.4). O motor é a fonte da verdade; 404 no motor →
`{ "exists": false }`.

### 6.4 Polling de Status

`TaskStatusPollerService` (iniciado no `onModuleInit`, intervalo 5 s) consulta
**`GET /api/tasks/by-status`** (incremental com `?since=`) no motor e mantém
um cache em memória por status — exposto em
`GET /api/gerenteagentes/tasks/by-status` (§5.1). Falhas de polling são
logadas e toleradas (o próximo ciclo tenta de novo).

### 6.5 Direção da comunicação

```
UI (web) ──► API NestJS (/api/gerenteagentes) ──► motor (container OpenClaw)
                                    │
                                    └── database projeto_<id> (Drizzle/MySQL)
```

- A UI só conhece a API da plataforma.
- A API fala com o motor via `motorRequest`/`motorGet` (timeout padrão 90 s / 5 s).
  O timeout das requisições de `motorRequest` pode ser ajustado por
  `MOTOR_REQUEST_TIMEOUT_MS` quando o motor precisar de mais tempo para
  responder.
- IDs de tarefa no motor são determinísticos (`task-biblioteca-<id>`), o que
  torna create/start/proxy idempotentes por ID.
- O ID do agente do OpenClaw é armazenado diretamente em
  `projetos_captados.agente_id`.

---

## 7. Status

### Status de Tarefas

- `draft`: rascunho, não planejada
- `planned`: planejada, aguardando start (ou já enviada ao motor)
- `running`: em execução
- `paused`: pausada
- `completed`: concluída com sucesso
- `failed`: falhou (após max_rework)
- `cancelled`: cancelada

### Status de Subtarefas

- `pending`: pendente
- `running`: em execução
- `verified`: verificada com sucesso
- `failed`: falhou

### Fluxo de Execução

1. Admin cria tarefa (draft) → `POST /api/gerenteagentes/tarefas` com `managedProjectId`
2. Admin inicia tarefa → `POST /api/gerenteagentes/tarefas/:id/start`
   (API resolve agente + ambiente do projeto e encaminha ao motor)
3. Motor enfileira (FIFO) e executa as subtarefas
4. API acompanha em tempo real → `GET /api/gerenteagentes/tasks/by-status` (cache do poller)
5. Admin detalha execução → `GET /api/gerenteagentes/tarefas/:id/motor-detail`
6. Admin interage → `POST /api/gerenteagentes/tarefas/:id/chat`

### Fluxo de Projeto

1. Isa capta contato + projeto (com ambiente: repoPath/buildCommand/unitTestCommand) + definições → `POST /api/gerenteagentes/contatos` + `POST /api/gerenteagentes/projetos-captados` + `POST /api/gerenteagentes/projetos-captados/:id/definicoes`
2. Admin revisa projeto → `GET /api/gerenteagentes/projetos-captados/:id`
3. Admin inicia desenvolvimento → `POST /api/gerenteagentes/projetos-captados/:id/desenvolvimento` (`plataformaProjetoId` preenchido)
4. Admin dispara geração macro → `POST /api/gerenteagentes/projetos-captados/:id/start`
5. Analista forte gera tarefas → motor cria tarefas automaticamente
6. Admin acompanha geração → `GET /api/gerenteagentes/projetos-captados/:id/geracoes`
7. Admin interage com analista → `POST /api/gerenteagentes/projetos-captados/:id/chat`

---

## 8. Funcionalidades (GF2)

> **Fonte:** GF2 do [doc FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md](docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md) §9.
> Uma **funcionalidade** é um bloco de tarefas que deploya junto: nomeia a branch `feat/<slug>`
> do projeto gerenciado e carrega a flag `deploy_autorizado` (decisão humana).
>
> **Semântica GF2 (importante):**
> - **D10 — exclusividade do Alexandre:** a criação de funcionalidades e o vínculo de
>   tarefas são operação **exclusiva do Alexandre** (motor/analista nunca criam nem
>   vinculam sozinhos). Na GF2 a API ainda não valida o ator — a restrição é
>   aplicada na UI do Mapa de agentes (GF3).
> - **Toggle sem pré-condições:** o toggle de `deploy_autorizado` **grava e devolve
>   o novo estado SEM validar pré-condições de deploy** (tarefas
>   completed/verified, `sync_state='ok'`, `last_synced_base_sha` == HEAD da base).
>   A retenção do bloco e a recusa com motivo entram na **GF10** (DeployDrainPolicy).
> - **Tarefa sem vínculo inalterada:** tarefa com `funcionalidade_id = NULL` segue o
>   fluxo de deploy atual (lote padrão), sem qualquer retenção.

**Auth:** JWT de usuário autenticado · **Roles:** `admin`, `gerente` (todas as rotas da seção).

### 8.1 Criar funcionalidade

**POST /api/gerenteagentes/funcionalidades**

```json
// Request
{
  "projectSlug": "meu-projeto",
  "slug": "checkout-pago",
  "nome": "Checkout com Pago",
  "descricao": "Integração com Pago na tela de pagamento",
  "baseBranch": "base-desenvolvimento"
}

// Response 201 — objeto funcionalidade completo (mesmo shape do GET, §8.4)
{
  "id": 1,
  "projectSlug": "meu-projeto",
  "slug": "checkout-pago",
  "nome": "Checkout com Pago",
  "descricao": "Integração com Pago na tela de pagamento",
  "baseBranch": "base-desenvolvimento",
  "status": "em_andamento",
  "syncState": "ok",
  "lastSyncedBaseSha": null,
  "deployAutorizado": false,
  "autorizadoPor": null,
  "autorizadoEm": null,
  "ambienteTesteUrl": null,
  "createdAt": "2026-12-01T23:00:00Z",
  "updatedAt": "2026-12-01T23:00:00Z"
}
```

Regras e erros:
- `projectSlug`, `slug` e `nome` são obrigatórios (ausente/vazio → **400**);
- `slug` deve ser kebab-case (`^[a-z0-9][a-z0-9-]*$`) — inválido → **400**;
- `baseBranch` opcional — padrão `base-desenvolvimento`;
- `descricao` opcional (null);
- **409** se o `slug` já existir **no mesmo projeto** (`UNIQUE project_slug + slug`;
  o mesmo slug pode existir em projetos diferentes). A linha existente não é
  alterada; em race de escrita a UNIQUE final também retorna 409.

> **Nota (task-p2-1389):** os **400 de validação de entrada explícita** deste bloco
> trazem `ApiError.code = 'VALIDATION_ERROR'` no corpo da resposta —
> `{ "code": "VALIDATION_ERROR", "message": <mensagem canônica> }`. O status HTTP
> permanece **400**, as mensagens e todas as demais regras acima ficam
> inalterados. Isso acopla esses erros à política central da plataforma
> (`erroReportavel`, `packages/shared/src/error-report.ts`): payload ruim do
> chamador não vira tarefa de defeito, enquanto falhas inesperadas como
> `'Falha ao criar funcionalidade'` seguem sem marcador (`BAD_REQUEST`) e
> reportáveis.

### 8.2 Listar funcionalidades

**GET /api/gerenteagentes/funcionalidades?managedProjectId=<id>**

- Sem query string → lista **todas** as funcionalidades (ordem por `id`);
- `managedProjectId` (id de `projetos_captados`) → filtra pelo `projectSlug`
  do projeto gerenciado; id inexistente em `projetos_captados` → **400**.

**Response 200:** array de objetos funcionalidade (shape do §8.4), cada item
acompanhado do campo **aditivo** `tarefas_vinculadas` (array vazio quando o
bloco não tem tarefas) — os campos existentes do contrato não mudam:

```json
// Item da lista — campos extras além do shape do §8.7
{
  // ...objeto funcionalidade completo (§8.7)
  "tarefas_vinculadas": [
    {
      "id": 10,
      "titulo": "Implementar checkout com Pago",
      "pausada": false,
      "codigo": "TASK-10"   // aditivo (task-p2-1229): tarefas.external_id;
                            // null quando a tarefa não tem código externo
    }
  ]
}
```

> **Nota v1.5 (task-p2-1229):** `codigo` é campo aditivo — payloads legados
> sem o campo caem no fallback `#<id>` na tela. O mesmo shape aparece no
> `GET /gerenteagentes/funcionalidades/:id` (§8.4).

### 8.3 Vincular tarefa existente

**POST /api/gerenteagentes/funcionalidades/:id/tarefas/:taskId/vincular**

Sem body. Grava `tarefas.funcionalidade_id` apontando para a funcionalidade e
atualiza `tarefas.updated_at`. Re-vínculo é permitido (sobrescreve o vínculo
anterior). **Tarefa sem vínculo (`funcionalidade_id = NULL`) tem comportamento
de deploy inalterado** — não é afetada por esta rota.

> **Nota v1.4:** o vínculo também pode ser estabelecido **já na criação** da
> tarefa via `funcionalidadeId` opcional em `POST /api/gerenteagentes/tarefas`
> (ver §3.1) — mesma semântica e mesmas validações (404/400).

```json
// Response 200 — tarefa atualizada + resumo da funcionalidade vinculada
{
  "id": 42,
  "descricao": "Implementar checkout com Pago",
  "funcionalidadeId": 1,
  "status": "planned",
  "updatedAt": "2026-12-01T23:10:00Z",
  // ...demais campos da tarefa
  "funcionalidade": {
    "id": 1,
    "slug": "checkout-pago",
    "nome": "Checkout com Pago",
    "deployAutorizado": false
  }
}
```

Erros:
- Tarefa inexistente → **404** (`Tarefa não encontrada`);
- Funcionalidade inexistente → **404** (`Funcionalidade não encontrada`);
- `:id`/`:taskId` não numéricos → **400** (ParseIntPipe).

### 8.4 Obter funcionalidade

**GET /api/gerenteagentes/funcionalidades/:id**

**Response 200:** objeto funcionalidade completo (shape do §8.1).
**404** se o id não existir (`Funcionalidade não encontrada`).

### 8.5 Atualizar funcionalidade

**PATCH /api/gerenteagentes/funcionalidades/:id**

Campos editáveis — `slug` é **imutável** (nomeia a branch `feat/<slug>`):

```json
// Request — todos os campos opcionais (atualiza apenas os enviados)
{
  "nome": "Checkout com Pago (v2)",
  "descricao": null,
  "baseBranch": "base-desenvolvimento",
  "status": "concluida"
}
```

- `status` aceita `em_andamento` | `concluida` (D12 — conflito é `sync_state`,
  não `status`); valor fora do conjunto → **400**;
- `nome`/`baseBranch` vazios → **400**;
- **404** se o id não existir.

**Response 200:** objeto funcionalidade atualizado.

### 8.6 Toggle de `deploy_autorizado`

**POST /api/gerenteagentes/funcionalidades/:id/toggle-deploy-autorizado**

Flip da flag: `false → true` grava `autorizado_por`/`autorizado_em`; `true → false`
(revoga) preserva o último autor/timestamp (auditoria do último estado autorizado).

```json
// Request — opcional; sem body usa o usuário autenticado
{
  "autorizadoPor": "alexandre@globaltecnologia.net"
}

// Response 200 — funcionalidade com o NOVO estado
{
  "id": 1,
  "projectSlug": "meu-projeto",
  "slug": "checkout-pago",
  "deployAutorizado": true,
  "autorizadoPor": "alexandre@globaltecnologia.net",
  "autorizadoEm": "2026-12-01T23:20:00Z",
  "updatedAt": "2026-12-01T23:20:00Z"
  // ...demais campos
}
```

**Semântica GF2 (explícita):** o toggle **NÃO valida pré-condições de deploy** —
grava e devolve o novo estado mesmo com tarefas pendentes, `sync_state='ok'` não
confirmando, etc. A validação, retenção do bloco e recusa com motivo entram na
**GF10** (DeployDrainPolicy). O campo `autorizadoPor` é opcional no body; quando
ausente, usa o e-mail/usuário autenticado (fallback `usuario`).

- `autorizadoPor` limitado a 100 caracteres (truncado);
- **404** se o id não existir.

### 8.6.1 Pausar/Retomar tarefas do bloco (play/pause)

**POST /api/gerenteagentes/funcionalidades/:id/pause**
**POST /api/gerenteagentes/funcionalidades/:id/play**

Ação em lote sobre as tarefas vinculadas à funcionalidade
(`tarefas.funcionalidade_id = id`), reaproveitando a lógica unitária de
`pausarTarefa`/`retomarTarefa` (ponte com o motor `/api/motor/task/:id/pause|resume`,
transação `realtimeBoundary` e eventos `paused`/`resumed` — nenhum SQL direto
nas tabelas do motor). Sem body.

**Filtros aplicados ANTES de acionar cada tarefa:**

| Rota | Pulada quando |
|---|---|
| `pause` | `paused_at != null` (já pausada) **ou** `taskRuntimeFacts.terminalStatus ∈ TASK_STATUS_FINAIS` |
| `play` | `paused_at == null` (não pausada) **ou** terminal |

Falha em uma tarefa **não impede** o processamento das demais — a falha é
listada em `erros` (por tarefa) e o lote continua.

```json
// Response 200 — resumo do lote
{
  "funcionalidadeId": 7,
  "acionado": "pause",        // 'pause' | 'play'
  "processadas": 2,
  "puladas": 2,               // já pausada/terminal (pause) ou não pausada/terminal (play)
  "erros": [
    { "taskId": 42, "mensagem": "Motor rejeitou a pausa (409): ..." }
  ]
}
```

Erros:
- Funcionalidade inexistente → **404** (`Funcionalidade não encontrada`);
- Motor indisponível para **todas** as tarefas elegíveis → **400**
  (falha parcial do motor segue **200** com `erros` por tarefa);
- `:id` não numérico → **400** (ParseIntPipe).

Ator de auditoria: e-mail/usuário autenticado (fallback `usuario`), mesma
convenção de `toggle-deploy-autorizado` (§8.6). Papéis: `admin`, `gerente`.

### 8.7 Shape do objeto funcionalidade

> As seções de exclusão/desvínculo (task-p2-1229) foram adicionadas ao final
> como [§8.9](#89-desvincular-tarefa-do-bloco) e [§8.10](#810-excluir-funcionalidade) —
> a numeração §8.7/§8.8 não mudou.

| Campo | Tipo | Observação |
|---|---|---|
| `id` | number | PK |
| `projectSlug` | string | slug do projeto gerenciado (`projects_captados.slug`) |
| `slug` | string | kebab-case; imutável após criação; `UNIQUE (projectSlug, slug)` |
| `nome` | string | nome exibível |
| `descricao` | string \| null | |
| `baseBranch` | string | padrão `base-desenvolvimento` |
| `status` | `em_andamento` \| `concluida` | D12 |
| `syncState` | `ok` \| `conflict` | conflito do merge da varredura base → feat |
| `lastSyncedBaseSha` | string(40) \| null | sha da base em que a feat foi sincronizada |
| `deployAutorizado` | boolean | decisão humana (D10); toggle em §8.6 |
| `autorizadoPor` | string \| null | último autor (preservado em revogações) |
| `autorizadoEm` | ISO-8601 \| null | timestamp da última autorização |
| `ambienteTesteUrl` | string \| null | ambiente de testes por funcionalidade (§7 do doc) |
| `tarefas_vinculadas` | array | **aditivo** (task-p2-1219/1229) — presente no listamento (§8.2) e no get (§8.4); array vazio quando o bloco não tem tarefas |
| `tarefas_vinculadas[].codigo` | string \| null | **aditivo** (task-p2-1229) — `tarefas.external_id`; null quando a tarefa não tem código externo (tela cai no fallback `#<id>`) |
| `createdAt` / `updatedAt` | ISO-8601 | |

### 8.8 Testes de referência (criação de tarefa com/sem funcionalidade)

Cobertura automatizada do contrato v1.4 (criação de tarefa e campo
Funcionalidades no diálogo *Nova tarefa* do Mapa de agentes):

| Arquivo | Escopo |
|---|---|
| `projects/gerenteagentes/api/__tests__/gerenteagentes.controller.task-create.spec.ts` | Controller repassa `funcionalidadeId` ao serviço quando informado; normaliza ausente/`null` para `null` sem alterar o comportamento. |
| `projects/gerenteagentes/api/__tests__/gerenteagentes.service.task-create-funcionalidade.spec.ts` | Serviço: vínculo do mesmo projeto gravado em `tarefas.funcionalidade_id` na MESMA transação; inexistente → 404 sem criar; de outro projeto → 400 sem criar; sem `funcionalidadeId` (ausente/`null`) → `funcionalidade_id = NULL` sem consultar a tabela. |
| `projects/gerenteagentes/screens/__tests__/OperationMapScreen.novaTarefaFuncionalidade.test.tsx` | Diálogo *Nova tarefa* (Mapa de agentes): seleção de projeto carrega as funcionalidades e o POST envia `funcionalidadeId` numérico; trocar o projeto reseta a seleção; envio sem seleção não envia `funcionalidadeId`; erro/403 na carga degrada para lista vazia sem bloquear a criação; `TarefaForm` sem a prop `funcionalidades` não renderiza o campo (comportamento da `NovaTarefaScreen` preservado). |

### 8.9 Desvincular tarefa do bloco

**DELETE /api/gerenteagentes/funcionalidades/:id/tarefas/:taskId/vincular**

(task-p2-1229). Espelho do §8.3 — zera `tarefas.funcionalidade_id` (a tarefa
**continua existindo**; apenas o vínculo é removido) e atualiza
`tarefas.updated_at`. Sem body. Sucesso recarrega a lista de funcionalidades na
tela (a linha da tarefa some do bloco sem reload da página).

**Response 200:** tarefa atualizada (shape completo da tarefa, como no §8.3 —
`funcionalidadeId` agora `null`).

Erros:
- Tarefa inexistente → **404** (`Tarefa não encontrada`);
- Funcionalidade inexistente → **404** (`Funcionalidade não encontrada`);
- `:id`/`:taskId` não numéricos ou não positivos → **400**;
- **409** motivo canônico **`vinculo_inexistente`** — a tarefa não está
  vinculada a esta funcionalidade (`tarefa.funcionalidade_id !== :id`); nada é
  alterado;

A tela traduz o 409 canônico para mensagem inline no card (o card permanece
montado).

### 8.10 Excluir funcionalidade

**DELETE /api/gerenteagentes/funcionalidades/:id**

(task-p2-1229). Exclusão **física** da linha de `funcionalidades`. Sem body.

**Ordem de checagem (e o que cada resposta significa):**

| Condição | Resposta | Corpo/efeito |
|---|---|---|
| `:id` não numérico ou ≤ 0 | **400** | `id de funcionalidade inválido` |
| Funcionalidade inexistente | **404** | `Funcionalidade não encontrada` |
| ≥1 tarefa com `tarefas.funcionalidade_id = :id` | **409** | motivo canônico **`funcionalidade_tem_tarefas`** — **nada é apagado**; desvincule as tarefas antes (via §8.9 ou §8.3) |
| `ambienteTesteStatus` ∈ (`subindo`, `ativo`) | **409** | motivo canônico **`ambiente_teste_ativo`** — evita vazar compose project/portas órfãos; derrube o ambiente antes |
| Caso contrário | **200** | DELETE físico da linha |

```json
// Response 200
{
  "id": 1,
  "slug": "checkout-pago",
  "nome": "Checkout com Pago",
  "excluida": true
}
```

> **FKs históricas (migrations 0112–0114):** `tarefas`/`bloqueios`/
> `deploy_requests`/`deploy_batches` têm `ON DELETE SET NULL` sobre
> `funcionalidade_id` — registros associados sobrevivem à exclusão com
> `funcionalidade_id = NULL`. Nenhuma migration nova é necessária.

Na tela (Mapa de agentes → painel de funcionalidades), o botão de excluir só
aparece quando o bloco **não tem nenhuma tarefa vinculada** (`tarefas_vinculadas`
vazio); a ação passa por diálogo de confirmação e os 409 canônicos viram
mensagem inline traduzida no card.

### 8.11 Testes de referência — exclusão/desvínculo (task-p2-1229)

| Arquivo | Escopo |
|---|---|
| `projects/gerenteagentes/api/__tests__/gerenteagentes.controller.funcionalidades.spec.ts` | Controller expõe `DELETE funcionalidades/:id` e `DELETE funcionalidades/:id/tarefas/:taskId/vincular` repassando params ao serviço. |
| `projects/gerenteagentes/api/__tests__/gerenteagentes.service.tarefas-vinculadas.spec.ts` | `tarefas_vinculadas` com campo aditivo `codigo` (= `external_id`, null sem código); exclusão física: 404 inexistente, 409 `funcionalidade_tem_tarefas`, 409 `ambiente_teste_ativo`, 200 sem tarefas/ambiente; desvínculo: 404 tarefa/funcionalidade, 409 `vinculo_inexistente`, 200 zerando `funcionalidade_id`. |
| `projects/gerenteagentes/screens/__tests__/FuncionalidadesPanel.test.tsx` | Casos (u)–(z): botão excluir aparece **apenas** com `tarefas_vinculadas` vazio; exclusão exige confirmação e dispara DELETE §8.10 (card some ao recarregar); 409 `funcionalidade_tem_tarefas`/`ambiente_teste_ativo` viram mensagem inline traduzida; desvínculo por tarefa dispara DELETE §8.9 com código à esquerda (fallback `#<id>` em payload legado). |

---

## 9. Calibração de Modelos (V8)

### 9.1 GET relatorios/calibracao-modelos

**GET `/api/gerenteagentes/relatorios/calibracao-modelos`**

**Roles:** `admin`, `gerente`, `operador` (JWT de usuário com escopo do projeto).

Leitura pura de `motor_subtask_reviews` (uma linha por revisão/rodada/opinião com
`outcome` reconciliado pela T10), agregando o V5 (confiança declarada) + V2
(citações) + V7 (outcome pós-merge) do desenho
([docs/REVISAO-ANALISTA-SUBTAREFAS.md](docs/REVISAO-ANALISTA-SUBTAREFAS.md) §4):
*"quando o modelo X disse 90%+, quantas vezes tinha razão?"*. A SQL canônica
(`FLOOR(confidence/10)*10` por modelo, `WHERE outcome IS NOT NULL`, ordem
`model asc, faixa asc`) vive em `api/calibracao-modelos.ts` e tem paridade
travada por teste. Executada uma vez por chamada; sem dados (pré-wiring) →
`itens: []`.

```json
{
  "itens": [
    { "modelo": "testes/modelo-zulu", "faixa": 90, "faixaLabel": "90–100",
      "total": 4, "taxaSobrevivencia": 0.75, "taxaCitacoesValidas": 0.5 },
    { "modelo": "testes/modelo-zulu", "faixa": 80, "faixaLabel": "80–90",
      "total": 2, "taxaSobrevivencia": 1, "taxaCitacoesValidas": null },
    { "modelo": "desconhecido", "faixa": null, "faixaLabel": "—",
      "total": 1, "taxaSobrevivencia": 0, "taxaCitacoesValidas": 1 }
  ],
  "geradoEm": "2026-12-07T19:30:00.000Z"
}
```

Semântica: `modelo` normalizado (`normalizeModelNameOr`; `model NULL` →
`desconhecido`); `faixa` = dezena inicial da banda (`90` = `[90,100)`; `null`
quando a confiança não foi declarada); taxas são frações 0–1 do **grupo**
(agregadas, não média de médias), com `taxaCitacoesValidas: null` quando o
grupo não tem citações (`SUM(citations_total)=0` — ausência ≠ 0%).

Consumido por `CalibracaoModelosScreen` (nav *Relatórios → Calibração de
Modelos*, rota `relatorios/calibracao-modelos`; ordenação de exibição com
faixa descendente por modelo). **Limite v1:** o endpoint apenas expõe os
números — nenhuma política automática os consome (reordenar a cadeia ANALYST
por precisão medida é futuro, §9 do desenho). Referência completa (tela,
estados, fixtures de aceite): [docs/PAINEL-CALIBRACAO-MODELOS.md](docs/PAINEL-CALIBRACAO-MODELOS.md).

Cobertura de contrato: `api/__tests__/calibracao-modelos.spec.ts` (paridade
SQL + normalização com fixture pré-calculado),
`api/__tests__/gerenteagentes.service.calibracao-modelos.spec.ts` (shape
`{ itens, geradoEm }`, rota/roles, pré-wiring),
`motor-v3/test/review-calibration-v8-mysql.test.ts` (MySQL real com fixture),
`screens/__tests__/CalibracaoModelosScreen.test.tsx` (tela).

## 10. Verificações Pós-Deploy — Motor v3 (detalhe com tarefas corretivas)

Contrato completo das rotas de verificações pós-deploy em
`docs/VERIFICACOES-POS-DEPLOY-UI.md`. Ampliação aditiva registrada aqui por ser
mudança de contrato da API (task informacao-tarefa-verificacao-posdeploy):

**GET `motor-v3/verificacoes-pos-deploy/:id`** passou a devolver o campo
ADITIVO **`tarefasCorretivas: Array<{ id, external_id, titulo }>`** — as tarefas
corretivas que o monitor criou para o lote (`PostDeployVerifier.createCorrectionTask`).

- Associação exclusivamente por dado persistido: `external_id` canônico
  `postdeploy-{hash8(batch_id)}-{taskId}-{sev}-{ms}` (hash8 = sha256 hex do
  batch_id nos 8 primeiros chars; ver `buildCorrectionExternalId`). O service
  recalcula o hash e consulta `tarefas` no banco do motor com prefixo restrito ao
  lote (`LIKE 'postdeploy-<hash8>-%'`, parâmetro vinculado), ordenado por
  `created_at DESC, id DESC`. Tarefas de outros batches nunca vazam.
- Campo SEMPRE presente: verificações consistentes/inconclusivas/históricas ou
  sem corretivas devolvem `[]`; shape uniforme, nunca omitido.
- NÃO depende de tarefa_eventos/motor_operation_log (eventos gravados via
  safeRecord com chave `batch:<batchId>` não resolvem linha em `tarefas` pelo
  TaskEventRecorder); nenhuma migration nova; PostDeployVerifier inalterado.

Cobertura de contrato: `api/__tests__/gerenteagentes.service.verificacoes-pos-deploy.spec.ts`
(detalhe expõe as duas corretivas do lote, sem vazar outro batch; campo `[]` sem
corretivas) e paridade do hash na convenção do motor em
`motor-v3/test/postdeploy-id-bounds-2276.test.ts` bloco `(d)` — o hash8 usado
pelo service é exatamente o segmento do batch que a função do motor grava no
external_id das corretivas.

## 11. Calibração da Revisão de Plano

Funcionalidade 9 — revisao-de-plano-analista (task-p2-1402/2499). Insumo para a
decisão "a etapa de revisão de plano se paga ou o ganho é melhor no prompt do
analista": contadores de acerto/skip por período, distribuição dos tipos de
mudança que o revisor fez no plano e custo médio da sessão de revisão.

### 11.1 GET relatorios/calibracao-revisao-plano

**GET `/api/gerenteagentes/relatorios/calibracao-revisao-plano`**
Roles: `admin`, `gerente`, `operador`. Agregação somente leitura de
`task_plan_reviews` (migrations 0160 + campos de auditoria 0160), filtrando
`veredito IS NOT NULL`. A SQL canônica e a agregação vivem no módulo puro
`api/calibracao-revisao-plano.ts` (zero imports NestJS/DB/rede), mesma família
de `calibracao-revisao.ts`; paridade travada por teste.

**Filtro de período (query string, opcional):**

| Parâmetro | Semântica |
|-----------|-----------|
| `dias` | Inteiro positivo (ex. `7`, `30`, `90`) — janela dos últimos N dias (`criado_em >= hoje-N`, fuso local do servidor). Incompatível com `desde`/`ate` (400 se combinados). |
| `desde` / `ate` | `YYYY-MM-DD` ou ISO completo — intervalo fechado comparado a `criado_em`. `desde > ate` → 400. |
| (nenhum) | Todo o histórico, sem filtro de data (`periodo: { desde: null, ate: null }`). |

Entrada inválida → `400` com mensagem PT-BR. Tabela ausente (banco
pré-migration 0158) ou sem dados → estrutura **zerada** (`totalRevisoes: 0`,
percentuais `0`, `duracaoMediaMs: null`, arrays vazios), nunca `500`.

```json
// Response 200
{
  "periodo": { "desde": "2026-12-23", "ate": null },
  "totais": {
    "totalRevisoes": 6, "identico": 2, "alterado": 2, "skip": 1, "rejeitado": 1,
    "pctIdentico": 33.3, "pctAlterado": 33.3, "pctSkip": 16.7, "pctRejeitado": 16.7,
    "duracaoMediaMs": 121.8
  },
  "distribuicaoMudancas": { "fusao": 2, "divisao": 2, "adicao": 2, "remocao": 3, "ajuste_escopo_criterio": 4 },
  "porModelo": [
    {
      "modelo": "llama-cpu-qwen4/qwen4-35b-a3b-cpu", "provider": "llama-cpu-qwen4",
      "totalRevisoes": 2, "identico": 1, "alterado": 1, "skip": 0, "rejeitado": 0,
      "pctIdentico": 50, "pctAlterado": 50, "pctSkip": 0, "pctRejeitado": 0,
      "duracaoMediaMs": 90
    }
  ],
  "geradoEm": "2026-12-30T01:00:00.000Z"
}
```

- `duracaoMediaMs`: média dos `duracao_ms` **não nulos** com 1 casa decimal
  (totais e `porModelo`); `null` quando o grupo não tem nenhuma duração.
- `distribuicaoMudancas`: soma de `diff_json.changeTypes`
  (`fusao`/`divisao`/`adicao`/`remocao`/`ajuste_escopo_criterio` — espelho de
  `PLAN_REVIEW_CHANGE_TYPES` em `motor-v3/src/review/planReviewDiff.ts`),
  tolerante a JSON string ou objeto e a linhas antigas com `diff_json = NULL`.
- `porModelo`: agrupamento por `(modelo ?? 'nao_informado', provider)`,
  ordenado por `totalRevisoes DESC, modelo ASC`.
- Percentuais sempre com 1 casa decimal; `0` quando `totalRevisoes === 0`.

Consumidor: bloco de calibração da revisão de plano na tela do Mapa de agentes
(nenhum dashboard novo — o Mapa já comporta o bloco).

**Campo aditivo `task.planReview` no `motor-detail` (§3.4):** resumo da última
revisão da tarefa (`null` quando não há revisão ou tabela ausente), usado pelo
badge "plano revisado (n→m)" / "revisão de plano pulada". Não afeta
`taskDetailSnapshotSchema` (task é `z.record` aberto).

Cobertura de contrato: `api/__tests__/calibracao-revisao-plano.spec.ts`
(fixture pré-calculada: totais, percentuais, distribuição, média, quebra por
modelo, período e SQL canônica) e
`api/__tests__/gerenteagentes.service.calibracao-revisao-plano.spec.ts`
(service executa a SQL canônica com filtro, shape da resposta, zeros sem
tabela/dados, 400 para período inválido, rota + roles + delegação do
controller, `task.planReview` presente/`null` no motor-detail).

## CRUD genérico — nomes de filtros e `orderBy` (`CrudService.colunaDaTabela`)

Nas rotas do CRUD genérico (`GET /api/:projeto/:resource`, ex.:
`GET /api/gerenteagentes/subtarefas`), os parâmetros de query **desconhecidos**
(isto é, que não correspondem a parâmetros de controle como paginação, busca ou
ordenação) são tratados automaticamente como **filtros de igualdade** sobre as
colunas da tabela.

### Nomes aceitos e ordem de precedência

Tanto para filtros quanto para `orderBy`, a resolução em
`apps/api/src/modules/crud/crud.service.ts` (`colunaDaTabela`) aceita dois
formatos, nesta ordem de precedência:

1. **Chave do campo no schema Drizzle (`camelCase`)** — verificada primeiro por
   lookup direto em `getTableColumns(tabela)[nome]` (ex.: `tarefaId`).
2. **Nome da coluna física no MySQL (`snake_case`)** — se não houver chave
   direta, busca por `col.name === nome` entre as colunas da tabela (ex.:
   `tarefa_id`).

### Respostas de erro (`400 Bad Request`)

- **Nome inexistente:** retorna `400` com `Coluna desconhecida: <nome>`.
- **Nome ambíguo:** se mais de uma propriedade do schema mapear para a mesma
  coluna física (`col.name === nome`), retorna `400` com
  `Coluna ambígua: <nome>`.
- **Caso especial (`tarefas` do motor):** o filtro `status` (e também um
  `orderBy=status:...`) retorna `400` orientando o uso da via canônica:
  `GET /api/<slug>/tarefas-com-status[?status=...]`. A mensagem cita o slug do
  projeto, ex.: ``tarefas não possuem coluna status (status é derivado pelo motor); use GET /api/gerenteagentes/tarefas-com-status[?status=...]``.
  Isso vale apenas quando o resource resolvido é a tabela `tarefas` do Motor;
  projetos cujo resource possua uma coluna `status` genuína não mudam de
  comportamento. Detalhes da rota canônica na seção §12 abaixo.

---

## 12. Tarefas com Status Derivado — via canônica (`GET /api/:projeto/tarefas-com-status`)

A tabela física `tarefas` do Motor **não possui coluna `status`**: o estado de
uma tarefa é sempre **derivado dos fatos operacionais** (análise iniciada,
clarification pendente, interação aguardada, bloqueios ativos, deploy etc.)
pelo módulo `motor-v3/src/status/DerivedTaskStatus.ts`. Consequências de contrato:

- O CRUD genérico (`GET /api/:projeto/tarefas`) rejeita `?status=` e
  `orderBy=status:` com `400`, orientando exatamente esta rota (ver anexo
  «CRUD genérico — nomes de filtros e `orderBy» logo acima).
- Qualquer tentativa de gravar status em tarefas cai no mesmo princípio: o
  PATCH de status existe como rota mas o service responde `BadRequest`
  («status é derivado dos fatos operacionais»). Para mudar o estado, muda-se os
  fatos; para ler o estado, usa-se a rota derivada abaixo.

### Rota

```
GET /api/:projeto/tarefas-com-status[?projetoId=<id>][&status=<valor>]
```

| Query param | Tipo | Descrição |
|---|---|---|
| `projetoId` | number (opcional) | Filtra as tarefas por projeto específico. Quando omitido, retorna as tarefas conforme o escopo padrão do projeto da URL. Convertido via `Number()` no controller — valor não numérico resulta em `NaN` e nenhum filtro adicional é aplicado. |
| `status` | string (opcional) | Filtra pelo **status derivado** após o cálculo. Valores aceitos: os 15 de `DerivedTaskStatus` listados abaixo. Valor fora do conjunto ⇒ `400 Bad Request`. |

**Roles exigidas:** `admin`, `gerente`, `operador` (`@Roles('admin','gerente','operador')`).

**Ordenação:** as tarefas são retornadas por `createdAt DESC`.

**Paginação:** esta rota **não pagina** — retorna todas as tarefas do escopo;
filtros que se aplicam depois do mapeamento (ver semântica).

### Semântica do status derivado

O resolver projeta os fatos operacionais persistidos (`analysis_started_at`,
`clarification_pending_at`, `awaiting_interaction`, bloqueios ativos,
terminal status, sucesso/falha/cancelamento de deploy etc.) para cada tarefa e
devolve um dos 15 valores canônicos. Observações:

- O filtro `?status=` é aplicado **em memória, após o mapeamento**: primeiro o
  service carrega/mapeia as tarefas com seu status derivado, depois descarta as
  que não casam com o valor pedido.
- Se o cálculo do status de uma tarefa falhar durante o processamento, o
  fallback da linha é `'planned'` — a resposta nunca estoura por causa de uma
  única tarefa.
- `queueStatus` (fila) **não substitui** este status: eles respondem perguntas
  diferentes (posição na fila vs. estado operacional derivado).

### Os 15 valores válidos de `DerivedTaskStatus`

Fonte canônica: `motor-v3/src/status/DerivedTaskStatus.ts`
(`DERIVED_TASK_STATUS_VALUES`). Valores aceitos no query param `?status=`, em
ordem de declaração:

| # | Valor |
|---|---|
| 1 | `draft` |
| 2 | `planned` |
| 3 | `analyzing` |
| 4 | `awaiting_clarification` |
| 5 | `awaiting_interaction` |
| 6 | `ready` |
| 7 | `running` |
| 8 | `paused` |
| 9 | `completed` |
| 10 | `closed` |
| 11 | `deployed` |
| 12 | `blocked` |
| 13 | `motor_fix` |
| 14 | `failed` |
| 15 | `cancelled` |

Qualquer outro valor responde **`400 Bad Request`** com a mensagem
``Status inválido: <valor>. Valores aceitos: draft, planned, analyzing, awaiting_clarification, awaiting_interaction, ready, running, paused, completed, closed, deployed, blocked, motor_fix, failed, cancelled`` —
ou seja, o erro lista os valores aceitos para autocorreção do chamador.

### Exemplos

Exemplos ilustrativos (slug `gerenteagentes`, id numérico fictício):

```
GET /api/gerenteagentes/tarefas-com-status?projetoId=<id-do-projeto>&status=running
Authorization: Bearer <token>
→ 200 OK — tarefas do projeto 640 cujo status derivado é `running`, por createdAt DESC.

GET /api/gerenteagentes/tarefas-com-status?status=inativa
→ 400 Bad Request — "Status inválido: inativa. Valores aceitos: draft, planned, ..."
```

### Fronteira entre as duas vias de leitura de tarefas

| Via | Papel quando há dúvida sobre status |
|---|---|
| `GET /api/:projeto/tarefas?status=...` (CRUD genérico) | **Não é a via de status.** Responde `400` com orientação explícita apontando para `tarefas-com-status`. Mantém-se apenas para CRUD/leitura das colunas físicas da tabela. |
| `GET /api/:projeto/tarefas-com-status[?status=...]` | **Via canônica** de listagem/filtragem por estado operacional derivado. É onde consumidores devem consultar e filtrar o status de tarefas. |

Regra prática: qualquer chamada que precise do *estado* da tarefa usa
`tarefas-com-status`; qualquer chamada que precise dos *dados cadastrados*
da linha usa o CRUD genérico (sem filtro nem ordenação por `status`).

