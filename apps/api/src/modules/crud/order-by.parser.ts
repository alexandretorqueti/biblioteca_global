import { BadRequestException } from "@nestjs/common"

/** Item de ordenação produzido pelo parse (compatível com CrudOrderByItem/OrdemAssets). */
export interface OrdemParseada {
  campo: string
  direction: "asc" | "desc"
  /** Valores que vão para o final da ordenação (CASE WHEN seguro no SQL). */
  valuesLast?: (string | number)[]
}

/** Converte os valores brutos do `valuesLast` ("v1|v2") preservando números. */
function converterValuesLast(bruto: string): (string | number)[] {
  return bruto.split("|").map((v) => v.trim()).filter(Boolean).map((v) => {
    const num = Number(v)
    return !Number.isNaN(num) && v !== "" ? num : v
  })
}

/** Parseia um único item (`split(":")`) na gramática canônica. Lança erro com as mensagens antigas; itens simples viram asc. */
export function parsearItemOrderBy(itemBruto: string): OrdemParseada {
  // Gramática IDÊNTICA à anterior, exceto pela tolerância a parte simples:
  //   - item vazio / só espaços → `orderBy inválido: <item>`;
  //   - >3 partes ou só espaço interno sem conteúdo válido → idem;
  //   - campo vazio (`":asc"`) → `campo vazio em "<item>"`; direction fora do par asc/desc → mensagem canônica reproduzindo a parte BRUTA recebida.
  if (!itemBruto || itemBruto.trim() === "") throw new BadRequestException(`orderBy inválido: ${itemBruto}`);
  
  const partes = itemBruto.trim().split(":");
  if (partes.length > 3) throw new BadRequestException(`orderBy inválido: ${itemBruto}`);

  const campo = (partes[0] ?? "").trim();
  if (!campo) throw new BadRequestException(`orderBy inválido: campo vazio em "${itemBruto}"`);

  let direction: "asc" | "desc" = "asc";
  if (partes.length >= 2) {
    const bruta = partes[1] ?? "";
    const lower = bruta.toLowerCase();
    if (lower !== "asc" && lower !== "desc") {
      throw new BadRequestException(`direction inválida: ${bruta} (use asc ou desc)`);
    }
    direction = lower;
  } else {
    // Parte simples sem ":" — já validado acima que não está vazia após trim? 
    // Se chegou aqui com length=1 e campo!=vazio, é caso válido de tolerância.
    void partes[1]; // nunca acessado neste ramo; mantém shape explícito para lint.
  }

  const result: OrdemParseada = { campo, direction };
  if (partes[2]) result.valuesLast = converterValuesLast(partes[2]);
  
  return result;
}

/** Parse da query `orderBy` inteira ("a,b,c"). Retorna array na ordem enviada. */
export function parsearOrderBy(bruto: string): OrdemParseada[] {
  return bruto.split(",").map((item) => parsearItemOrderBy(item));
}
