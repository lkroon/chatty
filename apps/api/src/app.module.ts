import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { ServeStaticModule } from '@nestjs/serve-static';
import { AuthModule } from './auth/auth.module';
import { DbModule } from './db/db.module';
import { ConversationsModule } from './conversations/conversations.module';
import { ChatModule } from './chat/chat.module';
import { SearchModule } from './search/search.module';
import { OpenrouterModule } from './openrouter/openrouter.module';
import { GoogleModule } from './google/google.module';
import { BriefingModule } from './briefing/briefing.module';
import { ProposalsModule } from './proposals/proposals.module';
import { TasksModule } from './tasks/tasks.module';
import { MailModule } from './mail/mail.module';
import { HealthController } from './health/health.controller';

@Module({
  imports: [
    AuthModule,
    DbModule,
    ConversationsModule,
    ChatModule,
    SearchModule,
    OpenrouterModule,
    GoogleModule,
    BriefingModule,
    ProposalsModule,
    TasksModule,
    MailModule,
    // Serves the Angular build (copied into apps/api/public by workstream
    // F's Dockerfile). Registered LAST so its SPA fallback route doesn't
    // shadow /api and /auth routes registered above.
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', 'public'),
      exclude: ['/api/{*splat}', '/auth/{*splat}'],
    }),
  ],
  controllers: [HealthController],
})
export class AppModule {}
