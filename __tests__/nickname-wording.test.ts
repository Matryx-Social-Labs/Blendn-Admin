/**
 * People in a room or the Lobby go by a nickname; they are not anonymous
 * (SCRUM-1577, App Review 1.2). The app says "nickname" everywhere
 * (client `noAnonymousWording.test.ts`), so no string the server writes for a
 * person to read may say "anonymous": a refusal, a fallback name, a push.
 *
 * Every string, template literal and JSX text in `lib/`, `app/` (the dashboard
 * aside) and `server.ts` is read with the compiler, so comments and identifiers (`anonymous_name`, `keepMeAnonymous`)
 * never count. Left alone: the OpenAPI descriptions (developers read them)
 * and log calls.
 */
import fs from "fs"
import path from "path"
import ts from "typescript"

const ROOT = path.join(__dirname, "..")
const WORD = /\banonym(ous|ously|ity|ised|ized)?\b/i

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    // OpenAPI is read by developers; the dashboard's copy is design's (it says nothing of the kind today).
    if (e.isDirectory()) return p.endsWith(path.join("lib", "openapi")) || p.endsWith(path.join("app", "dashboard")) ? [] : walk(p)
    return /\.tsx?$/.test(e.name) ? [p] : []
  })

/** A module path (`@/lib/anonymous-names`) or a log call: not something a person reads. A thrown Error is, on the dashboard (`lib/refusal.ts`). */
function internal(node: ts.Node): boolean {
  if (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)) return true
  for (let p = node.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if (ts.isCallExpression(p) && /^(logger|console)\.\w+$/.test(p.expression.getText())) return true
    if (ts.isFunctionLike(p) || ts.isBlock(p)) return false
  }
  return false
}

function saysAnonymous(files: string[]): string[] {
  return files.flatMap((file) => {
    const src = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
    const found: string[] = []
    const visit = (n: ts.Node) => {
      const literal =
        ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n)
      if (literal && WORD.test(n.text) && !internal(n)) {
        found.push(`${path.relative(ROOT, file)}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}`)
      }
      ts.forEachChild(n, visit)
    }
    visit(src)
    return found
  })
}

it("no string the server writes in lib/, app/ (not the dashboard) or server.ts says anonymous", () => {
  expect(saysAnonymous([...[path.join(ROOT, "lib"), path.join(ROOT, "app")].flatMap(walk), path.join(ROOT, "server.ts")])).toEqual([])
})
