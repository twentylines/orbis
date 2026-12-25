import type { UserDto } from '@/modules/user/dto/user.dto';

declare global {
  namespace Express {
    interface Request {
      user?: UserDto;
      authMethod?: 'session' | 'forward-auth' | 'cli';
      dashboardSessionId?: string;
      /** Set when an AI app asks, with what a person allowed it. */
      agent?: import('@/modules/agent-access/agent-tickets').TicketAgent;
      nativeDownloadAuthorized?: true;
    }
  }
}
