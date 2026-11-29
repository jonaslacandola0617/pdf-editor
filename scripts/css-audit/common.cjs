const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..', '..')
const srcDir = path.join(root, 'src')

/** Map of stylesheet text -> file name, used to tie browser data back to source files. */
function sourceFiles() {
  const files = fs.readdirSync(srcDir).filter((file) => file.endsWith('.css'))
  return { files, byText: new Map(files.map((file) => [fs.readFileSync(path.join(srcDir, file), 'utf8'), file])) }
}

function parseArgs(argv) {
  const values = {}
  const flags = new Set()
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue
    const name = argv[i].slice(2)
    if (argv[i + 1] && !argv[i + 1].startsWith('--')) { (values[name] ||= []).push(argv[++i]) } else flags.add(name)
  }
  return { values, flags }
}

module.exports = { root, srcDir, sourceFiles, parseArgs }
