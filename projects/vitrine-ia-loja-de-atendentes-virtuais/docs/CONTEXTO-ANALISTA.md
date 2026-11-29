# Contexto do Analista — Vitrine IA — loja de atendentes virtuais
> Status: bootstrap pendente.
> Projeto: vitrine-ia-loja-de-atendentes-virtuais
> Criado em: 2026-11-26

## Identidade técnica
_A preencher após inspeção inicial._

## Arquitetura e módulos
_A preencher após inspeção inicial._

## Fontes de verdade
_A preencher após inspeção inicial._

## Decisões vigentes
- **Fase 2 (ponte ISA→formulário):** o id do agente de vendas do widget vem exclusivamente do env `VITRINE_ISA_VENDAS_AGENT_ID` (RF-22: sem default hardcoded). `GET /api/vitrine/conteudo` expõe `isaVendasAgenteId` (default `""`); valor vazio ⇒ nenhum iframe é montado e o caminho assistido fica desligado, com o autoatendimento intacto (gate de fase — REQ-F-014).

## Limitações e riscos conhecidos
_Nenhum registrado._

## Registro confirmado por tarefa
_Nenhuma tarefa concluída._
