import type { Message, UserPart } from "@repo/data";
import { MEDIA_READ_MAX_BYTES, SESSION_WIRE_MAX_FRAME_BYTES } from "@repo/session-model";
import { jsonBytes } from "@repo/wire";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import type { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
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

/**
 * Builds a request around the attached images that fit one frame, leaving out the last ones first:
 * a frame over the cap closes the shared connection. `build` gives the request for the images it
 * may inline, and the frame that carries it.
 */
export const fitImages = Effect.fnUntraced(function* <A, E, R, E2>({
  attachments,
  providerHost,
  fileSystem,
  unreadable,
  build,
}: {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerHost: ProviderHost["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  /** Fails the request, or lets it go on without the image. */
  readonly unreadable: (error: ProviderAdapterProtocolError) => Effect.Effect<void, E2>;
  readonly build: (
    images: ReadonlyMap<ChatAttachment, UserPart>,
  ) => Effect.Effect<{ readonly value: A; readonly frame: object }, E, R>;
}) {
  const images = new Map<ChatAttachment, UserPart>();
  let remaining = SESSION_WIRE_MAX_FRAME_BYTES;
  for (const attachment of attachments) {
    if (!isProviderNativeImageAttachment(attachment)) continue;
    const path = providerHost.resolveAttachmentPath(attachment);
    const detail = `Could not read attached image "${attachment.name}".`;
    const read =
      path === null
        ? Effect.fail(lumeProtocolError(detail))
        : fileSystem
            .readFile(path)
            .pipe(Effect.mapError((cause) => lumeProtocolError(detail, cause)));
    const bytes = yield* read.pipe(Effect.catch(unreadable));
    if (!bytes) continue;
    // Avoid encoding excess bytes.
    const encoded = 4 * Math.ceil(bytes.length / 3);
    if (bytes.length > MEDIA_READ_MAX_BYTES || encoded > remaining) break;
    remaining -= encoded;
    const mediaType = imageMimeTypeFromBytes(bytes) ?? attachment.mimeType;
    images.set(attachment, {
      type: "image",
      mediaType,
      url: `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`,
    });
  }
  while (true) {
    const { value, frame } = yield* build(images);
    // Link adds a numeric request id; reserve its widest value.
    if (
      images.size === 0 ||
      jsonBytes({ ...frame, id: Number.MAX_SAFE_INTEGER }) <= SESSION_WIRE_MAX_FRAME_BYTES
    )
      return value;
    images.delete([...images.keys()].at(-1)!);
  }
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
  const options = "delivery" in send ? send : { key: send.key };
  // The host stores inline images as media before admitting the send.
  return yield* fitImages({
    attachments,
    providerHost,
    fileSystem,
    unreadable: Effect.fail,
    build: Effect.fnUntraced(function* (images) {
      const prompt = yield* providerMessageTextWithAttachmentPaths({
        text,
        attachments,
        inlineImages: new Set(images.keys()),
        resolveAttachmentPath: providerHost.resolveAttachmentPath,
        resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
      });
      const parts: UserPart[] = prompt ? [{ type: "text", text: prompt }] : [];
      parts.push(...images.values());
      const value = userMessage(id, parts, "instructions" in send ? send.instructions : undefined);
      // RemoteSession.send adds the Session and attachment UUID.
      const frame = {
        op: "session",
        session,
        method: "send",
        attachment: id,
        args: [value, options],
      };
      return { value, frame };
    }),
  });
});
