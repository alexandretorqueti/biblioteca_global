/**
 * VitrineIntegracoesModule — cifra write-only de credenciais, contrato de
 * cadastro e EXECUTOR das tools dinâmicas (macro #10, posição 9/11 —
 * subtarefas 1 e 3).
 *
 * Sem controllers: a gravação chega pelo CRUD genérico (extensão de escopo
 * `VitrineIaEscopo`, que consome `CredenciaisCipherService` e
 * `validarContratoIntegracao`); a execução é chamada pelo consumidor da
 * posição seguinte da cadeia (canais/executor do agente) — expor rota aqui
 * anteciparia escopo.
 *
 * Wiring do executor (subtarefa 3) — todos os tokens têm default de produção
 * e são substituíveis em teste (`overrideProvider`), no padrão dos módulos
 * vitrine anteriores:
 * - `VITRINE_INTEGRACOES_DB`: proxy LAZY para
 *   `VitrinePublicaService.obterDbProjeto()` via `ModuleRef` (`strict: false`)
 *   — db resolvido server-side, NUNCA do payload; este módulo NÃO importa
 *   `VitrinePublicaModule` (grafo acíclico, lição s1649);
 * - `VITRINE_INTEGRACOES_TRANSPORTE`: `HttpIntegracoesTransporte` (fetch +
 *   `AbortSignal.timeout`, sem rede em teste quando sobrescrito);
 * - `VITRINE_INTEGRACOES_TRANSBORDO`: proxy LAZY para `TransbordoService`
 *   (config core por tenant) usando a convenção de slug
 *   `vitrine-pedido-<pedidoId>` — fase 1: enquanto o modelo não tem vínculo
 *   pedido↔tenant, transbordo "configurado" significa exatamente essa config
 *   core ativa e possível; sem serviço/tenant → `null` (próximo nível do
 *   fallback);
 * - `VITRINE_INTEGRACOES_AGORA`: relógio injetável (rate limit com tempo
 *   controlado em teste).
 *
 * `EnvModule` fornece o `EnvService` (chave de cifra lida POR CHAMADA —
 * RF-22; sem variável nova nesta subtarefa).
 */
import { Module } from "@nestjs/common"
import { ModuleRef } from "@nestjs/core"
import { EnvModule } from "../../config/env.module"
import { TransbordoService } from "../transbordo/transbordo.service"
import { VitrinePublicaService } from "../vitrine-publica/vitrine-publica.service"
import { CredenciaisCipherService } from "./credenciais-cipher.service"
import { HttpIntegracoesTransporte } from "./integracoes.bridge"
import { VITRINE_INTEGRACOES_TRANSPORTE } from "./execucao-tipos"
import {
  VITRINE_INTEGRACOES_AGORA,
  VITRINE_INTEGRACOES_DB,
  VITRINE_INTEGRACOES_TRANSBORDO,
  VitrineIntegracoesService,
  type VitrineIntegracoesDb,
  type VitrineIntegracoesTransbordoFonte,
} from "./vitrine-integracoes.service"

/**
 * Convenção fase 1 do tenant de transbordo de um cliente da vitrine.
 * Registrada aqui (e não em env) porque é identidade interna estável — se o
 * modelo ganhar vínculo pedido↔tenant, troca-se esta função, nada mais.
 */
export const SLUG_TENANT_TRANSBORDO_VITRINE = (pedidoId: number): string =>
  `vitrine-pedido-${pedidoId}`

@Module({
  imports: [EnvModule],
  providers: [
    CredenciaisCipherService,
    HttpIntegracoesTransporte,
    VitrineIntegracoesService,
    { provide: VITRINE_INTEGRACOES_TRANSPORTE, useExisting: HttpIntegracoesTransporte },
    {
      provide: VITRINE_INTEGRACOES_DB,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): VitrineIntegracoesDb => ({
        obterDbProjeto: async () => {
          const vitrine = moduleRef.get(VitrinePublicaService, {
            strict: false,
          }) as VitrinePublicaService | undefined
          if (!vitrine) {
            throw new Error(
              "VitrinePublicaService indisponível — executor de integrações não resolveu o banco do projeto",
            )
          }
          return vitrine.obterDbProjeto()
        },
      }),
    },
    {
      provide: VITRINE_INTEGRACOES_TRANSBORDO,
      inject: [ModuleRef],
      useFactory: (moduleRef: ModuleRef): VitrineIntegracoesTransbordoFonte => ({
        verificarParaCliente: async (pedidoId, agora) => {
          const transbordo = moduleRef.get(TransbordoService, {
            strict: false,
          }) as TransbordoService | undefined
          if (!transbordo) return null
          const resultado = await transbordo.verificarPossivel({
            tenantSlug: SLUG_TENANT_TRANSBORDO_VITRINE(pedidoId),
            agora,
          })
          if (!resultado.possivel || !resultado.config) return null
          return {
            atendente: resultado.config.destino.nomeAtendente,
            destinoTipo: resultado.config.destino.tipo,
          }
        },
      }),
    },
    { provide: VITRINE_INTEGRACOES_AGORA, useFactory: () => () => Date.now() },
  ],
  exports: [CredenciaisCipherService, VitrineIntegracoesService],
})
export class VitrineIntegracoesModule {}
