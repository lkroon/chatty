import { Controller, Get } from '@nestjs/common';
import type { Model } from '@contracts/model';
import { OpenrouterService } from './openrouter.service';
import { isWebSearchEnabled } from '../chat/tool-capable-models';

// GET /api/models — see openrouter.module.ts. Registered without the /api
// prefix; app.setGlobalPrefix('api') in main.ts (owned by another
// workstream) adds it.
@Controller('models')
export class ModelsController {
  constructor(private readonly openrouterService: OpenrouterService) {}

  @Get()
  getModels(): Model[] {
    // toolCapable is stamped here, not cached on OpenrouterService's model
    // list — it depends only on WEB_SEARCH_ENABLED, not on the model id or
    // anything the upstream /models fetch itself returns.
    return this.openrouterService
      .getModels()
      .map((model) => ({ ...model, toolCapable: isWebSearchEnabled() }));
  }
}
