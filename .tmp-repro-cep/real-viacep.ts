import { createCepClient } from "../packages/api-client/src/cep-client"
const f = createCepClient().buscarPorCep
console.log("REAL-VIACEP-DECOUPLED:", JSON.stringify(await f("01310-100")))
