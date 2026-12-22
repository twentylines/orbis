import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { type } from 'arktype';
import { expect, it, vi } from 'vitest';
import { ArkValidationPipe, createArkDto } from './production-arktype-stub';

it('validates and transforms requests and responses without generating OpenAPI schemas', () => {
  const schema = type({ port: 'string.numeric.parse' });
  const generate = vi.spyOn(schema, 'toJsonSchema');
  const dto = createArkDto(schema, { name: 'Settings' });
  const pipe = new ArkValidationPipe();
  const metadata = { type: 'body', metatype: dto } as const;
  const valid = { port: '8080' };
  const invalid = { port: 'invalid' };
  expect(pipe.transform(valid, metadata)).toEqual({ port: 8080 });
  expect(pipe.transform(invalid, { type: 'body' })).toBe(invalid);
  expect(() => pipe.transform(invalid, metadata)).toThrow(BadRequestException);
  expect(dto.parse(valid)).toEqual({ port: 8080 });
  expect(() => dto.parseUnknown(invalid)).toThrow(InternalServerErrorException);
  expect(generate).not.toHaveBeenCalled();
});
