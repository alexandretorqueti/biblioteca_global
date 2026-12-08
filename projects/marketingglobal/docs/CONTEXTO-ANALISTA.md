# Contexto do Analista — Marketing Global
> Status: bootstrap pendente.
> Projeto: marketingglobal
> Criado em: 2026-12-02

## Identidade técnica
_A preencher após inspeção inicial._

## Arquitetura e módulos
_A preencher após inspeção inicial._

## Fontes de verdade
_A preencher após inspeção inicial._

## Decisões vigentes
_Nenhuma registrada._

## Limitações e riscos conhecidos
- **Lacuna — 16ª entidade `api_keys`** (macro #11, pos. 12/14, 2026-12-06):
  entidade derivada da especificação (UC-10/REQ-NF-007/REQ-F-003) durante a
  implementação da API para agentes, **ausente do JSON canônico da geração #11**.
  Sem tela no CRUD genérico (veto total de escopo, inclusive leitura); gestão
  pela superfície única `/api/apikeys`; persistência apenas SHA-256 do token +
  ponteiro do cofre (`chave_ref`). Registrada em
  `projects/marketingglobal/docs/ESPEC-CRUD.md` (st1) e reconfirmada por e2e na
  bateria de aceite (st5) — `docs/evidencias/macro-marketingglobal-12-st5-bateria-aceite.md`.
- **Bateria vitest só a partir da ROOT** do monorepo: rodar dentro de `apps/api`
  quebra a coleta (o `setupFiles: ./test/setup.ts` do config raiz não resolve).
- `apps/api/src/__tests__/openapi.spec.ts` sobe o AppModule completo e exige as
  variáveis do ambiente de deploy (`JWT_SECRET`, `COFRE_ENCRYPTION_KEY`,
  `AUTH_CODE_SECRET`, `PROVISION_TOKEN`, `TENANT_INGEST_TOKEN`, `FORJADOR_TOKEN`,
  `MYSQL_*`); fora do gate/compose falha por ambiente, não por regressão.

## Registro confirmado por tarefa
- **macro #11 — pos. 12/14 "API para agentes (OpenAPI + API key Produtor) e
  séries programáticas" (REQ-F-003, REQ-F-005, REQ-NF-007)** — subtarefa 5
  (verificação integrada, 2026-12-06): 5 critérios de aceite consolidados em
  bateria e2e nomeada com suite negativa + canário de segredo —
  `apps/api/src/__tests__/aceite-agentes-series.spec.ts` (21 testes, uma única
  stack Nest com facade `AgenteApiController` + gates
  Geracao/Aprovacao/Agenda + `SeriesController`, guards reais, LLM fake, zero
  MySQL/zero custo). Bateria completa da ROOT: **316 arquivos / 4551 testes
  passando / 14 skipped, exit 0**. Canário: nenhum token (6 valores semeados,
  incluindo revogada/inativa/desconhecida) em respostas HTTP, trilhas de
  auditoria, dump de repositório, storage ou documento OpenAPI; `api_keys`
  guarda só `token_hash` SHA-256 + `chave_ref`. Evidência:
  `docs/evidencias/macro-marketingglobal-12-st5-bateria-aceite.md`.
- **macro #11 — pos. 14/14 "Endurecimento operacional" subtarefa 3
  (teste automatizado de restore, 2026-12-06)**:
  `scripts/restore-marketingglobal.sh` restaura o backup mais recente em
  scratch (database `<banco>_RESTORE_TEST` + stage temporário de assets —
  nunca produção), compara contagens por tabela contra `metadados.json` e
  sha256+bytes dos assets contra `assets-manifest-inner.txt` (novo artefato
  do backup: sha256 por arquivo interno do pacote de assets). Teste negativo
  `--negative` (dump corrompido em cópia — original intacto) e manifest
  interno adulterado são detectados e sinalizados como FAIL. Encadeado no
  ciclo diário pelo CMD do serviço `backup` (backup → restore-validação →
  descarte do scratch), com resultado persistido em
  `<BACKUP_DIR>/logs/restore.log` + `restore-latest.txt` (relatório com
  timestamp). Smoke sem MySQL real: `scripts/test-restore-smoke.sh`
  (shims mysql/mysqldump — padrão da subtarefa 2); smoke da subtarefa 2 sem
  regressão (`TUDO_OK`). Evidência:
  `docs/evidencias/macro-marketingglobal-14-st3-restore-teste.md`.
