import { randomBytes } from 'node:crypto'

import type { runners, uhpHarnesses } from '../../../db/schema.ts'
import { UhpError } from '../../http-error.ts'
import { encrypt } from '../../workspaces/crypto.ts'

const ID_PREFIX = 'chrn_'
const FIELDS = new Set([
  'id',
  'object',
  'name',
  'base',
  'baseLabel',
  'runnerGroup',
  'defaultModel',
  'default_model',
  'systemPrompt',
  'mcpServers',
  'skills',
  'plugins',
  'disabledTools',
  'maxStep',
  'timeoutSeconds',
  'createdAt',
])
const NOT_IN_MCP_NAME = /[^A-Za-z0-9_]+/g
const NOT_IN_SKILL_FOLDER = /[^A-Za-z0-9_-]+/g
const SANDBOX_PATH = /\/mcp\/sandboxes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

export const BASE_LABELS: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }

type Row = typeof uhpHarnesses.$inferSelect

export type McpServerInput = Omit<Row['mcpServers'][number], 'url'> & { url?: string }

export const newHarnessId = () => ID_PREFIX + randomBytes(16).toString('hex')

export const invalid = (param: string, message: string) => new UhpError(422, 'invalid_input', message, param)

export const notFound = (id: string) => new UhpError(404, 'harness_not_found', `No harness with id '${id}'.`)

// this server's MCP endpoint of a workspace's sandbox
export const sandboxUrlOf = (publicUrl: string, workspaceId: string) =>
  `${publicUrl.replace(/\/+$/, '')}/mcp/sandboxes/${workspaceId}`

export const isHostedSandbox = (server: McpServerInput) => server.name === 'sandbox'

export const sandboxWorkspaceOf = (url: string) => URL.parse(url)?.pathname.match(SANDBOX_PATH)?.[1]

export const assertHarnessFields = (body: object) => {
  const field = Object.keys(body).find(key => !FIELDS.has(key))
  if (field) throw invalid(field, `A harness has no field '${field}'.`)
}

export const assertBase = (base: string) => {
  if (!(base in BASE_LABELS)) throw new UhpError(422, 'unsupported_base', `This server has no base '${base}'.`, 'base')
}

export const assertNoPlugins = (plugins: unknown[] | undefined) => {
  if (plugins?.length) throw invalid('plugins', 'This server does not install plugins.')
}

// two servers the agent sees under one name, SSE on codex, and a server other than sandbox without a url
export const assertMcpServers = (mcpServers: McpServerInput[], base: string) => {
  const serverNames = new Set<string>()
  for (const [i, server] of mcpServers.entries()) {
    const cliName = server.name.replace(NOT_IN_MCP_NAME, '_').replace(/^_+|_+$/g, '') || 'mcp'
    if (serverNames.has(cliName))
      throw invalid(
        `mcpServers.${i}.name`,
        `'${server.name}' is the same server as another to the agent: '${cliName}'.`
      )
    serverNames.add(cliName)
    if (server.transport === 'sse' && base === 'codex')
      throw new UhpError(
        422,
        'unsupported_transport',
        'Codex runs MCP servers over streamable HTTP, not SSE.',
        `mcpServers.${i}.transport`,
        { transport: 'sse', base: 'codex' }
      )
    if (server.url === undefined && server.name !== 'sandbox')
      throw invalid(`mcpServers.${i}.url`, `MCP server '${server.name}' needs a url.`)
    if (server.url !== undefined && isHostedSandbox(server) && !sandboxWorkspaceOf(server.url))
      throw invalid(`mcpServers.${i}.url`, "The sandbox's url is <server>/mcp/sandboxes/<workspace id>.")
  }
}

// two skills in one folder, a skill without SKILL.md, and a bad skill file
export const assertSkills = (skills: Row['skills']) => {
  const skillFolders = new Set<string>()
  for (const [i, skill] of skills.entries()) {
    const folder = skill.name.replace(NOT_IN_SKILL_FOLDER, '-').replace(/^[-_]+|[-_]+$/g, '') || 'skill'
    if (skillFolders.has(folder))
      throw invalid(`skills.${i}.name`, `'${skill.name}' would share the folder '${folder}' with another skill.`)
    skillFolders.add(folder)
    if (!skill.files.some(file => file.path === 'SKILL.md'))
      throw invalid(`skills.${i}.files`, `Skill '${skill.name}' has no SKILL.md.`)
    skill.files.forEach((file, j) => {
      if (file.path.split('/').some(part => part === '' || part === '.' || part === '..'))
        throw invalid(`skills.${i}.files.${j}.path`, "A skill file's path is relative and stays in the skill's folder.")
      if ((file.content === undefined) === (file.content_b64 === undefined))
        throw invalid(`skills.${i}.files.${j}`, 'A skill file has either content or content_b64.')
    })
  }
}

// a model no runner of the group offers for the base
export const assertModelOffered = (
  group: Pick<typeof runners.$inferSelect, 'bases'>[],
  { base, runnerGroup, model }: { base: string; runnerGroup: string; model: string }
) => {
  const offered = group.some(runner =>
    runner.bases.some(entry => entry.base === base && entry.models.some(each => each.id === model))
  )
  if (!offered)
    throw new UhpError(
      422,
      'model_not_available',
      `No runner in group '${runnerGroup}' offers '${model}' for ${base}.`,
      'defaultModel'
    )
}

// each MCP header value and auth, encrypted with DATA_ENCRYPTION_KEY
export const encryptMcpServers = (mcpServers: McpServerInput[], dataEncryptionKey: string) =>
  mcpServers.map(server => ({
    ...server,
    headers:
      server.headers &&
      Object.fromEntries(
        Object.entries(server.headers).map(([key, value]) => [key, encrypt(dataEncryptionKey, value)])
      ),
    auth: server.auth && encrypt(dataEncryptionKey, server.auth),
  }))
