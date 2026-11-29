jest.mock("next/navigation", () => ({ usePathname: () => "/dashboard/events" }))

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { AppSidebar } from "@/components/app-sidebar"
import { SidebarProvider } from "@/components/ui/sidebar"
import { dashboardNav, mayReachRoute, showsHelp } from "@/lib/dashboard-nav"

/*
 * Hosts reach the organizer docs in one click from any dashboard page (SCRUM-1156).
 *
 * The link sits at the foot of the sidebar, which every dashboard route renders through the layout: so one sidebar
 * render per role is "any page". The role handed in is the session's derived dashboard role (`dashboardRoleFor`),
 * exactly what the layout passes.
 */

const DOCS = "https://organizers.blendn.app/docs"
const FREE_PLAN = { analytics: false, date: null }

function sidebar(role: string, plan: typeof FREE_PLAN | null = null): string {
  return renderToStaticMarkup(
    createElement(SidebarProvider, null, createElement(AppSidebar, { role, org: "Third Space", otherOrgs: 0, plan }))
  )
}

const helpLinks = (html: string): string[] => html.match(new RegExp(`<a[^>]*href="${DOCS}"[^>]*>`, "g")) ?? []

describe("Help in the host sidebar", () => {
  it.each([
    ["organizer", FREE_PLAN],
    ["venue_owner", null],
    ["sponsor", null],
  ])("%s sees Help once, and it says it leaves the dashboard", (role, plan) => {
    const links = helpLinks(sidebar(role, plan))

    expect(links).toHaveLength(1)
    expect(links[0]).toContain('target="_blank"')
    expect(links[0]).toContain('rel="noopener noreferrer"')
    expect(links[0]).toMatch(/aria-label="Help \(opens in a new tab\)"/)
  })

  it("is not shown to a platform admin", () => {
    expect(helpLinks(sidebar("app_admin"))).toEqual([])
  })

  it("fails closed for anyone who is not a host", () => {
    for (const role of [undefined, "attendee", "app_admin", "something_new"]) expect(showsHelp(role)).toBe(false)
  })

  it("sits above the organizer's plan card, which stays", () => {
    const html = sidebar("organizer", FREE_PLAN)
    expect(html).toContain('data-slot="plan-card"')
    expect(html.indexOf(DOCS)).toBeLessThan(html.indexOf('data-slot="plan-card"'))
  })

  it("is not a route: the route inventory and its gate never see it", () => {
    // `dashboardNav` is what `mayReachRoute`, nav-routes-exist and the access matrix read as the list of pages.
    // An external link in it would be a "page" with no file and a gate that opens a URL nobody serves here.
    expect(dashboardNav.some((item) => item.url === DOCS)).toBe(false)
    for (const role of ["organizer", "venue_owner", "sponsor", "app_admin"]) {
      expect(mayReachRoute(role, DOCS)).toBe(false)
    }
  })
})
