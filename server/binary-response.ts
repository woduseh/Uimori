import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';

export type BinaryPayload = {
  body: Buffer | Readable;
  size: number;
};

export function sendBinaryPayload(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: BinaryPayload
) {
  const { body, size } = payload;
  reply.header('Content-Length', size);
  if (body instanceof Readable) {
    const destroyStream = () => {
      if (!body.destroyed) body.destroy();
    };
    const onClose = () => {
      request.raw.off('aborted', destroyStream);
      if (!reply.raw.writableEnded) destroyStream();
    };
    request.raw.once('aborted', destroyStream);
    reply.raw.once('close', onClose);
    body.once('error', destroyStream);
  }
  return reply.send(body);
}
