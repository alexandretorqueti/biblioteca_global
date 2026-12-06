# Evidência — Restore automatizado em scratch (macro #11, tarefa Endurecimento operacional, subtarefa 3 — REQ-NF-008)

> Data da execução: 2026-12-06T22:23:36Z (host de desenvolvimento — sem MySQL/Docker; validação via shims mysql/mysqldump, mesmo padrão do smoke da subtarefa 2).

## Scripts

- `projects/marketingglobal/scripts/restore-marketingglobal.sh` — restore em scratch (database `<banco>_RESTORE_TEST` + stage de assets temporário, nunca produção), comparação de contagens por tabela contra `metadados.json` e sha256+bytes dos assets contra `assets-manifest-inner.txt`, teste negativo `--negative`, log `restore.log` + relatório `restore-latest.txt`
- `projects/marketingglobal/scripts/test-restore-smoke.sh` — teste de fumaça (positivo + dump corrompido + manifest adulterado)
- `projects/marketingglobal/scripts/backup-marketingglobal.sh` — acréscimo da subtarefa 3: `assets-manifest-inner.txt` (sha256+bytes por arquivo DENTRO do pacote de assets — metadados que o restore confere)
- `projects/marketingglobal/scripts/Dockerfile.backup` — CMD encadeia por ciclo: backup → restore-validação → descarte do scratch
- `docker-compose.yml` — bind-mount do restore script no serviço `backup` (compose standalone ServerIA)

## Critérios de aceite × evidência

| Critério | Evidência |
|---|---|
| Restore em scratch executa com sucesso e reporta divergências zero contra metadados | Execução 1, cenário 2: `RESTORE_OK ... banco=OK tabelas=6 divergencias=0 assets=OK escopo=interno artefatos=2 divergencias=0` |
| Teste negativo (arquivo corrompido) é detectado e falha com mensagem clara | Cenário 3 (`--negative`: dump corrompido em cópia → `NEGATIVE_TEST_OK`, log \`teste-negativo OK: backup corrompido detectado\`\) e cenário 4 (manifest interno adulterado → FAIL com \`assets divergente (sha256): ...\`) |
| Rotina diária roda backup + teste de restore sem intervenção e persiste resultado em log | `Dockerfile.backup` CMD: ciclo \`backup → restore-marketingglobal.sh → sleep\`; log em \`<BACKUP_DIR>/logs/restore.log\` + \`restore-latest.txt\` (verificados no cenário 2: \`LOG_E_RELATORIO_OK\`) |
| Evidência de pelo menos uma execução completa OK registrada | Este documento (Execução 1 + Execução 2) |

## Execução 1 — smoke completo (backup real → restore OK → 2 negativos)

```
== 1) backup real ==
backup: marketingglobal-20261206-222304
== 2) restore em scratch (positivo) ==
{"ts":"2026-12-06T22:23:04Z","nivel":"info","projeto":"marketingglobal","msg":"restore-teste iniciado backup=marketingglobal-20261206-222304 dir=/tmp/tmp.lnMU5C2vd9/backups/marketingglobal-20261206-222304"}
{"ts":"2026-12-06T22:23:04Z","nivel":"info","projeto":"marketingglobal","msg":"banco OK tabelas=6 divergencias=0"}
{"ts":"2026-12-06T22:23:04Z","nivel":"info","projeto":"marketingglobal","msg":"scratch descartado database=projeto_teste_RESTORE_TEST"}
{"ts":"2026-12-06T22:23:04Z","nivel":"info","projeto":"marketingglobal","msg":"assets OK escopo=interno artefatos=2 divergencias=0"}
{"ts":"2026-12-06T22:23:04Z","nivel":"info","projeto":"marketingglobal","msg":"restore-teste concluido OK db=OK tabelas=6 divergencias=0 assets=OK escopo=interno artefatos=2 divergencias=0 relatorio=/tmp/tmp.lnMU5C2vd9/logs-operacao/restore-latest.txt"}
RESTORE_OK ts=2026-12-06T22:23:04Z backup=marketingglobal-20261206-222304 banco=OK tabelas=6 divergencias=0 assets=OK escopo=interno artefatos=2 divergencias=0 divergencias=0
RESTORE_POSITIVO_OK
LOG_E_RELATORIO_OK
== 3) teste negativo: dump corrompido ==
NEGATIVE_EXIT_OK
NEGATIVE_DETECTADO_OK
== 4) negativo adicional: manifest interno adulterado (sha256 errado) ==
MANIFEST_ADULTERADO_FAIL_OK
SMOKE_RESTORE_OK
```

## Execução 2 — smoke do backup (subtarefa 2) sem regressão

```
marketingglobal-20261206-010100
marketingglobal-20261206-222336
restantes=7 (esperado: max(RET_DIARIO=7 semanas cobertas) — diário mantém 7, semanal mantém 1/semana das 4 últimas)
Mais recente preservado: marketingglobal-20261206-222336
RETENCAO_DIARIA_OK (restam 7 <= 7)
TUDO_OK
```
