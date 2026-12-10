/**
 * vitrineTheme — identidade visual da Global Tecnologia nas rotas públicas
 * da Vitrine IA (task-p16-1261, subtarefa 4).
 *
 * Paleta extraída do `:root` de /css/style.css do site globaltecnologia.net:
 * - primary #003366 (azul-escuro institucional), variante escura #00223f;
 * - secondary #2E8BC0 (azul-médio) com apoio #4DA8DA (azul-claro) para
 *   realces (chips/bordas) via tokens;
 * - fundos #F5F7FA / #FFFFFF e corpo de texto #4A4A4A; heading corporativo
 *   #003366 exposto por `palette.primary.main`/`vitrineTokens.heading`.
 *
 * Herda os mesmos valores-base do `baseTheme` da biblioteca (shape 12,
 * fontFamily Inter) definidos LOCALMENTE — `packages/ui` permanece intacto
 * (API pública e `bibliotecaThemes` 'claro'/'escuro' inalterados). O tema é
 * aplicado apenas pelo `ThemeProvider` aninhado das rotas /vitrine-ia* em
 * AppRoutes; a plataforma (login/seleção/app) mantém o tema do usuário.
 *
 * Contraste: os textos sobre o gradiente do hero/CTA usam
 * `primary.contrastText` (#FFFFFF) — branco sobre #003366/#00223f rende
 * ~12.6:1 (AA/AAA); no terminal #2E8BC0 o gradiente fica ~3.8:1, atendendo
 * AA para texto grande/semibold (títulos do hero/CTA são 30–44px, peso 800).
 *
 * Nota (heading #003366): a cor dos títulos fica disponível via
 * `vitrineTokens.heading` / `palette.primary.main` e NÃO é fixada em
 * `typography.h1..h6.color` de propósito — no MUI v7 isso gera regra no
 * próprio elemento e sobrepõe a herança de `color: primary.contrastText`
 * que os títulos do hero/CTA da VitrinePublica usam, deixando texto
 * azul-sobre-azul (quebra o requisito de contraste AA sobre gradiente).
 */
import { createTheme } from "@mui/material/styles"

/** Cores oficiais do site institucional (fonte da verdade da identidade). */
export const vitrineCores = {
  azulEscuro: "#003366",
  azulEscuroProfundo: "#00223f",
  azulMedio: "#2E8BC0",
  azulClaro: "#4DA8DA",
  branco: "#FFFFFF",
  fundo: "#F5F7FA",
  textoCorpo: "#4A4A4A",
} as const

/**
 * Tokens de apoio da vitrine (ex.: realce azul-claro em bordas/chips).
 * Mantidos como constantes tipadas para consumo pontual sem magic string.
 */
export const vitrineTokens = {
  /** Secundário de apoio — detalhe/realce (chips, bordas, hovers). */
  azulClaro: vitrineCores.azulClaro,
  /** Heading corporativo (azul-escuro oficial) para uso pontual via sx. */
  heading: vitrineCores.azulEscuro,
  /** Variante profunda do primário — ponto escuro do gradiente hero/CTA. */
  gradienteInicio: vitrineCores.azulEscuroProfundo,
  /** Secundário oficial — ponto claro do gradiente hero/CTA. */
  gradienteFim: vitrineCores.azulMedio,
} as const

/** Equivalentes locais do baseTheme da biblioteca (não altera packages/ui). */
const shape = { borderRadius: 12 } as const
const fontFamily = "Inter, system-ui, sans-serif"

export const vitrineTheme = createTheme({
  palette: {
    mode: "light",
    primary: {
      main: vitrineCores.azulEscuro,
      dark: vitrineCores.azulEscuroProfundo,
      contrastText: vitrineCores.branco,
    },
    secondary: {
      main: vitrineCores.azulMedio,
      light: vitrineCores.azulClaro,
      contrastText: vitrineCores.branco,
    },
    background: {
      default: vitrineCores.fundo,
      paper: vitrineCores.branco,
    },
    text: {
      primary: vitrineCores.textoCorpo,
    },
  },
  shape,
  typography: {
    // Sem `color` nas variantes h1–h6: ver nota de contraste no topo.
    fontFamily,
  },
})
