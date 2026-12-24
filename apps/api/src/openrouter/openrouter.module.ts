import { Module } from '@nestjs/common';
import { ModelsController } from './models.controller';
import { OpenrouterService } from './openrouter.service';

// This module owns the OpenRouter upstream client
// (OPENROUTER_API_KEY, OPENROUTER_BASE_URL, OPENROUTER_MODELS) and
// GET /api/models. OpenrouterService is exported so ChatModule can inject
// it directly (no DI token needed — unlike ConversationStore/UsageService,
// there's no alternate implementation to swap in later).
@Module({
  controllers: [ModelsController],
  providers: [OpenrouterService],
  exports: [OpenrouterService],
})
export class OpenrouterModule {}
