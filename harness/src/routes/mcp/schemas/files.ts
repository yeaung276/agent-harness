import { z } from 'zod'

const Path = z.string().min(1).describe("Relative to the workspace root; it can't leave it")

export const ListFilesArgs = z.object({
  path: z.string().describe('A folder of the workspace').optional(),
  limit: z.int().min(1).default(1000),
})

export const ReadFileArgs = z.object({
  path: Path,
  offset: z.int().min(0).default(0),
  limit: z.int().min(1).default(2000),
})

export const WriteFileArgs = z.object({ path: Path, content: z.string() })

export const EditFileArgs = z.object({ path: Path, search: z.string().min(1), replace: z.string() })

export const DeleteFileArgs = z.object({ path: Path })
