/*
 * The whole spec: each path module below registers its operations when it is
 * imported. Read the spec from here, never from ./registry: without these
 * imports the document builds empty, and a test over an empty one passes.
 */
import "@/lib/openapi/paths/mobile-auth"
import "@/lib/openapi/paths/mobile-events"
import "@/lib/openapi/paths/mobile-lobby"
import "@/lib/openapi/paths/mobile-chat"
import "@/lib/openapi/paths/mobile-conversations"
import "@/lib/openapi/paths/mobile-profiles"
import "@/lib/openapi/paths/mobile-misc"
import "@/lib/openapi/paths/mobile-friends"
import "@/lib/openapi/paths/mobile-crews"
import "@/lib/openapi/paths/mobile-offers"
import "@/lib/openapi/paths/mobile-tickets"
import "@/lib/openapi/paths/dashboard"
import "@/lib/openapi/paths/system"

export { generateOpenApiDocument } from "@/lib/openapi/registry"
