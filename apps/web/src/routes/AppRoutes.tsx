/**
 * AppRoutes — rotas do apps/web (React Router v6).
 *
 * Fluxo: /login → (autenticado) → /select (quando >1 projeto) → /app
 * (sistema do projeto). Rotas protegidas com fallback para login.
 */
import { useEffect, type ReactNode } from "react"
import { Navigate, Route, Routes, useLocation } from "react-router-dom"
import { ThemeProvider } from "@mui/material"
import { resolvePageMeta, aplicarPageMeta } from "../lib/pageMeta"
import { vitrineTheme } from "../theme/vitrineTheme"
import { useAuth } from "../auth/AuthContext"
import LoginScreen from "../screens/LoginScreen"
import ProjectSelectScreen from "../screens/ProjectSelectScreen"
import SystemScreen from "../screens/SystemScreen"
import PoliticaPrivacidadeScreen from "../screens/PoliticaPrivacidadeScreen"
import VitrinePublicaScreen from "../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/VitrinePublica"
import PedidoCompraScreen from "../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/PedidoCompra"
import PedidoAcompanhamentoScreen from "../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/PedidoAcompanhamento"
import AgentePublicaScreen from "../../../../projects/vitrine-ia-loja-de-atendentes-virtuais/screens/AgentePublica"
import { RequireAuth, RequireProject } from "./RequireAuth"
import PainelTenantScreen from "../screens/PainelTenantScreen"

/**
 * Meta por rota da Vitrine IA (SEO + compartilhamento social): aplica
 * title próprio, meta description e og:/twitter: no <head> das 4 rotas
 * públicas /vitrine-ia* (helper `pageMeta` — copy constante do projeto,
 * sem dependência da API de conteúdo). Rotas fora da vitrine não tocam
 * no <head> (title da plataforma preservado — sem regressão).
 */
function VitrineMeta() {
  const { pathname } = useLocation()
  useEffect(() => {
    aplicarPageMeta(resolvePageMeta(pathname), document)
  }, [pathname])
  return null
}

/**
 * Tema corporativo das rotas públicas da vitrine (subtarefa 4): ThemeProvider
 * aninhado dentro do tema do usuário (claro/escuro da plataforma) — veste
 * hero/CTA, chips e botões com a paleta da Global Tecnologia sem reescrever
 * as telas e sem tocar em /login, /select, /app.
 */
function VitrineTema({ children }: { children: ReactNode }): ReactNode {
  return <ThemeProvider theme={vitrineTheme}>{children}</ThemeProvider>
}

/** Raiz: autenticado + sem projeto → seleção; com projeto → sistema. */
function RootRedirect(): ReactNode {
  const { status, projeto } = useAuth()
  if (status !== "authenticated") return <Navigate to="/login" replace />
  return projeto ? <Navigate to="/app" replace /> : <Navigate to="/select" replace />
}

export function AppRoutes(): ReactNode {
  return (
    <Routes>
      {/* Público */}
      <Route
        path="/login"
        element={
          <LoginRedirectLogic>
            <LoginScreen />
          </LoginRedirectLogic>
        }
      />
      <Route path="/politica-privacidade" element={<PoliticaPrivacidadeScreen />} />
      {/* Página pública da Vitrine IA (macro #10) — conteúdo via endpoint público, sem auth */}
      <Route
        path="/vitrine-ia"
        element={
          <VitrineTema>
            <>
              <VitrineMeta />
              <VitrinePublicaScreen />
            </>
          </VitrineTema>
        }
      />
      {/* Autoatendimento (macro #10, subtarefa 3): formulário de compra e
          acompanhamento por token — ambos públicos, transporte via
          VitrinePublicaClient (auth "none"). */}
      <Route
        path="/vitrine-ia/pedido"
        element={
          <VitrineTema>
            <>
              <VitrineMeta />
              <PedidoCompraScreen />
            </>
          </VitrineTema>
        }
      />
      <Route
        path="/vitrine-ia/pedido/:token"
        element={
          <VitrineTema>
            <>
              <VitrineMeta />
              <PedidoAcompanhamentoScreen />
            </>
          </VitrineTema>
        }
      />
      {/* Link definitivo do agente provisionado (macro #10, subtarefa 3):
          chat público com o agentId da rota — sem auth, sem projeto. */}
      <Route
        path="/vitrine-ia/agente/:agenteId"
        element={
          <VitrineTema>
            <>
              <VitrineMeta />
              <AgentePublicaScreen />
            </>
          </VitrineTema>
        }
      />

      {/* Raiz */}
      <Route path="/" element={<RootRedirect />} />

      {/* Autenticado — seleção de projeto */}
      <Route
        path="/select"
        element={
          <RequireAuth>
            <ProjectSelectScreen />
          </RequireAuth>
        }
      />

      {/* Sistema do projeto (exige projeto selecionado) */}
      <Route
        path="/app/*"
        element={
          <RequireProject>
            <SystemScreen />
          </RequireProject>
        }
      />
      <Route path="/painel" element={<RequireProject><PainelTenantScreen /></RequireProject>} />

      {/* Fallback */}
      <Route path="*" element={<RootRedirect />} />
    </Routes>
  )
}

/**
 * Quem já está autenticado e navega para /login é enviado para a raiz
 * (que resolve para /select ou /app).
 */
function LoginRedirectLogic({ children }: { children: ReactNode }): ReactNode {
  const { status } = useAuth()
  if (status === "authenticated") {
    return <Navigate to="/" replace />
  }
  return <>{children}</>
}
