/**
 * Registry de telas custom do projeto `vitrine-ia-loja-de-atendentes-virtuais`.
 * Consumido pela autodescoberta da web (`apps/web/src/project/registry/`):
 * cada tela exporta seu `componentId` e a config do projeto o referencia em
 * `screen: { kind: "custom", componentId }`.
 */
import ClienteMeusDadosScreen, { componentId as clienteMeusDadosId } from "./cliente-meus-dados"
import ClienteTreinamentoScreen, { componentId as clienteTreinamentoId } from "./cliente-treinamento"
import ClienteWhatsAppScreen, { componentId as clienteWhatsAppId } from "./cliente-whatsapp"
import AssinaturasAdminScreen, { componentId as assinaturasAdminId } from "./AssinaturasAdmin"
import PlanosProdutoAdminScreen, { componentId as planosProdutoId } from "./PlanosProdutoAdmin"

export const customScreens = {
  [planosProdutoId]: PlanosProdutoAdminScreen,
  [assinaturasAdminId]: AssinaturasAdminScreen,
  [clienteMeusDadosId]: ClienteMeusDadosScreen,
  [clienteTreinamentoId]: ClienteTreinamentoScreen,
  [clienteWhatsAppId]: ClienteWhatsAppScreen,
}
