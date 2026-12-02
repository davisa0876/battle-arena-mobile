import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import type { ImagePickerAsset } from 'expo-image-picker'

import {
  fitAvatarToBudget,
  base64ByteLength,
  parsePositiveKb,
  resolveAvatarBudget,
  type AvatarAttempt,
} from '../lib/avatar-budget'

export interface PreparedAvatar {
  uri: string
  name: string
  type: string
}

export interface PrepareAvatarOptions {
  /**
   * Maximum size of the whole HTTP request body (edge limit) in KB. Defaults to
   * `EXPO_PUBLIC_AVATAR_MAX_REQUEST_BODY_KB`. When unset, no compression budget applies.
   */
  maxRequestBodyKb?: number | null
  /** Optional file-size cap from the API rules (`game.avatar.max_upload_kb`), in KB. */
  maxUploadKb?: number | null
}

/**
 * Centre-crops the picked photo to a square, downsizes it and re-encodes as JPEG so that
 * phone photos satisfy the API's dimension / size limits before upload.
 *
 * With a request-body budget configured, it iterates (JPEG quality first, then smaller
 * dimensions) until the file fits, accounting for multipart overhead. Throws
 * `AvatarCompressionError` when it cannot fit without unacceptable quality.
 */
export async function prepareAvatar(
  asset: ImagePickerAsset,
  options: PrepareAvatarOptions = {},
): Promise<PreparedAvatar> {
  const side = Math.min(asset.width, asset.height)
  const budget = resolveAvatarBudget({
    // Must stay a static `process.env.EXPO_PUBLIC_*` access so Expo inlines it at build time.
    maxRequestBodyKb:
      options.maxRequestBodyKb ?? parsePositiveKb(process.env.EXPO_PUBLIC_AVATAR_MAX_REQUEST_BODY_KB),
    maxUploadKb: options.maxUploadKb,
  })

  const encode = async ({ dimension, quality }: AvatarAttempt) => {
    const context = ImageManipulator.manipulate(asset.uri)

    if (asset.width !== asset.height) {
      context.crop({
        originX: Math.floor((asset.width - side) / 2),
        originY: Math.floor((asset.height - side) / 2),
        width: side,
        height: side,
      })
    }

    if (side > dimension) {
      context.resize({ width: dimension, height: dimension })
    }

    const image = await context.renderAsync()
    const result = await image.saveAsync({
      format: SaveFormat.JPEG,
      compress: quality,
      base64: budget !== null,
    })

    return {
      bytes: budget !== null && result.base64 ? base64ByteLength(result.base64) : 0,
      value: result.uri,
    }
  }

  const { value: uri } = await fitAvatarToBudget(side, budget, encode)

  return { uri, name: 'avatar.jpg', type: 'image/jpeg' }
}

export function buildAvatarForm(file: PreparedAvatar): FormData {
  const form = new FormData()
  // React Native's FormData accepts { uri, name, type } descriptors in place of Blobs.
  form.append('avatar', { uri: file.uri, name: file.name, type: file.type } as unknown as Blob)
  return form
}