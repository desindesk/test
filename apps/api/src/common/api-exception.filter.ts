import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { DomainError } from '@cwos/domain';
import type { ApiErrorResponse } from '@cwos/api-contracts';

/**
 * Normalizes DomainError and NestJS HttpException into the standard /v1 JSON error contract,
 * redacting unexpected internal database/stack details from external responses.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  public catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const requestId =
      (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id']) ||
      randomUUID();

    if (exception instanceof DomainError) {
      const body: ApiErrorResponse = {
        error: {
          code: exception.code,
          message: exception.message,
          statusCode: exception.statusCode,
          requestId,
          ...(exception.details ? { details: exception.details } : {}),
        },
      };
      res.status(exception.statusCode).json(body);
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      const message =
        typeof response === 'string'
          ? response
          : typeof response === 'object' && response !== null && 'message' in response
            ? String((response as { message: unknown }).message)
            : exception.message;

      const body: ApiErrorResponse = {
        error: {
          code: status === 400 ? 'VALIDATION_ERROR' : `HTTP_${status}`,
          message,
          statusCode: status,
          requestId,
        },
      };
      res.status(status).json(body);
      return;
    }

    const body: ApiErrorResponse = {
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred.',
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        requestId,
      },
    };
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json(body);
  }
}
