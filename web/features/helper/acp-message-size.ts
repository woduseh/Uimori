import { ACP_MESSAGE_BODY_LIMIT, type acpEndpoints, type EndpointInput } from '#contracts';

type MessageBody = Omit<EndpointInput<typeof acpEndpoints.sendMessage>, 'id'>;

export function acpMessageFits({ images, ...body }: MessageBody) {
  // Base64 is unescaped ASCII. Count it directly instead of copying it into a second large JSON string.
  const metadata = { ...body, images: images?.map((image) => ({ ...image, data: '' })) };
  const bytes = new TextEncoder().encode(JSON.stringify(metadata)).byteLength;
  return (
    bytes + (images?.reduce((sum, image) => sum + image.data.length, 0) ?? 0) <=
    ACP_MESSAGE_BODY_LIMIT
  );
}
