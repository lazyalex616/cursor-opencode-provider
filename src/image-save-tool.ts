import { executeCursorImageSave } from "./image-save.js"
import { CURSOR_IMAGE_SAVE_TOOL } from "./protocol/generate-image.js"

const description = "Internal Cursor image save. The provider supplies a single-use image id for a pending binary write. Do not call directly."
const idDescription = "Id of the pending Cursor image to save"

export const CURSOR_IMAGE_PATH_TOOL = "cursor_image_path"
export const IMAGE_PATH_DESCRIPTION = "Get a verified path for a user image only when a file is required. " +
  "Reuse the original file if unchanged; otherwise request permission to save the attachment in cache. " +
  "For viewing, use the image already in the conversation."

export function isCursorImagePathTool(name: string, desc?: string): boolean {
  return name === CURSOR_IMAGE_PATH_TOOL && desc === IMAGE_PATH_DESCRIPTION
}

/** Do not hide a different host tool that happens to use the same name. */
export function isCursorImageSaveTool(name: string, toolDescription?: string): boolean {
  // A restored tool catalog keeps the exact description from before the upgrade.
  return name === CURSOR_IMAGE_SAVE_TOOL && (toolDescription === description
    || toolDescription?.startsWith("Save an image that Cursor generated during this session to its target path. ") === true)
}

/** Plain JSON-schema definition; the OpenCode 2 plugin registers it with `execute`. */
export const cursorImageSaveTool = {
  description,
  args: {
    image_id: { type: "string" as const, description: idDescription },
  },
  execute: executeCursorImageSave,
}
