/**
 * Vitrine IA — e-mails de pedido: factory do serviço (tarefa 1158,
 * subtarefa 1).
 *
 * O transporte chega do provider do módulo (já respeitando o gate —
 * `null` quando off). O serviço trata `null` como "sem transporte" = no-op.
 */
import type { EnvService } from "../../config/env.service"
import {
  VitrinePedidosEmailService,
  type VitrinePedidosEmailTransporte,
} from "./vitrine-pedidos-email.service"

export function VitrinePedidosEmailServiceFactory(
  env: EnvService,
  transporte: VitrinePedidosEmailTransporte | null,
): VitrinePedidosEmailService {
  return new VitrinePedidosEmailService(env, transporte ?? undefined)
}
