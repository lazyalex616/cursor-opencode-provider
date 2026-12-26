import { isWatchVideoTool } from "./video-injection.js"
import { asRecord } from "./values.js"

export const STRICT_VIDEO_PATH = "cursorStrictVideoPath"
export type StrictVideoTurn = "attachment" | "path"

// Recognize requests, never authorize reads. Only the permission-checked
// cursor_watch_video tool can turn a path into bytes. A filename in source,
// shell commands, example URLs or ordinary coding tasks isn't a request.
const videoSuffix = /\.(?:mp4|webm|m4v|mov|mkv|avi|mpg|mpeg|mts|m2ts|wmv|asf|flv|3gp|ogv|m3u8)/i
const extension = new RegExp(videoSuffix.source + String.raw`(?![\w./\\])`, "i")
const fileEnd = new RegExp(videoSuffix.source + String.raw`(?:[. ]*)$`, "i")
const pathStart = /^(?:[a-z]:[\\/]|\/(?!\/)|\.{1,2}[\\/]|\\\\)/i
const label = /^(?:视频(?:文件)?(?:路径|地址)?|录屏(?:路径)?|attached file|video(?: file)?(?: path)?)\s*[:：]\s*/i
const viewing = /(?:看(?:看|一下|下|一看)?|观看|分析|解读|描述|识别|理解|总结|讲了什么|发生了什么|说了什么|画面|声音|\b(?:watch|describe|analy[sz]e|summari[sz]e|what happens|what (?:is in|does) (?:this |the )?(?:video|clip|recording)|what.{0,48}(?:see|hear)|cursor_watch_video)\b)/i

// A user can supply the same path to ask about file management or code.
// In that case require a request about the content itself.
const fileTask = /(?:命名|改名|移动|移到|拷贝|复制|删除|转码|压缩|剪辑|裁剪|剪切|拼接|合并|脚本|正则|单元测试|命令行|文件名|上传|下载|校验|元数据|分辨率|码率|帧率|后缀|扩展名|存在|大小|格式|时长|路径(?:对|正确|有效)|支持|如何|怎么用|\b(?:rename|move|copy|remove|delete|convert|compress|transcode|trim|edit|merge|debug|fix|script|regexp?|test|filename|file name|upload|download|checksum|metadata|resolution|bitrate|fps|extension|exists?|size|format|duration|support(?:ed|s)?|how (?:to|do|can))\b)/i
// Motion inside a clip is different from moving the file. Give explicit
// questions about the clip priority over generic file-operation keywords.
const contentTask = /(?:往哪(?:个方向|边)|朝哪(?:个方向|边)|移动方向|视频(?:的?内容|里|中)|画面中|镜头里|看到了什么|听到了什么|讲了什么|发生了什么|说了什么|\b(?:what happens|what.{0,72}(?:see|hear|shown|visible|spoken)|(?:which|what) (?:direction|colou?r)|watch (?:the |this )?(?:video|clip))\b)/i

/** The host also offers native, Pi and MCP reads. Refuse explicit video
 * targets on these channels, without opening or stat'ing the user's files. */
export function videoFileTarget(value: unknown): boolean {
  if (typeof value !== "string") return false
  const path = value.trim()
  if (fileEnd.test(path)) return true
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    try { return fileEnd.test(decodeURIComponent(new URL(path).pathname)) } catch { return false }
  }
  return false
}

// OpenCode projects the summary and serialized tool output into a synthetic
// user turn. Keep that history in the prompt, but never infer a fresh video
// request from it. New text can follow the checkpoint in the very same part.
function currentRequest(text: string): string {
  if (!text.startsWith("<conversation-checkpoint>")) return text
  const close = "\n</conversation-checkpoint>"
  const end = text.indexOf(close)
  if (end === -1) return text
  const history = text.slice(0, end)
  if (!/^<conversation-checkpoint>\r?\n/.test(history) || !/\n<summary>\r?\n/.test(history)
    || !/\n<\/summary>(?:\r?\n|\r?$)/.test(history)) return text
  return text.slice(end + close.length)
}

export function requestsVideoPath(message: { content?: unknown }): boolean {
  const content = message.content
  const text = currentRequest(typeof content === "string" ? content : Array.isArray(content)
    ? content.map(p => {
      const part = asRecord(p)
      return part?.type === "text" && typeof part.text === "string" ? part.text : ""
    }).join("\n") : "")
  if (!extension.test(text)) return false
  let fenced = false
  let intent = false
  let contentIntent = false
  let fileOperation = false
  let standalone = false
  let path = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (/^(?:\x60{3}|~~~)/.test(line)) { fenced = !fenced; continue }
    if (!line || fenced) continue
    const local = line.replace(/\bfile:\/\/(?=\/)/gi, "").replace(/\b[a-z][a-z0-9+.-]{0,24}:\/\/\S+/gi, "")
    if (/\b(?:ffmpeg|ffprobe)\s+-|\b(?:const|let|var)\s+\w+\s*=/i.test(local)) continue
    const end = extension.exec(local)
    let prose = local
    if (end) {
      const file = local.slice(0, end.index)
      const start = file.replace(label, "").replace(/^[@\x60"'“‘(（]+/, "")
      const tail = local.slice(end.index + end[0].length)
      if ((label.test(file) || pathStart.test(start)) && /^[@\x60"'”’)）\s,，。!?！？]*$/.test(tail)) {
        standalone = path = true
        continue
      }
      path ||= /[\p{L}\p{N}_)\]-]$/u.test(file)
      // Commands inside a filename or directory are not user instructions.
      // Keep both sides so "rename <path>" and "<path> 文件大小" still work.
      const root = /[a-z]:[\\/]|\.{1,2}[\\/]|[\\/]/i.exec(file)
      const name = file.search(/[\w.-]+$/)
      const boundary = root?.index ?? (name < 0 ? file.length : name)
      prose = file.slice(0, boundary) + " " + tail
    }
    intent ||= viewing.test(prose) || contentTask.test(prose)
    contentIntent ||= contentTask.test(prose)
    fileOperation ||= fileTask.test(prose)
  }
  return path && (fileOperation ? contentIntent : standalone || intent)
}

const safe = new Set(["read", "glob", "grep", "todowrite", "question"])

/** Intersect with the current host's definitions, never synthesize a grant.
 * Direct attachments don't need another file upload. A shell, arbitrary MCP
 * executor, editor, or delegated agent could bypass the native-only route. */
export function strictVideoTool(turn: StrictVideoTurn, name: string, description?: string): boolean {
  return safe.has(name) || (turn === "path" && isWatchVideoTool(name, description))
}
