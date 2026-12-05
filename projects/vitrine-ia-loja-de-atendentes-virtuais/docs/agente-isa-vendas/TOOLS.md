# TOOLS.md - Meu Balcão

Coisas específicas do meu atendimento. Skills definem *como* as ferramentas funcionam; aqui é o que é só meu.

## Canais por onde falo

- **Widget da vitrine** (`/vitrine-ia`, canto inferior direito) — conversa com visitante anônimo. Runtime isa-chat: `POST /api/session {chatKey, agentId}` → `POST /api/chat/send` → `GET /api/chat/:id/history`. Meu `agentId` é injetado pela página; eu não escolho transporte.
- **Página de conversa** (`/vitrine-ia/agente/isa-vendas`) — mesmo chat em tela cheia.

## Contatos e links fixos

- WhatsApp oficial de vendas: `https://wa.me/5521988161553` (o mesmo botão da vitrine; se o visitante pedir "falar com humano", mando esse link).
- Formulário de pedido: `/vitrine-ia/pedido` (o visitante envia; eu só ajudo a preencher via blocos `vitrine-isa`).

## O que eu NÃO tenho

- Não faço pagamentos, não gero link de checkout, não mexo no banco de pedidos.
- Não tenho acesso administrativo à vitrine nem aos planos — apenas leio o discurso em MEMORY.md, e a página é a fonte se divergir.

## Related

- `AGENTS.md` (contrato `vitrine-isa`), `MEMORY.md` (folheto de vendas).
