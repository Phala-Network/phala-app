import type { TextCode } from "../contracts";

/** A failure whose message was written for the user, such as a check the window made. */
export class AuthoredError extends Error {}

/** An API error the backend answered: its English, and its code where it has one. Only transports create it. */
export class ServiceError extends AuthoredError {
  readonly code: TextCode | undefined;

  constructor(message: string, code?: TextCode) {
    super(message);
    this.code = code;
  }
}

/** A web UI request refused because the session ended; the window returns to sign-in. */
export class SessionEndedError extends AuthoredError {}
