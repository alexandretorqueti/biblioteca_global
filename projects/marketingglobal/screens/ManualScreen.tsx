/**
 * ManualScreen — tela custom "Manual" do Marketing Global.
 *
 * Apresentação do Manual de Uso: descreve cada tela do sistema (nome idêntico
 * ao label do menu em config.ts) com objetivo, passo a passo, campos/ações
 * relevantes e dicas, além de nota honesta sobre os grupos do menu que ainda
 * não têm telas (Dashboard e Analytics).
 *
 * O conteúdo vive em `manual-conteudo.ts` (dados); este arquivo só renderiza,
 * com navegação interna: índice lateral → seção ancorada da tela. Usa
 * primitivas já exportadas por `@biblioteca-global/ui` (LayoutContainer) e
 * componentes de base do MUI — nenhum componente paralelo é criado na UI e
 * nenhuma dependência nova é adicionada.
 */
import { useMemo, useState } from "react"
import {
  Box,
  ButtonBase,
  Chip,
  Divider,
  Paper,
  Typography,
} from "@mui/material"
import { LayoutContainer } from "@biblioteca-global/ui"
import {
  MANUAL_FLUXO,
  MANUAL_GRUPOS_EMBREVE,
  MANUAL_NOTA_GERAL,
  MANUAL_RESUMO,
  MANUAL_TELAS,
  MANUAL_TITULO,
} from "./manual-conteudo"

/** Convenção de registro: slug-do-projeto + nome da tela. */
export const componentId = "marketingglobal-manual"

const ANCORRA_TELA = "manual-tela-"
const ANCORRA_EMBREVE = "manual-em-breve-"

interface ItemIndice {
  /** Rótulo exibido no índice (label idêntico ao do config.ts). */
  label: string
  /** Âncora de destino. */
  anchor: string
  /** Subtítulo discreto (rota ou situação). */
  nota?: string
  /** true quando o grupo ainda não tem tela (estado honesto). */
  emBreve?: boolean
}

function sectionId(id: string, prefixo = ANCORRA_TELA): string {
  return `${prefixo}${id}`
}

function irAte(anchor: string): void {
  const alvo = document.getElementById(anchor)
  if (alvo) {
    alvo.scrollIntoView({ behavior: "smooth", block: "start" })
  }
}

// ============================================================================
// BLOCOS DE APRESENTAÇÃO
// ============================================================================

function TituloSecao({ titulo, subtitulo }: { titulo: string; subtitulo?: string }) {
  return (
    <Box sx={{ mb: 1 }}>
      <Typography variant="h6" component="h2" sx={{ fontWeight: 700 }}>
        {titulo}
      </Typography>
      {subtitulo ? (
        <Typography variant="body2" color="text.secondary">
          {subtitulo}
        </Typography>
      ) : null}
    </Box>
  )
}

function BlocoLista({
  titulo,
  itens,
  ordenada = false,
}: {
  titulo: string
  itens: string[]
  ordenada?: boolean
}) {
  if (itens.length === 0) return null
  return (
    <Box sx={{ mt: 2 }}>
      {titulo ? (
        <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>
          {titulo}
        </Typography>
      ) : null}
      <Box
        component={ordenada ? "ol" : "ul"}
        sx={{ pl: 2.5, m: 0, "& > li": { mb: 0.75 } }}
      >
        {itens.map((item) => (
          <Box component="li" key={item} sx={{ "&::marker": { color: "primary.main" } }}>
            <Typography variant="body2">{item}</Typography>
          </Box>
        ))}
      </Box>
    </Box>
  )
}

function SecaoTela({ tela }: { tela: (typeof MANUAL_TELAS)[number] }) {
  return (
    <Paper
      elevation={0}
      sx={{
        p: { xs: 2, md: 3 },
        borderRadius: 2,
        border: "1px solid",
        borderColor: "divider",
      }}
    >
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap", mb: 0.5 }}>
        <Typography variant="h6" component="h2" sx={{ fontWeight: 700 }}>
          {tela.label}
        </Typography>
        <Chip size="small" label={tela.grupo} variant="outlined" />
        <Chip size="small" label={tela.path} variant="outlined" sx={{ fontFamily: "monospace", maxWidth: "100%", "& .MuiChip-label": { overflow: "hidden", textOverflow: "ellipsis" } }} />
      </Box>

      <Typography variant="body2" sx={{ mb: 1 }}>
        {tela.objetivo}
      </Typography>

      <BlocoLista titulo="Como usar" itens={tela.comoUsar} ordenada />

      <Box sx={{ mt: 2 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 1 }}>
          Campos e ações principais
        </Typography>
        <LayoutContainer mode="grid" columns={1} minColumnWidth={280} gap={1.5}>
          {tela.campos.map((campo) => (
            <Box
              key={`${tela.id}-${campo.label}`}
              sx={{
                p: 1.25,
                borderRadius: 1.5,
                bgcolor: "action.hover",
                minWidth: 0,
              }}
            >
              <Typography variant="body2" sx={{ fontWeight: 700 }}>
                {campo.label}
              </Typography>
              <Typography variant="body2" color="text.secondary">
                {campo.descricao}
              </Typography>
            </Box>
          ))}
        </LayoutContainer>
      </Box>

      <BlocoLista titulo="Dicas" itens={tela.dicas} />
    </Paper>
  )
}

// ============================================================================
// TELA
// ============================================================================

export default function ManualScreen() {
  const [ativa, setAtiva] = useState<string | null>(null)

  /** Índice do menu agrupa as telas na ordem de `MANUAL_TELAS`. */
  const grupos = useMemo(() => {
    const mapa = new Map<string, ItemIndice[]>()
    for (const tela of MANUAL_TELAS) {
      const lista = mapa.get(tela.grupo) ?? []
      lista.push({
        label: tela.label,
        anchor: sectionId(tela.id),
        nota: tela.path,
      })
      mapa.set(tela.grupo, lista)
    }
    const emBreve: ItemIndice[] = MANUAL_GRUPOS_EMBREVE.map((grupo) => ({
      label: grupo.label,
      anchor: sectionId(grupo.id, ANCORRA_EMBREVE),
      nota: "em breve",
      emBreve: true,
    }))
    if (emBreve.length > 0) {
      const existente = mapa.get("Em breve") ?? []
      mapa.set("Em breve", [...existente, ...emBreve])
    }
    return Array.from(mapa.entries())
  }, [])

  const irPara = (item: ItemIndice) => {
    setAtiva(item.anchor)
    irAte(item.anchor)
  }

  return (
    <Box sx={{ width: "100%", minWidth: 0 }}>
      {/* Cabeçalho */}
      <Box sx={{ mb: 2 }}>
        <Typography variant="h5" component="h1" sx={{ fontWeight: 800 }}>
          {MANUAL_TITULO}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ maxWidth: "72ch" }}>
          {MANUAL_RESUMO}
        </Typography>
      </Box>

      <LayoutContainer mode="columns" gap={3} alignItems="flex-start" wrap columns={{ xs: 1, md: 2 }}>
        {/* Índice lateral */}
        <Paper
          elevation={0}
          sx={{
            p: 1.5,
            borderRadius: 2,
            border: "1px solid",
            borderColor: "divider",
            position: { md: "sticky" },
            top: { md: 16 },
            flex: "0 0 240px",
            minWidth: 0,
          }}
        >
          <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 1 }}>
            Telas do sistema
          </Typography>
          {grupos.map(([grupo, itens]) => (
            <Box key={grupo} sx={{ mb: 1 }}>
              <Typography
                variant="caption"
                sx={{ fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.6, color: "text.secondary" }}
              >
                {grupo}
              </Typography>
              <Box sx={{ display: "flex", flexDirection: "column" }}>
                {itens.map((item) => (
                  <ButtonBase
                    key={item.anchor}
                    onClick={() => irPara(item)}
                    sx={{
                      textAlign: "left",
                      px: 1,
                      py: 0.6,
                      borderRadius: 1,
                      bgcolor: ativa === item.anchor ? "action.selected" : "transparent",
                      "&:hover": { bgcolor: "action.hover" },
                    }}
                  >
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {item.label}
                        {item.emBreve ? (
                          <Chip
                            size="small"
                            label="em breve"
                            variant="outlined"
                            sx={{ ml: 0.75, height: 18, fontSize: 10 }}
                          />
                        ) : null}
                      </Typography>
                      {item.nota && !item.emBreve ? (
                        <Typography variant="caption" color="text.secondary" sx={{ fontFamily: "monospace", wordBreak: "break-all" }}>
                          {item.nota}
                        </Typography>
                      ) : null}
                    </Box>
                  </ButtonBase>
                ))}
              </Box>
            </Box>
          ))}
        </Paper>

        {/* Conteúdo */}
        <Box sx={{ minWidth: 0, flex: { xs: "1 1 100%", md: "1 1 0%" } }}>
          {/* Fluxo geral */}
          <Paper
            elevation={0}
            sx={{ p: 2, mb: 2, borderRadius: 2, border: "1px solid", borderColor: "divider" }}
          >
            <TituloSecao titulo="O fluxo, em seis passos" />
            <BlocoLista titulo="" itens={MANUAL_FLUXO} ordenada />
            <Divider sx={{ my: 1.5 }} />
            <Typography variant="body2" color="text.secondary">
              {MANUAL_NOTA_GERAL}
            </Typography>
          </Paper>

          {/* Seções por tela */}
          <Box sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
            {MANUAL_TELAS.map((tela) => (
              <Box key={tela.id} id={sectionId(tela.id)} sx={{ scrollMarginTop: 16 }}>
                <SecaoTela tela={tela} />
              </Box>
            ))}
          </Box>

          {/* Grupos sem tela — nota honesta de estado */}
          <Box sx={{ mt: 3 }}>
            <TituloSecao
              titulo="Ainda chegando"
              subtitulo="Grupos que já existem no menu, mas cujas telas serão entregues em subtarefa própria. Nada aqui está disponível ainda."
            />
            <Box sx={{ display: "flex", flexDirection: "column", gap: 2, mt: 1 }}>
              {MANUAL_GRUPOS_EMBREVE.map((grupo) => (
                <Paper
                  key={grupo.id}
                  elevation={0}
                  id={sectionId(grupo.id, ANCORRA_EMBREVE)}
                  sx={{
                    p: 2,
                    borderRadius: 2,
                    border: "1px dashed",
                    borderColor: "divider",
                    scrollMarginTop: 16,
                  }}
                >
                  <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 0.5 }}>
                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                      {grupo.label}
                    </Typography>
                    <Chip size="small" color="default" label="em breve" />
                  </Box>
                  <Typography variant="body2" color="text.secondary">
                    {grupo.estado}
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                    {grupo.intencao}
                  </Typography>
                </Paper>
              ))}
            </Box>
          </Box>
        </Box>
      </LayoutContainer>
    </Box>
  )
}
