import { execFile } from 'node:child_process'
import { access, chmod, cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, hostname, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify, styleText } from 'node:util'

import { detectBases, HELP } from './bases.ts'
import { checkConnection, type RunnerOptions } from './connection.ts'

export const CONFIG_FILE = 'runner.json'
const LOG_FILE = 'runner.log'
const NAME = 'code-harness-runner'
const LAUNCHD_LABEL = 'com.code-harness.runner'
const SYSTEMD_UNIT = `${NAME}.service`
const APP_DIR = 'app'
const PACKAGE_DIR = join(import.meta.dirname, '..')
const { version } = createRequire(import.meta.url)('../package.json') as { version: string }
const execFileAsync = promisify(execFile)

type Service = {
  file: (home: string) => string
  content: (command: string[], PATH: string, home: string) => string
  register: (file: string) => string[][]
  unregister: string[][]
  lines: (file: string, home: string) => [string, string][]
}

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const SERVICES: Partial<Record<NodeJS.Platform, Service>> = {
  darwin: {
    file: () => join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
    content: (command, PATH, home) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${command.map(arg => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(PATH)}</string>
    <key>CH_RUNNER_SERVICE</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(join(home, LOG_FILE))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(home, LOG_FILE))}</string>
</dict>
</plist>
`,
    register: file => [['launchctl', 'bootstrap', `gui/${process.getuid?.()}`, file]],
    unregister: [['launchctl', 'bootout', `gui/${process.getuid?.()}/${LAUNCHD_LABEL}`]],
    lines: (file, home) => [
      ['service', file],
      ['started', 'in the background; starts again at each login'],
      ['logs', join(home, LOG_FILE)],
    ],
  },
  linux: {
    file: () => join(homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT),
    content: (command, PATH) => `[Unit]
Description=Code-Harness runner

[Service]
ExecStart=${command.map(arg => `"${arg}"`).join(' ')}
Environment="PATH=${PATH}"
Environment=CH_RUNNER_SERVICE=1
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`,
    register: () => [
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT],
    ],
    unregister: [['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT]],
    lines: file => [
      ['service', file],
      ['started', 'in the background; starts again at each login'],
      ['', `to start at boot without logging in, run: loginctl enable-linger ${userInfo().username}`],
      ['logs', `journalctl --user -u ${NAME} -f`],
    ],
  },
  win32: {
    file: home => join(home, 'runner.cmd'),
    content: (command, PATH, home) =>
      [
        '@echo off',
        `set "PATH=${PATH}"`,
        'set CH_RUNNER_SERVICE=1',
        `${command.map(arg => `"${arg}"`).join(' ')} >> "${join(home, LOG_FILE)}" 2>&1`,
        '',
      ].join('\r\n'),
    register: file => [
      ['schtasks', '/create', '/tn', NAME, '/sc', 'onlogon', '/tr', `"${file}"`, '/f'],
      ['schtasks', '/run', '/tn', NAME],
    ],
    unregister: [
      ['schtasks', '/end', '/tn', NAME],
      ['schtasks', '/delete', '/tn', NAME, '/f'],
    ],
    lines: (_file, home) => [
      ['service', `Task Scheduler task ${NAME}`],
      ['started', 'in the background; starts again at each logon'],
      ['logs', join(home, LOG_FILE)],
    ],
  },
}

const show = (label: string, value: string) => console.log(`${styleText('dim', label.padEnd(9))}${value}`)

const exec = (command: string[]): Promise<{ code?: number | string; stderr: string }> =>
  execFileAsync(command[0]!, command.slice(1)).then(
    () => ({ code: 0, stderr: '' }),
    (err: { code?: number | string; stderr?: string }) => ({ code: err.code, stderr: String(err.stderr ?? '').trim() })
  )

const removeService = async (service: Service, file: string) => {
  const existed = await access(file).then(
    () => true,
    () => false
  )
  for (const command of service.unregister) await exec(command)
  await rm(file, { force: true })
  return existed
}

const serviceOf = () => {
  const service = SERVICES[process.platform]
  if (!service) throw new Error(`The runner installs on macOS, Linux and Windows, not ${process.platform}`)
  return service
}

export const install = async (options: RunnerOptions) => {
  const service = serviceOf()
  const home = resolve(options.home)

  const bases = await detectBases(options.bases, options.models)
  console.log(`${styleText('bold', NAME)} ${version}`)
  show('server', options.server)
  show('host', `${hostname()} (${process.platform}-${process.arch})`)
  show('slots', String(options.slots))
  show('home', home)
  for (const { base, version, ready, reason, models } of bases) {
    const name = styleText('bold', base.padEnd(12))
    if (ready)
      console.log(
        `${name} ${version}  ${styleText('green', 'ready')}  ${styleText('dim', 'models:')} ${models.map(m => m.id).join(', ') || 'none given'}`
      )
    else
      console.log(
        `${name} ${styleText('red', `not ready: ${reason}`)}\n${' '.repeat(13)}${styleText('yellow', HELP[base]!)}`
      )
  }
  if (!bases.some(base => base.ready)) throw new Error('No base is ready to run turns; nothing installed')

  const file = service.file(home)
  await removeService(service, file)
  const name = await checkConnection(options, bases).catch(err => {
    throw new Error(`${err.message}; nothing installed`)
  })
  console.log(styleText('green', `connected to ${options.server} as ${name}`))

  const config = join(home, CONFIG_FILE)
  await mkdir(home, { recursive: true })
  await writeFile(
    config,
    JSON.stringify(
      {
        server: options.server,
        token: options.token,
        slots: options.slots,
        bases: options.bases,
        models: options.models,
      },
      null,
      2
    ),
    { mode: 0o600 }
  )
  await chmod(config, 0o600)
  show('saved', config)

  const app = join(home, APP_DIR)
  await rm(app, { recursive: true, force: true })
  await cp(join(PACKAGE_DIR, 'dist'), join(app, 'dist'), { recursive: true })
  await cp(join(PACKAGE_DIR, 'package.json'), join(app, 'package.json'))
  show('copied', app)

  await mkdir(dirname(file), { recursive: true })
  await writeFile(
    file,
    service.content([process.execPath, join(app, 'dist', 'index.js'), '--home', home], process.env.PATH ?? '', home)
  )
  for (const command of service.register(file)) {
    const { code, stderr } = await exec(command)
    if (code !== 0) throw new Error(`${command.join(' ')} exited ${code}: ${stderr}`)
  }
  for (const [label, value] of service.lines(file, home)) show(label, value)
}

export const uninstall = async (options: { home: string }) => {
  const service = serviceOf()
  const home = resolve(options.home)
  const file = service.file(home)
  const config = join(home, CONFIG_FILE)
  const app = join(home, APP_DIR)

  const hadService = await removeService(service, file)
  const hadConfig = await access(config).then(
    () => true,
    () => false
  )
  const hadApp = await access(app).then(
    () => true,
    () => false
  )
  await rm(config, { force: true })
  await rm(app, { recursive: true, force: true })

  if (!hadService && !hadConfig && !hadApp) return console.log('No runner is installed')
  if (hadService) {
    show('stopped', 'the runner')
    show('removed', file)
  }
  if (hadConfig) show('removed', config)
  if (hadApp) show('removed', app)
}
