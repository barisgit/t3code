import type { Message, UserPart } from "@repo/data";
import { MEDIA_READ_MAX_BYTES, SESSION_WIRE_MAX_FRAME_BYTES } from "@repo/session-model";
import { jsonBytes } from "@repo/wire";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { lumeProtocolError } from "./errors.ts";

export type LumeSend =
  | { readonly key: string; readonly instructions: string }
  | { readonly key: string; readonly delivery: "steer" };

export const userMessage = (
  id: string,
  parts: ReadonlyArray<UserPart>,
  instructions?: string,
): Message => ({
  id,
  role: "user",
  content: instructions === undefined ? parts : [...parts, { type: "text", text: instructions }],
});

export const lumeMessage = Effect.fnUntraced(function* ({
  text,
  attachments,
  providerHost,
  fileSystem,
  session,
  send,
}: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerHost: ProviderHost["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly session: string;
  readonly send: LumeSend;
}) {
  const id = yield* randomUuidV4;
  const images = new Map<ChatAttachment, UserPart>();
  let remaining = SESSION_WIRE_MAX_FRAME_BYTES;
  for (const attachment of attachments) {
    if (!isProviderNativeImageAttachment(attachment)) continue;
    const path = providerHost.resolveAttachmentPath(attachment);
    const detail = `Could not read attached image "${attachment.name}".`;
    if (path === null) return yield* lumeProtocolError(detail);
    const bytes = yield* fileSystem
      .readFile(path)
      .pipe(Effect.mapError((cause) => lumeProtocolError(detail, cause)));
    // The host stores inline images as media before admitting the send. Avoid encoding excess bytes.
    const encoded = 4 * Math.ceil(bytes.length / 3);
    if (bytes.length > MEDIA_READ_MAX_BYTES || encoded > remaining) continue;
    remaining -= encoded;
    const mediaType = imageMimeTypeFromBytes(bytes) ?? attachment.mimeType;
    images.set(attachment, {
      type: "image",
      mediaType,
      url: `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`,
    });
  }
  // RemoteSession.send adds the Session and attachment UUID; Link adds a numeric request id.
  // Reserve its widest value. A frame over the cap closes the shared connection.
  const options = "delivery" in send ? send : { key: send.key };
  while (true) {
    const prompt = yield* providerMessageTextWithAttachmentPaths({
      text,
      attachments,
      inlineImages: new Set(images.keys()),
      resolveAttachmentPath: providerHost.resolveAttachmentPath,
      resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
    });
    const parts: UserPart[] = prompt ? [{ type: "text", text: prompt }] : [];
    parts.push(...images.values());
    const message = userMessage(id, parts, "instructions" in send ? send.instructions : undefined);
    if (
      images.size === 0 ||
      jsonBytes({
        op: "session",
        session,
        method: "send",
        attachment: id,
        args: [message, options],
        id: Number.MAX_SAFE_INTEGER,
      }) <= SESSION_WIRE_MAX_FRAME_BYTES
    )
      return message;
    images.delete([...images.keys()].at(-1)!);
  }
});
