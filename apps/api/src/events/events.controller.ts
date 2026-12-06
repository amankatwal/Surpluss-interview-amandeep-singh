import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { EventsService } from './events.service';
import { ListEventsQueryDto } from './dto/list-events-query.dto';

@Controller('events')
export class EventsController {
  constructor(private readonly eventsService: EventsService) {}

  @Get('summary')
  summary() {
    return this.eventsService.summary();
  }

  @Get()
  list(@Query() query: ListEventsQueryDto) {
    return this.eventsService.list(query);
  }

  @Get(':eventId')
  getByEventId(@Param('eventId') eventId: string) {
    return this.eventsService.getByEventId(eventId);
  }

  @Post(':eventId/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  retry(@Param('eventId') eventId: string) {
    return this.eventsService.retry(eventId);
  }
}