# ESPEC-CRUD — NicaPetShop (nicapetshop)

> Fonte de verdade para `config.ts`/`schema.ts` do projeto
> (docs/PROPOSTA-GERACAO-MACRO-TAREFAS.md §4). Gerado a partir do plano
> macro aprovado (geracoes_projeto #12) em 2026-12-16T02:38:46.971Z.
> Edições manuais devem preservar este formato.

## Classificação do sistema

- Classificação: 100% crud
- Requer agente dedicado: não

## Entidades

### cliente
- Menu: Cadastros → Clientes (/clientes)
- Campos:
  - id int PK autoincrement (ignorado no form)
  - nome varchar(120) required
  - telefone varchar(20) required
  - email varchar(160) opcional (type email)
  - endereco varchar(160) opcional
  - numero varchar(20) opcional
  - bairro varchar(80) opcional
  - cidade varchar(80) opcional
  - estado char(2) opcional
  - cep varchar(9) opcional
  - observacoes text opcional
  - criadoEm timestamp
  - atualizadoEm timestamp
- Máscaras/validações:
  - nome: validator nomeCompleto
  - telefone: mask telefone + validator telefone
  - email: type email (validação de formato nativa)
  - cep: mask cep + validator cep

### pet
- Menu: Cadastros → Pets (/pets)
- Campos:
  - id int PK autoincrement (ignorado no form)
  - nome varchar(120) required
  - tipo enum('cachorro','gato') required (select derivado do schema)
  - raca varchar(120) opcional
  - idade int required (number, min 0, max 40)
  - clienteId int FK → cliente.id (inferido como multipleChoice, displayField nome)
  - criadoEm timestamp
  - atualizadoEm timestamp
- Máscaras/validações:
  - idade: min 0 / max 40 via annotation
  - clienteId: multipleChoice (resource cliente, idField id, displayField nome) — inferência automática de FK por '*Id' + reference

## Observações

Navegação: group 'Cadastros' com itens Clientes e Pets (ícones sugeridos: people/pets); tela de Usuários é injetada automaticamente pela plataforma. Master-detail: tela /clientes declara children [{childResource:'pet', fkField:'clienteId'}] para ver os pets do dono na ficha do cliente. defaultOrderBy: clientes por nome:asc, pets por nome:asc. 'Dados de contato' não estava detalhado na spec — adotado conjunto padrão de cadastro de petshop (nome, telefone, e-mail, endereço completo, observacoes); campos de endereço podem ser removidos na revisão sem custo além de config. Não há foto para pet na spec — campo 'photo' não incluído (runtime de upload é lacuna da biblioteca, seção 14.7 do catálogo). Regra das duas fontes de config: máscaras/validadores precisam constar em projects/nicapetshop/config.ts E na config da API (config.json/projetos.config).
