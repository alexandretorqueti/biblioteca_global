<!-- Teste motor-v2 -->
<!-- Comentário de teste: o fluxo real de execução foi testado. -->

# Biblioteca Global (v2)

Plataforma da **Global Tecnologia** que gera sistemas a partir de configuração:
autenticação (`AuthPanel`), seleção de projeto e montagem automática do sistema
(`GeradorSistema`) a partir de uma config JSON derivada do modelo de dados.

> Especificação completa: [`POC_DEFINICOES.md`](./POC_DEFINICOES.md) ·
> Plano de execução: [`ETAPAS_DESENVOLVIMENTO.md`](./ETAPAS_DESENVOLVIMENTO.md) ·
> Backup funcional da v1: `biblioteca_old/` (referência — nunca editar).

## Arquitetura

- **100% TypeScript** (zero `.js`, tipagem estrita, `no-explicit-any` = erro).
- Monorepo npm workspaces:

```
packages/
  ui/           @biblioteca-global/ui          — componentes React 19 + MUI 7 (sem HTTP)
  api-client/   @biblioteca-global/api-client  — única camada que fala HTTP (tipada)
  shared/       @biblioteca-global/shared      — contratos únicos front ↔ back
apps/
  api/          NestJS — auth, usuários, projetos, CRUD genérico por resource
  web/          React 19 + Vite — login → seleção de projeto → sistema gerado
projects/
  <slug>/       schema.ts (fonte da verdade) + migrations + screens + config
database/
  migrations/   SQL versionado do database core
```

- **Banco:** MySQL 8 — um database `core` (plataforma) + um database
  `projeto_<id>` por projeto (isolamento físico; o database vem do token,
  nunca do payload).
- **Auth:** JWT por projeto — access token curto com `{ sub, projetoId, perfil }`;
  refresh token global revogável.
- **Fonte única:** `schema.ts` (Drizzle) → migrations SQL, validação Zod e
  config JSON do `GeradorSistema`.

## Ambiente de desenvolvimento

Pré-requisitos: Node >= 22, Docker Compose.

```bash
npm install --include=dev      # o container roda NODE_ENV=production: SEMPRE --include=dev
cp .env.example .env           # e ajuste as senhas/segredos
./deploy.sh                    # deploy blue/green canônico (web/API/Motor em slots)
```

⚠️ Desde o incidente de 22/12/2026 um `docker compose up` cru na raiz falha com erro intencional (`API_HOST_PORT:?use deploy.sh (blue/green)` etc.) — não suba a stack diretamente. Protocolo completo: [`docs/PROTOCOLO-DEPLOY-BLUE-GREEN.md`](./docs/PROTOCOLO-DEPLOY-BLUE-GREEN.md) · contexto do incidente: [`docs/INCIDENTE-2026-12-22-DEPLOY-PARALELO.md`](./docs/INCIDENTE-2026-12-22-DEPLOY-PARALELO.md).

Scripts raiz: `npm run dev|build|test|lint|typecheck`.

## Token de acesso para IA local (`IA_LOCAL_TOKEN`)

Para permitir que uma **IA local** autentique nas APIs da biblioteca e dos projetos:

```bash
openssl rand -hex 32   # gerar o token (mínimo 32 caracteres)
```

e coloque o valor em `IA_LOCAL_TOKEN=` no `.env` da raiz do projeto (o compose repassa para a API; opcionalmente restrinja os slugs com `IA_PROJETOS_PERMITIDOS=`). A IA então troca o token por um JWT via `POST /api/auth/ia-token` e usa o `accessToken` como Bearer nas APIs. Revogação = remover a variável do `.env` + reiniciar a API. Runbook completo: [`docs/TOKEN-IA-LOCAL-RUNBOOK.md`](./docs/TOKEN-IA-LOCAL-RUNBOOK.md).

## Acesso local

- Aplicativo: `http://localhost:5174`
- API: `http://localhost:3003/api`
- MySQL: `localhost:3308`

O container da API aplica migrations e o seed idempotente antes de iniciar.
Consulte o [`MANUAL_DESENVOLVIMENTO.md`](./MANUAL_DESENVOLVIMENTO.md) para
criar/evoluir componentes e projetos. O aceite e o progresso ficam em
[`ETAPAS_DESENVOLVIMENTO.md`](./ETAPAS_DESENVOLVIMENTO.md).
