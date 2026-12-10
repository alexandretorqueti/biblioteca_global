/**
 * Presets de "robozinho" para a foto da IA na tela «Treinamento» do cliente
 * (tarefa "Melhorias no chat do atendente virtual", subtarefa 6).
 *
 * São imagens SVG 512×512 embutidas como data URLs — zero dependência nova,
 * zero fetch externo (a autodescoberta da web só conhece `registry.ts`, e este
 * módulo é importado apenas por `seletor-foto-ia.tsx`). Ao escolher um preset,
 * a tela rasteriza o SVG em canvas nativo (512×512 PNG/WEBP) e envia o blob
 * pelo api-client: o backend recebe sempre imagem bitmap real nos formatos da
 * whitelist (SVG jamais sai do cliente).
 */
export interface VitrinePresetFotoIa {
  id: string
  nome: string
  /** Data URL `data:image/svg+xml,...` da imagem 512×512. */
  dataUrl: string
}

/** Monta o data URL SVG codificado (charset seguro em `src` de <img>). */
function preset(id: string, nome: string, corpo: string): VitrinePresetFotoIa {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" role="img" aria-label="${nome}">${corpo}</svg>`
  return { id, nome, dataUrl: `data:image/svg+xml,${encodeURIComponent(svg)}` }
}

export const PRESETS_FOTO_IA: readonly VitrinePresetFotoIa[] = [
  preset(
    "robo-classico",
    "Robô Clássico",
    `<rect width="512" height="512" fill="#E3F2FD"/>
<line x1="256" y1="96" x2="256" y2="64" stroke="#1565C0" stroke-width="12"/>
<circle cx="256" cy="52" r="16" fill="#F44336"/>
<rect x="128" y="96" width="256" height="200" rx="48" fill="#1E88E5"/>
<circle cx="200" cy="180" r="26" fill="#FFFFFF"/><circle cx="200" cy="180" r="12" fill="#0D47A1"/>
<circle cx="312" cy="180" r="26" fill="#FFFFFF"/><circle cx="312" cy="180" r="12" fill="#0D47A1"/>
<rect x="196" y="236" width="120" height="20" rx="10" fill="#0D47A1"/>
<rect x="168" y="308" width="176" height="120" rx="32" fill="#1565C0"/>
<rect x="216" y="340" width="80" height="56" rx="12" fill="#90CAF9"/>`,
  ),
  preset(
    "robo-sorriso",
    "Robô Sorriso",
    `<rect width="512" height="512" fill="#E0F2F1"/>
<circle cx="256" cy="64" r="16" fill="#00897B"/>
<line x1="256" y1="96" x2="256" y2="80" stroke="#00897B" stroke-width="12"/>
<circle cx="256" cy="208" r="128" fill="#26A69A"/>
<circle cx="210" cy="184" r="22" fill="#004D40"/>
<circle cx="302" cy="184" r="22" fill="#004D40"/>
<path d="M196 244 Q256 292 316 244" fill="none" stroke="#004D40" stroke-width="14" stroke-linecap="round"/>
<rect x="188" y="336" width="136" height="96" rx="40" fill="#00897B"/>`,
  ),
  preset(
    "robo-visor",
    "Robô Visor",
    `<rect width="512" height="512" fill="#EDE7F6"/>
<rect x="120" y="96" width="272" height="208" rx="36" fill="#5E35B1"/>
<rect x="148" y="140" width="216" height="76" rx="24" fill="#1A1033"/>
<circle cx="206" cy="178" r="16" fill="#B388FF"/>
<circle cx="306" cy="178" r="16" fill="#B388FF"/>
<rect x="188" y="244" width="136" height="16" rx="8" fill="#311B92"/>
<line x1="256" y1="96" x2="256" y2="56" stroke="#5E35B1" stroke-width="12"/>
<circle cx="256" cy="46" r="14" fill="#FFD54F"/>
<rect x="176" y="316" width="160" height="112" rx="28" fill="#4527A0"/>`,
  ),
  preset(
    "robo-cubo",
    "Robô Cubo",
    `<rect width="512" height="512" fill="#FFF3E0"/>
<rect x="136" y="96" width="240" height="200" fill="#FB8C00"/>
<rect x="120" y="150" width="24" height="60" fill="#E65100"/>
<rect x="368" y="150" width="24" height="60" fill="#E65100"/>
<rect x="180" y="150" width="44" height="44" fill="#FFF8E1"/><rect x="192" y="162" width="20" height="20" fill="#4E342E"/>
<rect x="288" y="150" width="44" height="44" fill="#FFF8E1"/><rect x="300" y="162" width="20" height="20" fill="#4E342E"/>
<polyline points="188,244 212,224 236,244 260,224 284,244 308,224 324,244" fill="none" stroke="#4E342E" stroke-width="10"/>
<rect x="176" y="308" width="160" height="120" fill="#EF6C00"/>
<rect x="228" y="344" width="56" height="56" fill="#FFB74D"/>`,
  ),
  preset(
    "robo-antena",
    "Robô Antena",
    `<rect width="512" height="512" fill="#FCE4EC"/>
<line x1="256" y1="104" x2="256" y2="76" stroke="#AD1457" stroke-width="12"/>
<path d="M256 40 c-9 -16 -36 -9 -36 10 c0 17 36 34 36 34 c0 0 36 -17 36 -34 c0 -19 -27 -26 -36 -10 z" fill="#E91E63"/>
<rect x="128" y="104" width="256" height="196" rx="96" fill="#EC407A"/>
<circle cx="204" cy="192" r="30" fill="#FFFFFF"/><circle cx="204" cy="192" r="14" fill="#880E4F"/>
<circle cx="308" cy="192" r="30" fill="#FFFFFF"/><circle cx="308" cy="192" r="14" fill="#880E4F"/>
<circle cx="172" cy="240" r="14" fill="#F48FB1"/>
<circle cx="340" cy="240" r="14" fill="#F48FB1"/>
<rect x="216" y="252" width="80" height="16" rx="8" fill="#880E4F"/>
<rect x="180" y="312" width="152" height="112" rx="36" fill="#D81B60"/>`,
  ),
  preset(
    "robo-retro",
    "Robô Retrô",
    `<rect width="512" height="512" fill="#ECEFF1"/>
<rect x="176" y="72" width="160" height="24" fill="#455A64"/>
<rect x="244" y="40" width="24" height="32" fill="#455A64"/>
<rect x="144" y="96" width="224" height="176" fill="#78909C"/>
<rect x="180" y="136" width="48" height="48" fill="#263238"/><rect x="192" y="148" width="24" height="24" fill="#80DEEA"/>
<rect x="284" y="136" width="48" height="48" fill="#263238"/><rect x="296" y="148" width="24" height="24" fill="#80DEEA"/>
<rect x="196" y="216" width="120" height="24" fill="#263238"/>
<rect x="220" y="216" width="16" height="24" fill="#ECEFF1"/>
<rect x="276" y="216" width="16" height="24" fill="#ECEFF1"/>
<rect x="168" y="288" width="176" height="144" fill="#607D8B"/>
<rect x="216" y="328" width="80" height="64" fill="#CFD8DC"/>`,
  ),
]

/** Busca o preset pelo id; `undefined` quando não existe. */
export function presetFotoIa(id: string): VitrinePresetFotoIa | undefined {
  return PRESETS_FOTO_IA.find((p) => p.id === id)
}
