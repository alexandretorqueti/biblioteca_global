import { describe, expect, it } from 'vitest'

/** task-p2-1359/2631 (subtarefa 3): contrato da reancoragem na fronteira — SQL e gates. */

const SRC = `${__dirname}/../src`

describe('reancoracao da sequencia publicada ao re-emitir (task-p2-1359/2631)', () => {
  it('(a) publicarSeDivergente supersede as linhas presas ANTES do append (re-emissão é a transição corrente)', async () => {
    const src = await readSourceFile(`${SRC}/realtime/RealtimeMutationBoundary.ts`)
    // A reancoragem acontece dentro de publicarSeDivergente: chamada explícita antes do append.
    const corpo = trechoEntre(src, 'async publicarSeDivergente', 'appendChatMessage')
    expect(corpo).toContain('reancorarSequencia(connection, identity.id, current)')
    expect(corpo.indexOf('reancorarSequencia(connection, identity.id, current)') < corpo.indexOf('this.append(connection')).toBe(true)
    // ...e o supersede só alcança linhas não publicadas/supersedidas (published nunca tocado).
    expect(src).toMatch(/delivery_status NOT IN \('published', 'superseded'\)/)
  })

  it('(b) emissão canônica também supersede obsoletas antes do INSERT (um transportador vivo por sequência)', async () => {
    const src = await readSourceFile(`${SRC}/realtime/RealtimeMutationBoundary.ts`)
    const insertEvent = trechoEntre(src, 'private async insertEvent', 'private async registrarStatusPublicado')
    expect(insertEvent).toContain('supersedeObsoletas(connection, identity.id, event.status)')
    // Só para eventos de status da própria tarefa — projeções/chat/subevento ficam fora.
    expect(insertEvent).toMatch(/event\.type === 'task\.status\.changed'/)
  })

  it('(c) drift continua medido contra realtime_task_status_state (registro fiel), sem acumular linha duplicada', async () => {
    const src = await readSourceFile(`${SRC}/realtime/RealtimeMutationBoundary.ts`)
    const corpo = trechoEntre(src, 'async publicarSeDivergente', 'appendChatMessage')
    // Leitura do registro na MESMA transação sob lock da tarefa (invariante existente preservada)...
    expect(corpo).toContain("SELECT last_status FROM realtime_task_status_state WHERE task_id")
    // ...com rollback quando published === current: re-emitir não cria segunda linha para o mesmo destino.
    expect(corpo).toMatch(/published === current/)
    // Rollbacks presentes (identity ausente, sem drift e catch): a fronteira nunca deixa transação aberta.
    expect((corpo.match(/connection\.rollback\(\)/g) ?? []).length >= 2).toBe(true)
  })

  it('(d) single-instance e intervalo do reconciliador NÃO foram tocados pela subtarefa', async () => {
    const recSrc = await readSourceFile(`${SRC}/realtime/RealtimeStatusDriftReconciler.ts`)
    // GET_LOCK próprio + varredura no-op quando ocupado permanecem intactos.
    expect(recSrc).toContain('GET_LOCK(?, 0) AS acquired')
    expect(recSrc).toContain('RELEASE_LOCK(?)')
    expect(recSrc).toMatch(/DEFAULT_INTERVAL_MS|intervalMs \?\? /)
  })

  it('(e) attempts pertencem à entrega, não à re-emitência: supersede nunca incrementa attempts nem marca dead', async () => {
    const src = await readSourceFile(`${SRC}/realtime/RealtimeMutationBoundary.ts`)
    const supersede = trechoEntre(src, 'private async supersedeObsoletas', 'private async reancorarSequencia').split('/**')[0]
    // O UPDATE de supersede só toca delivery_status — nenhum contador é consumido contra o buraco.
    expect(supersede).not.toMatch(/attempts/)
    expect(supersede.match(/SET o\.delivery_status = 'superseded'/)).toBeTruthy()
  })
})

async function readSourceFile(path: string): Promise<string> {
  const fs = await import('node:fs/promises')
  return fs.readFile(path, 'utf8')
}

function trechoEntre(src: string, inicio: string, fim: string): string {
  const i = src.indexOf(inicio)
  if (i < 0) throw new Error(`âncora inicial não encontrada: ${inicio}`)
  const j = src.indexOf(fim, i + inicio.length)
  if (j < 0) throw new Error(`âncora final não encontrada: ${fim}`)
  return src.slice(i, j)
}
