# Origem das ocorrências HTTP 400 — `POST /api/gerenteagentes/tarefas/:id/chat`

- **Tarefa:** 1415 (Subtarefa 1 / 2638)
- **Data da investigação:** 2027-01-01
- **Status:** Concluído (sem alteração de código)

## 1. Rota e erro analisados

- **Rota:** `POST /api/gerenteagentes/tarefas/:id/chat`
- **Status HTTP:** `400 Bad Request`
- **Mensagem:** `A mensagem deve conter entre 1 e 8.000 caracteres`
- **Handler (no código atual):**
  - Controller: `projects/gerenteagentes/api/gerenteagentes.controller.ts:631-642` (`adicionarMensagemChatTarefa`)
  - Service: `projects/gerenteagentes/api/gerenteagentes.service.ts:4267-4287` (`adicionarMensagemChatTarefa`)
  - Nota: o stack trace da tarefa referencia `gerenteagentes.service.ts:3645:19` e `gerenteagentes.controller.ts:321:29` (números de linha de uma revisão anterior ao HEAD atual do worktree).

## 2. Emissores identificados no repositório

Busca (`grep`) por `adicionarMensagemChatTarefa` e `/tarefas/.*/chat` em `projects/gerenteagentes` (excluindo `node_modules`, `dist`, `.git`):

- **UI ativa:** `projects/gerenteagentes/screens/OperationMapScreen.tsx:1479` (`sendChat`)
  - Faz `const text = chatInput.trim(); if (!bundle || selectedId === "" || !text || chatSending) return;`
  - Envia `POST /gerenteagentes/tarefas/${id}/chat` com `{ body: { texto: text, modo }, auth: "access" }`.
  - O campo `TextField` (`:1538`) possui `inputProps={{ maxLength: 8000 }}` e o botão de envio (`:1540-1541`) está desabilitado quando `!chatInput.trim() || chatSending`.
- **UI legado (backup):** `projects/gerenteagentes/screens/OperationMapScreen.tsx.backup:116` (mesma lógica).
- **Documentação:** `docs/MAPEAMENTO_CHAT_ACOMPANHAR_TAREFA.md:185` cita `screens/TaskMonitorScreen.tsx` (tela legada).
- **`motor-v3/` e `scripts/`:** nenhum emissor de `POST /api/gerenteagentes/tarefas/:id/chat` encontrado. As referências a `/chat` em `motor-v3/` são para o Console do OpenClaw (`/api/chat/send`, `/api/chat/message`, `/api/chat/history`, `/api/chat/abort`).
- **Testes automatizados:**
  - `api/__tests__/gerenteagentes.service.chat-validation-1409.spec.ts`
  - `api/__tests__/gerenteagentes.service.chat-outbox.spec.ts`
  - `api/__tests__/gerenteagentes.service.chat-realtime.spec.ts`
  - `screens/__tests__/OperationMapScreen.*.test.*`

## 3. Verificação dos logs da API ativa (48h)

- Container ativo: `biblioteca-blue-api-1` (no ar há ~21 minutos no momento da coleta; `biblioteca-global-api-1` parado há 9 dias).
- Comando executado:
  ```bash
  docker logs --since 48h biblioteca-blue-api-1 2>&1 | grep -iE "8\.000 caracteres|/chat|adicionarMensagemChatTarefa|BadRequestException" | tail -n 50
  ```
- **Resultado:** nenhuma ocorrência de `BadRequestException`, `8.000 caracteres` ou `adicionarMensagemChatTarefa` nos logs atuais (apenas mapeamento das rotas pelo `RouterExplorer`).
- Portanto, o incidente **não é reproduzível nos logs atuais** (container recém-iniciado após deploy blue-green).

## 4. Classificação da causa

**Classificação:** **Payload ausente / `texto` vazio ou não-string (sonda ou cliente externo fora da UI), não reproduzível nos logs atuais.**

Justificativa:
1. A UI principal (`OperationMapScreen.tsx:1479,1538,1540`) bloqueia **ambos** os extremos:
   - `texto` vazio/só espaços (`!text` e `disabled={!chatInput.trim()}`)
   - `texto` > 8.000 caracteres (`maxLength: 8000` em UTF-16 code units, mesma métrica de `normalizedText.length > 8000` no backend — portanto **não** há divergência UTF-16 entre frontend e backend).
2. No backend (`gerenteagentes.service.ts:4276-4284`), a própria guarda `task-p2-1409/2510` já documenta que a rota recebe `POST` com payload ausente/`texto` não-string (`typeof texto !== 'string' || !texto.trim()`), retornando explicitamente `BadRequestException('A mensagem deve conter entre 1 e 8.000 caracteres')` em vez de `TypeError`/`500`.
3. `motor-v3/` e `scripts/` não chamam essa rota, e `normalizedText.length` não causa falso positivo por emoji quando o cliente respeita `maxLength: 8000`.

## 5. Recomendação

1. **Nenhuma alteração de código necessária nesta subtarefa:** a validação `400` está correta e protege o serviço contra payload inválido.
2. Caso o detector de erros volte a registrar `400` nesta rota, avaliar se sondas/clientes com payload inválido devem gerar tarefa automática de erro ou apenas log de aviso (HTTP 4xx de validação de entrada), e/ou registrar no log apenas o motivo curto (`missing_text`, `empty_text`, `too_long`) sem expor o conteúdo da mensagem.
