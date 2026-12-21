export * as ClaudeAccounts from "./accounts"

import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { access, chmod, constants, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import os, { EOL } from "node:os"
import path from "node:path"
import { selfCommand } from "../../util/process"
import type { ClaudePermissionModes } from "../commands"

export type PermissionMode = (typeof ClaudePermissionModes)[number]

export interface Options {
  readonly root?: string
  readonly stateDir?: string
  readonly only?: readonly string[]
  readonly basePort?: number
  readonly binary?: string
  readonly permissionMode?: PermissionMode
}

export interface Result {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

// Everything that reads the machine or changes it outside the files this module writes, so tests can stand in for it.
export interface Host {
  /** The login user's home, from `os.userInfo()`: a Claude Code session may run with `HOME` pointed elsewhere. */
  readonly home: string
  readonly user: string
  readonly uid: number
  readonly platform: NodeJS.Platform
  /** `PATH` of the shell that runs the command. */
  readonly path: string
  /** How this CLI runs itself: the compiled binary, or the runtime and the entry point. */
  readonly command: readonly string[]
  readonly run: (command: readonly string[]) => Promise<Result>
  readonly portFree: (port: number) => Promise<boolean>
  readonly lanAddress: () => string
  readonly sleep: (ms: number) => Promise<void>
  readonly print: (line: string) => void
  readonly warn: (line: string) => void
}

export interface Folder {
  readonly label: string
  /** The folder as found under the root, before symlinks are resolved. */
  readonly found: string
  /** `fs.realpath` of the folder: the exact `CLAUDE_CONFIG_DIR`, since macOS keys the Keychain login to it. */
  readonly dir: string
  readonly email?: string
  readonly accountUuid?: string
  readonly loggedIn: boolean
}

export interface Service {
  readonly label: string
  readonly name: string
  readonly file: string
  readonly port: number
  readonly arguments: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly data: string
  readonly state: string
  readonly log: string
}

export const DEFAULT_BASE_PORT = 7421
const LABEL = /^[A-Za-z0-9._-]+$/
// The password is read from its file when the service starts, so it is never written into the plist or the unit.
const WRAPPER = 'OPENCODE_PASSWORD="$(cat "$0")" || exit 1; export OPENCODE_PASSWORD; exec "$@"'

export function host(): Host {
  const info = os.userInfo()
  return {
    home: info.homedir,
    user: info.username,
    uid: info.uid,
    platform: process.platform,
    path: process.env.PATH ?? "",
    command: selfCommand(),
    run: async (command) => {
      const child = Bun.spawn([...command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { code, stdout, stderr }
    },
    portFree: (port) =>
      new Promise((resolve) => {
        const server = createServer()
        server.once("error", () => resolve(false))
        server.listen(port, "0.0.0.0", () => server.close(() => resolve(true)))
      }),
    lanAddress: () => lanAddress(os.networkInterfaces()),
    sleep: (ms) => Bun.sleep(ms),
    print: (line) => process.stdout.write(line + EOL),
    warn: (line) => process.stderr.write(line + EOL),
  }
}

/**
 * The address other machines on the LAN reach: `en0`'s IPv4 address on macOS, else the first external IPv4 that is not
 * link-local (a Mac on a wired adapter has its LAN address on another `en<n>`, beside a self-assigned 169.254 one).
 */
export function lanAddress(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>) {
  const external = (name: string) =>
    (interfaces[name] ?? []).find(
      (entry) => entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254."),
    )?.address
  return (
    external("en0") ??
    Object.keys(interfaces)
      .map(external)
      .find((address) => address !== undefined) ??
    "127.0.0.1"
  )
}

export function stateDir(options: Options, home: string) {
  return options.stateDir === undefined
    ? path.join(home, ".config", "opencode-claude-accounts")
    : path.resolve(options.stateDir)
}

// launchd and systemd start a job outside the directory the command ran in, so every path the options name is made
// absolute before it reaches a plist, a unit or the state they read.
function absolute(options: Options): Options {
  return {
    ...options,
    ...(options.root === undefined ? {} : { root: path.resolve(options.root) }),
    ...(options.stateDir === undefined ? {} : { stateDir: path.resolve(options.stateDir) }),
    ...(options.binary === undefined ? {} : { binary: path.resolve(options.binary) }),
  }
}

// A job that cannot start would be restarted in a loop by KeepAlive while install reported it installed.
async function executable(file: string) {
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile()) throw new Error(`--binary is not a file: ${file}`)
  await access(file, constants.X_OK).catch(() => {
    throw new Error(`--binary is not executable: ${file}`)
  })
}

/** Each `.claude` and `.claude-*` directory under `root`, with its label, canonical path and login. */
export async function discover(root: string, home: string): Promise<Folder[]> {
  // Only the home's `.claude` is Claude Code's unnamed default; under another root it is a folder like any other.
  const atHome = path.resolve(root) === path.resolve(home)
  const names = (await readdir(root))
    .filter((name) => name === ".claude" || (name.startsWith(".claude-") && LABEL.test(name.slice(".claude-".length))))
    // `.claude` is labelled `default`, so `.claude-default` would take over its service, port and data.
    .filter((name) => name !== ".claude-default")
    .sort()
  const folders = await Promise.all(
    names.map(async (name) => {
      const found = path.join(root, name)
      if (
        !(await stat(found).then(
          (info) => info.isDirectory(),
          () => false,
        ))
      )
        return []
      const dir = await realpath(found)
      // The default folder keeps its login in the home's `.claude.json`; every other folder keeps it inside itself.
      const login = await readFile(
        name === ".claude" && atHome ? path.join(home, ".claude.json") : path.join(dir, ".claude.json"),
        "utf8",
      )
        .then((text) => JSON.parse(text) as { oauthAccount?: { emailAddress?: string; accountUuid?: string } })
        .catch(() => undefined)
      const account = login?.oauthAccount
      return [
        {
          label: name === ".claude" ? "default" : name.slice(".claude-".length),
          found,
          dir,
          email: account?.emailAddress,
          accountUuid: account?.accountUuid,
          loggedIn: typeof account === "object" && account !== null,
        },
      ]
    }),
  )
  return folders.flat()
}

export async function readPorts(state: string): Promise<Record<string, number>> {
  return readFile(path.join(state, "ports.json"), "utf8")
    .then((text) => JSON.parse(text) as Record<string, number>)
    .catch(() => ({}))
}

/** Keeps each folder's recorded port and gives a new one the lowest free port at or above `base`. */
export async function assignPorts(
  state: string,
  dirs: readonly string[],
  base: number,
  portFree: (port: number) => Promise<boolean>,
) {
  const ports = await readPorts(state)
  for (const dir of dirs) {
    if (ports[dir] !== undefined) continue
    const used = new Set(Object.values(ports))
    // A recursive search keeps the candidate a constant; the range is small.
    const free = async (port: number): Promise<number> => {
      if (port > 65_535) throw new Error(`No free port at or above ${base}`)
      return !used.has(port) && (await portFree(port)) ? port : free(port + 1)
    }
    ports[dir] = await free(base)
  }
  await mkdir(state, { recursive: true, mode: 0o700 })
  await writeFile(path.join(state, "ports.json"), JSON.stringify(ports, null, 2) + "\n")
  return ports
}

/** The shared server password's file, created once with mode 0600. */
export async function ensurePassword(state: string) {
  const file = path.join(state, "password")
  const existing = await readFile(file, "utf8").catch(() => "")
  await mkdir(state, { recursive: true, mode: 0o700 })
  if (!existing.trim()) await writeFile(file, randomBytes(24).toString("base64url"), { mode: 0o600 })
  await chmod(file, 0o600)
  return file
}

/** The first executable called `name` on `searchPath`, as found there (a symlink stays one, so updates apply). */
export async function which(name: string, searchPath: string) {
  const candidates = searchPath
    .split(path.delimiter)
    .filter((dir) => dir !== "")
    .map((dir) => path.join(dir, name))
  const found = await Promise.all(
    candidates.map((file) =>
      access(file, constants.X_OK).then(
        () => stat(file).then((info) => info.isFile()),
        () => false,
      ),
    ),
  )
  return candidates.find((_, index) => found[index])
}

export function configContent(dir: string, permissionMode: PermissionMode) {
  return JSON.stringify({
    providers: { "claude-agent": { settings: { configDir: dir, harness: "native", permissionMode } } },
  })
}

export function service(input: {
  readonly host: Host
  readonly folder: Folder
  readonly port: number
  readonly passwordFile: string
  readonly claudePath: string
  readonly binary?: string
  readonly permissionMode: PermissionMode
}): Service {
  const home = input.host.home
  const label = input.folder.label
  const data = path.join(home, ".local", "share", `opencode-claude-${label}`)
  const state = path.join(home, ".local", "state", `opencode-claude-${label}`)
  const command = input.binary ? [input.binary] : input.host.command
  const darwin = input.host.platform === "darwin"
  return {
    label,
    name: darwin ? `app.opencode.claude.${label}` : `opencode-claude-${label}.service`,
    file: darwin
      ? path.join(home, "Library", "LaunchAgents", `app.opencode.claude.${label}.plist`)
      : path.join(home, ".config", "systemd", "user", `opencode-claude-${label}.service`),
    port: input.port,
    arguments: [
      "/bin/sh",
      "-c",
      WRAPPER,
      input.passwordFile,
      ...command,
      "serve",
      "--print-logs",
      "--hostname",
      "0.0.0.0",
      "--port",
      String(input.port),
    ],
    // Run from source, Bun reads the CLI package's bunfig.toml from the working directory.
    cwd: command.length > 1 ? packageDir(command[command.length - 1]) : home,
    env: {
      PATH: input.host.path,
      OPENCODE_CLAUDE_PATH: input.claudePath,
      XDG_DATA_HOME: data,
      XDG_STATE_HOME: state,
      // The default folder is named as found, not resolved: Claude Code runs it unnamed, with its login in
      // `~/.claude.json`, only when the configured folder is exactly `~/.claude`.
      OPENCODE_CONFIG_CONTENT: configContent(
        input.folder.label === "default" ? input.folder.found : input.folder.dir,
        input.permissionMode,
      ),
    },
    data,
    state,
    log: path.join(state, "serve.log"),
  }
}

function packageDir(entry: string): string {
  const parent = path.dirname(entry)
  if (existsSync(path.join(parent, "package.json")) || parent === entry) return parent
  return packageDir(parent)
}

function xml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

export function plist(service: Service) {
  const string = (value: string) => `<string>${xml(value)}</string>`
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  ${string(service.name)}`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...service.arguments.map((arg) => `    ${string(arg)}`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...Object.entries(service.env).flatMap(([key, value]) => [`    <key>${xml(key)}</key>`, `    ${string(value)}`]),
    "  </dict>",
    "  <key>WorkingDirectory</key>",
    `  ${string(service.cwd)}`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  ${string(service.log)}`,
    "  <key>StandardErrorPath</key>",
    `  ${string(service.log)}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}

// systemd unit quoting: C escapes inside double quotes, `%%` for a literal `%` (specifiers), and `$$` for a literal
// `$` in a command line (variable expansion).
function quote(text: string, command: boolean) {
  const escaped = text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")
  return `"${command ? escaped.replaceAll("$", "$$$$") : escaped}"`
}

export function unit(service: Service) {
  return [
    "[Unit]",
    `Description=OpenCode server for the Claude account ${service.label}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...Object.entries(service.env).map(([key, value]) => `Environment=${quote(`${key}=${value}`, false)}`),
    `WorkingDirectory=${quote(service.cwd, false)}`,
    `ExecStart=${service.arguments.map((arg) => quote(arg, true)).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=5",
    `StandardOutput=append:${service.log.replaceAll("%", "%%")}`,
    `StandardError=append:${service.log.replaceAll("%", "%%")}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")
}

async function select(folders: readonly Folder[], only: readonly string[]) {
  if (only.length === 0) return folders
  const dirs = await Promise.all(
    only.map((dir) =>
      realpath(dir).catch(() => {
        throw new Error(`Account folder not found: ${dir}`)
      }),
    ),
  )
  const missing = only.filter((_, index) => !folders.some((folder) => folder.dir === dirs[index]))
  if (missing.length > 0) throw new Error(`Not a .claude or .claude-* folder under the root: ${missing.join(", ")}`)
  return folders.filter((folder) => dirs.includes(folder.dir))
}

function supported(host: Host) {
  if (host.platform !== "darwin" && host.platform !== "linux")
    throw new Error("Claude account servers run on macOS (launchd) and Linux (systemd) only")
}

async function check(host: Host, command: readonly string[]) {
  const result = await host.run(command)
  if (result.code !== 0) throw new Error(`${command.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`)
  return result
}

// `bootout` returns before launchd has finished removing the old job, and bootstrap fails until it has. A server with
// live sessions takes seconds to stop, and launchd waits up to its 20 second exit timeout before killing it.
const BOOTSTRAP_RETRY_MS = 500
const BOOTSTRAP_ATTEMPTS = 60

async function bootstrap(host: Host, service: Service, attempt = 1): Promise<void> {
  const result = await host.run(["launchctl", "bootstrap", `gui/${host.uid}`, service.file])
  if (result.code === 0) return
  if (attempt >= BOOTSTRAP_ATTEMPTS)
    throw new Error(`launchctl bootstrap failed: ${(result.stderr || result.stdout).trim()}`)
  await host.sleep(BOOTSTRAP_RETRY_MS)
  return bootstrap(host, service, attempt + 1)
}

export async function install(asked: Options, host: Host) {
  supported(host)
  const options = absolute(asked)
  if (options.binary !== undefined) await executable(options.binary)
  const state = stateDir(options, host.home)
  const permissionMode = options.permissionMode ?? "bypassPermissions"
  const selected = await select(await discover(options.root ?? host.home, host.home), options.only ?? [])
  selected
    .filter((folder) => !folder.loggedIn)
    .forEach((folder) => host.print(`skipped ${folder.label} (${folder.dir}): logged out`))
  // Two names for one folder would share its port and login; the first label wins.
  const installable = selected
    .filter((folder) => folder.loggedIn)
    .filter((folder, index, all) => all.findIndex((other) => other.dir === folder.dir) === index)
  if (installable.length === 0) {
    host.print("No logged-in Claude account folder to install")
    return
  }
  const claudePath = await which("claude", host.path)
  if (!claudePath) throw new Error("claude was not found on PATH; install Claude Code or add its directory to PATH")
  const passwordFile = await ensurePassword(state)
  const ports = await assignPorts(
    state,
    installable.map((folder) => folder.dir),
    options.basePort ?? DEFAULT_BASE_PORT,
    host.portFree,
  )
  const services = installable.map((folder) =>
    service({
      host,
      folder,
      port: ports[folder.dir],
      passwordFile,
      claudePath,
      binary: options.binary,
      permissionMode,
    }),
  )
  for (const item of services) {
    await mkdir(item.data, { recursive: true })
    await mkdir(item.state, { recursive: true })
    await mkdir(path.dirname(item.file), { recursive: true })
    await writeFile(item.file, host.platform === "darwin" ? plist(item) : unit(item))
  }
  if (host.platform === "darwin") {
    for (const item of services) {
      await host.run(["launchctl", "bootout", `gui/${host.uid}/${item.name}`])
      await check(host, ["launchctl", "enable", `gui/${host.uid}/${item.name}`])
      await bootstrap(host, item)
    }
    // LaunchAgents run only while the user is logged in, and Claude Code's login lives in the login Keychain.
    const auto = await host.run(["defaults", "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"])
    if (auto.code !== 0 || !auto.stdout.trim())
      host.warn(
        "Warning: automatic login is off, so after a reboot these servers start only once someone logs in to this Mac",
      )
  } else {
    // Lingering starts user units at boot and keeps them running after logout.
    await check(host, ["loginctl", "enable-linger", host.user])
    await check(host, ["systemctl", "--user", "daemon-reload"])
    for (const item of services) {
      await check(host, ["systemctl", "--user", "enable", item.name])
      await check(host, ["systemctl", "--user", "restart", item.name])
    }
  }
  const address = host.lanAddress()
  installable.forEach((folder, index) =>
    host.print(
      `installed ${folder.label} (${folder.email ?? "unknown account"}, ${folder.dir}) on port ${services[index].port}: http://${address}:${services[index].port}`,
    ),
  )
  host.print(`Server user: opencode, password in ${passwordFile}`)
}

async function serviceState(host: Host, item: Service) {
  if (!existsSync(item.file)) return "not installed"
  if (host.platform === "darwin") {
    const result = await host.run(["launchctl", "print", `gui/${host.uid}/${item.name}`])
    if (result.code !== 0) return "not loaded"
    return result.stdout.match(/^\s*state = (.+)$/m)?.[1].trim() ?? "loaded"
  }
  return (await host.run(["systemctl", "--user", "is-active", item.name])).stdout.trim() || "unknown"
}

export async function list(asked: Options, host: Host) {
  supported(host)
  const options = absolute(asked)
  const folders = await discover(options.root ?? host.home, host.home)
  const ports = await readPorts(stateDir(options, host.home))
  const address = host.lanAddress()
  const rows = await Promise.all(
    folders.map(async (folder) => {
      const port = ports[folder.dir]
      const item = service({
        host,
        folder,
        port: port ?? 0,
        passwordFile: "",
        claudePath: "",
        permissionMode: "bypassPermissions",
      })
      const installed = await serviceState(host, item)
      return [
        folder.label,
        folder.email ?? "logged out",
        folder.dir,
        port === undefined ? "-" : String(port),
        !folder.loggedIn && installed === "not installed" ? "skipped (logged out)" : installed,
        port === undefined ? "-" : `http://${address}:${port}`,
      ]
    }),
  )
  if (rows.length === 0) {
    host.print(`No .claude or .claude-* folder under ${options.root ?? host.home}`)
    return
  }
  const table = [["LABEL", "EMAIL", "FOLDER", "PORT", "STATE", "URL"], ...rows]
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)))
  table.forEach((row) =>
    host.print(
      row
        .map((cell, column) => cell.padEnd(widths[column]))
        .join("  ")
        .trimEnd(),
    ),
  )
}

/** The account folder a service file serves: `configDir` in its `OPENCODE_CONFIG_CONTENT`. */
export function servedFolder(text: string, platform: NodeJS.Platform) {
  const raw =
    platform === "darwin"
      ? text
          .match(/<key>OPENCODE_CONFIG_CONTENT<\/key>\s*<string>([^<]*)<\/string>/)?.[1]
          ?.replaceAll("&quot;", '"')
          .replaceAll("&apos;", "'")
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&")
      : text
          .match(/^Environment="OPENCODE_CONFIG_CONTENT=(.*)"$/m)?.[1]
          ?.replace(/\\(.)/g, "$1")
          .replaceAll("%%", "%")
  if (raw === undefined) return undefined
  try {
    const dir = (JSON.parse(raw) as { providers?: { "claude-agent"?: { settings?: { configDir?: unknown } } } })
      .providers?.["claude-agent"]?.settings?.configDir
    return typeof dir === "string" ? dir : undefined
  } catch {
    return undefined
  }
}

/** Installed services whose account folder is gone (deleted or renamed): no folder under any root names them now. */
async function orphans(host: Host) {
  const darwin = host.platform === "darwin"
  const dir = darwin
    ? path.join(host.home, "Library", "LaunchAgents")
    : path.join(host.home, ".config", "systemd", "user")
  const pattern = darwin ? /^app\.opencode\.claude\.(.+)\.plist$/ : /^opencode-claude-(.+)\.service$/
  const names = await readdir(dir).catch(() => [] as string[])
  const found = await Promise.all(
    names.map(async (name) => {
      const label = name.match(pattern)?.[1]
      if (label === undefined || !LABEL.test(label)) return []
      const folder = servedFolder(await readFile(path.join(dir, name), "utf8").catch(() => ""), host.platform)
      if (folder === undefined || existsSync(folder)) return []
      return [{ label, found: folder, dir: folder, loggedIn: false } satisfies Folder]
    }),
  )
  return found.flat()
}

// A folder named on the command line that no longer exists matches a gone folder's service by its path or its label.
function namesGone(dir: string, folder: Folder) {
  const name = path.basename(dir)
  const label = name === ".claude" ? "default" : name.startsWith(".claude-") ? name.slice(".claude-".length) : undefined
  return folder.dir === path.resolve(dir) || folder.label === label
}

export async function uninstall(asked: Options, host: Host) {
  supported(host)
  const options = absolute(asked)
  const state = stateDir(options, host.home)
  const only = options.only ?? []
  const gone = await orphans(host)
  const present = await Promise.all(
    only.map((dir) =>
      realpath(dir).then(
        () => true,
        () => false,
      ),
    ),
  )
  const missing = only.filter((_, index) => !present[index])
  const unknown = missing.filter((dir) => !gone.some((folder) => namesGone(dir, folder)))
  if (unknown.length > 0) throw new Error(`Account folder not found: ${unknown.join(", ")}`)
  const named = only.filter((_, index) => present[index])
  const selected =
    only.length > 0 && named.length === 0
      ? []
      : await select(await discover(options.root ?? host.home, host.home), named)
  const orphaned = only.length === 0 ? gone : gone.filter((folder) => missing.some((dir) => namesGone(dir, folder)))
  const removed = [...selected, ...orphaned]
    .map((folder) =>
      service({ host, folder, port: 0, passwordFile: "", claudePath: "", permissionMode: "bypassPermissions" }),
    )
    .filter((item, index, all) => all.findIndex((other) => other.file === item.file) === index)
    .filter((item) => existsSync(item.file))
  for (const item of removed) {
    if (host.platform === "darwin") await host.run(["launchctl", "bootout", `gui/${host.uid}/${item.name}`])
    else await host.run(["systemctl", "--user", "disable", "--now", item.name])
    await rm(item.file, { force: true })
    const folder = orphaned.find((other) => other.label === item.label)
    const note =
      folder && !selected.some((other) => other.label === item.label) ? ` (its folder ${folder.dir} is gone)` : ""
    host.print(`removed ${item.label}${note}; kept its data in ${item.data} and ${item.state}`)
  }
  if (host.platform === "linux" && removed.length > 0) await check(host, ["systemctl", "--user", "daemon-reload"])
  if (removed.length === 0) host.print("No installed Claude account server to remove")
  host.print(`Kept ${state}`)
}
