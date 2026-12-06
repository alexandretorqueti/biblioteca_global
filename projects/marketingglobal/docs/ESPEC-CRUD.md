# ESPEC-CRUD — Marketing Global (marketingglobal)

> Fonte: `geracoes_projeto.id=11` → campo `tasks.especificacaoCrud` (database
> projeto_640), plano macro #11 aprovado em 2026-12-02T22:16:57.344Z por
> alexandre.globaltecnologia@gmail.com (posição 1/14 — tarefa 1184 "Modelo de
> dados, spec CRUD e provisionamento").
> Este arquivo é a fonte de verdade para `schema.ts` e `config.ts` do projeto.
> O JSON canônico integral está no apêndice ao final. Edições manuais devem
> preservar este formato e atualizar o apêndice em conjunto.

## Classificação do sistema

- Classificação: misto
- Requer agente dedicado: sim

## Notação (herdada do plano)

- `req` obrigatório · `def <valor>` valor padrão · `mc` multipleChoice (controle de seleção no formulário)
- `FK→tabela` foreign key · `money BRL` moeda real (centavos, máscara pt-BR)
- `enum(...)` valores exatos — não alterar sem decisão registrada
- `textarea`/`json`/`date`/`datetime`/`timestamp` controles/tipos de campo
- Segredos nunca em campo próprio: apenas ponteiro do cofre (`credencialRef`, `chaveRef`)

## Entidades (15)

### campanhas

- **Menu:** Planejamento › Campanhas

Campos:

- `nome text req`
- `utmCampaign text req`
- `ativo boolean def true`

Máscaras/validações:

- required nome/utmCampaign

### briefs

- **Menu:** Planejamento › Briefs

Campos:

- `titulo text req`
- `tema text req`
- `objetivo enum(atrair,vender,provar,educar)`
- `formato enum(arte,video_30s,video_60s,short,carrossel)`
- `campanhaId FK→campanhas mc`
- `canalId FK→canais mc`
- `prazo date`
- `agenteId FK→agentes_config mc`
- `modeloOverrides json`
- `status enum(rascunho,aprovado_geracao,em_producao,concluido,cancelado)`
- `observacoes textarea`
- `criadoPor text`

Máscaras/validações:

- required titulo/tema/objetivo/formato
- prazo minDate hoje
- status muda só via fluxo custom

### series

- **Menu:** Planejamento › Séries

Campos:

- `temaMestre text req`
- `nBriefs number req min2 max50`
- `briefOrigemId FK→briefs`
- `status enum(rascunho,gerada,concluida)`

Máscaras/validações:

- required temaMestre/nBriefs

### jobs

- **Menu:** Produção › Jobs

Campos:

- `briefId FK→briefs`
- `tipo enum(roteiro,imagem,tts,render,montagem,verificacao)`
- `provider text`
- `modelo text`
- `prompt textarea`
- `promptFinal textarea`
- `custoEstimado money BRL`
- `custoReal money BRL`
- `status enum(fila,gerando,pronto,falho,cancelado)`
- `attempt number`
- `rev number`
- `logs json`
- `inicio datetime`
- `fim datetime`
- `tokensUsados number`
- `duracaoSegundos number`

Máscaras/validações:

- money BRL
- defaultOrderBy inicio:desc
- escrita via orquestrador

### pecas

- **Menu:** Produção › Peças

Campos:

- `briefId FK→briefs req`
- `rev number def1`
- `formato enum(arte,video_30s,video_60s,short,carrossel)`
- `status enum(fila,gerando,pronta,em_revisao,aprovada,agendada,publicando,publicada,analisando,falho,falha_publish,cancelado)`
- `canalId FK→canais`
- `artefinalUrl text`
- `thumbnailUrl text`
- `metadados json`
- `autoPublishAllowed boolean def false`
- `pecaOrigemId FK→pecas`
- `duracaoSegundos number`

Máscaras/validações:

- required briefId/formato/status
- autoPublishAllowed trueLabel 'Liberada'/falseLabel 'Bloqueada'
- status só via kanban/aprovação

### comentarios_peca

- **Menu:** (child de Peças)

Campos:

- `pecaId FK→pecas req`
- `autor text req`
- `texto textarea req`
- `criadoEm timestamp`

Máscaras/validações:

- required pecaId/autor/texto

### assets

- **Menu:** Biblioteca › Assets

Campos:

- `tipo enum(imagem,video,audio,roteiro,slide_html,outro)`
- `url text req`
- `hash text unique`
- `tags json`
- `origem enum(job,upload)`
- `jobId FK→jobs`
- `pecaOrigemId FK→pecas`
- `tema text`
- `campanhaId FK→campanhas`
- `assetOrigemId FK→assets`
- `criadoEm timestamp`

Máscaras/validações:

- hash único (dedup)

### canais

- **Menu:** Publicação › Canais

Campos:

- `tipo enum(youtube,instagram,tiktok,linkedin)`
- `nome text req`
- `contaId FK→contas mc`
- `janelaPadrao text`
- `canalPadrao boolean`

Máscaras/validações:

- required tipo/nome

### contas

- **Menu:** Publicação › Contas

Campos:

- `canalTipo enum(youtube,instagram,tiktok,linkedin)`
- `label text req`
- `scopes text`
- `statusCredencial enum(desconectada,conectada,expirada,erro)`
- `verificadoEm datetime`
- `credencialRef text (ponteiro do cofre)`

Máscaras/validações:

- segredo nunca no form (cofre)
- required label/canalTipo

### publicacoes

- **Menu:** Publicação › Publicações

Campos:

- `pecaId FK→pecas req`
- `canalId FK→canais req`
- `agendadoPara datetime`
- `tentativas number`
- `status enum(agendada,publicando,publicada,falha_publish,manual_pendente,cancelada)`
- `urlPublicada text`
- `shortlink text`
- `shortCode text unique`
- `cliques number`
- `contatos number`
- `metrics json`

Máscaras/validações:

- agendadoPara minDate now
- shortCode único
- só peça aprovada agenda (regra custom)

### orcamentos

- **Menu:** Governança › Orçamentos

Campos:

- `semanaIso text req unique`
- `limite money BRL req`
- `gastoAtual money BRL`
- `alertas json`
- `confirmacaoAdmin boolean`

Máscaras/validações:

- money BRL
- semanaIso único

### agentes_config

- **Menu:** Configurações › Agentes

Campos:

- `nome text req`
- `agenteId text req unique`
- `modeloDefaultId FK→provedores_modelos mc`
- `ativo boolean`

Máscaras/validações:

- required nome/agenteId
- agenteId único

### provedores_modelos

- **Menu:** Configurações › Provedores & Modelos

Campos:

- `nome text req`
- `tipo enum(llm,image,video,tts)`
- `endpoint text`
- `ativo boolean`
- `custoUnitario money BRL`
- `unidadeCusto text`
- `chaveRef text (ponteiro do cofre)`

Máscaras/validações:

- money BRL
- key cifrada fora do form

### configuracoes

- **Menu:** Configurações › Parâmetros & Brand Kit

Campos:

- `chave text req unique`
- `valor json`
- `descricao text`

Máscaras/validações:

- chave única; brandkit/voz_tts_padrao/termos_bloqueados como registros

### audit_log

- **Menu:** Governança › Auditoria

Campos:

- `ator text`
- `acao text`
- `entidade text`
- `entidadeId number`
- `payload json`
- `em timestamp`

Máscaras/validações:

- somente leitura (insertable/editable false, sem DELETE)

## Observações

Usuários vêm da auth única da plataforma (não criar tabela própria). Registrar schemas no schema-registry; migrations via db:generate; config.ts autodescoberta com grupos: Dashboard (custom), Planejamento, Produção, Biblioteca, Publicação, Analytics (custom), Configurações, Governança. Segredos só como ponteiros do cofre. Transições de estado via telas custom. Máscaras/validadores em config.ts E config.json.

## Apêndice — JSON canônico (`tasks.especificacaoCrud`)

```json
{
  "entidades": [
    {
      "menu": "Planejamento › Campanhas",
      "nome": "campanhas",
      "campos": [
        "nome text req",
        "utmCampaign text req",
        "ativo boolean def true"
      ],
      "mascarasValidacoes": [
        "required nome/utmCampaign"
      ]
    },
    {
      "menu": "Planejamento › Briefs",
      "nome": "briefs",
      "campos": [
        "titulo text req",
        "tema text req",
        "objetivo enum(atrair,vender,provar,educar)",
        "formato enum(arte,video_30s,video_60s,short,carrossel)",
        "campanhaId FK→campanhas mc",
        "canalId FK→canais mc",
        "prazo date",
        "agenteId FK→agentes_config mc",
        "modeloOverrides json",
        "status enum(rascunho,aprovado_geracao,em_producao,concluido,cancelado)",
        "observacoes textarea",
        "criadoPor text"
      ],
      "mascarasValidacoes": [
        "required titulo/tema/objetivo/formato",
        "prazo minDate hoje",
        "status muda só via fluxo custom"
      ]
    },
    {
      "menu": "Planejamento › Séries",
      "nome": "series",
      "campos": [
        "temaMestre text req",
        "nBriefs number req min2 max50",
        "briefOrigemId FK→briefs",
        "status enum(rascunho,gerada,concluida)"
      ],
      "mascarasValidacoes": [
        "required temaMestre/nBriefs"
      ]
    },
    {
      "menu": "Produção › Jobs",
      "nome": "jobs",
      "campos": [
        "briefId FK→briefs",
        "tipo enum(roteiro,imagem,tts,render,montagem,verificacao)",
        "provider text",
        "modelo text",
        "prompt textarea",
        "promptFinal textarea",
        "custoEstimado money BRL",
        "custoReal money BRL",
        "status enum(fila,gerando,pronto,falho,cancelado)",
        "attempt number",
        "rev number",
        "logs json",
        "inicio datetime",
        "fim datetime",
        "tokensUsados number",
        "duracaoSegundos number"
      ],
      "mascarasValidacoes": [
        "money BRL",
        "defaultOrderBy inicio:desc",
        "escrita via orquestrador"
      ]
    },
    {
      "menu": "Produção › Peças",
      "nome": "pecas",
      "campos": [
        "briefId FK→briefs req",
        "rev number def1",
        "formato enum(arte,video_30s,video_60s,short,carrossel)",
        "status enum(fila,gerando,pronta,em_revisao,aprovada,agendada,publicando,publicada,analisando,falho,falha_publish,cancelado)",
        "canalId FK→canais",
        "artefinalUrl text",
        "thumbnailUrl text",
        "metadados json",
        "autoPublishAllowed boolean def false",
        "pecaOrigemId FK→pecas",
        "duracaoSegundos number"
      ],
      "mascarasValidacoes": [
        "required briefId/formato/status",
        "autoPublishAllowed trueLabel 'Liberada'/falseLabel 'Bloqueada'",
        "status só via kanban/aprovação"
      ]
    },
    {
      "menu": "(child de Peças)",
      "nome": "comentarios_peca",
      "campos": [
        "pecaId FK→pecas req",
        "autor text req",
        "texto textarea req",
        "criadoEm timestamp"
      ],
      "mascarasValidacoes": [
        "required pecaId/autor/texto"
      ]
    },
    {
      "menu": "Biblioteca › Assets",
      "nome": "assets",
      "campos": [
        "tipo enum(imagem,video,audio,roteiro,slide_html,outro)",
        "url text req",
        "hash text unique",
        "tags json",
        "origem enum(job,upload)",
        "jobId FK→jobs",
        "pecaOrigemId FK→pecas",
        "tema text",
        "campanhaId FK→campanhas",
        "assetOrigemId FK→assets",
        "criadoEm timestamp"
      ],
      "mascarasValidacoes": [
        "hash único (dedup)"
      ]
    },
    {
      "menu": "Publicação › Canais",
      "nome": "canais",
      "campos": [
        "tipo enum(youtube,instagram,tiktok,linkedin)",
        "nome text req",
        "contaId FK→contas mc",
        "janelaPadrao text",
        "canalPadrao boolean"
      ],
      "mascarasValidacoes": [
        "required tipo/nome"
      ]
    },
    {
      "menu": "Publicação › Contas",
      "nome": "contas",
      "campos": [
        "canalTipo enum(youtube,instagram,tiktok,linkedin)",
        "label text req",
        "scopes text",
        "statusCredencial enum(desconectada,conectada,expirada,erro)",
        "verificadoEm datetime",
        "credencialRef text (ponteiro do cofre)"
      ],
      "mascarasValidacoes": [
        "segredo nunca no form (cofre)",
        "required label/canalTipo"
      ]
    },
    {
      "menu": "Publicação › Publicações",
      "nome": "publicacoes",
      "campos": [
        "pecaId FK→pecas req",
        "canalId FK→canais req",
        "agendadoPara datetime",
        "tentativas number",
        "status enum(agendada,publicando,publicada,falha_publish,manual_pendente,cancelada)",
        "urlPublicada text",
        "shortlink text",
        "shortCode text unique",
        "cliques number",
        "contatos number",
        "metrics json"
      ],
      "mascarasValidacoes": [
        "agendadoPara minDate now",
        "shortCode único",
        "só peça aprovada agenda (regra custom)"
      ]
    },
    {
      "menu": "Governança › Orçamentos",
      "nome": "orcamentos",
      "campos": [
        "semanaIso text req unique",
        "limite money BRL req",
        "gastoAtual money BRL",
        "alertas json",
        "confirmacaoAdmin boolean"
      ],
      "mascarasValidacoes": [
        "money BRL",
        "semanaIso único"
      ]
    },
    {
      "menu": "Configurações › Agentes",
      "nome": "agentes_config",
      "campos": [
        "nome text req",
        "agenteId text req unique",
        "modeloDefaultId FK→provedores_modelos mc",
        "ativo boolean"
      ],
      "mascarasValidacoes": [
        "required nome/agenteId",
        "agenteId único"
      ]
    },
    {
      "menu": "Configurações › Provedores & Modelos",
      "nome": "provedores_modelos",
      "campos": [
        "nome text req",
        "tipo enum(llm,image,video,tts)",
        "endpoint text",
        "ativo boolean",
        "custoUnitario money BRL",
        "unidadeCusto text",
        "chaveRef text (ponteiro do cofre)"
      ],
      "mascarasValidacoes": [
        "money BRL",
        "key cifrada fora do form"
      ]
    },
    {
      "menu": "Configurações › Parâmetros & Brand Kit",
      "nome": "configuracoes",
      "campos": [
        "chave text req unique",
        "valor json",
        "descricao text"
      ],
      "mascarasValidacoes": [
        "chave única; brandkit/voz_tts_padrao/termos_bloqueados como registros"
      ]
    },
    {
      "menu": "Governança › Auditoria",
      "nome": "audit_log",
      "campos": [
        "ator text",
        "acao text",
        "entidade text",
        "entidadeId number",
        "payload json",
        "em timestamp"
      ],
      "mascarasValidacoes": [
        "somente leitura (insertable/editable false, sem DELETE)"
      ]
    }
  ],
  "observacoes": "Usuários vêm da auth única da plataforma (não criar tabela própria). Registrar schemas no schema-registry; migrations via db:generate; config.ts autodescoberta com grupos: Dashboard (custom), Planejamento, Produção, Biblioteca, Publicação, Analytics (custom), Configurações, Governança. Segredos só como ponteiros do cofre. Transições de estado via telas custom. Máscaras/validadores em config.ts E config.json."
}
```
