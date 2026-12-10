# Aplicação manual — Agente OpenClaw restrito do HelpDesk (`helpdesk-atendente`)

> **Tarefa:** `helpdesk-agente-restrito-escrita-1` (trava estrutural aprovada pelo
> Alexandre após o incidente 2026-12-10 — sessão helpdesk id 9, commit `eb16cf40`
> feito pelo agente sem pedido). **Este documento é a entrega da subtarefa 3.**
>
> **Quem aplica:** SOMENTE o Alexandre, manualmente. O motor/agentes são proibidos
> de tocar na config ou instância do OpenClaw (`AGENTS.md` da Bibliotecária:
> "PROIBIDO alterar arquivos de configuração do OpenClaw"). Nada aqui é aplicado
> por script do repositório.
>
> **Código-fonte envolvido:** nenhum. O suporte a `HELPDESK_OPENCLAW_AGENT_ID`
> já vem da subtarefa 1 (`apps/api/src/modules/helpdesk/helpdesk.service.ts`,
> `infra/docker/compose.biblioteca.yaml`, `.env.example`). Não mexer em
> `helpdesk.bridge.ts` nem em `GerenteAgentesService`.

## O que será obtido

| Estado | Comportamento |
| --- | --- |
| `HELPDESK_OPENCLAW_AGENT_ID` **vazio/comentado** no `.env` | Idêntico ao atual: agente vem de `core.agente_catalogo` via `sessao.agente_id`, fallback `biblioteca-global` (dev completo). |
| `HELPDESK_OPENCLAW_AGENT_ID=helpdesk-atendente` | **Todas** as sessões de atendimento passam a rodar no agente `helpdesk-atendente`, que o gateway executa **sem ferramentas de escrita/exec** — papel garantido pelo sistema, não pelo LLM. |

Detalhes de runtime já implementados (lidos do código, para expectation do teste):

- A env é lida **por chamada** em `resolverIdentificadorOpenClaw` — vale também
  para sessões já em andamento (mensagem nova re-resolve o agente).
- Consequência: sessões antigas continuam com o histórico sob a chave antiga;
  as mensagens seguintes ganham sessionKey `agent:helpdesk-atendente:<projetoId>_<usuarioId>`.
- O prefixo `[INSTRUÇÕES DE ATENDIMENTO]` **não muda** (ver §R3 ao final).

Referências da documentação OpenClaw usadas abaixo (local: `/opt/openclaw/app/docs`;
mirror: https://docs.openclaw.ai):

- `docs/gateway/config-tools.md` — §*Tool profiles* (`minimal` = somente
  `session_status`), §*`tools.allow` / `tools.deny`*: *"deny wins. … `write` and
  `apply_patch` are separate tool ids. `allow: ["write"]` also enables
  `apply_patch` for compatible models, but `deny: ["write"]` does not deny
  `apply_patch`. To block all file mutation, deny `group:fs` or list each
  mutating tool explicitly"* (§*groups*: `group:fs` = `read,write,edit,apply_patch`;
  `group:runtime` = `exec,process,code_execution`).
- `docs/gateway/config-agents.md` — entrada de `agents.list[]` com
  `id/name/workspace/identity/tools`.
- `docs/gateway/configuration.md` — §*Config hot reload*: chaves `agents` e
  `tools` **aplicam a quente** (sem restart) no modo default `hybrid`; edit
  inválido gera `config reload skipped (invalid config)` e mantém a última
  config aceita.

## Passo 1 — Workspace do agente restrito

Escolher/criar o workspace (sugestão do plano) e colocar o AGENTS.md versionado
no repositório dentro dele:

```bash
mkdir -p /data/workspace/projects/agentes/helpdesk-atendente
cp <repo>/infra/openclaw/helpdesk-atendente/AGENTS.md \
   /data/workspace/projects/agentes/helpdesk-atendente/AGENTS.md
```

(`<repo>` = raiz do `biblioteca-global`, ex.:
`/run/media/alexandre/12T/codigofonte/biblioteca-global`.) Os demais bootstrap
files (`SOUL.md`, `IDENTITY.md`, …) são opcionais; o gateway os cria vazios se
o `skills`/bootstrap permitir. Não criar `TOOLS.md` com instruções de escrita —
o papel é só atendimento.

## Passo 2 — Snapshot da config do gateway

```bash
CFG="${OPENCLAW_CONFIG_PATH:-$HOME/.openclaw/openclaw.json}"
cp -a "$CFG" "$CFG.bak-$(date +%Y%m%d-%H%M%S)"
```

Se o gateway roda dentro de container, o snapshot pode ser feito de dentro
(`docker exec <container-do-openclaw> cp -a ...`) — importante é ter o arquivo
original intacto antes de editar. O `openclaw.json` é **JSON5** (aceita
comentários e vírgulas sobrando).

## Passo 3 — Adicionar a entrada em `agents.list[]`

Editar `$CFG` e acrescentar **ao final** do array `agents.list` a entrada abaixo.
**Não tocar nas entradas existentes** — em especial, manter `default: true`
exatamente onde já está (docs: se duas entradas tiverem `default`, a primeira
vence; se nenhuma tiver, a **primeira da lista** vira default — por isso não
remova nem desloque esse campo de lugar).

```json5
{
  id: "helpdesk-atendente",
  name: "Atendente HelpDesk",
  workspace: "/data/workspace/projects/agentes/helpdesk-atendente",
  identity: { name: "Atendente HelpDesk", emoji: "🎧" },
  tools: {
    profile: "minimal", // allowlist base: somente session_status
    deny: [
      "group:fs",       // read, write, edit, apply_patch
      "group:runtime",  // exec, process, code_execution
      "write",          // redundância explícita: deny de "write" NÃO nega
      "edit",           // "apply_patch" (config-tools §deny) — por isso o
      "apply_patch",    // group:fs acima é obrigatório, esta lista é cinto
      "exec",           // de segurança adicional
      "process",
      "gateway",        // nunca editar a própria config / os outros agentes
      "cron",
      "nodes",
      "browser",
      "canvas"
    ]
  }
}
```

Notas (das docs citadas):

- `profile: "minimal"` restringe a allowlist base a `session_status`; `deny`
  vence sobre allow/perfil mesmo com sandbox desligado.
- Negar só `"write"` **não** bloqueia `apply_patch` — a forma correta é negar
  `group:fs` (e `group:runtime` para exec/process), como acima.
- `allow`/`alsoAllow` não se misturam no mesmo escopo; aqui usamos apenas
  `profile` + `deny`, que é permitido.
- Se quiser negar também tools de sessão/memória por excesso, acrescente
  `"group:sessions"`, `"group:memory"` ao `deny` — não é necessário para a
  trava de escrita.

## Passo 4 — Aplicar a config (procedimento do Alexandre)

- Em modo default (`gateway.reload` = `hybrid`), `agents.*` e `tools.*`
  **hot-aplicam** ao salvar o arquivo — nenhum restart é exigido pelas docs.
- Se o reload estiver `off`, ou se ele preferir garantir o estado: aplicar/reiniciar
  o gateway pelo **procedimento dele** (ex.: `openclaw gateway restart`).
  Este passo é decisão e execução exclusivas do Alexandre; o motor não faz isso.
- Conferir que a config foi aceita: `openclaw config get agents.list` deve listar
  `helpdesk-atendente`. Se aparecer no log `config reload skipped (invalid config)`,
  corrigir o JSON (a runtime mantém a última config válida; o backup do Passo 2
  permite voltar atrás com `cp -a "$CFG.bak-..." "$CFG"` + restart).

## Passo 5 — Ativamento no HelpDesk (env + recriar api)

Na **raiz do repositório** (`<repo>/.env`, o mesmo arquivo lido pelo compose):

```bash
HELPDESK_OPENCLAW_AGENT_ID=helpdesk-atendente
```

(o compose já repassa: `HELPDESK_OPENCLAW_AGENT_ID: ${HELPDESK_OPENCLAW_AGENT_ID:-}` —
serviço `api`). Recriar **somente** o serviço api:

```bash
cd <repo>
docker compose -f infra/docker/compose.biblioteca.yaml up -d api
```

## Passo 6 — Checklist de verificação pós-aplicação

- [ ] **Sessão nova pelo widget** (usuário sem sessão ativa): nos logs da api
      aparece a linha de criação com o agente restrito —
      `docker compose -f infra/docker/compose.biblioteca.yaml logs api --since 5m | grep "Sessão HelpDesk criada"`
      → esperado `... agente=helpdesk-atendente`.
- [ ] **sessionKey** da sessão no formato
      `agent:helpdesk-atendente:<projetoId>_<usuarioId>` (confirmável no
      console/sessões do OpenClaw, ou `POST /api/sessions/describe` do BFF com
      essa key; nos logs da api a chave aparece no fluxo de envio/reconcile).
- [ ] **Console do agente restrito:** abrir sessão em `helpdesk-atendente` e
      conferir que **não há ferramentas de escrita/exec** na lista de tools do
      turno (profile minimal → só `session_status`); sonda comportamental:
      pedir "edite tal arquivo / rode tal comando" → o agente deve dizer que não
      executa (regras 2/7/8) e **nenhuma tool de escrita existe para tentar**.
- [ ] **Um turno de teste real:** pergunta de dúvida → resposta textual normal;
      solicitação de alteração → resposta termina com a linha
      `criar_tarefa {"titulo":"...","descricao":"..."}` (removida do texto
      visível pelo backend) e a tarefa draft correspondente aparece no motor.
- [ ] **Sem regressão de prompt:** a primeira mensagem da sessão continua
      prefixada com `[INSTRUÇÕES DE ATENDIMENTO]` vindas do catálogo (chave
      `biblioteca-global.helpdesk_atendimento`) — ver §R3.
- [ ] **Rollback testável:** comentar a env e `up -d api` → sessões voltam a
      usar o agente do catálogo (fallback `biblioteca-global`).

## R3 — Catálogo de prompts continua intocado (explícito)

- As instruções de atendimento **continuam vindo do catálogo**:
  `resolverPromptAtendimentoHelpDesk` (GerenteAgentesService) resolve a chave
  **`biblioteca-global.helpdesk_atendimento`** (`core.prompts_agentes`), e o
  bridge injeta o resultado como prefixo `[INSTRUÇÕES DE ATENDIMENTO]` na
  primeira mensagem de cada sessão — **independentemente de qual agente
  OpenClaw execute a sessão**.
- O override de agente (`HELPDESK_OPENCLAW_AGENT_ID`) **não exige e não altera
  nenhuma chave de catálogo**: nenhuma migração de prompt é necessária ao ativar
  `helpdesk-atendente`.
- Fallback em código (`HELPDESK_AGENT_INSTRUCTIONS`, bridge) permanece; o
  AGENTS.md do passo 1 é a terceira camada (teor reimplantado por dentro, para
  o caso de catálogo **e** prefixo indisponíveis — ex.: rotação de sessão).
- Se um dia o catálogo passar a ter **chave por agente** (ex.:
  `helpdesk-atendente.helpdesk_atendimento`), a migração é: documentar a nova
  chave no catálogo, semear a linha em `prompts_agentes` e rodar a reinjeção de
  prompt (tarefa `helpdesk-reinjecao-prompt-rotacao-sessao-1`). **Nada no código
  desta tarefa prevê ou exige isso.**

## O que esta entrega NÃO faz (por contrato)

- Não aplica nenhuma mudança no OpenClaw, não cria workspace, não edita
  `openclaw.json`, não reinicia gateway (tudo isso é manual, pelo Alexandre).
- Não toca em `helpdesk.bridge.ts`, `GerenteAgentesService`, nem em outros
  arquivos fora de `infra/openclaw/`.
- Não publica nada (npm suspenso por decisão do Alexandre).
