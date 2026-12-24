import { ModelsController } from './models.controller';
import type { OpenrouterService } from './openrouter.service';
import type { Model } from '@contracts/model';

function fakeOpenrouterService(models: Model[]): OpenrouterService {
  return { getModels: () => models } as unknown as OpenrouterService;
}

describe('ModelsController', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('stamps toolCapable=true for every model when WEB_SEARCH_ENABLED=true', () => {
    process.env.WEB_SEARCH_ENABLED = 'true';
    const controller = new ModelsController(
      fakeOpenrouterService([
        { id: 'glm-5.3', label: 'glm-5.3', family: 'glm-5.3' },
        { id: 'some-other-model', label: 'some-other-model', family: 'x' },
      ]),
    );

    expect(controller.getModels()).toEqual([
      { id: 'glm-5.3', label: 'glm-5.3', family: 'glm-5.3', toolCapable: true },
      {
        id: 'some-other-model',
        label: 'some-other-model',
        family: 'x',
        toolCapable: true,
      },
    ]);
  });

  it('stamps toolCapable=false for every model when WEB_SEARCH_ENABLED is unset', () => {
    delete process.env.WEB_SEARCH_ENABLED;
    const controller = new ModelsController(
      fakeOpenrouterService([
        { id: 'glm-5.3', label: 'glm-5.3', family: 'glm-5.3' },
      ]),
    );

    expect(controller.getModels()).toEqual([
      {
        id: 'glm-5.3',
        label: 'glm-5.3',
        family: 'glm-5.3',
        toolCapable: false,
      },
    ]);
  });

  it('preserves per-model image capability', () => {
    const controller = new ModelsController(
      fakeOpenrouterService([
        {
          id: 'vision',
          label: 'vision',
          family: 'test',
          imageCapable: true,
        },
      ]),
    );

    expect(controller.getModels()[0].imageCapable).toBe(true);
  });
});
