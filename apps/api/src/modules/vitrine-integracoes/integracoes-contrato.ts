/**
 * Contrato de cadastro/edição de `integracoes_externas` (macro #10,
 * posição 9/11 — subtarefa 1; REQ-F-024, REQ-I-005).
 *
 * Função PURA sobre os valores pós-Zod do CRUD genérico (chaves = props do
 * schema Drizzle, camelCase — contrato que chega em `validarEscrita`).
 * Devolve a lista de problemas por campo (padrão `issues` do
 * TransbordoService/BadRequestException); quem lança é a extensão de
 * escopo, mantendo a validação testável sem Nest.
 *
 * Regras (fonte: ESPEC-CRUD §integracoes_externas + escopo da subtarefa):
 * - `urlBase`: URL absoluta http/https validada com `new URL` no backend;
 * - `headers`: objeto JSON PLANO de strings — array, null, escalares e
 *   valores não-string são rejeitados;
 * - `limiteRequisicoesMinuto`: inteiro >= 1 quando presente (null/ausente =
 *   sem limite configurado);
 * - `tipoAutenticacao` ∈ api_key | oauth2 | nenhuma;
 * - `somenteLeitura`: NÃO gravável na fase 1 (insertable/editable false na
 *   config do front; o backend garante — o schema já traz default true);
 * - `credenciaisCifradas`: texto ou null; o conteúdo NUNCA aparece nas
 *   mensagens (nem eco, nem truncamento) — cifra é na gravação.
 *
 * Validação por campo PRESENTE no payload: create valida o registro novo;
 * update valida exatamente o que foi enviado (parcial intacto).
 */

/** Tipos de autenticação aceitos no cadastro (mesmo enum do schema). */
export const TIPOS_AUTENTICACAO = ["api_key", "oauth2", "nenhuma"] as const

export type TipoAutenticacao = (typeof TIPOS_AUTENTICACAO)[number]

/** Problema de contrato apontando o campo em questão (padrão `issues`). */
export interface ProblemaContratoIntegracao {
  campo: string
  problema: string
}

function ehObjetoPlano(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === "object" && valor !== null && !Array.isArray(valor)
}

/**
 * Valida os campos de contrato presentes em `valores`. Lista vazia = OK.
 * Nenhuma mensagem ecoa o valor de `credenciaisCifradas`.
 */
export function validarContratoIntegracao(
  valores: Record<string, unknown>,
): ProblemaContratoIntegracao[] {
  const problemas: ProblemaContratoIntegracao[] = []

  // urlBase — absoluta http/https (`new URL`).
  if ("urlBase" in valores && valores.urlBase !== undefined) {
    const urlBase = valores.urlBase
    if (typeof urlBase !== "string" || urlBase.trim() === "") {
      problemas.push({
        campo: "urlBase",
        problema: "informe a URL absoluta da API (ex.: https://api.cliente.com/v1)",
      })
    } else {
      let parsed: URL | undefined
      try {
        parsed = new URL(urlBase)
      } catch {
        parsed = undefined
      }
      if (!parsed) {
        problemas.push({
          campo: "urlBase",
          problema: `"${urlBase}" não é uma URL absoluta válida — use http:// ou https:// com host completo`,
        })
      } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        problemas.push({
          campo: "urlBase",
          problema: `protocolo "${parsed.protocol}" não é aceito — use http ou https`,
        })
      }
    }
  }

  // headers — objeto JSON plano de strings (array/null/escalar rejeitados).
  if ("headers" in valores && valores.headers !== undefined) {
    const headers = valores.headers
    if (!ehObjetoPlano(headers)) {
      problemas.push({
        campo: "headers",
        problema:
          'headers deve ser um objeto JSON plano de strings (ex.: {"X-Fonte": "vitrine"}) — ' +
          "array, null, número ou texto solto não são aceitos",
      })
    } else {
      const naoStrings = Object.entries(headers)
        .filter(([, valor]) => typeof valor !== "string")
        .map(([nome]) => nome)
      if (naoStrings.length > 0) {
        problemas.push({
          campo: "headers",
          problema: `headers: os valores devem ser strings (não-strings em: ${naoStrings.join(", ")})`,
        })
      }
    }
  }

  // limiteRequisicoesMinuto — inteiro >= 1 quando presente (null limpa).
  if ("limiteRequisicoesMinuto" in valores && valores.limiteRequisicoesMinuto !== null) {
    const limite = valores.limiteRequisicoesMinuto
    if (limite !== undefined && (!Number.isInteger(limite) || Number(limite) < 1)) {
      problemas.push({
        campo: "limiteRequisicoesMinuto",
        problema: "o limite de requisições por minuto deve ser um inteiro >= 1 quando informado",
      })
    }
  }

  // tipoAutenticacao — enum fechado (o Zod já barra na API direta; a
  // checagem mantém o contrato provável no unit e resiliente a mudanças).
  if ("tipoAutenticacao" in valores && valores.tipoAutenticacao !== undefined) {
    const tipo = valores.tipoAutenticacao
    if (!TIPOS_AUTENTICACAO.includes(tipo as TipoAutenticacao)) {
      problemas.push({
        campo: "tipoAutenticacao",
        problema: `tipo de autenticação "${String(tipo)}" desconhecido — use um de: ${TIPOS_AUTENTICACAO.join(", ")}`,
      })
    }
  }

  // somenteLeitura — ingravável na fase 1 (default true garantido pelo schema).
  if ("somenteLeitura" in valores) {
    problemas.push({
      campo: "somenteLeitura",
      problema:
        "somenteLeitura não é gravável pelo painel na fase 1 — integrações são " +
        "read-only por design (o campo já nasce true pelo default do schema)",
    })
  }

  // credenciaisCifradas — apenas texto ou null; valor nunca ecoado.
  if ("credenciaisCifradas" in valores) {
    const credenciais = valores.credenciaisCifradas
    if (credenciais !== null && credenciais !== undefined && typeof credenciais !== "string") {
      problemas.push({
        campo: "credenciaisCifradas",
        problema: "credenciais devem ser enviadas como texto (o valor é cifrado na gravação e nunca retornado)",
      })
    }
  }

  return problemas
}
