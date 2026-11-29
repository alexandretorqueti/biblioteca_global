/**
 * AppRoutes — rotas do apps/web (React Router v6).
 *
 * Fluxo: /login → (autenticado) → /select (quando >1 projeto) → /app
 * (sistema do projeto). Rotas protegidas com fallback para login.
 */
import type { ReactNode } from "react"
import { Navigate, Route, Routes } from "react-router-dom"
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
      <Route path="/vitrine-ia" element={<VitrinePublicaScreen />} />
      {/* Autoatendimento (macro #10, subtarefa 3): formulário de compra e
          acompanhamento por token — ambos públicos, transporte via
          VitrinePublicaClient (auth "none"). */}
      <Route path="/vitrine-ia/pedido" element={<PedidoCompraScreen />} />
      <Route path="/vitrine-ia/pedido/:token" element={<PedidoAcompanhamentoScreen />} />
      {/* Link definitivo do agente provisionado (macro #10, subtarefa 3):
          chat público com o agentId da rota — sem auth, sem projeto. */}
      <Route path="/vitrine-ia/agente/:agenteId" element={<AgentePublicaScreen />} />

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
