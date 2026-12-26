// Shared look for the quota sidebar section and the account dialog, after the
// built-in Usage dialog (`packages/desktop/plugins/usage/view.js`).
const ui = require("@opencode/ui")

const style = {}

style.INK = Object.freeze({ normal: "status-success", warning: "status-warning", danger: "status-danger", muted: "text-weak" })
style.TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome", noWrap: true, truncate: true })
style.LINE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-muted", noWrap: true, truncate: true })
style.FAINT = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-faint", noWrap: true, truncate: true })
style.FIGURE = Object.freeze({ size: 13, weight: "semibold", lineHeight: 16, tabular: true })
style.BIG = Object.freeze({ size: 15, weight: "semibold", lineHeight: 18, tabular: true })

style.ink = (tone) => style.INK[tone] || "text-weak"

// A thin track filled in the tone's color: the Usage dialog's bar, thinner for a sidebar.
style.track = (percent, tone, height = 4) => {
  const f = Math.min(Math.max(Number(percent) || 0, 0), 100) / 100
  return ui.row({ w: "full", h: height, radius: height / 2, fill: "surface-3", clip: true }, [
    ui.box({ h: height, grow: f, fill: tone === "muted" ? "icon-weak" : style.ink(tone), radius: height / 2 }),
    ui.spacer({ grow: 1 - f }),
  ])
}

style.badge = (text, variant = "subtle") => ui.badge({ text, variant })

module.exports = style
