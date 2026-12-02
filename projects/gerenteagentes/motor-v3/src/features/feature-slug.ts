/**
 * Validação pura de slugs usados em refs de funcionalidade (GF4/GF5).
 *
 * Extraída de `feature-branch.ts` (GF4) sem alteração de comportamento para
 * que consumidores puros — como `promotion-target.ts` (GF5) — reutilizem a
 * mesma whitelist sem importar `node:fs`/`node:child_process`.
 *
 * Docs: projects/gerenteagentes/docs/FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md
 */

/**
 * Valida o slug como ref git (whitelist) sem tocar em disco.
 * Rejeita: vazio, espaços, `..`, caracteres proibidos em refs, segmentos
 * iniciando com ponto, terminal `.`/`.lock` e barras vazias/duplicadas.
 */
export function normalizeFeatureSlug(raw: unknown, label: string): string {
  const slug = String(raw ?? '').trim()
  if (!slug) throw new Error(`slug_invalido: ${label} vazio`)
  if (slug.includes('..')) throw new Error(`slug_invalido: ${label} contém ".."`)
  if (slug.startsWith('/') || slug.endsWith('/')) throw new Error(`slug_invalido: ${label} com barra nas pontas`)
  if (slug.includes('//')) throw new Error(`slug_invalido: ${label} com barras duplicadas`)
  if (slug.endsWith('.lock')) throw new Error(`slug_invalido: ${label} termina com ".lock"`)
  // Whitelist deliberada: só caracteres seguros para refs (sem espaço, ~ ^ : ? * [ \ @{ e controles).
  const segment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
  if (!slug.split('/').every(part => segment.test(part))) {
    throw new Error(`slug_invalido: ${label} contém caracteres proibidos em ref git`)
  }
  return slug
}
