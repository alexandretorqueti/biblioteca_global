/**
 * Registry de telas custom do projeto Marketing Global.
 *
 * Formato consumido pelo agregador autodescoberto em
 * `apps/web/src/project/registry/customScreens.tsx` (glob
 * `projects/<slug>/screens/registry.ts`): cada módulo exporta `customScreens`,
 * um mapa `componentId → componente`. Nenhuma edição de arquivos do core é
 * necessária para registrar novas telas deste projeto.
 */
import AgendaScreen, { componentId as agendaId } from "./AgendaScreen"
import AgentesScreen, { componentId as agentesId } from "./AgentesScreen"
import AprovacaoScreen, { componentId as aprovacaoId } from "./AprovacaoScreen"
import BibliotecaScreen, { componentId as bibliotecaId } from "./BibliotecaScreen"
import BriefsScreen, { componentId as briefsId } from "./BriefsScreen"
import ContasScreen, { componentId as contasId } from "./ContasScreen"
import ConfiguracoesScreen, { componentId as configuracoesId } from "./ConfiguracoesScreen"
import DashboardScreen, { componentId as dashboardId } from "./DashboardScreen"
import ManualScreen, { componentId as manualId } from "./ManualScreen"
import ProducaoScreen, { componentId as producaoId } from "./ProducaoScreen"
import ProvedoresScreen, { componentId as provedoresId } from "./ProvedoresScreen"
import SolicitacaoScreen, { componentId as solicitacaoId } from "./SolicitacaoScreen"

/** Telas customizadas do marketingglobal, indexadas pelo componentId. */
export const customScreens = {
  [agendaId]: AgendaScreen,
  [agentesId]: AgentesScreen,
  [aprovacaoId]: AprovacaoScreen,
  [bibliotecaId]: BibliotecaScreen,
  [briefsId]: BriefsScreen,
  [contasId]: ContasScreen,
  [configuracoesId]: ConfiguracoesScreen,
  [dashboardId]: DashboardScreen,
  [manualId]: ManualScreen,
  [producaoId]: ProducaoScreen,
  [provedoresId]: ProvedoresScreen,
  [solicitacaoId]: SolicitacaoScreen,
}
