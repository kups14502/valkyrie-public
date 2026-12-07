// Unit tests for src/lib/mdPlain.ts: Raven's Markdown as the plain text a copy button puts on the clipboard.
// No ** or _, no > in front of a quote, no backticks, no # in front of a heading; a link as its words, with the
// address in brackets only where the words differ; lists keep "- " and "1. "; a code block exactly as written.
// Bundles the module with rolldown so it runs in plain node.
//
//   node e2e/md-plain-unit.mjs        (from frontend/)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rolldown } from 'rolldown'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const bundle = await rolldown({ input: resolve(HERE, '../src/lib/mdPlain.ts'), platform: 'node', logLevel: 'silent' })
const { output } = await bundle.generate({ format: 'esm' })
await bundle.close()
const dir = mkdtempSync(join(tmpdir(), 'md-plain-unit-'))
const file = join(dir, 'mdPlain.mjs')
writeFileSync(file, output[0].code)
const { markdownToPlain: plain } = await import(pathToFileURL(file).href)
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

test('emphasis, strong, strikethrough and headings lose their marks', () => {
  assert.equal(plain('**Bold** and *soft* and _also_ and ~~gone~~'), 'Bold and soft and also and gone')
  assert.equal(plain('# Title\n\n## Part two\n\nBody'), 'Title\n\nPart two\n\nBody')
  assert.equal(plain('***both*** at once'), 'both at once')
})

test('inline code loses its backticks, its text exactly as written', () => {
  assert.equal(plain('Your code is `483-201` and the id is `DEV_9f2a`.'), 'Your code is 483-201 and the id is DEV_9f2a.')
  assert.equal(plain('Run ``echo `date` ok`` now'), 'Run echo `date` ok now')
  assert.equal(plain('`**not bold**`'), '**not bold**')
})

test('a code block copies exactly, with no fences', () => {
  const code = 'ssh odin\n  cd ~/valkyrie && git status\n\nexit'
  assert.equal(plain('Try this:\n\n```bash\n' + code + '\n```'), 'Try this:\n\n' + code)
  assert.equal(plain('```\n**stays** > as is `x`\n```'), '**stays** > as is `x`')
})

test('a quote has no "> ", its paragraphs one blank line apart', () => {
  const md = 'Draft:\n\n> Hi Pat,\n>\n> The printer is back **online**.\n> It needed a new tray.\n>\n> Thanks,\n> Sam'
  assert.equal(plain(md), 'Draft:\n\nHi Pat,\n\nThe printer is back online.\nIt needed a new tray.\n\nThanks,\nSam')
  assert.equal(plain('> Hi Pat,\n>\n> Thanks'), 'Hi Pat,\n\nThanks')
  assert.equal(plain('> outer\n>\n> > inner'), 'outer\n\ninner')
})

test('a link: its words, then the address where the words differ', () => {
  assert.equal(plain('See [the ticket](https://example.com/t/5) now'), 'See the ticket (https://example.com/t/5) now')
  assert.equal(plain('Go to https://example.com/a?b=1 now'), 'Go to https://example.com/a?b=1 now')
  assert.equal(plain('<https://example.com/x>'), 'https://example.com/x')
  assert.equal(plain('[example.com](https://example.com/)'), 'example.com')
  assert.equal(plain('[https://example.com](https://example.com)'), 'https://example.com')
  assert.equal(plain('Mail [pat@example.com](mailto:pat@example.com)'), 'Mail pat@example.com')
  assert.equal(plain('Mail pat@example.com'), 'Mail pat@example.com')
  assert.equal(plain('[**bold** words](https://example.com/b)'), 'bold words (https://example.com/b)')
  // a link the renderer will not open is just its words
  assert.equal(plain('[click](javascript:alert(1))'), 'click')
})

test('lists keep a plain marker, nested items indented, tasks their box', () => {
  assert.equal(plain('Three things:\n\n- the printer ticket\n- a reply to **Pat**\n- the backup check'), 'Three things:\n\n- the printer ticket\n- a reply to Pat\n- the backup check')
  assert.equal(plain('1. one\n2. two\n3. three'), '1. one\n2. two\n3. three')
  assert.equal(plain('4. four\n5. five'), '4. four\n5. five')
  assert.equal(plain('- a\n  - b\n  - c\n- d'), '- a\n  - b\n  - c\n- d')
  assert.equal(plain('- [ ] todo\n- [x] done'), '- [ ] todo\n- [x] done')
})

test('a table: cells split by tabs, one row a line', () => {
  assert.equal(plain('| Name | Count |\n|---|---|\n| **a** | 1 |\n| b | 2 |'), 'Name\tCount\na\t1\nb\t2')
})

test('line breaks, rules, raw HTML and escapes', () => {
  assert.equal(plain('one\ntwo'), 'one\ntwo')
  assert.equal(plain('one  \ntwo'), 'one\ntwo')
  assert.equal(plain('above\n\n---\n\nbelow'), 'above\n\nbelow')
  assert.equal(plain('a <b>tag</b> here'), 'a tag here')
  assert.equal(plain('\\*not emphasis\\* and 5 \\> 3 &amp; more'), '*not emphasis* and 5 > 3 & more')
})

test('plain text stays as it is; empty stays empty', () => {
  assert.equal(plain('Got both. The photo shows the jammed tray.'), 'Got both. The photo shows the jammed tray.')
  assert.equal(plain(''), '')
  assert.equal(plain('\n\n  \n'), '')
})
