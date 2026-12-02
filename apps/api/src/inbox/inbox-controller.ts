import type { IncomingMessage } from 'node:http';
import {
  Controller,
  Header,
  HttpCode,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import { Public } from '@system-integration/service-runtime';
import { readVerifiedInboxEvent } from './inbox-body';
import { inboxConfigKey } from './inbox-config';
import type { InboxConfig } from './inbox-config';
import { InboxService } from './inbox-service';

@Public()
@Controller('inbox')
export class InboxController {
  constructor(
    @Inject(inboxConfigKey) private readonly config: InboxConfig,
    private readonly service: InboxService,
  ) {}

  @Post('events')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async receive(@Req() request: IncomingMessage) {
    const event = await readVerifiedInboxEvent(request, this.config);
    return this.service.ingest(event);
  }
}
