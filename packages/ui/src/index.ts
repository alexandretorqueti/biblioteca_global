// Componentes principais
export { default as AuthPanel } from "./components/AuthPanel"
export { default as Cadastro } from "./components/Cadastro"
export { default as DynamicForm } from "./components/DynamicForm"
export { default as JsonGrid } from "./components/JsonGrid"
export { default as LayoutContainer } from "./components/LayoutContainer"
export { default as LayoutItem } from "./components/LayoutItem"
export { default as SistemaMenu } from "./components/SistemaMenu"
export { default as SistemaBarraSuperior } from "./components/SistemaBarraSuperior"
export { default as GeradorSistema } from "./components/GeradorSistema"
export { default as TaskChat } from "./components/TaskChat"
export { default as AgentChat } from "./components/AgentChat"
export { default as HelpDeskWidget } from "./components/HelpDeskWidget"
export type { AgentChatProps } from "./components/AgentChat"

// Fields
export { default as FieldBoolean } from "./components/fields/FieldBoolean"
export { default as FieldData } from "./components/fields/FieldData"
export { default as FieldMoney } from "./components/fields/FieldMoney"
export { default as FieldMultipleChoice } from "./components/fields/FieldMultipleChoice"
export { default as FieldPhoto } from "./components/fields/FieldPhoto"
export { default as FieldText } from "./components/fields/FieldText"
export { default as FieldJson } from "./components/fields/FieldJson"

// Tipos (nomes da v1 preservados; config agora serializável via shared)
export * from "./types"
export { findSistemaRoute, getSistemaBreadcrumb } from "./utils/system"
export type { SistemaBreadcrumbItem } from "./utils/system"

// Registry de telas custom + resolução de ícones (novos na v2)
export { registerCustomScreens, getCustomScreen, clearCustomScreens } from "./registry"
export type { CustomScreenProps, CustomScreenComponent } from "./registry"
export { resolveIcon } from "./icons"

export type {
  AuthPanelConfig,
  AuthValues,
} from "./components/AuthPanel"
export type {
  DynamicField,
  DynamicFieldOption,
  DynamicFieldType,
  DynamicFormValues,
} from "./components/DynamicForm"
export type {
  JsonGridColumnConfig,
  JsonRecord,
} from "./components/JsonGrid"

// Auto-preenchimento por CEP (task-p18-1315, subtarefa 2) — aditivo.
export type { CepLookupResult } from "./utils/cepLookup"
export {
  aplicarResultadoCep,
  inferirMapeamentoCep,
  normalizarCep,
} from "./utils/cepLookup"
export type {
  MultipleChoiceConfig,
} from "./types"

export {
  formatCnpj,
  isValidCnpj,
  onlyDigits,
  formatTelefone,
} from "./utils/masks"
export {
  validateDynamicForm,
} from "./utils/formValidation"

export type {
  LayoutContainerProps,
  LayoutMode,
  LayoutSpacing,
} from "./components/LayoutContainer"
export type {
  LayoutItemProps,
} from "./components/LayoutItem"
export type { SistemaMenuProps } from "./components/SistemaMenu"
export type { SistemaBarraSuperiorProps } from "./components/SistemaBarraSuperior"
export type { GeradorSistemaProps } from "./components/GeradorSistema"
export type {
  ResponsiveValue,
} from "./utils/layout"
export {
  BibliotecaThemeProvider,
  useBibliotecaTheme,
} from "./theme/BibliotecaThemeProvider"
export {
  bibliotecaThemes,
  bibliotecaThemeOptions,
} from "./theme/themes"
export type {
  BibliotecaThemeProviderProps,
} from "./theme/BibliotecaThemeProvider"
export type {
  BibliotecaThemeName,
  BibliotecaThemeOption,
} from "./theme/themes"
