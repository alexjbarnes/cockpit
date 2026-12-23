/** Where the page loads a chat picture from: the link the socket sent in its
 *  place (src/server/attachment-links.ts), or the picture's own data. */
export function attachmentSrc(attachment: { mediaType: string; data: string; url?: string }): string {
  return attachment.url ?? `data:${attachment.mediaType};base64,${attachment.data}`;
}
