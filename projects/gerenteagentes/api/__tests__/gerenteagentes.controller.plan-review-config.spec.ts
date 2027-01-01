// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, Logger } from '@nestjs/common';
import { GerenteAgentesController } from '../gerenteagentes.controller';

describe('GerenteAgentesController — plan-review-config (flag por projeto, 2518)', () => {
  function controller() {
    const getPlanReviewConfig = vi.fn().mockResolvedValue({ projectKey: 'gerenteagentes', planReviewEnabled: false });
    const setPlanReviewConfig = vi.fn().mockResolvedValue({ projectKey: 'gerenteagentes', planReviewEnabled: true });
    const instance = new GerenteAgentesController(
      { getPlanReviewConfig, setPlanReviewConfig } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { instance, getPlanReviewConfig, setPlanReviewConfig };
  }

  it('GET /plan-review-config/:projectKey valida o key e delega ao service', async () => {
    const { instance, getPlanReviewConfig } = controller();
    await instance.getPlanReviewConfig('gerenteagentes');
    expect(getPlanReviewConfig).toHaveBeenCalledWith('gerenteagentes');
  });

  it('PUT /plan-review-config/:projectKey repassa projectKey e planReviewEnabled ao service', async () => {
    const { instance, setPlanReviewConfig } = controller();
    await instance.setPlanReviewConfig('taqui', { planReviewEnabled: true });
    expect(setPlanReviewConfig).toHaveBeenCalledWith('taqui', true);
  });

  it('PUT sem body ou vazio → 400 com evidência e Logger.warn único (nunca chama o service)', () => {
    const { instance, setPlanReviewConfig } = controller();
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    try {
      expect(() => instance.setPlanReviewConfig('taqui', undefined as never)).toThrow(
        /esperado \{ planReviewEnabled: boolean \}; recebido: vazio/,
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('projectKey=taqui');
      expect(warnSpy.mock.calls[0]?.[0]).toContain('recebido=vazio');
      expect(warnSpy.mock.calls[0]?.[0]).toContain('jsonContentType=false');

      warnSpy.mockClear();
      expect(() => instance.setPlanReviewConfig('taqui', {}, 'application/json')).toThrow(
        /esperado \{ planReviewEnabled: boolean \}; recebido: vazio/,
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('jsonContentType=true');
      expect(setPlanReviewConfig).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('PUT com body sem a chave planReviewEnabled → 400 com nomes das chaves, sem valores, e truncado a ~200 chars', () => {
    const { instance, setPlanReviewConfig } = controller();
    const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    try {
      expect(() =>
        instance.setPlanReviewConfig('gerenteagentes', { enabled: 'segredo-123', foo: 'bar' } as never, 'text/plain'),
      ).toThrow(/esperado \{ planReviewEnabled: boolean \}; recebido: keys=\[enabled,foo\]/);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const msg = String(warnSpy.mock.calls[0]?.[0] ?? '');
      expect(msg).toContain('projectKey=gerenteagentes');
      expect(msg).toContain('keys=[enabled,foo]');
      expect(msg).not.toContain('segredo-123');
      expect(msg).not.toContain('bar');
      expect(msg.length).toBeLessThanOrEqual(200);

      warnSpy.mockClear();
      expect(() => instance.setPlanReviewConfig('gerenteagentes', 'texto' as never)).toThrow(
        /esperado \{ planReviewEnabled: boolean \}; recebido: tipo=string/,
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(setPlanReviewConfig).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('PUT com chave planReviewEnabled não-boolean delega ao service (sem coerção)', async () => {
    const { instance, setPlanReviewConfig } = controller();
    await instance.setPlanReviewConfig('taqui', { planReviewEnabled: 'true' });
    expect(setPlanReviewConfig).toHaveBeenCalledWith('taqui', 'true');
  });

  it('projectKey inválido (espaço/barra) → 400 antes do service', async () => {
    const { instance, getPlanReviewConfig, setPlanReviewConfig } = controller();
    expect(() => instance.getPlanReviewConfig('a b')).toThrow(BadRequestException);
    expect(() => instance.setPlanReviewConfig('x/y', { planReviewEnabled: true })).toThrow(BadRequestException);
    expect(getPlanReviewConfig).not.toHaveBeenCalled();
    expect(setPlanReviewConfig).not.toHaveBeenCalled();
  });
});
