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
});
