export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: unknown) => new HttpError(400, 'bad_request', message, details);
export const unauthorized = (message = 'Authentication required') => new HttpError(401, 'unauthorized', message);
export const forbidden = (message = 'You do not have permission to perform this action') =>
  new HttpError(403, 'forbidden', message);
export const notFound = (what = 'Resource') => new HttpError(404, 'not_found', `${what} not found`);
export const conflict = (message: string, details?: unknown) => new HttpError(409, 'conflict', message, details);
export const unavailable = (message: string) => new HttpError(503, 'unavailable', message);
export const gatewayTimeout = (message: string) => new HttpError(504, 'timeout', message);

/**
 * Refuses (409) what would add to an organisation – or to a drone of it – while it is being deleted
 * (see `Hub.retire`; the deletion goes through what it has a batch at a time). What is added once
 * the deletion has gone through what it had would keep it from finishing, its flights already gone
 * (an authorisation pending or in effect), or be left to its last statement – one that deletes all
 * of it at once (a long log's samples). `what` ends the message, e.g. 'no log can be added to it'.
 */
export function refuseWhileDeleted(
  hub: { beingDeleted(scope: { orgId: string; droneId?: string | null }): boolean },
  scope: { orgId: string; droneId?: string | null },
  what: { org: string; drone: string },
): void {
  if (hub.beingDeleted({ orgId: scope.orgId })) throw new HttpError(409, 'organisation_being_deleted', `The organisation is being deleted – ${what.org}`);
  if (scope.droneId && hub.beingDeleted(scope)) throw new HttpError(409, 'drone_being_deleted', `The drone is being deleted – ${what.drone}`);
}
