import CalibracaoModelosScreen, { componentId as calibracaoModelosId } from "./CalibracaoModelosScreen"
import DashboardScreen, { componentId as dashboardId } from "./DashboardScreen"
import IsaChatScreen, { componentId as isaChatId } from "./IsaChatScreen"
import ModelSelectionScreen, { componentId as modelSelectionId } from "./ModelSelectionScreen"
import NovaTarefaScreen, { componentId as novaTarefaId } from "./NovaTarefaScreen"
import PromptsScreen, { componentId as promptsId } from "./PromptsScreen"
import OperationMapScreen, { componentId as operationMapId } from "./OperationMapScreen"
import OperationMapV2Screen, { componentId as operationMapV2Id } from "./OperationMapV2Screen"
import ConfiguracoesScreen, { componentId as configuracoesId } from "./ConfiguracoesScreen"
import MotorV3TablesScreen, { componentId as motorV3TablesId } from "./MotorV3TablesScreen"
import MonitorSolucoesScreen, { componentId as monitorSolucoesId } from "./MonitorSolucoesScreen"
import VerificacoesPosDeployScreen, { componentId as verificacoesPosDeployId } from "./VerificacoesPosDeployScreen"
import PlanoProjetoScreen, { componentId as planoProjetoId } from "./PlanoProjetoScreen"
import RelatoriosModelosScreen, { componentId as relatoriosModelosId } from "./RelatoriosModelosScreen"
import TestHistoryScreen, { componentId as testHistoryId } from "./TestHistoryScreen"

/** Registry exclusivo das telas customizadas do projeto gerenteagentes. */
export const customScreens = {
  [dashboardId]: DashboardScreen,
  [isaChatId]: IsaChatScreen,
  [modelSelectionId]: ModelSelectionScreen,
  [novaTarefaId]: NovaTarefaScreen,
  [promptsId]: PromptsScreen,
  [operationMapId]: OperationMapScreen,
  [operationMapV2Id]: OperationMapV2Screen,
  [configuracoesId]: ConfiguracoesScreen,
  [motorV3TablesId]: MotorV3TablesScreen,
  [monitorSolucoesId]: MonitorSolucoesScreen,
  [verificacoesPosDeployId]: VerificacoesPosDeployScreen,
  [planoProjetoId]: PlanoProjetoScreen,
  [relatoriosModelosId]: RelatoriosModelosScreen,
  [calibracaoModelosId]: CalibracaoModelosScreen,
  [testHistoryId]: TestHistoryScreen,
}
