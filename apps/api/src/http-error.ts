/** An error that maps to an RFC 9457 problem response with this status. */
export class HttpError extends Error {
  override name = 'HttpError';
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export const badRequest = (msg: string) => new HttpError(400, msg);
export const unauthorized = (msg = 'Authentication required') => new HttpError(401, msg);
export const forbidden = (msg = 'Forbidden') => new HttpError(403, msg);
export const notFound = (msg = 'Not Found') => new HttpError(404, msg);
export const conflict = (msg: string) => new HttpError(409, msg);
export const tooManyRequests = (msg: string) => new HttpError(429, msg);

/**
 * For routes that stream the request body: when a request fails before its
 * body was read to the end (an upload cut off for size or quota), answer
 * and close the connection instead of reading the rest.
 */
export const closeUnreadBody = (
  request: { raw: { complete: boolean } },
  reply: { header: (name: string, value: string) => unknown },
  _error: unknown,
  done: () => void,
) => {
  if (!request.raw.complete) reply.header('connection', 'close');
  done();
};
