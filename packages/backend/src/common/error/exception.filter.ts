import type { LoggerService } from '@/core/logger/logger.service';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import { TranslatableError } from './translatable-error';

@Catch()
export class MainExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: LoggerService) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    let message = 'Internal server error';
    let cause: unknown;

    if (exception instanceof TranslatableError && !exception.cause) {
      this.logger.warn(`${request.url} was refused: ${JSON.stringify(exception.getResponse())}`);
    } else if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(`An error occured while calling: ${request.url}`, exception);
    }

    // @ts-expect-error
    const error = exception?.error;
    if (error instanceof type.errors) {
      this.logger.error('Schema validation failed: ', request.path, JSON.stringify(error, null, 2));
    }

    if (exception instanceof Error && status !== HttpStatus.INTERNAL_SERVER_ERROR) {
      message = exception.message;
    }

    let intlParams: Record<string, string | undefined> | undefined;
    if (exception instanceof TranslatableError) {
      const response = exception.getResponse();
      cause = exception.cause;

      if (typeof response === 'string') {
        message = response;
      } else {
        // @ts-expect-error
        message = response.message;
        // @ts-expect-error
        intlParams = response.intlParams;
      }
    }

    if (
      (status === HttpStatus.BAD_REQUEST || status === HttpStatus.FORBIDDEN) &&
      request.authMethod === 'session' &&
      request.user?.operator === true &&
      /^\/(?:api\/)?(?:system-backups\/|host-updates\/ssh$)/.test(request.path) &&
      (message === 'AUTH_ERROR_INVALID_PASSWORD' || message === 'AUTH_ERROR_TOTP_INVALID_CODE')
    ) {
      const password = message === 'AUTH_ERROR_INVALID_PASSWORD';
      response.status(HttpStatus.FORBIDDEN).json({
        statusCode: HttpStatus.FORBIDDEN,
        message: password ? 'The account password is incorrect.' : 'The authentication code is incorrect or expired.',
        reason: password ? 'password' : 'totp',
        path: request.url,
      });
      return;
    }
    if (status === HttpStatus.TOO_MANY_REQUESTS && intlParams?.seconds) response.setHeader('Retry-After', intlParams.seconds);
    response.status(status).json({
      statusCode: status,
      message,
      path: request.url,
      intlParams,
      cause,
    });
  }
}
