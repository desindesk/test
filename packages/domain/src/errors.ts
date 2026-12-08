export type DomainErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHENTICATED'
  | 'REAUTH_REQUIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND_OR_HIDDEN'
  | 'CONFLICT'
  | 'PRECONDITION_FAILED'
  | 'DOMAIN_RULE_VIOLATION'
  | 'ORG_RESTRICTED'
  | 'ORG_PENDING_DELETION'
  | 'LEASE_EXPIRED'
  | 'ENTITLEMENT_EXPIRED'
  | 'MEMBERSHIP_REVOKED'
  | 'ENCRYPTION_BACKEND_UNAVAILABLE'
  | 'CURSOR_REBOOTSTRAP_REQUIRED'
  | 'TAMPERED_OP_REUSE'
  | 'STORAGE_AUTHORITY_REQUIRED'
  | 'IDENTITY_AMBIGUOUS'
  | 'RATE_LIMITED'
  | 'TRANSIENT_UNAVAILABLE';

export class DomainError extends Error {
  public readonly code: DomainErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown> | undefined;

  constructor(
    code: DomainErrorCode,
    message: string,
    statusCode: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function mapErrorCodeToHttpStatus(code: DomainErrorCode): number {
  switch (code) {
    case 'VALIDATION_ERROR':
      return 400;
    case 'UNAUTHENTICATED':
    case 'REAUTH_REQUIRED':
    case 'LEASE_EXPIRED':
      return 401;
    case 'FORBIDDEN':
    case 'ORG_RESTRICTED':
    case 'ORG_PENDING_DELETION':
    case 'ENTITLEMENT_EXPIRED':
    case 'MEMBERSHIP_REVOKED':
    case 'STORAGE_AUTHORITY_REQUIRED':
      return 403;
    case 'NOT_FOUND_OR_HIDDEN':
      return 404;
    case 'CONFLICT':
    case 'TAMPERED_OP_REUSE':
      return 409;
    case 'PRECONDITION_FAILED':
    case 'CURSOR_REBOOTSTRAP_REQUIRED':
    case 'IDENTITY_AMBIGUOUS':
      return 412;
    case 'DOMAIN_RULE_VIOLATION':
      return 422;
    case 'RATE_LIMITED':
      return 429;
    case 'ENCRYPTION_BACKEND_UNAVAILABLE':
    case 'TRANSIENT_UNAVAILABLE':
      return 503;
  }
}
