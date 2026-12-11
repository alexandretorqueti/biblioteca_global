import { describe, expect, it } from 'vitest';
import {
  dividirIntervalosPorGrupo,
  intervalSeconds,
  limitarAoProximoInicio,
  mergeIntervals,
  subtractIntervals,
} from '../tarefa-duracoes';

const d = (value: string) => new Date(`2026-01-01T${value}:00Z`);
const intervalo = (inicio: string, fim: string, extras = {}) => ({ inicio: d(inicio), fim: d(fim), ...extras });

describe('tarefa-duracoes', () => {
  it('une sessões sobrepostas sem contagem dupla', () => {
    const resultado = mergeIntervals([intervalo('00:00', '00:10'), intervalo('00:05', '00:20')]);
    expect(intervalSeconds(resultado)).toBe(20 * 60);
  });

  it('desconta integralmente uma janela de pausa', () => {
    const resultado = subtractIntervals([intervalo('00:00', '01:00')], [intervalo('00:20', '00:40')]);
    expect(intervalSeconds(resultado)).toBe(40 * 60);
    expect(resultado).toHaveLength(2);
  });

  it('limita sessão órfã ao início da fase seguinte e mantém marca estimada', () => {
    const resultado = limitarAoProximoInicio(
      [intervalo('00:00', '01:00', { estimado: true })],
      [d('00:30')],
    );
    expect(intervalSeconds(resultado)).toBe(30 * 60);
    expect(resultado[0]!.estimado).toBe(true);
  });

  it('permite atividade aberta até agora e preserva flag em andamento no merge', () => {
    const agora = d('00:30');
    const resultado = mergeIntervals([intervalo('00:00', '01:00', { emAndamento: true })], agora);
    expect(intervalSeconds(resultado)).toBe(30 * 60);
    expect(resultado[0]!.emAndamento).toBe(true);
  });

  it('divide por grupo sem contar sobreposição duas vezes e fecha com o bloco', () => {
    const agora = d('05:00');
    const intervalos = [
      { inicio: d('00:00'), fim: d('01:40'), grupo: 1 },
      { inicio: d('01:20'), fim: d('03:20'), grupo: 2 },
      { inicio: d('03:00'), fim: d('03:40'), grupo: 1 },
    ];
    const resultado = dividirIntervalosPorGrupo(intervalos, [], agora);
    // Cobertura contínua 00:00→03:40 = 220min; sobreposição 01:20-01:40 fica com o
    // grupo 1 (começou antes) e 03:00-03:20 fica com o grupo 2 (começou às 01:20).
    const bloco = intervalSeconds(mergeIntervals(intervalos, agora));
    expect(resultado.reduce((t, item) => t + item.segundos, 0)).toBe(bloco);
    const g1 = resultado.find((item) => item.grupo === 1)!;
    const g2 = resultado.find((item) => item.grupo === 2)!;
    expect(g1.segundos).toBe(120 * 60);
    expect(g2.segundos).toBe(100 * 60);
    // Janela bruta do grupo preserva início/fim observados (03:00-03:40 também é do grupo 1).
    expect(g1.inicio).toEqual(d('00:00'));
    expect(g1.fim).toEqual(d('03:40'));
  });

  it('desconta pausas por grupo e mantém flags estimado/emAndamento', () => {
    const agora = d('05:00');
    const intervalos = [
      { inicio: d('00:00'), fim: d('01:00'), grupo: 1, estimado: true },
      { inicio: d('02:00'), fim: d('04:00'), grupo: 1, emAndamento: true },
    ];
    const resultado = dividirIntervalosPorGrupo(intervalos, [intervalo('00:20', '00:40')], agora);
    expect(resultado).toHaveLength(1);
    expect(resultado[0]!.segundos).toBe(40 * 60 + 2 * 60 * 60);
    expect(resultado[0]!.estimado).toBe(true);
    expect(resultado[0]!.emAndamento).toBe(true);
  });

  it('grupos concorrentes no mesmo instante: primeiro a começar leva, ninguém perde tempo', () => {
    const agora = d('05:00');
    const intervalos = [
      { inicio: d('00:00'), fim: d('01:00'), grupo: 2 },
      { inicio: d('00:00'), fim: d('01:00'), grupo: 1 },
    ];
    const resultado = dividirIntervalosPorGrupo(intervalos, [], agora);
    expect(resultado.reduce((t, item) => t + item.segundos, 0)).toBe(60 * 60);
    expect(resultado.find((item) => item.grupo === 2)!.segundos).toBe(60 * 60);
    expect(resultado.find((item) => item.grupo === 1)!.segundos).toBe(0);
  });

  // task-p2-1274 subtarefa 3: cenários da esteira real — o mesmo seq chega por duas
  // fontes (linha `subtarefas` + sessão dev), subtarefa em andamento recortada ao
  // agora, e pausa compartilhada descontada uma única vez entre fontes do grupo.
  it('mescla subtarefa e sessão dev do mesmo seq sem contar sobreposição duas vezes', () => {
    const agora = d('05:00');
    const intervalos = [
      { inicio: d('00:00'), fim: d('01:00'), grupo: 1 }, // linha da tabela `subtarefas`
      { inicio: d('00:30'), fim: d('01:30'), grupo: 1 }, // sessão dev do mesmo seq (sobreposta)
      { inicio: d('02:00'), fim: d('02:30'), grupo: 2 }, // subtarefa seguinte
    ];
    const resultado = dividirIntervalosPorGrupo(intervalos, [], agora);
    expect(resultado).toHaveLength(2);
    // Seq 1 vira UMA linha no tooltip: união 00:00→01:30, não 60 + 90 minutos.
    expect(resultado.find((item) => item.grupo === 1)!.segundos).toBe(90 * 60);
    expect(resultado.find((item) => item.grupo === 2)!.segundos).toBe(30 * 60);
    expect(resultado.reduce((t, item) => t + item.segundos, 0)).toBe(intervalSeconds(mergeIntervals(intervalos, agora)));
  });

  it('recorta subtarefa em andamento ao agora e ignora grupo ainda não iniciado', () => {
    const agora = d('01:30');
    const intervalos = [
      { inicio: d('00:00'), fim: d('04:00'), grupo: 1, emAndamento: true }, // sessão dev aberta (fim projetado)
      { inicio: d('02:00'), fim: d('03:00'), grupo: 2 },                    // futuro: ainda não consumiu tempo
    ];
    const resultado = dividirIntervalosPorGrupo(intervalos, [], agora);
    expect(resultado).toHaveLength(1);
    expect(resultado[0]!.grupo).toBe(1);
    expect(resultado[0]!.segundos).toBe(90 * 60);
    expect(resultado[0]!.fim).toEqual(agora);
    expect(resultado[0]!.emAndamento).toBe(true);
  });

  it('desconta uma única vez a pausa que cruza as duas fontes do mesmo grupo', () => {
    const agora = d('05:00');
    const pausas = [intervalo('00:30', '00:50')];
    const intervalos = [
      { inicio: d('00:00'), fim: d('01:00'), grupo: 1 }, // subtarefa
      { inicio: d('00:40'), fim: d('01:40'), grupo: 1 }, // sessão dev do mesmo seq
      { inicio: d('01:00'), fim: d('01:20'), grupo: 2 }, // concorrente dentro do bloco do grupo 1
    ];
    const resultado = dividirIntervalosPorGrupo(intervalos, pausas, agora);
    // Grupo 1: união 00:00→01:40 (100min) − pausa 00:30–00:50 (20min) = 80min.
    expect(resultado.find((item) => item.grupo === 1)!.segundos).toBe(80 * 60);
    // Grupo 2 perde o trecho sobreposto para o grupo que começou antes (00:50 < 01:00).
    expect(resultado.find((item) => item.grupo === 2)!.segundos).toBe(0);
    const bloco = intervalSeconds(mergeIntervals(subtractIntervals(intervalos, pausas), agora));
    expect(resultado.reduce((t, item) => t + item.segundos, 0)).toBe(bloco);
  });
});
