export type IntervaloDuracao = {
  inicio: Date;
  fim: Date;
  detalhe?: string;
  phase?: string;
  estimado?: boolean;
  emAndamento?: boolean;
};

export type IntervaloNumerico = IntervaloDuracao & { inicioMs: number; fimMs: number };

const segundo = 1000;

function numeroData(value: Date | string | number): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

/** Une ranges sobrepostos (inclusive ranges adjacentes) sem contar tempo duas vezes. */
export function mergeIntervals(intervalos: IntervaloDuracao[], agora = new Date()): IntervaloDuracao[] {
  const validos: IntervaloNumerico[] = intervalos
    .map((item) => ({ ...item, inicioMs: numeroData(item.inicio), fimMs: numeroData(item.fim) }))
    .filter((item) => Number.isFinite(item.inicioMs) && Number.isFinite(item.fimMs) && item.fimMs > item.inicioMs)
    .map((item) => ({ ...item, fim: item.fimMs > agora.getTime() ? agora : item.fim }));
  validos.sort((a, b) => a.inicioMs - b.inicioMs || a.fimMs - b.fimMs);
  const merged: IntervaloNumerico[] = [];
  for (const atual of validos) {
    const anterior = merged[merged.length - 1];
    if (!anterior || atual.inicioMs > anterior.fimMs) {
      merged.push({ ...atual });
      continue;
    }
    if (atual.fimMs > anterior.fimMs) {
      anterior.fimMs = atual.fimMs;
      anterior.fim = atual.fim;
    }
    anterior.estimado = anterior.estimado || atual.estimado;
    anterior.emAndamento = anterior.emAndamento || atual.emAndamento;
  }
  return merged.map(({ inicioMs: _inicioMs, fimMs: _fimMs, ...item }) => item);
}

/** Remove de cada intervalo as janelas de pausa. */
export function subtractIntervals(intervalos: IntervaloDuracao[], pausas: IntervaloDuracao[]): IntervaloDuracao[] {
  const bloqueios = mergeIntervals(pausas);
  return intervalos.flatMap((original) => {
    let partes: IntervaloDuracao[] = [original];
    for (const pausa of bloqueios) {
      const pInicio = numeroData(pausa.inicio);
      const pFim = numeroData(pausa.fim);
      partes = partes.flatMap((parte) => {
        const inicio = numeroData(parte.inicio);
        const fim = numeroData(parte.fim);
        if (pFim <= inicio || pInicio >= fim) return [parte];
        const resultado: IntervaloDuracao[] = [];
        if (pInicio > inicio) resultado.push({ ...parte, fim: new Date(pInicio) });
        if (pFim < fim) resultado.push({ ...parte, inicio: new Date(pFim) });
        return resultado;
      });
    }
    return partes;
  });
}

export function intervalSeconds(intervalos: IntervaloDuracao[]): number {
  return Math.floor(intervalos.reduce((total, item) => total + Math.max(0, numeroData(item.fim) - numeroData(item.inicio)), 0) / segundo);
}

export function iso(value: Date | string | number): string {
  return new Date(value).toISOString();
}

export type IntervaloComGrupo<T> = IntervaloDuracao & { grupo: T };

export type ContributoGrupo<T> = {
  grupo: T;
  segundos: number;
  inicio?: Date;
  fim?: Date;
  estimado: boolean;
  emAndamento: boolean;
};

/**
 * Divide o tempo de intervalos rotulados por grupo (ex.: subtarefa) contando cada
 * instante uma única vez: sobreposições entre grupos pertencem ao intervalo que
 * começou primeiro (desempate: ordem de entrada), pausas são descontadas e a soma
 * de `segundos` fecha exatamente com `intervalSeconds(mergeIntervals(intervalos))`.
 * O window `inicio`/`fim` reflete a janela bruta do grupo (pré-desconto de pausa).
 */
export function dividirIntervalosPorGrupo<T>(
  intervalos: Array<IntervaloComGrupo<T>>,
  pausas: IntervaloDuracao[],
  agora: Date,
): Array<ContributoGrupo<T>> {
  const agoraMs = agora.getTime();
  const brutos = intervalos
    .map((item, ordem) => ({
      item: { ...item, fim: new Date(Math.min(numeroData(item.fim), agoraMs)) },
      ordem,
      inicioMs: numeroData(item.inicio),
      fimMs: Math.min(numeroData(item.fim), agoraMs),
    }))
    .filter((entry) => Number.isFinite(entry.inicioMs) && Number.isFinite(entry.fimMs) && entry.fimMs > entry.inicioMs);
  if (!brutos.length) return [];

  type GrupoAcumulo = { grupo: T; pos: number; estimado: boolean; emAndamento: boolean; inicioMs: number; fimMs: number; segundosMs: number };
  const grupos: GrupoAcumulo[] = [];
  const indice = new Map<T, number>();
  for (const entry of brutos) {
    let pos = indice.get(entry.item.grupo);
    if (pos === undefined) {
      pos = grupos.length;
      indice.set(entry.item.grupo, pos);
      grupos.push({ grupo: entry.item.grupo, pos, estimado: false, emAndamento: false, inicioMs: entry.inicioMs, fimMs: entry.fimMs, segundosMs: 0 });
    }
    const acumulo = grupos[pos]!;
    acumulo.estimado = acumulo.estimado || Boolean(entry.item.estimado);
    acumulo.emAndamento = acumulo.emAndamento || Boolean(entry.item.emAndamento);
    acumulo.inicioMs = Math.min(acumulo.inicioMs, entry.inicioMs);
    acumulo.fimMs = Math.max(acumulo.fimMs, entry.fimMs);
  }

  // Desconta pausas (as partes preservam `grupo`) e unida dentro do próprio grupo
  // para que não haja sobreposição interna no varredor de fronteiras.
  const partes = (subtractIntervals(brutos.map((entry) => entry.item), pausas) as unknown as Array<IntervaloComGrupo<T>>)
    .map((item) => ({ item, inicioMs: numeroData(item.inicio), fimMs: numeroData(item.fim) }))
    .filter((entry) => Number.isFinite(entry.inicioMs) && Number.isFinite(entry.fimMs) && entry.fimMs > entry.inicioMs);
  const porGrupo = new Map<T, IntervaloDuracao[]>();
  for (const entry of partes) {
    const lista = porGrupo.get(entry.item.grupo);
    if (lista) lista.push(entry.item);
    else porGrupo.set(entry.item.grupo, [entry.item]);
  }
  const spans: Array<{ pos: number; inicioMs: number; fimMs: number }> = [];
  for (const [grupo, lista] of porGrupo) {
    for (const unido of mergeIntervals(lista, agora)) {
      const pos = indice.get(grupo);
      if (pos === undefined) continue;
      spans.push({ pos, inicioMs: numeroData(unido.inicio), fimMs: numeroData(unido.fim) });
    }
  }

  // Varredura: cada span elementar é atribuído a um único grupo (quem começou antes).
  const fronteiras = [...new Set(spans.flatMap((span) => [span.inicioMs, span.fimMs]))].sort((a, b) => a - b);
  for (let i = 0; i + 1 < fronteiras.length; i += 1) {
    const inicio = fronteiras[i]!;
    const fim = fronteiras[i + 1]!;
    if (fim <= inicio) continue;
    let dono: (typeof spans)[number] | undefined;
    for (const span of spans) {
      if (span.inicioMs > inicio || span.fimMs < fim) continue;
      if (!dono || span.inicioMs < dono.inicioMs || (span.inicioMs === dono.inicioMs && span.pos < dono.pos)) dono = span;
    }
    if (dono) grupos[dono.pos]!.segundosMs += fim - inicio;
  }

  // Arredondamento com maior resto: a soma dos `segundos` por grupo fecha com o
  // total do bloco (que aplica um único Math.floor sobre a soma em ms).
  const totalSegundos = Math.floor(grupos.reduce((total, grupo) => total + grupo.segundosMs, 0) / segundo);
  const saida = grupos.map((grupo) => ({ grupo, segundos: Math.floor(grupo.segundosMs / segundo), resto: grupo.segundosMs % segundo }));
  let deficit = totalSegundos - saida.reduce((total, item) => total + item.segundos, 0);
  for (const item of [...saida].sort((a, b) => b.resto - a.resto || a.grupo.pos - b.grupo.pos)) {
    if (deficit <= 0) break;
    item.segundos += 1;
    deficit -= 1;
  }

  return saida.map(({ grupo, segundos }) => ({
    grupo: grupo.grupo,
    segundos,
    inicio: new Date(grupo.inicioMs),
    fim: new Date(grupo.fimMs),
    estimado: grupo.estimado,
    emAndamento: grupo.emAndamento,
  }));
}

export function limitarAoProximoInicio(intervalos: IntervaloDuracao[], proximosInicios: Date[]): IntervaloDuracao[] {
  return intervalos.map((item) => {
    const inicio = numeroData(item.inicio);
    const limite = proximosInicios.map(numeroData).filter((valor) => valor > inicio).sort((a, b) => a - b)[0];
    if (limite === undefined || limite >= numeroData(item.fim)) return item;
    return { ...item, fim: new Date(limite), estimado: true };
  }).filter((item) => numeroData(item.fim) > numeroData(item.inicio));
}
