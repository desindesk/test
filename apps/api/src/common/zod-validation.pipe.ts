import { type PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';
import { DomainError } from '@cwos/domain';

export class ZodValidationPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  public transform(value: unknown): T {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid request payload', 400, {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }
    return parsed.data;
  }
}
