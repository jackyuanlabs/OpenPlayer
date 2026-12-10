export class HttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export const badRequest = (msg: string) => new HttpError(400, msg);
export const unauthorized = (msg = 'authentication required') => new HttpError(401, msg);
export const forbidden = (msg = 'forbidden') => new HttpError(403, msg);
// Also used for other users' resources: never reveal that they exist.
export const notFound = (msg = 'not found') => new HttpError(404, msg);
export const conflict = (msg: string) => new HttpError(409, msg);
export const unavailable = (msg: string) => new HttpError(503, msg);
