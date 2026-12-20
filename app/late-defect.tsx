"use client"

// DO NOT MERGE (ci/03 negative control for e2e/fixtures/settle.ts): after the page's load event and one
// request, an unnamed button lands in <main> (axe button-name, critical) and a 4000 px element in <body>
// (sideways overflow). A spec that waits by gotoSettled must still see both.
import { useEffect } from "react"

export function LateDefect() {
  useEffect(() => {
    const mount = () =>
      void fetch("/api/health", { cache: "no-store" }).then(() => {
        const button = document.createElement("button")
        button.dataset.lateDefect = ""
        document.querySelector("main")?.append(button)
        const wide = document.createElement("div")
        wide.dataset.lateDefect = ""
        wide.style.cssText = "width:4000px;height:1px"
        document.body.append(wide)
      })
    if (document.readyState === "complete") mount()
    else window.addEventListener("load", mount, { once: true })
  }, [])
  return null
}
