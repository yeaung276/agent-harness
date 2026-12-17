import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { Config } from '../../config.ts'
import type { Mount } from './deps-cache.ts'
import { type Log, createLog } from './log.ts'
import {
  addressRules,
  createNetworkController,
  DNS_PORT,
  type NetworkRules,
  SANDBOX_RESOLV_CONF,
} from './network-controller.ts'

const CGROUP_ROOT = '/sys/fs/cgroup'
const CGROUP_CONTROLLERS = ['memory', 'cpu', 'pids']
const WORKER_RESERVE_MB = 450
const ETC_FILES = [
  { source: join(tmpdir(), 'sandbox-resolv.conf'), target: '/etc/resolv.conf', content: SANDBOX_RESOLV_CONF },
  {
    source: join(tmpdir(), 'sandbox-passwd'),
    target: '/etc/passwd',
    content: 'root:x:0:0:root:/workspace/.home:/bin/bash\n',
  },
  { source: join(tmpdir(), 'sandbox-group'), target: '/etc/group', content: 'root:x:0:\n' },
]

export const SANDBOXES_CGROUP = 'sandboxes'

let etcFilesWritten: Promise<void[]> | undefined

export type SandboxOptions = {
  dir: string
  mounts?: Mount[]
  mode: 'bwrap' | 'none'
  memoryMaxMb: number
  cpuMax: number
  pidsMax: number
  command: string
  env: Record<string, string>
  network?: NetworkRules
  ports?: { inside: number; host: number }
  outboundPorts?: string
  readyTimeoutMs?: number
  joinPid?: number
  // 'log' (default) writes stdout and stderr to the log read by logs(); 'pipe' hands stdout back as the sandbox's stdout stream and drops stderr: nothing is logged, and logs() returns nothing
  stdout?: 'log' | 'pipe'
  log?: Log | null
}

export type SandboxStatus = 'starting' | 'running' | 'failed' | 'stopped'

export type Sandbox = Awaited<ReturnType<typeof createSandbox>>

export const createSandbox = async (
  cgroupPath: string,
  {
    dir,
    mounts = [],
    mode,
    memoryMaxMb,
    cpuMax,
    pidsMax,
    command,
    env,
    network,
    ports,
    outboundPorts,
    readyTimeoutMs,
    joinPid,
    stdout = 'log',
    log = stdout === 'log' ? createLog() : null,
  }: SandboxOptions
) => {
  let inUse = 0
  let lastUsedAt = Date.now()
  let status: SandboxStatus = ports ? 'starting' : 'running'
  const cgroup = join(CGROUP_ROOT, cgroupPath)
  // the workspace's cgroup outlives one sandbox, so a kill counts only when the count grew while this one ran
  const oomKills = () => {
    try {
      return Number(readFileSync(join(cgroup, 'memory.events'), 'utf8').match(/^oom_kill (\d+)$/m)?.[1] ?? 0)
    } catch {
      return 0
    }
  }
  const oomKillsAtStart = oomKills()
  if (mode === 'bwrap') {
    // written aside and renamed in, so a sandbox of another worker process that has one mounted never sees it half written
    etcFilesWritten ??= Promise.all(
      ETC_FILES.map(({ source, content }) =>
        writeFile(`${source}.${process.pid}`, content).then(() => rename(`${source}.${process.pid}`, source))
      )
    )
    await etcFilesWritten
  }
  const controller =
    mode === 'bwrap' && joinPid === undefined
      ? await createNetworkController(network ?? {}, async addresses => {
          const namespacePid = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8').split(' ')[0]
          await promisify(execFile)('nsenter', [
            '--target',
            namespacePid ?? '',
            '--user',
            '--net',
            '--preserve-credentials',
            '--',
            'nft',
            'add',
            'element',
            'inet',
            'sandbox',
            'allowed',
            `{ ${addresses.join(', ')} }`,
          ])
        })
      : null

  const namespace =
    joinPid === undefined
      ? [
          'pasta',
          '--config-net',
          '--quiet',
          '-4',
          '--dns',
          'none',
          '-t',
          ports ? `127.0.0.1/${ports.host}:${ports.inside}` : 'none',
          '-u',
          'none',
          '-T',
          `${DNS_PORT}:${controller?.tcpPort}`,
          ...(outboundPorts ? ['-T', outboundPorts] : []),
          '-U',
          `${DNS_PORT}:${controller?.udpPort}`,
          '--no-map-gw',
          '--host-lo-to-ns-lo',
          '--',
          'unshare',
          '--mount',
          '--propagation',
          'private',
          'bash',
          '-c',
          'set -e; mount -t proc proc /proc; printf "%s" "$1" | nft -f -; shift; ' +
            'for conf in /proc/sys/net/ipv6/conf/*/disable_ipv6; do case $conf in */all/* | */default/* | */lo/*) ;; ' +
            '*) echo 1 2>/dev/null >"$conf" || true ;; esac; done; ' +
            'for fd in /proc/$$/fd/*; do fd=${fd##*/}; if [ "$fd" -gt 2 ]; then exec {fd}>&-; fi; done; exec "$@"',
          'bash',
          'table inet sandbox { set allowed { type ipv4_addr; }; ' +
            'chain output { type filter hook output priority 0; policy drop; oifname "lo" accept; ip daddr @allowed accept; ' +
            addressRules(network ?? {})
              .map(rule => `ip daddr ${rule.cidr} ${rule.allow ? 'accept' : 'drop'}; `)
              .join('') +
            '}; }',
        ]
      : [
          'sh',
          '-c',
          'target=$1; shift; for try in $(seq 50); do ' +
            'ns=$(cat /proc/$target/task/$target/children 2>/dev/null); ns=${ns%% *}; ' +
            'net=$(readlink /proc/$ns/ns/net 2>/dev/null); comm=$(cat /proc/$ns/comm 2>/dev/null); ' +
            'if [ "$comm" = bwrap ] && [ -n "$net" ] && [ "$net" != "$(readlink /proc/self/ns/net)" ]; then ' +
            'exec nsenter --target "$ns" --user --net --preserve-credentials -- "$@"; fi; sleep 0.1; done; ' +
            'echo "the launched process has no network to join" >&2; exit 1',
          'sh',
          String(joinPid),
        ]

  const bwrap = [
    'bwrap',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--unshare-user',
    '--disable-userns',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--bind',
    dir,
    '/workspace',
    ...mounts.flatMap(({ source, target, readOnly }) => [
      readOnly ? '--ro-bind' : '--bind',
      source,
      resolve('/workspace', target),
    ]),
    '--chdir',
    '/workspace',
    ...[
      '/usr',
      '/bin',
      '/sbin',
      '/lib',
      '/lib64',
      '/opt',
      '/etc/alternatives',
      '/etc/ssl',
      '/etc/ca-certificates',
      '/etc/hosts',
      '/etc/fonts',
    ].flatMap(path => ['--ro-bind-try', path, path]),
    ...ETC_FILES.flatMap(({ source, target }) => ['--ro-bind', source, target]),
    '--ro-bind',
    cgroup,
    CGROUP_ROOT,
    '--tmpfs',
    process.cwd(),
    '--',
    'bash',
    '-c',
    command,
  ]

  // a logged command writes stdout and stderr to one pipe, so the log keeps them in the order written
  const merge = log ? 'exec 2>&1; ' : ''
  const args =
    mode === 'none'
      ? ['-c', merge + command]
      : [
          '-c',
          merge +
            'set -e; cg=$1; mkdir -p "$cg"; echo "$2" > "$cg/memory.max"; echo "$3" > "$cg/cpu.max"; ' +
            'echo "$4" > "$cg/pids.max"; [ ! -f "$cg/memory.swap.max" ] || echo 0 > "$cg/memory.swap.max"; ' +
            'echo $$ > "$cg/cgroup.procs"; shift 4; exec "$@"',
          'sh',
          cgroup,
          String(memoryMaxMb * 1024 * 1024),
          `${Math.round(cpuMax * 100_000)} 100000`,
          String(pidsMax),
          ...namespace,
          ...bwrap,
        ]

  const child = spawn('bash', args, {
    cwd: dir,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => ['PATH', 'LANG', 'LC_ALL', 'TZ'].includes(key))
      ),
      HOME: tmpdir(),
      ...env,
      ...(mode === 'none' && ports ? { PORT: String(ports.host) } : {}),
      ...(mode === 'none' ? { HOME: tmpdir() } : {}),
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  child.on('error', error => log?.write(`${error.message}\n`))
  if (log) child.stdout.setEncoding('utf8').on('data', log.write)

  const killTree = async (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => {
    if (child.pid === undefined) return

    // bwrap ignores SIGTERM and pasta's SIGKILL to it can be refused by AppArmor, so every process under the sandbox gets the signal itself
    const descendants = (pid: number): number[] => {
      try {
        const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8')
          .split(' ')
          .filter(Boolean)
          .map(Number)
        return children.flatMap(next => [next, ...descendants(next)])
      } catch {
        return []
      }
    }

    const group = -child.pid
    for (const pid of [group, ...descendants(child.pid)]) {
      try {
        process.kill(pid, signal)
      } catch {}
    }
    const timer = setTimeout(() => {
      try {
        process.kill(group, 'SIGKILL')
      } catch {}
    }, 5000)
    await finished
    clearTimeout(timer)
  }

  const readiness = new Promise<void>(resolve => {
    if (!ports) return resolve()

    const deadline = Date.now() + (readyTimeoutMs ?? Infinity)
    const check = async () => {
      const answered = await fetch(`http://127.0.0.1:${ports.host}/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(2000),
      }).then(
        () => true,
        () => false
      )
      if (answered && status === 'starting') status = 'running'
      if (status === 'starting' && Date.now() >= deadline) {
        status = 'failed'
        log?.write(`nothing answered on port ${ports.inside} within ${readyTimeoutMs! / 1000} s\n`)
        await killTree()
      }

      if (status === 'starting') setTimeout(check, 300)
      else resolve()
    }
    void check()
  })

  const finished = new Promise<number | null>(resolve =>
    child.once('close', (exitCode, signal) => {
      controller?.close()
      if (mode === 'bwrap' && oomKills() > oomKillsAtStart)
        log?.write(`out of memory: a process in this workspace was killed at its ${memoryMaxMb} MB limit\n`)
      if (status !== 'stopped') status = ports ? 'failed' : 'stopped'
      if (ports)
        log?.write(
          status === 'stopped'
            ? 'stopped\n'
            : exitCode === null
              ? `killed by ${signal}\n`
              : `exited with code ${exitCode}\n`
        )
      if (mode === 'bwrap') {
        void (async () => {
          for (let attempt = 0; attempt < 20; attempt++) {
            if (
              await rmdir(cgroup).then(
                () => true,
                error => error.code === 'ENOENT'
              )
            )
              return
            await Bun.sleep(100)
          }
        })()
      }
      resolve(exitCode)
    })
  )

  return {
    pid: child.pid ?? 0,

    port: (mode === 'none' ? ports?.host : ports?.inside) ?? null,

    hostPort: ports?.host ?? null,

    status: () => status,

    ready: async () => {
      await readiness
      if (status !== 'running') throw new Error(((await log?.tail(20, true)) ?? []).join('\n'))
    },

    exited: () => finished,

    stdout: log ? null : child.stdout,

    logs: async (tail: number, clean?: boolean) => (await log?.tail(tail, clean)) ?? [],

    deleteLogs: async () => {
      await log?.remove()
    },

    kill: async (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => {
      if (status === 'failed' || status === 'stopped') return
      status = 'stopped'
      await killTree(signal)
    },

    use: () => {
      inUse++
      lastUsedAt = Date.now()

      let released = false
      return () => {
        if (released) return
        released = true
        inUse--
        lastUsedAt = Date.now()
      }
    },

    isIdle: (idleMs: number) => inUse === 0 && Date.now() - lastUsedAt > idleMs,
  }
}

export const assertSandboxUsable = (config: Config) => {
  if (config.SANDBOX_MODE === 'none') {
    if (config.NODE_ENV !== 'production') return

    throw new Error(
      'SANDBOX_MODE=none is not allowed with NODE_ENV=production. ' +
        'Workspace code would run unconfined. Set SANDBOX_MODE=bwrap.'
    )
  }

  if (process.platform !== 'linux') throw new Error(`SANDBOX_MODE=bwrap needs Linux (got '${process.platform}').`)

  const missing = ['bwrap', 'pasta', 'nft', 'unshare', 'nsenter', 'bash'].filter(tool => !Bun.which(tool))
  if (missing.length > 0) throw new Error(`SANDBOX_MODE=bwrap needs ${missing.join(', ')} on PATH.`)

  let controllers: string[] = []
  try {
    controllers = readFileSync(join(CGROUP_ROOT, 'cgroup.controllers'), 'utf8').split(/\s+/)
  } catch {}
  const absent = CGROUP_CONTROLLERS.filter(controller => !controllers.includes(controller))
  if (absent.length > 0)
    throw new Error(`SANDBOX_MODE=bwrap needs cgroup v2 with ${absent.join(', ')} at ${CGROUP_ROOT}.`)

  for (const file of ['cgroup.procs', 'cgroup.subtree_control']) {
    try {
      accessSync(join(CGROUP_ROOT, file), constants.W_OK)
    } catch {
      throw new Error(`SANDBOX_MODE=bwrap needs ${CGROUP_ROOT} delegated to this user.`)
    }
  }

  const [low = 0, high = 0] = readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')
    .trim()
    .split(/\s+/)
    .map(Number)
  if (low <= config.SANDBOX_PORT_MAX && config.SANDBOX_PORT_MIN <= high) {
    throw new Error(
      `SANDBOX_MODE=bwrap needs SANDBOX_PORT_MIN..SANDBOX_PORT_MAX (${config.SANDBOX_PORT_MIN}-${config.SANDBOX_PORT_MAX}) ` +
        `outside net.ipv4.ip_local_port_range (${low}-${high}).`
    )
  }
}

export const setupCgroups = async (mode: 'bwrap' | 'none') => {
  if (mode === 'none') return

  await mkdir(join(CGROUP_ROOT, 'runner'), { recursive: true })

  for (let pass = 0; ; pass++) {
    const pids = (await readFile(join(CGROUP_ROOT, 'cgroup.procs'), 'utf8')).split('\n').filter(Boolean)
    if (pids.length === 0) break
    if (pass === 10) throw new Error(`could not move processes ${pids.join(', ')} out of ${CGROUP_ROOT}`)

    for (const pid of pids) {
      await writeFile(join(CGROUP_ROOT, 'runner', 'cgroup.procs'), pid).catch(() => {})
    }
  }

  const controllers = CGROUP_CONTROLLERS.map(controller => `+${controller}`).join(' ')
  await writeFile(join(CGROUP_ROOT, 'cgroup.subtree_control'), controllers)

  const sandboxes = join(CGROUP_ROOT, SANDBOXES_CGROUP)
  await mkdir(sandboxes, { recursive: true })
  await writeFile(join(sandboxes, 'cgroup.subtree_control'), controllers)
  // a pod without a memory limit, or the host's root cgroup that has no memory.max, leaves the sandboxes unlimited too
  const podMax = await readFile(join(CGROUP_ROOT, 'memory.max'), 'utf8').then(
    text => text.trim(),
    () => 'max'
  )
  if (podMax !== 'max')
    await writeFile(join(sandboxes, 'memory.max'), String(Number(podMax) - WORKER_RESERVE_MB * 1024 * 1024))
}
