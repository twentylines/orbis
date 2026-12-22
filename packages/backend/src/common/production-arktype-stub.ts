import { BadRequestException, Injectable, InternalServerErrorException, type ArgumentMetadata, type PipeTransform } from '@nestjs/common';
import { ArkErrors, type Type } from 'arktype';

type ArkDtoLike<T = unknown> = {
  schema: Type<T>;
  input: Type<unknown>;
  output: Type<T>;
  isArkDto: true;
  parse(data: unknown, opts?: { reportOnly?: boolean }): T;
  parseUnknown(data: unknown, opts?: { reportOnly?: boolean }): T;
};

// Production replacement for nestjs-arktype that preserves exact runtime validation
// while skipping eager schema.toJsonSchema() + Swagger ApiProperty decoration.
export function createArkDto<T>(schema: Type<T>, opts?: { name?: string; input?: boolean }) {
  function parse(data: unknown, parseOpts: { reportOnly?: boolean } = {}) {
    const result = schema(data);
    if (result instanceof ArkErrors) {
      if (parseOpts.reportOnly) {
        console.error(result.summary);
        return data as T;
      }
      throw new InternalServerErrorException(result.summary);
    }
    return result as T;
  }

  function AugmentedArkDto() {
    return undefined;
  }
  Object.defineProperties(AugmentedArkDto, {
    schema: { value: schema, enumerable: true },
    input: { get: () => schema.in, enumerable: true },
    output: { get: () => schema.out, enumerable: true },
    isArkDto: { value: true as const, enumerable: true },
    parse: { value: parse, enumerable: true },
    parseUnknown: { value: parse, enumerable: true },
  });
  if (opts?.name) {
    Object.defineProperty(AugmentedArkDto, 'name', { value: opts.name });
  }
  return AugmentedArkDto as unknown as ArkDtoLike<T> & { new (): T };
}

function isArkDto(metatype: unknown): metatype is ArkDtoLike {
  return typeof metatype === 'function' && (metatype as { isArkDto?: unknown }).isArkDto === true;
}

function validate(value: unknown, schema: Type<unknown>) {
  const result = schema(value);
  if (result instanceof ArkErrors) {
    throw new BadRequestException(result.summary);
  }
  return result;
}

@Injectable()
export class ArkValidationPipe implements PipeTransform {
  constructor(private readonly dto?: ArkDtoLike) {}

  transform(value: unknown, metadata: ArgumentMetadata) {
    if (this.dto) {
      return validate(value, this.dto.schema);
    }
    const { metatype } = metadata;
    if (!metatype || !isArkDto(metatype)) {
      return value;
    }
    return validate(value, metatype.schema);
  }
}
