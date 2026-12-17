// Reprodução empírica (tarefa pós-deploy 0dd90fc7 / p18-1315 / subtarefa 1):
// compara chamada AMARRADA vs DESACOPLADA de CepClient.buscarPorCep contra o
// código real, com contador de fetch. Throwaway — não commitar.
import { createCepClient } from "../packages/api-client/src/cep-client"

let chamadas = 0
const fetchFake = async (url: string, _init?: unknown) => {
  chamadas += 1
  return {
    status: 200,
    json: async () => ({
      logradouro: "Avenida Paulista",
      bairro: "Bela Vista",
      localidade: "São Paulo",
      uf: "SP",
    }),
  }
}

const client = createCepClient({ fetchImpl: fetchFake as never })

// 1) chamada via instância (como faz a spec existente)
const amarrado = await client.buscarPorCep("01310-100")
const aposAmarrado = chamadas

// 2) chamada desacoplada (exatamente o padrão do ProjectContext implantado)
const f = client.buscarPorCep
const desacoplado = await f("01310-100")
const aposDesacoplado = chamadas

console.log(JSON.stringify({
  amarrado,
  chamadasAposAmarrado: aposAmarrado,
  desacoplado,
  chamadasAposDesacoplado: aposDesacoplado,
  fetchExecutadoNoDesacoplado: aposDesacoplado > aposAmarrado,
}, null, 2))

// 3) comportamentos preservados (CEP curto → null sem requisição)
const contadorAntesCurto = chamadas
const curtoViaSolto = await f("013")
console.log(JSON.stringify({
  cepCurtoDesacoplado: curtoViaSolto,
  requisitouNoCepCurto: chamadas > contadorAntesCurto,
}))
