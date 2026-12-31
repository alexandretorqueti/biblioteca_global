// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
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

  it('PUT sem body ou sem a chave planReviewEnabled → 400 (nunca chama o service)', async () => {
    const { instance, setPlanReviewConfig } = controller();
    expect(() => instance.setPlanReviewConfig('taqui', undefined as never)).toThrow(BadRequestException);
    expect(() => instance.setPlanReviewConfig('taqui', {})).toThrow(BadRequestException);
    expect(setPlanReviewConfig).not.toHaveBeenCalled();
  });

  it('projectKey inválido (espaço/barra) → 400 antes do service', async () => {
    const { instance, getPlanReviewConfig, setPlanReviewConfig } = controller();
    expect(() => instance.getPlanReviewConfig('a b')).toThrow(BadRequestException);
    expect(() => instance.setPlanReviewConfig('x/y', { planReviewEnabled: true })).toThrow(BadRequestException);
    expect(getPlanReviewConfig).not.toHaveBeenCalled();
    expect(setPlanReviewConfig).not.toHaveBeenCalled();
  });
});
