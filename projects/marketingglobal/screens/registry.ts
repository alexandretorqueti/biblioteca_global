/**
 * Registry de telas custom do projeto Marketing Global.
 *
 * Formato consumido pelo agregador autodescoberto em
 * `apps/web/src/project/registry/customScreens.tsx` (glob
 * `projects/<slug>/screens/registry.ts`): cada módulo exporta `customScreens`,
 * um mapa `componentId → componente`. Nenhuma edição de arquivos do core é
 * necessária para registrar novas telas deste projeto.
 */
import DashboardScreen, { componentId as dashboardId } from "./DashboardScreen"
import ManualScreen, { componentId as manualId } from "./ManualScreen"
import ProducaoScreen, { componentId as producaoId } from "./ProducaoScreen"

/** Telas customizadas do marketingglobal, indexadas pelo componentId. */
export const customScreens = {
  [dashboardId]: DashboardScreen,
  [manualId]: ManualScreen,
  [producaoId]: ProducaoScreen,
}
