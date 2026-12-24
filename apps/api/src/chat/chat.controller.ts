import {
  Body,
  ConflictException,
  Controller,
  Delete,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ChatEvent, ChatRunStatus } from '@contracts/chat';
import { ChatService } from './chat.service';
import { formatSseEvent } from './sse.util';
import {
  ChatRequestAbortedError,
  validateChatRequest,
} from './chat-request-validation';

const CANCELLATION_RETENTION_MS = 10 * 60 * 1000;

interface ChatRun {
  abortController: AbortController;
  status: ChatRunStatus['status'];
  conversationId: string | null;
  message: string | null;
  completedAt: number | null;
  acknowledged: boolean;
  completion: Promise<void>;
  markCompleted: () => void;
}

// POST /api/chat (SSE) — see chat.module.ts. Registered without the /api
// prefix; app.setGlobalPrefix('api') in main.ts (owned by another
// workstream) adds it.
//
// Note: apps/api/src/conversations/session.d.ts ambiently augments
// express-session's SessionData with `accountId?: string` (declare
// module merges globally across the compilation) — no import needed
// here to get a typed req.session.accountId.
@Controller('chat')
export class ChatController {
  private readonly runs = new Map<string, ChatRun>();
  private readonly cancellationExpiries = new Map<string, number>();

  constructor(private readonly chatService: ChatService) {}

  @Post()
  @HttpCode(200)
  async chat(
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: unknown,
  ): Promise<void> {
    const validationAbortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        validationAbortController.abort();
      }
    });
    const validated = await validateChatRequest(
      body,
      (model) => this.chatService.isKnownModel(model),
      (model) => this.chatService.isImageCapable(model),
      validationAbortController.signal,
    ).catch((error: unknown) => {
      if (
        error instanceof ChatRequestAbortedError ||
        validationAbortController.signal.aborted ||
        res.destroyed
      ) {
        return null;
      }
      throw error;
    });
    if (
      !validated ||
      validationAbortController.signal.aborted ||
      res.destroyed
    ) {
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }
    const accountId = this.requireAccountId(req);
    const requestId = validated.requestId ?? randomUUID();
    const key = this.runKey(accountId, requestId);

    this.pruneCancellations();
    if (this.runs.has(key)) {
      throw new ConflictException('chat run already exists');
    }
    const cancelRequested = this.cancellationExpiries.has(key);
    this.cancellationExpiries.delete(key);
    let markCompleted: () => void = () => undefined;
    const completion = new Promise<void>((resolve) => {
      markCompleted = () => resolve();
    });

    const run: ChatRun = {
      abortController: new AbortController(),
      status: 'running',
      conversationId: null,
      message: null,
      completedAt: null,
      acknowledged: false,
      completion,
      markCompleted,
    };
    this.runs.set(key, run);

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    if (cancelRequested) {
      run.abortController.abort();
      run.status = 'cancelled';
      run.completedAt = Date.now();
      this.runs.delete(key);
      run.markCompleted();
      res.end();
      return;
    }

    if (validated.requestId === undefined) {
      res.on('close', () => {
        if (!res.writableEnded) {
          run.abortController.abort();
        }
      });
    }

    let terminalStatus: 'done' | 'error' = 'done';
    let terminalEvent: ChatEvent | null = null;
    try {
      await this.chatService.run(
        accountId,
        validated,
        (event) => {
          if (event.type === 'meta') {
            run.conversationId = event.conversationId;
          }
          if (event.type === 'done' || event.type === 'error') {
            terminalEvent = event;
            if (event.type === 'error') {
              terminalStatus = 'error';
              run.message = event.message;
            }
            return;
          }
          if (this.canWrite(res)) {
            res.write(formatSseEvent(event));
          }
        },
        run.abortController.signal,
      );
    } catch {
      terminalStatus = 'error';
      run.message =
        'Something went wrong sending that message. Please try again.';
      terminalEvent = {
        type: 'error',
        code: 'UPSTREAM',
        message: run.message,
      };
    } finally {
      if (run.abortController.signal.aborted) {
        terminalEvent = null;
      }
      run.status = run.abortController.signal.aborted
        ? 'cancelled'
        : terminalStatus;
      run.completedAt = Date.now();
      if (run.acknowledged || validated.requestId === undefined) {
        this.runs.delete(key);
      }
      run.markCompleted();
      if (this.canWrite(res)) {
        if (terminalEvent) {
          res.write(formatSseEvent(terminalEvent));
        }
        res.end();
      }
    }
  }

  @Post('runs/:requestId/status')
  @HttpCode(200)
  getRun(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') requestId: string,
  ): ChatRunStatus {
    const accountId = this.requireAccountId(req);
    this.pruneCancellations();
    const run = this.runs.get(this.runKey(accountId, requestId));
    if (!run) {
      throw new NotFoundException('chat run not found');
    }
    res.setHeader('Cache-Control', 'no-store');
    return {
      requestId,
      status: run.status,
      conversationId: run.conversationId,
      message: run.message,
    };
  }

  @Post('runs/:requestId/acknowledge')
  @HttpCode(204)
  acknowledgeRun(
    @Req() req: Request,
    @Param('requestId') requestId: string,
  ): void {
    const accountId = this.requireAccountId(req);
    this.pruneCancellations();
    const key = this.runKey(accountId, requestId);
    const run = this.runs.get(key);
    if (!run) {
      return;
    }
    if (run.completedAt === null) {
      throw new ConflictException('chat run is still running');
    }
    this.runs.delete(key);
  }

  @Delete('runs/:requestId')
  @HttpCode(204)
  async cancelRun(
    @Req() req: Request,
    @Param('requestId') requestId: string,
  ): Promise<void> {
    const accountId = this.requireAccountId(req);
    this.pruneCancellations();
    const key = this.runKey(accountId, requestId);
    const run = this.runs.get(key);
    if (!run) {
      this.cancellationExpiries.set(
        key,
        Date.now() + CANCELLATION_RETENTION_MS,
      );
      return;
    }
    if (run.completedAt === null) {
      run.acknowledged = true;
      run.abortController.abort();
      await run.completion;
    }
    this.runs.delete(key);
  }

  private runKey(accountId: string, requestId: string): string {
    return `${accountId}:${requestId}`;
  }

  private pruneCancellations(): void {
    const now = Date.now();
    for (const [key, expiry] of this.cancellationExpiries) {
      if (expiry <= now) {
        this.cancellationExpiries.delete(key);
      }
    }
  }

  private canWrite(res: Response): boolean {
    return res.writable && !res.destroyed && !res.writableEnded;
  }

  private requireAccountId(req: Request): string {
    const accountId = req.session?.accountId;
    if (!accountId) {
      throw new UnauthorizedException();
    }
    return accountId;
  }
}
