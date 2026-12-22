// Bounds on an asset reference and its inline transfer, shared by every boundary that admits one.

export const ASSET_REF_MAX_BYTES = 256;
export const ASSET_NAME_MAX_BYTES = 512;
export const ASSET_MEDIA_TYPE_MAX_BYTES = 128;
export const ASSET_INLINE_MAX_BYTES = 4 * 1_024 * 1_024;
