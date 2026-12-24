/**
 * `not_found` is used whenever the caller has no access at all, so the
 * existence of private resources isn't revealed (ADR-0008). `forbidden` is
 * only used when the caller can see the resource but lacks the role for the
 * action.
 */
export type AuthzErrorKind = 'not_found' | 'forbidden' | 'invalid';

export class AuthzError extends Error {
  override name = 'AuthzError';
  readonly kind: AuthzErrorKind;
  readonly statusCode: number;

  constructor(kind: AuthzErrorKind, message: string) {
    super(message);
    this.kind = kind;
    this.statusCode = kind === 'not_found' ? 404 : kind === 'forbidden' ? 403 : 400;
  }
}

export const notFound = () => new AuthzError('not_found', 'Not Found');
export const forbidden = (msg: string) => new AuthzError('forbidden', msg);
export const invalid = (msg: string) => new AuthzError('invalid', msg);
