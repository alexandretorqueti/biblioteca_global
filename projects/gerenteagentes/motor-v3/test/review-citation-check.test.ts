// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  checkReviewCitations,
  parseReviewDiff,
  type ReviewDiffFile,
} from '../src/review/citationCheck.js'

const DIFF = `diff --git a/motor-v3/src/review/citationCheck.ts b/motor-v3/src/review/citationCheck.ts
index 1234567..89abcde 100644
--- a/motor-v3/src/review/citationCheck.ts
+++ b/motor-v3/src/review/citationCheck.ts
@@ -10,6 +10,9 @@ const limite = 100
 export const a = 1
+const novo = 2
+// comentario do trecho
+const outro = 3
 const existente = 4
-const removido = 5
diff --git a/docs/REVISAO-ANALISTA-SUBTAREFAS.md b/docs/REVISAO-ANALISTA-SUBTAREFAS.md
index 3456789..0abcdef 100644
--- a/docs/REVISAO-ANALISTA-SUBTAREFAS.md
+++ b/docs/REVISAO-ANALISTA-SUBTAREFAS.md
@@ -90,3 +90,4 @@
 ### V2 — Grounding check das citações
+texto adicionado na documentacao
\\ No newline at end of file
`

const FILES: ReviewDiffFile[] = parseReviewDiff(DIFF)

describe('parseReviewDiff (j — fixture realista de git diff)', () => {
  it('extrai os dois arquivos com paths normalizados (strip de a/ b/)', () => {
    expect(FILES.map((f) => f.path)).toEqual([
      'motor-v3/src/review/citationCheck.ts',
      'docs/REVISAO-ANALISTA-SUBTAREFAS.md',
    ])
  })

  it('ignora cabeçalhos @@, ---, +++, index e marcadores \\ No newline', () => {
    const ts = FILES[0]
    expect(ts.hunkLines).toEqual([
      ' export const a = 1',
      '+const novo = 2',
      '+// comentario do trecho',
      '+const outro = 3',
      ' const existente = 4',
      '-const removido = 5',
    ])
    const md = FILES[1]
    expect(md.hunkLines).toEqual([' ### V2 — Grounding check das citações', '+texto adicionado na documentacao'])
    expect(md.hunkLines.some((l) => l.startsWith('\\'))).toBe(false)
    expect(FILES.some((f) => f.hunkLines.some((l) => l.startsWith('@@') || l.startsWith('---') || l.startsWith('+++') || l.startsWith('index')))).toBe(false)
  })

  it('agrega múltiplos hunks do mesmo arquivo em hunkLines na ordem', () => {
    const multi = parseReviewDiff(
      [
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,2 +1,3 @@',
        ' ctx1',
        '+add1',
        '@@ -10,2 +11,2 @@',
        ' ctx2',
        '+add2',
      ].join('\n'),
    )
    expect(multi).toHaveLength(1)
    expect(multi[0].hunkLines).toEqual([' ctx1', '+add1', ' ctx2', '+add2'])
  })

  it('usa o lado antigo para arquivo deletado (+++ /dev/null)', () => {
    const deleted = parseReviewDiff(
      ['diff --git a/go.ts b/go.ts', '--- a/go.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-apagado'].join('\n'),
    )
    expect(deleted.map((f) => f.path)).toEqual(['go.ts'])
    expect(deleted[0].hunkLines).toEqual(['-apagado'])
  })
})

describe('checkReviewCitations — modo diff', () => {
  it('(a) citação válida em hunk', () => {
    const result = checkReviewCitations({
      criteria: [{ criterio: 'módulo criado', evidencia: 'motor-v3/src/review/citationCheck.ts:12 — "const novo = 2"' }],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result).toEqual({ citations_total: 1, citations_valid: 1, invalid: [] })
  })

  it('(b) trecho inexistente → trecho_nao_encontrado', () => {
    const result = checkReviewCitations({
      criteria: [{ evidencia: 'motor-v3/src/review/citationCheck.ts:12 — "const fantasma = 99"' }],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result.citations_total).toBe(1)
    expect(result.citations_valid).toBe(0)
    expect(result.invalid).toEqual([
      {
        arquivo: 'motor-v3/src/review/citationCheck.ts',
        linha: 12,
        trecho: 'const fantasma = 99',
        motivo: 'trecho_nao_encontrado',
      },
    ])
  })

  it('(c) arquivo fora do diff → arquivo_fora_do_diff', () => {
    const result = checkReviewCitations({
      criteria: [{ evidencia: 'src/inexistente.ts:1 — "const novo = 2"' }],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result.citations_total).toBe(1)
    expect(result.invalid).toEqual([
      { arquivo: 'src/inexistente.ts', linha: 1, trecho: 'const novo = 2', motivo: 'arquivo_fora_do_diff' },
    ])
  })

  it('(d) normalização: espaços extras, indentação, quebras de linha e trim batem', () => {
    // Trecho citado com espaços/quebras extras; hunk tem "const novo = 2" colapsável.
    const result = checkReviewCitations({
      criteria: [
        { evidencia: 'motor-v3/src/review/citationCheck.ts:12 — "  const   novo\n  =\t2  "' },
        { evidencia: 'motor-v3/src/review/citationCheck.ts:13 — "comentario   do   trecho"' },
      ],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result).toEqual({ citations_total: 2, citations_valid: 2, invalid: [] })
  })

  it('(e) linha citada fora da janela do hunk é tolerada quando o trecho bate', () => {
    const result = checkReviewCitations({
      criteria: [
        { evidencia: 'motor-v3/src/review/citationCheck.ts:9999 — "const novo = 2"' },
        { evidencia: 'docs/REVISAO-ANALISTA-SUBTAREFAS.md:1 — "texto adicionado na documentacao"' },
      ],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result).toEqual({ citations_total: 2, citations_valid: 2, invalid: [] })
  })

  it('(g) múltiplas citações em um mesmo evidencia', () => {
    const result = checkReviewCitations({
      criteria: [
        {
          evidencia:
            'motor-v3/src/review/citationCheck.ts:12 — "const novo = 2"; docs/REVISAO-ANALISTA-SUBTAREFAS.md:92 — “texto adicionado na documentacao”; src/fantasma.ts:1 — "nada aqui"',
        },
      ],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result.citations_total).toBe(3)
    expect(result.citations_valid).toBe(2)
    expect(result.invalid.map((i) => [i.arquivo, i.motivo])).toEqual([['src/fantasma.ts', 'arquivo_fora_do_diff']])
  })

  it('(h) evidencia sem citação extraível não entra em citations_total', () => {
    const result = checkReviewCitations({
      criteria: [
        { criterio: 'sem evidencia', evidencia: 'A implementação está consistente com o escopo.' },
        { criterio: 'âncora sem trecho', evidencia: 'motor-v3/src/review/citationCheck.ts:12 foi criado corretamente.' },
        { criterio: 'evidencia nula', evidencia: null },
        { criterio: 'evidencia vazia', evidencia: '' },
      ],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result).toEqual({ citations_total: 0, citations_valid: 0, invalid: [] })
  })

  it('(i) trecho sem âncora de arquivo é procurado em todos os arquivos', () => {
    const achou = checkReviewCitations({
      criteria: [{ evidencia: 'o trecho "const existente = 4" confirma a continuidade' }],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(achou).toEqual({ citations_total: 1, citations_valid: 1, invalid: [] })

    const naoAchou = checkReviewCitations({
      criteria: [{ evidencia: 'o trecho "const inexistente = 7" foi visto' }],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(naoAchou.citations_total).toBe(1)
    expect(naoAchou.invalid).toEqual([
      { arquivo: null, linha: null, trecho: 'const inexistente = 7', motivo: 'trecho_nao_encontrado' },
    ])
  })

  it('fallback sem aspas: trecho após travessão/hífen seguinte à âncora', () => {
    const result = checkReviewCitations({
      criteria: [{ evidencia: 'motor-v3/src/review/citationCheck.ts:12 — const novo = 2' }],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result).toEqual({ citations_total: 1, citations_valid: 1, invalid: [] })
  })

  it('matching é case-sensitive', () => {
    const result = checkReviewCitations({
      criteria: [{ evidencia: 'motor-v3/src/review/citationCheck.ts:12 — "CONST NOVO = 2"' }],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result.citations_total).toBe(1)
    expect(result.invalid[0]?.motivo).toBe('trecho_nao_encontrado')
  })

  it('trecho multi-linha casa contra texto contínuo normalizado', () => {
    const files = parseReviewDiff(
      [
        'diff --git a/m.ts b/m.ts',
        '--- a/m.ts',
        '+++ b/m.ts',
        '@@ -1 +1,2 @@',
        '+linha um',
        '+linha dois',
      ].join('\n'),
    )
    const result = checkReviewCitations({
      criteria: [{ evidencia: 'm.ts:1 — "linha um\n  linha   dois"' }],
      evidence: { kind: 'diff', files },
    })
    expect(result).toEqual({ citations_total: 1, citations_valid: 1, invalid: [] })
  })

  it('path citado com prefixo a/ ou ./ é normalizado antes do lookup', () => {
    const result = checkReviewCitations({
      criteria: [{ evidencia: './motor-v3/src/review/citationCheck.ts:12 — "const novo = 2"' }],
      evidence: { kind: 'diff', files: FILES },
    })
    expect(result).toEqual({ citations_total: 1, citations_valid: 1, invalid: [] })
  })
})

describe('checkReviewCitations — modo relatório (subtarefa sem código, D3)', () => {
  const RELATORIO = 'Testes executados: 34/34 verdes.\nA migration foi aplicada com sucesso em produção.'

  it('(f) trecho presente no relatório → válida; arquivo/linha são ignorados', () => {
    const result = checkReviewCitations({
      criteria: [{ evidencia: 'qualquer/caminho.ts:99 — "34/34 verdes"' }],
      evidence: { kind: 'relatorio', text: RELATORIO },
    })
    expect(result).toEqual({ citations_total: 1, citations_valid: 1, invalid: [] })
  })

  it('(f) trecho ausente no relatório → trecho_nao_encontrado (jamais arquivo_fora_do_diff)', () => {
    const result = checkReviewCitations({
      criteria: [
        { evidencia: 'src/inexistente.ts:1 — "deploy concluido as 12h"' },
        { evidencia: '"trecho que nao esta no relatorio"' },
      ],
      evidence: { kind: 'relatorio', text: RELATORIO },
    })
    expect(result.citations_total).toBe(2)
    expect(result.citations_valid).toBe(0)
    expect(result.invalid.every((i) => i.motivo === 'trecho_nao_encontrado')).toBe(true)
  })

  it('normalização vale também no modo relatório', () => {
    const result = checkReviewCitations({
      criteria: [{ evidencia: 'x.md — "  34/34    verdes  "' }],
      evidence: { kind: 'relatorio', text: RELATORIO },
    })
    expect(result).toEqual({ citations_total: 1, citations_valid: 1, invalid: [] })
  })
})
