/**
 * Guard de estado `pronta` (subtarefa 7 — UC-02).
 *
 * `podeMarcarPronta(pecaId, rev)`: a transição para `pronta` SÓ ocorre se
 * existir verificação OK para a MESMA rev:
 *  - espelho `pecas.metadados.checklist` com rev === rev da peça, `ok ===
 *    true` e todos os itens `pass` (persistido pelo job `verificacao`, ou —
 *    única exceção histórica — pelo pipeline de ARTE, cuja verificação mínima
 *    da subtarefa 4 roda inline dentro do job `imagem`);
 *  - para FORMATOS DE VÍDEO só vale trilha `job_verificacao`: o espelho
 *    aponta para um job `tipo=verificacao` da mesma rev, `status=pronto` na
 *    fila (lido via `obterJob`), OU para o job em execução no próprio tick
 *    (`jobEmExecucaoId` — a fila marca `pronto` ao concluir o handler).
 *
 * Peça publicada/imutável jamais é marcada/verificada de novo; rev
 * desatualizada (peça evoluiu de rev) bloqueia — verificação sempre aponta
 * para a rev corrente. Tentativa de forçar `pronta` sem essa trilha é
 * bloqueada (critério de aceite).
 *
 * Assinatura com `deps` explícito (repo por projeto) — mesma forma dos
 * demais módulos do orquestrador; o escopo `(pecaId, rev)` é preservado.
 */
import type { JobFila } from "../../../../common/fila"
import type { RepositorioPipelineArte } from "../arte.repositorio"
import { ehFormatoVideo } from "../video/roteiro"
import { lerEspelhoChecklist, type EspelhoChecklist } from "./contratos"

/** Status pós-aprovação/publicação: peça intocável (correção = rev derivada). */
export const STATUS_IMUTAVEIS = [
  "aprovada",
  "agendada",
  "publicando",
  "publicada",
  "analisando",
  "cancelado",
] as const

export interface GuardaProntaDeps {
  repo: Pick<RepositorioPipelineArte, "obterPeca">
  /** Leitura da fila (quando disponível) para validar a trilha do job. */
  obterJob?: (jobId: number) => Promise<Pick<JobFila, "id" | "tipo" | "status" | "rev"> | null>
}

export interface GuardaProntaOpcoes {
  /**
   * Job `verificacao` em execução no tick corrente (handler do gate): a fila
   * marcará `pronto` quando o handler concluir — trilha aceita por construção.
   */
  jobEmExecucaoId?: number
}

export interface GateProntaResultado {
  ok: boolean
  motivos: string[]
  espelho?: EspelhoChecklist
}

export async function podeMarcarPronta(
  deps: GuardaProntaDeps,
  pecaId: number,
  rev: number,
  opts: GuardaProntaOpcoes = {},
): Promise<GateProntaResultado> {
  const motivos: string[] = []
  const peca = await deps.repo.obterPeca(pecaId)
  if (!peca) {
    return { ok: false, motivos: [`peça ${pecaId} não existe`], }
  }
  if ((STATUS_IMUTAVEIS as readonly string[]).includes(peca.status)) {
    return {
      ok: false,
      motivos: [`peça em "${peca.status}" é imutável — 'pronta' não se aplica (correção = peça derivada)`],
    }
  }
  if (peca.rev !== rev) {
    return {
      ok: false,
      motivos: [
        `rev ${rev} ≠ rev corrente ${peca.rev} — verificação sempre aponta para a rev corrente`,
      ],
    }
  }

  const espelho = lerEspelhoChecklist((peca.metadados ?? {}).checklist)
  if (!espelho) {
    return {
      ok: false,
      motivos: ["sem checklist §11 em pecas.metadados (nenhuma verificação registrada)"],
      espelho: undefined,
    }
  }
  if (espelho.rev !== rev) {
    motivos.push(`checklist registrado para rev ${espelho.rev} ≠ rev corrente ${rev}`)
  }
  if (!espelho.ok || espelho.itens.some((i) => !i.pass)) {
    motivos.push(
      `verificação reprovada (${espelho.resumo.reprovados.join(", ") || "itens sem pass"})`,
    )
  }

  const video = ehFormatoVideo(peca.formato)
  if (video && espelho.origem !== "job_verificacao") {
    motivos.push(
      `formato de vídeo exige job 'verificacao' (origem ${espelho.origem} não serve de gate)`,
    )
  }
  if (!video && espelho.origem === "inline_arte" && peca.formato !== "arte" && peca.formato !== "carrossel") {
    motivos.push(`trilha inline não se aplica ao formato "${peca.formato}"`)
  }

  // Trilha do job: espelho com origem `job_verificacao` precisa apontar para
  // um job real da fila (ou ser o job em execução no tick do gate). Para
  // `inline_arte` (exceção documentada da arte), a trilha é o próprio
  // espelho + `metadados.verificacao` escritos no mesmo tick do job `imagem`.
  if (motivos.length === 0) {
    if (opts.jobEmExecucaoId !== undefined && opts.jobEmExecucaoId === espelho.jobId) {
      // job corrente do handler — conclui como 'pronto' no fim do tick.
    } else if (espelho.origem === "job_verificacao") {
      if (!deps.obterJob) {
        motivos.push(
          "sem leitura de fila (obterJob) para validar o job de verificação — gate não confia só no espelho",
        )
      } else {
        const job = await deps.obterJob(espelho.jobId)
        if (!job) motivos.push(`job ${espelho.jobId} do checklist não existe`)
        else if (job.tipo !== "verificacao")
          motivos.push(`job ${job.id} é "${String(job.tipo)}", não "verificacao"`)
        else if (job.rev !== rev) motivos.push(`job ${job.id} é da rev ${String(job.rev)} ≠ ${rev}`)
        else if (job.status !== "pronto")
          motivos.push(`job de verificação ${job.id} está "${job.status}", não "pronto"`)
      }
    }
  }
  if (!video && espelho.origem === "inline_arte") {
    const inline = (peca.metadados ?? {}).verificacao as { ok?: boolean } | undefined
    if (inline?.ok !== true) {
      motivos.push("trilha inline sem metadados.verificacao.ok")
    }
  }

  return { ok: motivos.length === 0, motivos, ...(motivos.length === 0 ? { espelho } : {}) }
}

/**
 * Conveniência dos pipelines: só transiciona para `pronta` quando o gate
 * passa. Retorna o veredito (com motivos legíveis para log/recusa).
 */
export async function marcarProntaValidada(
  deps: GuardaProntaDeps & {
    repo: Pick<RepositorioPipelineArte, "transicionarPeca">
  },
  pecaId: number,
  rev: number,
  opts: GuardaProntaOpcoes & { metadadosPatch?: Record<string, unknown> } = {},
): Promise<GateProntaResultado> {
  const gate = await podeMarcarPronta(deps, pecaId, rev, opts)
  if (!gate.ok) return gate
  const fez = await deps.repo.transicionarPeca(pecaId, {
    de: ["fila", "gerando", "em_revisao", "pronta"],
    para: "pronta",
    metadadosPatch: opts.metadadosPatch,
  })
  if (!fez) {
    return { ok: false, motivos: ["nenhuma transição aceita pelo estado atual da peça"] }
  }
  return gate
}
