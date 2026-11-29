/**
 * People in a room or the Lobby go by a nickname; they are not anonymous
 * (SCRUM-1577, App Review 1.2). The app says "nickname" everywhere
 * (client `noAnonymousWording.test.ts`), so no string the server writes for a
 * person to read may say "anonymous": a refusal, a fallback name, a push.
 *
 * Every string and template literal in `lib/` and `app/api/` is read with the
 * compiler, so comments and identifiers (`anonymous_name`, `keepMeAnonymous`)
 * never count. Left alone: the OpenAPI descriptions (developers read them),
 * log calls and thrown `Error`s, as `house-apostrophe.test.ts` leaves them.
 */
import fs from "fs"
import path from "path"
import ts from "typescript"

const ROOT = path.join(__dirname, "..")
const WORD = /\banonym(ous|ously|ity|ised|ized)?\b/i

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return p.includes(path.join("lib", "openapi")) ? [] : walk(p)
    return /\.tsx?$/.test(e.name) ? [p] : []
  })

/** A module path (`@/lib/anonymous-names`), a log call or a thrown Error: not something a person reads. */
function internal(node: ts.Node): boolean {
  if (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)) return true
  for (let p = node.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if (ts.isNewExpression(p) && /Error$/.test(p.expression.getText())) return true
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
        ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)
      if (literal && WORD.test(n.text) && !internal(n)) {
        found.push(`${path.relative(ROOT, file)}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}`)
      }
      ts.forEachChild(n, visit)
    }
    visit(src)
    return found
  })
}

it("no string the server writes in lib/ or app/api/ says anonymous", () => {
  expect(saysAnonymous([path.join(ROOT, "lib"), path.join(ROOT, "app", "api")].flatMap(walk))).toEqual([])
})
