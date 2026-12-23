# Subtarefa 2 — Auditoria de flags de governança fora do catálogo + alinhamento dos valores persistidos

Tarefa: `catalogo-config-flags-revisao-1` · Worktree: `.motor-v3-worktrees/catalogo-config-flags-revisao-1/2324/a1` · Data: 2026-12-23

## 1. Método

1. `SELECT chave, CAST(valor AS CHAR), JSON_TYPE(valor), updated_at FROM motor_configuracoes ORDER BY chave` no database resolvido por `dbDoMotor()` (`factory.obter({ id: 640 })` → **projeto_640**; acesso via mysql2 a partir deste container com `MYSQL_HOST=host.docker.internal`, porta 3308). Probe reutilizável em `scripts-probe/st2-audit-motor-configuracoes.mjs`. Total de linhas antes/depois: **70** (nenhuma criada nem apagada).
2. Classificação de cada chave fora do catálogo com grep de consumidor real no código (`projects/gerenteagentes/motor-v3/src/**`, API, migrations/seeds) — nenhuma entrada sem consumidor provado; nenhuma linha órfã registrada.
3. Normalização restrita às chaves registradas no catálogo (script SQL + probe `--update`).

## 2. Tabela do audit (chave → JSON_TYPE → decisão)

### Registradas NO catálogo nesta subtarefa (todas boolean, padrão S1)

| Chave | JSON_TYPE antes | Valor mantido | Consumidor real (grep) | Motivo da decisão |
|---|---|---|---|---|
| MOTOR_SUBTASK_REVIEW_ENABLED | *(ausente no banco)* | default false | `review/reviewFlags.ts` (`REVIEW_ENABLED_FLAG_KEY`) → `execution/SubtaskExecutionConsumer.ts:495` (`if (await isSubtaskReviewEnabled(...))`) | Gate GLOBAL da revisão de subtarefas (D3/§7); flag de governança operável pela tela; não existia como linha em projeto_640 — nada a normalizar, GET cai no valorPadrao `false`. |
| governed_failure_analysis_terminal | BOOLEAN true | **true** (inalterado) | `governance/GovernedFailureHandler.ts:85` (`isEnabled('governed_failure_${point}')`, point na lista H1–H5 de RolloutPolicy.ts); seed 0132 | Flag ligada hoje em produção; roteamento governado do ponto analysis_terminal. Já era BOOLEAN — sem normalização necessária. |
| governed_failure_analysis_model_fallback | BOOLEAN true | **true** (inalterado) | idem GovernedFailureHandler + GovernanceRolloutPolicy GOVERNED_FAILURE_POINTS; seed 0134 | Idem acima para o ponto analysis_model_fallback. |
| governed_failure_analysis_invalid_reply | BOOLEAN true | **true** (inalterado) | idem GovernedFailureHandler; seed 0134 | Idem acima para o ponto analysis_invalid_reply. |

### Registradas no catálogo por S1 (MOTOR_REVIEW_*), com normalização aplicada

| Chave | JSON_TYPE antes → depois | Valor antes → depois | Observação |
|---|---|---|---|
| MOTOR_REVIEW_ENABLED | INTEGER(1) → BOOLEAN(true) | 1 → true | UPDATE manual de 22/12 preservado no efeito (`CAST(valor AS CHAR)` '1' ⇒ true). updated_at mudou como efeito colateral inevitable do UPDATE. |
| MOTOR_REVIEW_OUTCOMES_ENABLED | INTEGER(1) → BOOLEAN(true) | 1 → true | idem. ⚠️ Aviso de maturação ~7 dias (S4 documenta): indicadores só conclusivos após esse período do merge. |
| MOTOR_REVIEW_SECOND_OPINION_ENABLED | INTEGER(0) → BOOLEAN(false) | 0 → false | Seed desligada mantida desligada. Sem mudança semântica: parseFlag('0')=false e parseFlag(false)=String(false)="false"→false. |
| MOTOR_REVIEW_REJECTION_ENABLED | INTEGER(0) → BOOLEAN(false) | 0 → false | idem acima; risco de bloqueio permanece sob decisão explícita do operador. |

### Permanecem FORA do catálogo — documentação em bloco de comentário ao final de `motor-configuracoes.catalog.ts`

| Chave(s) | JSON_TYPE / valor atual | Consumidor real? | Por que fica só no banco |
|---|---|---|---|
| deploy_additive_hotspots | ARRAY (4 caminhos) | Sim — `deploy/DeployRepository.additiveHotspotPaths()` | Lista estrutural editável via SQL/migration, não flag booleana; par acoplado com a linha abaixo. Não normalizada (JSON_TYPE=ARRAY). |
| deterministic_hotspot_merge | BOOLEAN false | Sim — `DeployRepository.isDeterministicHotspotMergeEnabled()` (`['1','true','on','yes','sim']`) | Gate da MESMA feature acopla à lista acima; decisão registrada no bloco: manter fora nesta tarefa para não ampliar escopo unilateralmente (S3/integração decidem se movimenta). Já era BOOLEAN — nada a normalizar. |
| deploy_drain_threshold_minutes | INTEGER 45 | Sim — `deploy/DeployDrainPolicy.evaluateDeployDrain()`, claim (`MySqlTaskCoordinatorRepository`, `DevelopmentExecutionRepository`) | Tipo number fora do padrão booleano S1/S2 e sem validador numérico definido na subtarefa; permanece documentada. Nada normalizado. |
| motor.geracao.modelos | ARRAY ["qwen3.8-max","qwen3.8-flash"] | Sim — `generation/GenerationModelChain.ts` (`GENERATION_MODEL_CONFIG_KEY`) | Estrutura de dados (lista CSV/array), não flag operável booleana. |
| governed_failure_* restantes (~27 chaves: analysis_timeout, baseline_red, worker_exhausted, monitor_recovery_failed, deploy_*, queue_*, setup_*, verification/subtask_terminal_failure, development_budget_exhausted, provider_config_unresolved etc.) | INTEGER 0 (todas) exceto as 3 registradas acima que eram BOOLEAN true | Sim — mesma chave canônica `governanceFlagKey(point)` consumida por GovernedFailureHandler.isEnabled para cada ponto da lista GOVERNED_FAILURE_POINTS (RolloutPolicy.ts) | Pontos H1–H5 idênticos entre si; mantidos fora nesta tarefa apenas para não inflar o bloco sem decisão da integração — as três que entraram no catálogo são exatamente as ligadas hoje em projeto_640 (decisão operacional vigente). NÃO normalizadas (fora do escopo "chaves registradas"). Valores '0' = comportamento atual preservado (ausente≡desligado). |
| motor.realtime_events_url | STRING URL antiga (:3001/internal/realtime/events) | **NÃO** — zero consumidores no código (grep em todo o repo só achou a migration seed 0046) | Linha legada de infraestrutura externa (seed antigo); permanece intocada. Candidata natural a limpeza futura via migração própria — fora do escopo desta subtarefa ("não apagar linhas"). |

### MOTOR_POSTDEPLOY_* — nada a registrar nem normalizar

Confirmado por grep: **nenhuma linha dessas chaves existe em motor_configuracoes**. São exclusivamente variáveis de ambiente lidas via `process.env` (`monitor/PostDeployVerifier.ts`: MOTOR_POSTDEPLOY_QUEUE/_MAX_CONCURRENT/_LANE_RETRY_DELAY_MS/_TIMEOUT_MS/_MAX_RETRIES/_MAX_CORRECTIONS/_TIMEOUT_CEILING_MS; `start.ts`: _PREFETCH, _MAX_ATTEMPTS). Documentadas como grupo `[POSTDEPLOY_*]` no bloco final do catálogo. A flag de governança REAL do pós-deploy é `motor.postdeploy_verification.active` (BOOLEAN true), que já está coberta pelo prefixo `motor.` e não precisou ser tocada.

## 3. Normalização executada (escopo exato da subtarefa)

Script: `scripts-probe/st2-normalizar-registradas.sql` + probe `--update`. Regra: apenas chaves registradas no catálogo, apenas quando JSON_TYPE ∉ {BOOLEAN}; `'1'/'on' → CAST('true' AS JSON)`, demais numéricos `'0' → CAST('false' AS JSON)` (preserva a semântica dos parsers: parseFlag aceita 1/true/on/yes/sim; parseIntegrationQueueFlag boolean/number≠0/string 'true'|'1'; PostDeployVerifier.isActive idem — nenhum efeito colateral em sentido algum).

Resultado por statement (`affectedRows`):
- MOTOR_REVIEW_ENABLED=1 · OUTCOMES=1 · SECOND_OPINION=0 · REJECTION=0 → **4 linhas normalizadas** (updated_at passou para 2026-12-23 15:02 UTC; valores lógicos inalterados).
- governed_failure_analysis_invalid_reply/_model_fallback/_terminal → affected=0 cada (já eram BOOLEAN true — corretamente intocadas).
- Verificação pós-update: total de linhas segue **70**; nenhuma outra chave mudou de tipo ou valor (diff do audit completo antes/depois confirma que todas as INTEGER/STRING/ARRAY fora da lista permanecem com os mesmos updated_at originais); `MOTOR_FEATURES_*` (=1), `deploy_drain_threshold_minutes` (=45), flags de deploy etc. intactos.

## 4. Critérios de aceite e evidências

| Critério | Evidência |
|---|---|
| Tabela do audit registrada no relatório | Seção 2 acima (+ bloco de comentário canônico ao final do catálogo). |
| Toda chave registrada tem consumidor real provado por grep | Tabela coluna "Consumidor real" — arquivos+linhas citados; nada registrado sem call-site em produção. |
| Nenhuma chave órfã registrada | Chaves sem consumidor (`motor.realtime_events_url`) ficaram explicitamente FORA, documentadas como legadas. |
| Nenhuma linha alterada além da normalização das registradas | 4 UPDATEs com WHERE por chave explícita + JSON_TYPE guard; verificação pós-update na seção 3 (updated_at das demais linhas inalterados). |
| GET reportaria o valor real booleano após normalização | Probe `scripts-probe/st2-verifica-resolucao-get.ts` replicando exatamente `listarConfiguracoesMotor()` (`definition.validar(value) ? value : valorPadrao`) contra o banco vivo: as 4 MOTOR_REVIEW_* + 3 governed_failure_analysis_* retornam **boolean** true/true/false/false e true/true/true → `RESOLUCAO_GET_OK`. Antes da normalização cairiam no valorPadrao (INTEGER falhava em validar); agora refletem o estado persistido. |

## 5. Gates executados

- `npx tsc --noEmit -p projects/gerenteagentes/tsconfig.json`: **10 erros antes = 10 depois** (baseline medido em worktree temporário de HEAD~1 — todos pré-existentes em specs realtime-mutation-boundary etc.; zero no arquivo tocado).
- `npx eslint projects/gerenteagentes/api/motor-configuracoes.catalog.ts`: exit 0.
- Spec do catálogo existente (`projects/gerenteagentes/__tests__/motor-configuracoes.catalog.spec.ts`, dono dos testes S3): **7/7 verde**, incluindo a paridade chave↔descrição↔validador para as novas entradas (chaves únicas, descrição não vazia, regraValidacao não vazia, validar(valorPadrao)=true, prefixos permitidos).
- Suíte raiz (`node scripts/run-vitest.mjs run projects/gerenteagentes/__tests__ ...` com env .env.example): **463 arquivos / 6907 passed / 18 skipped, exit 0**.
- `git diff --check`: limpo. Diff final: apenas `projects/gerenteagentes/api/motor-configuracoes.catalog.ts` (+90/−4) + 3 probes novos em `scripts-probe/` (untracked; convenção da pasta já usada por outras subtarefas — st2-* são artefatos de auditoria/reprodutibilidade).

## 6. Decisões registradas (para integração/S3-S4)

1. **Prefixo do catálogo ampliado** de `"MOTOR_REVIEW_"` para `"MOTOR_"` + lista explícita `CHAVES_EXCECAO_CATALOGO` (as três governed_failure_analysis_* ligadas hoje). Motivo: MOTOR_SUBTASK_REVIEW_ENABLED é a grafia exata consumida pelo resolver e precisa passar em `chavePermitidaNoCatalogo`; as exceções cobrem o namespace governed sem prefixar tudo. A restrição de PUT continua valendo para chaves fora do catálogo (`configuracaoPorChave undefined → BadRequest`).
2. **governed_failure_* não migradas em bloco**: ~27 pontos idênticos permanecem só-no-banco documentados no comentário final, com a razão de manter as três ligadas como operáveis e o restante sob decisão da integração — evita inflar a tela sem necessidade operacional comprovada e mantém este diff mínimo conforme o briefing ("não ampliar requisitos").
3. **deterministic_hotspot_merge/deploy_additive_hotspots/deploy_drain_threshold_minutes/motor.geracao.modelos** têm consumidor real mas fogem do padrão booleano S1 ou são estrutura de dados; classificação completa no bloco do catálogo. Se a integração quiser todos operáveis na UI, é extensão natural do mesmo padrão já estabelecido aqui.
4. **Nenhum default alterado, nenhuma linha apagada/criada** (exigência do escopo): seed 0120 permanece como está; MOTOR_SUBTASK_REVIEW_ENABLED entra só no catálogo (linha ausente ⇒ GET usa valorPadrao false ⇒ comportamento atual preservado até alguém ligar pela tela).
