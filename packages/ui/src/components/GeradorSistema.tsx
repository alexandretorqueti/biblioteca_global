import { createElement, useEffect, useState, type ReactNode } from "react"
import {
  Box,
  Container,
  Drawer,
  Stack,
  Toolbar,
  Typography,
  useMediaQuery,
  useTheme,
  Breadcrumbs,
  Link,
} from "@mui/material"
import { NavigateNextRounded, HomeRounded } from "@mui/icons-material"
import type {
  CadastroDataSource,
  CadastroScreenConfig,
  CustomAction,
  ExternalScreenConfig,
  GeradorSistemaConfig,
  ChildRoute,
} from "@biblioteca-global/shared"
import type { EntityRecord } from "@biblioteca-global/shared"
import Cadastro from "./Cadastro"
import type { JsonGridColumnConfig } from "./JsonGrid"
import ExternalScreen from "./ExternalScreen"
import SistemaBarraSuperior from "./SistemaBarraSuperior"
import SistemaMenu from "./SistemaMenu"
import type {
  GeradorSistemaCadastroScreen,
  GeradorSistemaGroup,
  GeradorSistemaChildRoute,
} from "../gerador-screens"
import type { DynamicField, ExecuteAction, GeradorSistemaRuntime } from "../types"
import { getSistemaBreadcrumb } from "../utils/system"
import { getCustomScreen } from "../registry"
import type { CustomScreenProps } from "../registry"
import { resolveIcon } from "../icons"

const defaultDrawerWidth = 280

export interface GeradorSistemaProps {
  /** Config serializável (PoC §7) — resource/componentId/ícones por string. */
  config: GeradorSistemaConfig
  /** Runtime injetado: dataSource, upload, loadOptions, ícones. */
  runtime?: Partial<GeradorSistemaRuntime>
  activePath?: string
  initialPath?: string
  actions?: ReactNode
  onRouteChange?: (path: string) => void
  /**
   * Perfil do usuário no projeto (admin, gerente, operador, visualizador).
   * Usado para filtrar rotas com roleFilter na config.
   */
  perfil?: "admin" | "gerente" | "operador" | "visualizador"
}

/** Tela filha montada com dataSource em runtime. */
interface MontadaChild {
  childResource: string
  label: string
  fkField: string
  dataSource: CadastroDataSource<EntityRecord>
}

/** Tela externa montada em runtime. */
interface MontadaExternalScreen {
  kind: "external"
  baseUrl: string
  method: string
  pathTemplate: string
  actions?: CustomAction[]
  dataPath?: string
  query?: Record<string, string | number | boolean>
  executeAction?: ExecuteAction
  detailPathTemplate?: string
  detailDataPath?: string
  hiddenColumns?: string[]
  edit?: {
    method: "PUT" | "PATCH" | "POST"
    pathTemplate: string
    fields: import("../types").DynamicFieldConfig[]
    bodyPath?: string
  }
}

/** Props injetadas na tela externa via runtime. */
export interface ExternalScreenRuntime {
  /** Parâmetros para interpolar no pathTemplate. */
  params?: Record<string, string | number>
  /** Token Bearer opcional. */
  bearerToken?: string
}

/** Nível na pilha de navegação hierárquica. */
interface NavigationLevel {
  label: string
  resource: string
  /** ID de tela custom da rota (task-54) — quando presente, a level renderiza a custom em vez da grid. */
  componentId?: string
  filterField?: string
  filterValue?: string | number
  /** Linha pai clicada — injetada como props na tela custom da childRoute. */
  parentRow?: EntityRecord
  parentLabel?: string
  parentValue?: string | number
  childRoutes?: GeradorSistemaChildRoute[]
  fields?: DynamicField[]
  columnLabels?: Record<string, string>
  hiddenColumns?: string[]
  columns?: 1 | 2 | 3
  newLabel?: string
  actions?: CustomAction[]
  rowActions?: CustomAction[]
  /** Ordenação padrão ao carregar a tela filha. */
  defaultOrderBy?: import("@biblioteca-global/shared").CrudOrderByItem[]
}

function montarChildRoutes(
  routes: ChildRoute[] | undefined,
  runtime: Partial<GeradorSistemaRuntime>,
): GeradorSistemaChildRoute[] | undefined {
  if (!routes || routes.length === 0) return undefined
  
  const getDataSource = runtime.getDataSource
  if (!getDataSource) return undefined

  return routes.map((route) => ({
    id: route.id,
    label: route.label,
    icon: route.icon ? (runtime.resolveIcon?.(route.icon) ?? resolveIcon(route.icon)) : undefined,
    targetResource: route.targetResource,
    componentId: route.componentId,
    filterField: route.filterField,
    title: route.title,
    fields: route.fields as DynamicField[] | undefined,
    columnLabels: route.overrides?.columnLabels,
    hiddenColumns: route.overrides?.hiddenColumns,
    columns: route.overrides?.columns,
    newLabel: route.overrides?.newLabel,
    actions: route.actions,
    rowActions: route.rowActions,
    childRoutes: montarChildRoutes(route.childRoutes, runtime),
    defaultOrderBy: route.defaultOrderBy,
    dataSource: getDataSource(route.targetResource),
  }))
}

function montarTelaCadastro(
  screen: CadastroScreenConfig,
  runtime: Partial<GeradorSistemaRuntime>,
): GeradorSistemaCadastroScreen {
  const getDataSource = runtime.getDataSource
  if (!getDataSource) {
    throw new Error(
      "runtime.getDataSource é obrigatório para telas cadastro " +
        "(apps/web injeta via api-client)",
    )
  }

  const fields: DynamicField[] = (screen.fields ?? []).map((field) => {
    const runtimeField: DynamicField = { ...field }

    // uploadResource → função (via api-client); loadOptions do multipleChoice.
    if (field.uploadResource && runtime.getUpload) {
      runtimeField.upload = runtime.getUpload(field.uploadResource)
    }
    if (field.multipleChoice?.resource && runtime.getLoadOptions) {
      runtimeField.multipleChoice = {
        ...field.multipleChoice,
        loadOptions: runtime.getLoadOptions(field.multipleChoice.resource),
      }
    }

    return runtimeField
  })

  // Montar dataSources filhos para master-detail.
  const childrenDataSource: MontadaChild[] = (screen.children ?? []).map(
    (child) => ({
      ...child,
      dataSource: getDataSource(child.childResource),
    }),
  )

  // Montar childRoutes para navegação hierárquica.
  const childRoutes = montarChildRoutes(screen.childRoutes, runtime)

  return {
    kind: "cadastro",
    dataSource: getDataSource(screen.resource),
    title: screen.title ?? screen.resource,
    description: screen.description,
    fields,
    columnLabels: screen.overrides?.columnLabels,
    hiddenColumns: screen.overrides?.hiddenColumns,
    // subtask 1774: overrides.gridColumns → colunas da grid (badge etc.).
    gridColumns: screen.overrides?.gridColumns as
      | Record<string, JsonGridColumnConfig>
      | undefined,
    columns: screen.overrides?.columns,
    newLabel: screen.overrides?.newLabel,
    children: childrenDataSource.length > 0 ? childrenDataSource : undefined,
    actions: screen.actions,
    rowActions: screen.rowActions,
    executeAction: runtime.executeAction,
    childRoutes,
  }
}

function montarGroups(
  config: GeradorSistemaConfig,
  runtime: Partial<GeradorSistemaRuntime>,
  perfil?: "admin" | "gerente" | "operador" | "visualizador",
): GeradorSistemaGroup[] {
  return config.groups
    .map((group) => ({
      id: group.id,
      label: group.label,
      items: group.items
        .filter((item) => {
          // Filtrar por roleFilter: se definido, o perfil deve estar na lista
          if (item.roleFilter && item.roleFilter.length > 0) {
            return perfil ? item.roleFilter.includes(perfil) : false
          }
          return true
        })
        .map((item) => {
          const icon =
            item.icon !== undefined
              ? runtime.resolveIcon?.(item.icon) ?? resolveIcon(item.icon)
              : undefined

          const screen:
            | GeradorSistemaCadastroScreen
            | { kind: "custom"; content: ReactNode }
            | MontadaExternalScreen =
            item.screen.kind === "cadastro"
              ? montarTelaCadastro(item.screen, runtime)
              : item.screen.kind === "custom"
                ? {
                    kind: "custom" as const,
                    content: renderCustomScreen(item.screen.componentId),
                  }
                : { // external
                    kind: "external" as const,
                    baseUrl: (item.screen as ExternalScreenConfig).baseUrl,
                    method: (item.screen as ExternalScreenConfig).method,
                    pathTemplate: (item.screen as ExternalScreenConfig).pathTemplate,
                    actions: (item.screen as ExternalScreenConfig).actions ?? [],
                    dataPath: (item.screen as ExternalScreenConfig).dataPath,
                    query: (item.screen as ExternalScreenConfig).query,
                    executeAction: runtime.executeAction,
                    detailPathTemplate: (item.screen as ExternalScreenConfig).detailPathTemplate,
                    detailDataPath: (item.screen as ExternalScreenConfig).detailDataPath,
                    hiddenColumns: (item.screen as ExternalScreenConfig).hiddenColumns,
                    edit: ((item.screen as ExternalScreenConfig).edit
                      ? { ...((item.screen as ExternalScreenConfig).edit as any) }
                      : undefined) as MontadaExternalScreen["edit"],
                  }

          return { ...item, icon, screen } as any
        }),
    }))
    .filter((group) => group.items.length > 0) // Remover grupos vazios após filtragem
}

function renderCustomScreen(
  componentId: string,
  props?: CustomScreenProps,
): ReactNode {
  const component = getCustomScreen(componentId)
  if (!component) {
    return (
      <Typography color="text.secondary">
        Tela custom "{componentId}" não registrada no registry.
      </Typography>
    )
  }
  return createElement(component, props)
}

export default function GeradorSistema({
  config,
  runtime = {},
  activePath,
  initialPath,
  actions,
  onRouteChange,
  perfil,
}: GeradorSistemaProps) {
  const theme = useTheme()
  const desktop = useMediaQuery(theme.breakpoints.up("md"))
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [menuCollapsed, setMenuCollapsed] = useState(false)
  const groups = montarGroups(config, runtime, perfil)
  const firstPath = groups[0]?.items[0]?.path ?? ""
  const [uncontrolledPath, setUncontrolledPath] = useState(
    initialPath ?? firstPath,
  )
  const currentPath = activePath ?? uncontrolledPath
  const breadcrumbs = getSistemaBreadcrumb(config, currentPath)
  const drawerWidth = config.drawerWidth ?? defaultDrawerWidth

  // Pilha de navegação hierárquica
  const [navigationStack, setNavigationStack] = useState<NavigationLevel[]>([])

  const navigate = (path: string) => {
    if (activePath === undefined) {
      setUncontrolledPath(path)
    }
    onRouteChange?.(path)
    setMobileMenuOpen(false)
    // Limpar pilha de navegação ao mudar de rota principal
    setNavigationStack([])
  }

  // Ouvir evento custom:bg:navigate — telas custom podem disparar navegação
  // entre itens do menu sem acoplar ao react-router.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ path: string }>).detail
      if (detail?.path) navigate(detail.path)
    }
    window.addEventListener("bg:navigate", handler)
    return () => window.removeEventListener("bg:navigate", handler)
  }, [activePath, onRouteChange])

  const handleChildRouteClick = (route: GeradorSistemaChildRoute, parentRow: EntityRecord) => {
    // O valor do filtro é o ID do registro pai (não o filterField do pai)
    // filterField é o campo na tabela FILHA que referencia o pai
    const filterValue = parentRow.id
    if (filterValue === undefined || filterValue === null) return

    const newLevel: NavigationLevel = {
      label: route.title ?? route.label,
      resource: route.targetResource,
      componentId: route.componentId,
      filterField: route.filterField,
      filterValue: filterValue as string | number,
      parentLabel: navigationStack.length > 0 
        ? navigationStack[navigationStack.length - 1]?.label 
        : breadcrumbs[breadcrumbs.length - 1]?.label,
      parentValue: filterValue as string | number,
      // Linha pai completa: a tela custom pode ler qualquer campo dela
      // (ex.: ModelSelectionScreen lê o slug do projeto clicado).
      parentRow,
      childRoutes: route.childRoutes,
      fields: route.fields,
      columnLabels: route.columnLabels,
      hiddenColumns: route.hiddenColumns,
      columns: route.columns,
      newLabel: route.newLabel,
      actions: route.actions,
      rowActions: route.rowActions,
      defaultOrderBy: route.defaultOrderBy,
    }

    setNavigationStack([...navigationStack, newLevel])
  }

  const navigateBack = (level: number) => {
    setNavigationStack(navigationStack.slice(0, level + 1))
  }

  const logo = config.app.logo
    ? runtime.resolveIcon?.(config.app.logo) ?? resolveIcon(config.app.logo)
    : undefined

  const menuHeader = (
    <Toolbar>
      <Stack direction="row" spacing={1.5} alignItems="center" minWidth={0}>
        {logo}
        <Typography variant="h6" fontWeight={800} noWrap>
          {config.app.name}
        </Typography>
      </Stack>
    </Toolbar>
  )

  const currentScreen = groups
    .flatMap((group) => group.items)
    .find((item) => item.path === currentPath)?.screen

  // autoHideMenu: quando true (ou omitido), drawer fecha ao clicar fora;
  // quando false, drawer permanece aberto até toggle/navigate.
  const autoHideMenu = config.autoHideMenu ?? true

  // Se há navegação hierárquica ativa, renderizar tela filha
  if (navigationStack.length > 0) {
    const currentLevel = navigationStack[navigationStack.length - 1]!
    const dataSource = runtime.getDataSource?.(currentLevel.resource)
    
    if (!dataSource) {
      return (
        <Box sx={{ p: 4 }}>
          <Typography color="error">
            Resource "{currentLevel.resource}" não encontrado.
          </Typography>
        </Box>
      )
    }

    // Montar fields com loadOptions se necessário
    const fields: DynamicField[] = (currentLevel.fields ?? []).map((field) => {
      const runtimeField: DynamicField = { ...field }
      if (field.multipleChoice?.resource && runtime.getLoadOptions) {
        runtimeField.multipleChoice = {
          ...field.multipleChoice,
          loadOptions: runtime.getLoadOptions(field.multipleChoice.resource),
        }
      }
      return runtimeField
    })

    const isDrawerOpen = (desktop && !menuCollapsed) || mobileMenuOpen

    return (
      <Box sx={{ display: "flex", minHeight: "100vh" }}>
        <SistemaBarraSuperior
          appName={config.app.name}
          breadcrumbs={breadcrumbs}
          desktop={desktop}
          drawerWidth={drawerWidth}
          actions={actions}
          onOpenMenu={() => setMobileMenuOpen(true)}
          menuCollapsed={menuCollapsed}
          onToggleMenu={() => setMenuCollapsed((collapsed) => !collapsed)}
        />

        <Box
          component="nav"
          aria-label="Navegação principal"
          sx={{
            width: isDrawerOpen ? drawerWidth : 0,
            flexShrink: 0,
          }}
        >
          <Drawer
            variant={desktop ? "permanent" : "temporary"}
            open={isDrawerOpen}
            onClose={autoHideMenu ? () => setMobileMenuOpen(false) : () => {}}
            disableRestoreFocus={!autoHideMenu}
            ModalProps={{ keepMounted: true, disableAutoFocus: !autoHideMenu }}
            sx={{
              "& .MuiDrawer-paper": {
                width: isDrawerOpen ? drawerWidth : 0,
                boxSizing: "border-box",
                borderRightColor: "divider",
                overflowX: "hidden",
                visibility: desktop && menuCollapsed ? "hidden" : "visible",
              },
            }}
          >
            <SistemaMenu
              groups={groups}
              activePath={currentPath}
              header={menuHeader}
              onNavigate={navigate}
            />
          </Drawer>
        </Box>

        <Box component="main" sx={{ flexGrow: 1, minWidth: 0 }}>
          <Toolbar />
          {/* task-p1-1336/subtarefa-3: sem teto de largura — o conteúdo ocupa
              toda a área útil após sidebar/topbar (padding horizontal padrão do MUI). */}
          <Container maxWidth={false} sx={{ px: { xs: 2, sm: 3 }, py: { xs: 3, md: 5 } }}>
            {/* Breadcrumb de navegação hierárquica */}
            <Breadcrumbs separator={<NavigateNextRounded fontSize="small" />} sx={{ mb: 2 }}>
              <Link
                component="button"
                underline="hover"
                color="inherit"
                onClick={() => navigate(currentPath)}
                sx={{ display: "flex", alignItems: "center" }}
              >
                <HomeRounded sx={{ mr: 0.5 }} fontSize="inherit" />
                {config.app.name}
              </Link>
              {navigationStack.map((level, idx) => {
                const isLast = idx === navigationStack.length - 1
                return isLast ? (
                  <Typography key={idx} color="text.primary" fontWeight={600}>
                    {level.label}
                    {level.parentValue !== undefined && (
                      <Typography component="span" color="text.secondary" fontWeight={400}>
                        {" "}(#{level.parentValue})
                      </Typography>
                    )}
                  </Typography>
                ) : (
                  <Link
                    key={idx}
                    component="button"
                    underline="hover"
                    color="inherit"
                    onClick={() => navigateBack(idx)}
                  >
                    {level.label}
                    {level.parentValue !== undefined && ` (#${level.parentValue})`}
                  </Link>
                )
              })}
            </Breadcrumbs>

            {currentLevel.componentId ? (
              renderCustomScreen(currentLevel.componentId, {
                parentRow: currentLevel.parentRow,
                filterField: currentLevel.filterField,
                filterValue: currentLevel.filterValue,
              })
            ) : (
              <Cadastro
                dataSource={dataSource}
                cepLookup={runtime.cepLookup}
                title={currentLevel.label}
                fields={fields}
                columnLabels={currentLevel.columnLabels}
                hiddenColumns={currentLevel.hiddenColumns}
                columns={currentLevel.columns}
                newLabel={currentLevel.newLabel}
                description={`Registros filtrados por ${currentLevel.filterField} = ${currentLevel.filterValue}`}
                actions={currentLevel.actions}
                rowActions={currentLevel.rowActions}
                executeAction={runtime.executeAction}
                childRoutes={currentLevel.childRoutes}
                onChildRouteClick={handleChildRouteClick}
                filters={currentLevel.filterField && currentLevel.filterValue !== undefined ? { [currentLevel.filterField]: currentLevel.filterValue } : undefined}
                defaultOrderBy={currentLevel.defaultOrderBy}
              />
            )}
          </Container>
        </Box>
      </Box>
    )
  }

  const isDrawerOpen = (desktop && !menuCollapsed) || mobileMenuOpen

  return (
    <Box sx={{ display: "flex", minHeight: "100vh" }}>
      <SistemaBarraSuperior
        appName={config.app.name}
        breadcrumbs={breadcrumbs}
        desktop={desktop}
        drawerWidth={drawerWidth}
        actions={actions}
        onOpenMenu={() => setMobileMenuOpen(true)}
        menuCollapsed={menuCollapsed}
        onToggleMenu={() => setMenuCollapsed((collapsed) => !collapsed)}
      />

      <Box
        component="nav"
        aria-label="Navegação principal"
        sx={{
          width: isDrawerOpen ? drawerWidth : 0,
          flexShrink: 0,
        }}
      >
        <Drawer
          variant={desktop ? "permanent" : "temporary"}
          open={isDrawerOpen}
          onClose={autoHideMenu ? () => setMobileMenuOpen(false) : () => {}}
          disableRestoreFocus={!autoHideMenu}
          ModalProps={{ keepMounted: true, disableAutoFocus: !autoHideMenu }}
          sx={{
            "& .MuiDrawer-paper": {
              width: isDrawerOpen ? drawerWidth : 0,
              boxSizing: "border-box",
              borderRightColor: "divider",
              overflowX: "hidden",
              visibility: desktop && menuCollapsed ? "hidden" : "visible",
            },
          }}
        >
          <SistemaMenu
            groups={groups}
            activePath={currentPath}
            header={menuHeader}
            onNavigate={navigate}
          />
        </Drawer>
      </Box>

      <Box component="main" sx={{ flexGrow: 1, minWidth: 0 }}>
        <Toolbar />
        {/* task-p1-1336/subtarefa-3: sem teto de largura — ver ramo hierárquico acima. */}
        <Container maxWidth={false} sx={{ px: { xs: 2, sm: 3 }, py: { xs: 3, md: 5 } }}>
          {(() => {
            const screenKind = currentScreen?.kind
            if (screenKind === "cadastro" && currentScreen) {
              return (
                <Cadastro
                  dataSource={currentScreen.dataSource}
                  cepLookup={runtime.cepLookup}
                  title={currentScreen.title}
                  fields={currentScreen.fields}
                  columnLabels={currentScreen.columnLabels}
                  gridColumns={currentScreen.gridColumns}
                  hiddenColumns={currentScreen.hiddenColumns}
                  columns={currentScreen.columns}
                  newLabel={currentScreen.newLabel}
                  description={currentScreen.description}
                  children={currentScreen.children}
                  actions={currentScreen.actions}
                  rowActions={currentScreen.rowActions}
                  executeAction={currentScreen.executeAction}
                  childRoutes={currentScreen.childRoutes}
                  onChildRouteClick={handleChildRouteClick}
                />
              )
            }
            if (screenKind === "custom" && currentScreen) {
              return currentScreen.content
            }
            if (screenKind === "external" && currentScreen) {
              return (
                <ExternalScreen
                  baseUrl={currentScreen.baseUrl}
                  method={currentScreen.method}
                  pathTemplate={currentScreen.pathTemplate}
                  params={(runtime as any).externalParams ?? undefined}
                  bearerToken={(runtime as any).bearerToken ?? undefined}
                  actions={currentScreen.actions}
                  dataPath={currentScreen.dataPath}
                  query={currentScreen.query}
                  executeAction={currentScreen.executeAction}
                  detailPathTemplate={currentScreen.detailPathTemplate}
                  detailDataPath={currentScreen.detailDataPath}
                  hiddenColumns={currentScreen.hiddenColumns}
                  edit={currentScreen.edit}
                  onNavigate={(runtime as any).navigate ?? undefined}
                />
              )
            }
            return (
              <Typography color="text.secondary">
                Nenhuma tela foi configurada para esta rota.
              </Typography>
            )
          })()}
        </Container>
      </Box>
    </Box>
  )
}
