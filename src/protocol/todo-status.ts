/** Cursor wire enums and symbolic names. Plan aliases are interpreted only
 * when rendering a checkbox; the host store validates its own closed set. */
export function mapTodoStatus(status: unknown): string {
  if (typeof status === "string") {
    const name = status.toLowerCase().replace(/^todo_status_/, "")
    return !name || name === "unspecified" ? "pending" : name
  }
  switch (status) {
    case 2: return "in_progress"
    case 3: return "completed"
    case 4: return "cancelled"
    default: return "pending"
  }
}
