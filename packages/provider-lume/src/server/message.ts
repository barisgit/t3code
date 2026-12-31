import type { UserPart } from "@repo/data";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import type { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import { lumeProtocolError } from "./errors.ts";

export const lumeMessageParts = Effect.fnUntraced(function* ({
  text,
  attachments,
  providerHost,
  fileSystem,
}: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerHost: ProviderHost["Service"];
  readonly fileSystem: FileSystem.FileSystem;
}) {
  const prompt = yield* providerMessageTextWithAttachmentPaths({
    text,
    attachments,
    omitNativeImagePaths: true,
    resolveAttachmentPath: providerHost.resolveAttachmentPath,
    resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
  });
  const parts: UserPart[] = prompt ? [{ type: "text", text: prompt }] : [];
  for (const attachment of attachments) {
    if (!isProviderNativeImageAttachment(attachment)) continue;
    const path = providerHost.resolveAttachmentPath(attachment);
    const detail = `Could not read attached image "${attachment.name}".`;
    if (path === null) return yield* lumeProtocolError(detail);
    const bytes = yield* fileSystem
      .readFile(path)
      .pipe(Effect.mapError((cause) => lumeProtocolError(detail, cause)));
    const mediaType = imageMimeTypeFromBytes(bytes) ?? attachment.mimeType;
    parts.push({
      type: "image",
      mediaType,
      url: `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`,
    });
  }
  return parts;
});
