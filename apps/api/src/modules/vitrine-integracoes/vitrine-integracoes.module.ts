/**
 * VitrineIntegracoesModule — cifra write-only de credenciais e contrato de
 * cadastro de integrações externas (macro #10, posição 9/11 — subtarefa 1).
 *
 * Sem controllers: a gravação chega pelo CRUD genérico (extensão de escopo
 * `VitrineIaEscopo`, que consome `CredenciaisCipherService` e
 * `validarContratoIntegracao`); endpoints de tools dinâmicas/fallback são
 * das subtarefas seguintes do plano. Expor rota aqui anteciparia escopo.
 *
 * Importa `EnvModule` (mesmo padrão de `VitrinePersonalidadeModule`): a
 * chave de cifra é lida POR CHAMADA no serviço, sem default no TypeScript
 * (RF-22 — defaults vivem só em compose/.env.example).
 */
import { Module } from "@nestjs/common"
import { EnvModule } from "../../config/env.module"
import { CredenciaisCipherService } from "./credenciais-cipher.service"

@Module({
  imports: [EnvModule],
  providers: [CredenciaisCipherService],
  exports: [CredenciaisCipherService],
})
export class VitrineIntegracoesModule {}
