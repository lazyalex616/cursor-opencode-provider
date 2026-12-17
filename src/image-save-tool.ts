import { executeCursorImageSave } from "./image-save.js"
import { CURSOR_IMAGE_SAVE_TOOL } from "./protocol/generate-image.js"

const description = "Internal Cursor image save. The provider supplies a single-use image id for a pending binary write. Do not call directly."
const idDescription = "Id of the pending Cursor image to save"

/** Do not hide a different host tool that happens to use the same name. */
export function isCursorImageSaveTool(name: string, toolDescription?: string): boolean {
  // A restored tool catalog keeps the exact description from before the upgrade.
  return name === CURSOR_IMAGE_SAVE_TOOL && (toolDescription === description
    || toolDescription?.startsWith("Save an image that Cursor generated during this session to its target path. ") === true)
}

/** Build the classic OpenCode image-save tool with the host's own Zod helper. */
export function createCursorImageSaveTool(factory: {
  tool: (input: Record<string, unknown>) => Record<string, unknown>
  schema: { string: () => any }
}): Record<string, unknown> {
  return factory.tool({
    description,
    args: {
      image_id: factory.schema.string().describe(idDescription),
    },
    execute: executeCursorImageSave,
  })
}

/** Host-neutral JSON-schema fallback for hosts with no classic helper. */
export const cursorImageSaveTool = {
  description,
  args: {
    image_id: { type: "string", description: idDescription },
  },
  execute: executeCursorImageSave,
}
