Inspeção completa. Evidência final do bundle minificado em produção confirma a falha.

---

VEREDITO: INCONGRUENTE

## Findings

### Tarefa: task-p18-1315 (subtarefa 2260 — ligar o cliente ViaCEP ao formulário de cliente do nicapetshop)
- **Descrição:** O auto-preenchimento de endereço **nunca funciona no produto implantado**. O `ProjectContext` (apps/web) passa o método **desacoplado da instância** — `cepLookup: cepClient.buscarPorCep` (ProjectContext.tsx:159, sem `.bind`) — e o `DynamicForm` o invoca como função simples (`await cepLookup?.(cep)`, linha 200). Em ESM/strict mode, `this` é `undefined` dentro de `buscarPorCep`; o `TypeError` em `this.fetchImpl` é **engolido pelo `catch` de falha de rede que retorna `null`**. Resultado: digitar CEP válido no formulário de cliente do nicapetshop não preenche nada, sem nenhum erro no console — e os gates ficam verdes porque todas as specs de UI mockam `cepLookup` com `vi.fn()`, e a spec do cliente só o chama **amarrado à instância** (exatamente o padrão das lições 964/960: passa nos gates, não funciona em produção).
- **Evidência:**
  1. Reprodução empírica em Node v22 contra o código real `packages/api-client/src/cep-client.ts`: chamada via instância → `{endereco:"Avenida Paulista",bairro:"Bela Vista",cidade:"São Paulo",estado:"SP"}` com 1 chamada de fetch; chamada desacoplada (`const f = client.buscarPorCep; f('01310-100')`, mesma forma do código implantado) → **`null`, fetch jamais executado** (contador de chamadas inalterado).
  2. Bundle servido em produção (`biblioteca-blue-web-1`, `/usr/share/nginx/html`, build 17/12 16:26 UTC = deploy de hoje): `index-D9l3VJbr.js` contém `cepLookup:o.buscarPorCep` (referência solta) e o chunk `biblioteca-global-CizxQ5Lg.js` contém `async buscarPorCep(e){...try{n=await this.fetchImpl(\`${this.baseUrl}/...\`)}catch{return null}}` — confirma `this` + engolimento silencioso.
  3. Checkout implantado = HEAD `0daa38fe` em `base-desenvolvimento` (host serveria), que contém os 4 commits da tarefa (22063e4e/302290b2/48d3a9a2/74b71945).
  4. Cego dos testes: `GeradorSistema.cep.test.tsx:111`, `DynamicForm.cep.test.tsx:56` etc. usam `vi.fn()`; nenhuma spec injeta o `CepClient` real pelo `ProjectContext`. O serviço ViaCEP em si está saudável (`curl https://viacep.com.br/ws/01310100/json/` → 200 com `logradouro/bairro/localidade/uf` mapeáveis), ou seja, a falha é exclusivamente da costura de injeção.
- **Severidade:** high

### Tarefa: task-p18-1315 (subtarefa 2258 — contrato de CEP inexistente diverge do ViaCEP real)
- **Descrição:** O cliente trata CEP inexistente comparando `registro.erro === true` (booleano), mas o ViaCEP real responde `{"erro": "true"}` — **string** — com HTTP 200. Na string, `mapearResposta` não retorna `null` e devolve `{endereco:"", bairro:"", cidade:"", estado:""}`, violando o contrato documentado ("inexistente → null"). Inofensivo para o usuário a jusante (todas as chaves vazias são ignoradas pelo `aplicarResultadoCep`/`executarBuscaCep`), mas a spec valida apenas o caso booleano e nunca veria regressão real.
- **Evidência:** `curl -s https://viacep.com.br/ws/99999999/json/` → HTTP 200 `{"erro": "true"}` (sondagem feita agora); `cep-client.ts` `mapearResposta` usa `registro.erro === true`; `cep-client.spec.ts:117` enfileira `{ erro: true }` booleano.
- **Severidade:** low

**Resumo:** completude das peças ok (2258 cliente tipado ✓, 2259 mecanismo genérico com regras de borda a–d, diálogo de confirmação e proteção de `numero/observacoes/complemento` ✓, 2261 docs `MANUAL §5.1`/`POC §7.5` + gates verdes ✓ — 6760 testes no TestRun #2940), mas a subtarefa 2260 — o elo que torna a feature real — está quebrada em produção por referência de método não vinculada, invisível a todos os gates por uso de mocks no ponto exato da integração.

::DONE::