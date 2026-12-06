/**
 * Porta LLM da série sobre o `ProvedorRegistry` do orquestrador (subtarefa 4,
 * plano #11) — o serviço nunca fala com provedor nem conhece credencial: pede
 * o adapter LLM VIGENTE do projeto (primeira linha ativa tipo `llm`, ordem
 * determinística por id) e a linha de config para `provider`/`modelo` do job
 * de custo (mesmo formato do pipeline de vídeo: provider = String(linha.id),
 * modelo = linha.nome).
 *
 * Sem modelo llm ativo, `adapterPorTipo` lança ErroPermanente — o serviço
 * converte em 502 sem escrever nada (a série só nasce depois do adapter
 * resolvido).
 */
import { Injectable } from "@nestjs/common"
import { ProvedorRegistry } from "../orquestrador/adapters/registry"
import type { AdapterGeracao } from "../orquestrador/adapters/contratos"
import type { PortaLlmSerie } from "./series-tipos"

@Injectable()
export class PortaLlmSerieRegistry implements PortaLlmSerie {
  constructor(private readonly registry: ProvedorRegistry) {}

  async llmVigente(projetoId: number): Promise<{
    adapter: AdapterGeracao
    linha: { id: number; nome: string }
  }> {
    const adapter = await this.registry.adapterPorTipo(projetoId, "llm")
    const linha = await this.registry.linhaAtiva(projetoId, adapter.provedorId)
    return { adapter, linha: { id: linha.id, nome: linha.nome } }
  }
}
