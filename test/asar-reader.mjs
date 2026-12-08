// Minimal Electron asar reader used by the integration test.
//
// The Desktop build ships the Harness packages inside `resources/app.asar`; the
// integration test extracts just the ones it mounts, so it can run against the
// exact code the application runs instead of a reimplementation.
//
// Asar layout: UInt32LE(4) | UInt32LE(headerPickleSize) | pickle[4 bytes length, JSON header] | files
import fs from 'node:fs'
import path from 'node:path'

/**
 * Read and parse one archive's header.
 * @param archive - absolute path to the `.asar` file.
 * @returns the parsed file tree and the byte offset where file data starts.
 */
export function readHeader(archive) {
  const fd = fs.openSync(archive, 'r')
  try {
    const sizeBuf = Buffer.alloc(8)
    fs.readSync(fd, sizeBuf, 0, 8, null)
    const headerSize = sizeBuf.readUInt32LE(4)
    const headerBuf = Buffer.alloc(headerSize)
    fs.readSync(fd, headerBuf, 0, headerSize, null)
    const jsonSize = headerBuf.readUInt32LE(4)
    const json = headerBuf.toString('utf8', 8, 8 + jsonSize)
    return { header: JSON.parse(json), baseOffset: 8 + headerSize }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Visit every file entry of one tree node.
 * @param node - a directory node from the archive header.
 * @param base - path prefix accumulated so far.
 * @param visit - receives every file entry with its archive-relative path.
 */
function walk(node, base, visit) {
  if (node.files === undefined) return
  for (const [name, child] of Object.entries(node.files)) {
    const next = base === '' ? name : base + '/' + name
    if (child.files === undefined) visit(next, child)
    else walk(child, next, visit)
  }
}

/**
 * Extract the archive entries under the given prefixes.
 * @param archive - absolute path to the `.asar` file.
 * @param outDir - directory that receives the extracted paths.
 * @param prefixes - archive-relative path prefixes to extract.
 * @returns how many files were written.
 */
export function extract(archive, outDir, prefixes) {
  const { header, baseOffset } = readHeader(archive)
  const fd = fs.openSync(archive, 'r')
  const archiveSize = fs.fstatSync(fd).size
  let written = 0
  try {
    walk(header, '', (entryPath, entry) => {
      if (entry.size === undefined || entry.unpacked === true) return
      if (!prefixes.some((prefix) => entryPath === prefix || entryPath.startsWith(prefix + '/'))) return
      const start = baseOffset + Number(entry.offset)
      if (start + entry.size > archiveSize) return
      const dest = path.join(outDir, entryPath)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const buf = Buffer.alloc(entry.size)
      if (entry.size > 0) fs.readSync(fd, buf, 0, entry.size, start)
      fs.writeFileSync(dest, buf)
      written += 1
    })
  } finally {
    fs.closeSync(fd)
  }
  return written
}
