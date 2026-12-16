import type { FastifyError, FastifyInstance } from 'fastify';
import { AppError, toEnvelope } from '../lib/errors.js';

const INTERNAL_MESSAGE =
  'Something went wrong on our side. Quote the request id when you report it.';
  /** see what's wrong with the api and what to response with to the frontend */
export function registerErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    reply
      .status(404)
      .send(toEnvelope('not_found', `No route for ${request.method} ${request.url}.`, request.id));
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      request.log.warn(
        { code: error.code, status_code: error.statusCode },
        'request_failed',
      );
      return reply
        .status(error.statusCode)
        .send(toEnvelope(error.code, error.message, request.id, error.details));
    }
    if (error.validation) {
      request.log.warn({ code: 'validation_error' }, 'request_failed');
      return reply
        .status(400)
        .send(toEnvelope('validation_error', error.message, request.id));
    }

    const status = (error as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      request.log.warn({ code: 'bad_request', status_code: status }, 'request_failed');
      return reply
        .status(status)
        .send(toEnvelope('bad_request', 'The request body could not be read.', request.id));
    }

    request.log.error({ err: error }, 'unhandled_error');
    return reply.status(500).send(toEnvelope('internal_error', INTERNAL_MESSAGE, request.id));
  });
}
