import type { LoggerService } from '@/core/logger/logger.service';
import type { ArgumentsHost } from '@nestjs/common';
import { expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { MainExceptionFilter } from './exception.filter';
import { TranslatableError } from './translatable-error';

const answer = (exception: unknown) => {
  const logger = mock<LoggerService>();
  const response = { status: () => ({ json: () => undefined }) };
  const http = { getRequest: () => ({ url: '/api/x', path: '/x' }), getResponse: () => response };
  new MainExceptionFilter(logger).catch(exception, { switchToHttp: () => http } as unknown as ArgumentsHost);
  return logger;
};

it('tells a refusal with a reason from a failure of Orbis', () => {
  const refused = answer(new TranslatableError('APP_ERROR_DOMAIN_NOT_VALID', { domain: 'a:1' }));
  expect(refused.error).not.toHaveBeenCalled();
  expect(refused.warn).toHaveBeenCalledExactlyOnceWith('/api/x was refused: {"message":"APP_ERROR_DOMAIN_NOT_VALID","intlParams":{"domain":"a:1"}}');
  for (const failure of [new Error('broken'), new TranslatableError('APP_ERROR_DOMAIN_NOT_VALID', {}, 500, { cause: new Error('broken') })])
    expect(answer(failure).error).toHaveBeenCalledExactlyOnceWith('An error occured while calling: /api/x', failure);
});
