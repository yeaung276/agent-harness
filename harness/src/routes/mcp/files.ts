import type { FastifyInstance } from 'fastify'
import type { z } from 'zod'

import { HttpError } from '../../services/http-error.ts'
import { isBinary } from '../../services/workspaces/files.ts'
import { DeleteFileArgs, EditFileArgs, ListFilesArgs, ReadFileArgs, WriteFileArgs } from './schemas/files.ts'
import { toolResult } from './utils/tool-result.utils.ts'

const LINE_MAX_CHARS = 2000

// a workspace's file tools, as the API's file routes
export const files = (app: FastifyInstance) => ({
  list_files: {
    description:
      'List the files of the workspace, one path per line, under path (the workspace root by default), at most limit of them; the last line then says how many more there are.',
    input: ListFilesArgs,
    run: toolResult(async (id: string, { path, limit }: z.infer<typeof ListFilesArgs>) => {
      const paths = await app.services.workspaces.tree(id, path ?? '', { secrets: true, recursive: true })
      if (paths.length <= limit) return paths.join('\n')
      return [...paths.slice(0, limit), `… ${paths.length - limit} more; list a folder with path, or raise limit`].join(
        '\n'
      )
    }),
  },

  read_file: {
    description:
      "Read a text file of the workspace as numbered lines, from line offset (0 is the first) for limit lines. The last line gives the file's line count, and the offset to read on from when lines are left.",
    input: ReadFileArgs,
    run: toolResult(async (id: string, { path, offset, limit }: z.infer<typeof ReadFileArgs>) => {
      const bytes = await app.services.workspaces.readFile(id, path)
      if (isBinary(bytes)) throw new HttpError(400, `${path} is binary`)

      const lines = bytes.toString().split('\n')
      if (lines.at(-1) === '') lines.pop()
      const end = Math.min(offset + limit, lines.length)
      return [
        ...lines
          .slice(offset, end)
          .map(
            (line, i) =>
              `${offset + i + 1}\t${line.length > LINE_MAX_CHARS ? `${line.slice(0, LINE_MAX_CHARS)}… [truncated]` : line}`
          ),
        end < lines.length
          ? `(lines ${offset + 1}–${end} of ${lines.length}; read on with offset ${end})`
          : `(${lines.length} ${lines.length === 1 ? 'line' : 'lines'})`,
      ].join('\n')
    }),
  },

  write_file: {
    description: 'Write content to a file of the workspace, replacing it. Missing folders are made.',
    input: WriteFileArgs,
    run: toolResult(async (id: string, { path, content }: z.infer<typeof WriteFileArgs>) => {
      await app.services.workspaces.writeFile(id, path, content)
      return `Wrote ${Buffer.byteLength(content)} bytes to ${path}`
    }),
  },

  edit_file: {
    description:
      'Replace search with replace in a file of the workspace. search must occur exactly once; the error says how often it occurs otherwise.',
    input: EditFileArgs,
    run: toolResult(async (id: string, { path, search, replace }: z.infer<typeof EditFileArgs>) => {
      await app.services.workspaces.editFile(id, path, search, replace)
      return 'Done'
    }),
  },

  delete_file: {
    description: 'Delete a file of the workspace.',
    input: DeleteFileArgs,
    run: toolResult(async (id: string, { path }: z.infer<typeof DeleteFileArgs>) => {
      await app.services.workspaces.deleteFile(id, path)
      return 'Done'
    }),
  },
})
