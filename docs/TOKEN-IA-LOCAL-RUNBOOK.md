# Runbook — Token de acesso para IA local (`IA_LOCAL_TOKEN`)

Tarefa **"Token de acesso para IA"** (task-p1-1368). Este documento descreve como o dono do sistema gera, configura, usa e revoga o token que permite uma **IA local** autenticar nas APIs da biblioteca e dos seus projetos.

## Visão geral

A IA local não tem usuário/senha nem refresh token próprio. Ela se autentica com um **token estático** definido pelo dono no ambiente (`IA_LOCAL_TOKEN`), troca esse token por um **access JWT curto com escopo de projeto** na rota `POST /api/auth/ia-token`, e passa a usar esse JWT como `Bearer` em todas as demais chamadas — exatamente o mesmo Bearer usado pelos usuários humanos.

```
IA local ──(Bearer IA_LOCAL_TOKEN)──▶ POST /api/auth/ia-token { projetoSlug }
        ◀──────────── accessToken (JWT: sub, projetoId, perfil) + expiraEm ────────────┘
IA local ──(Bearer accessToken)──▶ qualquer API da plataforma ou do projeto <slug>
```

## Variáveis de ambiente

| Variável | Onde | Obrigatória? | Significado |
|---|---|---|---|
| `IA_LOCAL_TOKEN` | `.env` da raiz do projeto (host) | Para ligar a feature; ausente/vazia = desligada | Token estático compartilhado pela IA local. Mínimo 32 caracteres. Nunca versionar. |
| `IA_PROJETOS_PERMITIDOS` | `.env` da raiz do projeto (host) | Opcional | Slugs de projeto liberados para este token, separados por vírgula (ex.: `taqui,sistema-adm-global`). Vazio/comentado ⇒ **todos** os projetos ativos são aceitos na troca. |

### Geração do token

O token é gerado pelo dono com criptografia forte — nunca escolhido "a mão":

```bash
openssl rand -hex 32   # produz 64 caracteres hexadecimais (32 bytes)
```

Copie o resultado e cole no `.env`. Exemplo de linhas no arquivo:

```dotenv
# ── IA local — token de acesso às APIs da biblioteca ───────────────
# Gerado com openssl rand -hex 32. NUNCA commitar nem logar o valor real.
IA_LOCAL_TOKEN=<TOKEN_GERADO_64_HEX>
IA_PROJETOS_PERMITIDOS=taqui          # opcional; vazio = todos os projetos ativos
```

Regras validadas em boot (`apps/api/src/config/env.service.ts`, getter `iaLocalToken`):

- **Ausente ou vazia** → a feature fica desligada (`iaLocalToken → null`); a rota responde `403` estático mesmo com Bearer válido. Nenhuma outra variável muda.
- **Definida com menos de 32 caracteres** → erro **estático** no boot da API ("gere um token forte com: `openssl rand -hex 32`"). A mensagem jamais ecoa o valor do token.

### Onde colocar

1. **Raiz do projeto:** edite o arquivo `.env` na raiz do repositório (o mesmo que originou `cp .env.example .env`). O compose já repassa as duas variáveis para o container da API sem default embutido — ver `infra/docker/compose.biblioteca.yaml`:

   ```yaml
   IA_LOCAL_TOKEN: ${IA_LOCAL_TOKEN:-}
   IA_PROJETOS_PERMITIDOS: ${IA_PROJETOS_PERMITIDOS:-}
   ```

   Ou seja: se a variável não existir no `.env` da raiz, chega vazia ao container e a feature simplesmente nasce desligada (fail-closed).

2. **Repasse pelo deploy:** como o deploy canônico é blue/green via `./deploy.sh`, após editar o `.env` basta redeployar (`./deploy.sh`) para que a API recarregue as variáveis. Não há segredo adicional no compose nem no front — o token só transita entre a IA local e a API.

## Fluxo de uso pela IA local

### Passo 1 — Trocar o token estático por um JWT por projeto

Rota pública (não passa pelo `JwtAuthGuard`; a validação do Bearer é feita no service com comparação em tempo constante):

```http
POST /api/auth/ia-token
Authorization: Bearer <TOKEN_GERADO_64_HEX>
Content-Type: application/json

{ "projetoSlug": "<slug-do-projeto>" }
```

Resposta de sucesso (`IaTokenResponse`):

```json
{
  "accessToken": "***",
  "tokenType": "Bearer",
  "expiraEm": "2026-12-27T05:30:00.000Z",
  "projeto": { "id": 42, "slug": "<slug>", "nome": "<Nome do Projeto>" }
}
```

O access token carrega claims `{ sub, projetoId, perfil }` e expira conforme `JWT_ACCESS_EXPIRATION` (padrão **2h**). A cada troca o vínculo admin da IA virtual `ia-local` (criada pelo seed) com o projeto alvo é garantido idempotentemente; re-trocas não duplicam nada.

### Passo 2 — Usar o JWT como Bearer nas APIs

A partir daí a IA usa o `accessToken` exatamente como um usuário humano usaria seu Bearer:

- **APIs da plataforma** (autenticação, projetos, usuários etc.) em `/api/...`;
- **APIs do projeto** selecionado no passo anterior (CRUD genérico por resource, rotas específicas do sistema gerado). O database de destino vem sempre do token (`projeto_<id>`), nunca do payload — isolamento físico entre projetos permanece inegociável.

Quando `expiraEm` chegar, repita o Passo 1 para obter um novo JWT. Não existe refresh próprio para a IA local: a renovação é trocando novamente com o mesmo `IA_LOCAL_TOKEN`.

### Erros possíveis na troca (mensagens estáticas, sem oráculo)

| Situação | HTTP | Mensagem |
|---|---|---|
| `IA_LOCAL_TOKEN` ausente/vazia no ambiente | 403 | feature desligada (estática) |
| Bearer ausente ou diferente do esperado | 401 | "Credencial de IA inválida" |
| Usuário virtual `ia-local` não existe/inativo | 401 | mesma mensagem acima (indistinguível) |
| Slug inexistente, projeto inativo **ou** fora de `IA_PROJETOS_PERMITIDOS` | 404 | indisponibilidade estática (sem distinguir qual condição falhou) |

Nenhuma resposta revela se o token estava certo e o projeto errado, nem ecoa valores sensíveis.

## Revogação

Para revogar o acesso da IA local imediatamente:

1. Remova (ou esvazie/comente) a linha `IA_LOCAL_TOKEN=` do `.env` da raiz; opcionalmente remova também `IA_PROJETOS_PERMITIDOS`.
2. Reinicie/redeploye a API (`./deploy.sh`) para recarregar as variáveis de ambiente.

Sem a variável, `iaLocalToken → null`: qualquer tentativa futura na rota `/api/auth/ia-token` cai no ramo fail-closed com `403`, mesmo que alguém ainda possua um valor antigo do token. Os JWTs já emitidos antes da remoção seguem válidos apenas até expirar sozinhos (≤ TTL padrão de 2h). Não há blacklist adicional — revogar = remover a env + reiniciar a API.

> ⚠️ Nunca registre o valor real do token em docs, tickets, logs ou relatórios — use sempre placeholders como `<TOKEN_GERADO_64_HEX>` nesta documentação. O valor vive somente no `.env` do host e é comparado em tempo constante dentro da API.
