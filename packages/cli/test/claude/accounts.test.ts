import { Config } from "@opencode/schema/config"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ClaudeAccounts } from "../../src/commands/claude/accounts"
import installHandler from "../../src/commands/handlers/claude/accounts/install"
import listHandler from "../../src/commands/handlers/claude/accounts/list"
import uninstallHandler from "../../src/commands/handlers/claude/accounts/uninstall"

const cli = path.resolve(import.meta.dir, "../..")

let scratch: string
let home: string
let bin: string
let state: string
const savedHome = process.env.HOME

const login = (email: string) => JSON.stringify({ oauthAccount: { emailAddress: email, accountUuid: `uuid-${email}` } })

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "opencode-claude-accounts-")))
  home = path.join(scratch, "home")
  bin = path.join(scratch, "bin")
  state = path.join(scratch, "state")
  await mkdir(path.join(home, ".claude"), { recursive: true })
  await writeFile(path.join(home, ".claude.json"), login("default@example.com"))
  // The live folder is a symlink to a folder elsewhere, as `.claude-e6live` is in E6.
  await mkdir(path.join(scratch, "accounts", "live"), { recursive: true })
  await writeFile(path.join(scratch, "accounts", "live", ".claude.json"), login("live@example.com"))
  await symlink(path.join(scratch, "accounts", "live"), path.join(home, ".claude-live"))
  await mkdir(path.join(home, ".claude-out"))
  await writeFile(path.join(home, ".claude-out", ".claude.json"), JSON.stringify({ numStartups: 3 }))
  // Not account folders: a file, a name without the dash, and a label that could not name a service.
  await writeFile(path.join(home, ".claude-notes"), "")
  await mkdir(path.join(home, ".claudex"))
  await mkdir(path.join(home, ".claude-bad name"))
  await mkdir(bin)
  await writeFile(path.join(bin, "claude"), "#!/bin/sh\n")
  await chmod(path.join(bin, "claude"), 0o755)
  // A Claude Code session can run with HOME pointed at an account folder; nothing may land under it.
  process.env.HOME = path.join(scratch, "elsewhere")
})

afterEach(async () => {
  process.env.HOME = savedHome
  await rm(scratch, { recursive: true, force: true })
})

function fake(
  input: {
    platform?: NodeJS.Platform
    busy?: number[]
    autoLogin?: string
    responses?: Record<string, ClaudeAccounts.Result>
  } = {},
) {
  const calls: string[][] = []
  const out: string[] = []
  const err: string[] = []
  const host: ClaudeAccounts.Host = {
    home,
    user: "tester",
    uid: 501,
    platform: input.platform ?? "darwin",
    path: `/usr/bin:${bin}`,
    command: ["/opt/homebrew/bin/bun", path.join(cli, "src", "index.ts")],
    run: async (command) => {
      calls.push([...command])
      if (command[0] === "defaults")
        return input.autoLogin === undefined
          ? { code: 1, stdout: "", stderr: "does not exist" }
          : { code: 0, stdout: input.autoLogin + "\n", stderr: "" }
      return input.responses?.[command.slice(0, 2).join(" ")] ?? { code: 0, stdout: "", stderr: "" }
    },
    portFree: async (port) => !(input.busy ?? []).includes(port),
    lanAddress: () => "192.168.1.20",
    sleep: async () => {},
    print: (line) => out.push(line),
    warn: (line) => err.push(line),
  }
  return { host, calls, out, err }
}

const plistPath = (label: string) => path.join(home, "Library", "LaunchAgents", `app.opencode.claude.${label}.plist`)
const unitPath = (label: string) => path.join(home, ".config", "systemd", "user", `opencode-claude-${label}.service`)
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  )

describe("U24 discovery", () => {
  test("finds .claude and .claude-* under the login home, labels before realpath, reads each login", async () => {
    const folders = await ClaudeAccounts.discover(home + "/", home)
    expect(folders).toEqual([
      {
        label: "default",
        found: path.join(home, ".claude"),
        dir: path.join(home, ".claude"),
        email: "default@example.com",
        accountUuid: "uuid-default@example.com",
        loggedIn: true,
      },
      {
        label: "live",
        found: path.join(home, ".claude-live"),
        dir: path.join(scratch, "accounts", "live"),
        email: "live@example.com",
        accountUuid: "uuid-live@example.com",
        loggedIn: true,
      },
      {
        label: "out",
        found: path.join(home, ".claude-out"),
        dir: path.join(home, ".claude-out"),
        email: undefined,
        accountUuid: undefined,
        loggedIn: false,
      },
    ])
    expect(folders.every((folder) => !folder.dir.endsWith("/"))).toBe(true)
  })

  test("under a root other than the home, .claude reads its login from inside itself, not the home's", async () => {
    const root = path.join(scratch, "other-root")
    await mkdir(path.join(root, ".claude"), { recursive: true })
    const [folder] = await ClaudeAccounts.discover(root, home)
    // The home's default login is not this folder's, so it is not logged in.
    expect(folder).toMatchObject({ label: "default", dir: path.join(root, ".claude"), loggedIn: false })
    expect(folder!.email).toBeUndefined()
    await writeFile(
      path.join(root, ".claude", ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "root@example.com", accountUuid: "uuid-root" } }),
    )
    expect((await ClaudeAccounts.discover(root, home))[0]).toMatchObject({ email: "root@example.com", loggedIn: true })
  })

  test("the default host's home is the login user's, not $HOME", () => {
    expect(process.env.HOME).toBe(path.join(scratch, "elsewhere"))
    const host = ClaudeAccounts.host()
    expect(host.home).toBe(os.userInfo().homedir)
    expect(host.uid).toBe(os.userInfo().uid)
    expect(host.user).toBe(os.userInfo().username)
  })

  test("install skips logged-out folders and writes only under the login home", async () => {
    const run = fake({ autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state }, run.host)
    expect(run.out).toContain(`skipped out (${path.join(home, ".claude-out")}): logged out`)
    expect(await exists(plistPath("default"))).toBe(true)
    expect(await exists(plistPath("live"))).toBe(true)
    expect(await exists(plistPath("out"))).toBe(false)
    expect(await exists(path.join(scratch, "elsewhere"))).toBe(false)
  })

  test("--only limits install to the named folders, matched through symlinks", async () => {
    const run = fake({ autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state, only: [path.join(home, ".claude-live/")] }, run.host)
    expect(await exists(plistPath("live"))).toBe(true)
    expect(await exists(plistPath("default"))).toBe(false)
    expect(run.out.some((line) => line.startsWith("skipped"))).toBe(false)
    expect(Object.keys(await ClaudeAccounts.readPorts(state))).toEqual([path.join(scratch, "accounts", "live")])
  })

  test("--only refuses a missing folder and one that is not under the root", async () => {
    const run = fake()
    await expect(
      ClaudeAccounts.install({ root: home, stateDir: state, only: [path.join(scratch, "missing")] }, run.host),
    ).rejects.toThrow("Account folder not found")
    await expect(ClaudeAccounts.install({ root: home, stateDir: state, only: [bin] }, run.host)).rejects.toThrow(
      "Not a .claude or .claude-* folder under the root",
    )
  })

  test("two names for one folder install it once, under the first label", async () => {
    await symlink(path.join(scratch, "accounts", "live"), path.join(home, ".claude-alias"))
    const run = fake({ autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state }, run.host)
    expect(await exists(plistPath("alias"))).toBe(true)
    expect(await exists(plistPath("live"))).toBe(false)
  })

  test(".claude-default is not an account folder, so it never takes over the default's service", async () => {
    await mkdir(path.join(home, ".claude-default"))
    await writeFile(path.join(home, ".claude-default", ".claude.json"), login("other@example.com"))
    const folders = await ClaudeAccounts.discover(home, home)
    expect(folders.map((folder) => folder.found)).not.toContain(path.join(home, ".claude-default"))
    const run = fake({ autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state }, run.host)
    expect(await readFile(plistPath("default"), "utf8")).toContain(path.join(home, ".claude"))
    expect(await readFile(plistPath("default"), "utf8")).not.toContain(".claude-default")
  })

  test("nothing to install reports it and writes no state", async () => {
    const run = fake()
    await ClaudeAccounts.install({ root: home, stateDir: state, only: [path.join(home, ".claude-out")] }, run.host)
    expect(run.out).toEqual([
      `skipped out (${path.join(home, ".claude-out")}): logged out`,
      "No logged-in Claude account folder to install",
    ])
    expect(await exists(state)).toBe(false)
    expect(run.calls).toEqual([])
  })
})

describe("U25 ports", () => {
  test("a new folder gets the lowest free port at or above the base, and ports stay stable across runs", async () => {
    const first = fake({ busy: [7431], autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state, basePort: 7431 }, first.host)
    const ports = await ClaudeAccounts.readPorts(state)
    expect(ports).toEqual({
      [path.join(home, ".claude")]: 7432,
      [path.join(scratch, "accounts", "live")]: 7433,
    })
    // The previously busy port is free now; the next folder takes it, and the others keep theirs.
    await mkdir(path.join(home, ".claude-work"))
    await writeFile(path.join(home, ".claude-work", ".claude.json"), login("work@example.com"))
    const second = fake({ autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state, basePort: 7431 }, second.host)
    expect(await ClaudeAccounts.readPorts(state)).toEqual({ ...ports, [path.join(home, ".claude-work")]: 7431 })
    expect(second.out).toContain(
      `installed work (work@example.com, ${path.join(home, ".claude-work")}) on port 7431: http://192.168.1.20:7431`,
    )
  })

  test("the default base port is 7421 and the search fails past the last port", async () => {
    const run = fake({ autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state }, run.host)
    expect(Object.values(await ClaudeAccounts.readPorts(state))).toEqual([7421, 7422])
    await expect(
      ClaudeAccounts.assignPorts(path.join(scratch, "other"), ["/a"], 65_535, async () => false),
    ).rejects.toThrow("No free port at or above 65535")
  })
})

describe("U26 password", () => {
  test("created once with mode 0600 and never written into a plist or unit", async () => {
    const run = fake({ autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state }, run.host)
    const file = path.join(state, "password")
    const password = await readFile(file, "utf8")
    expect(password.length).toBeGreaterThanOrEqual(32)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    await chmod(file, 0o644)
    await ClaudeAccounts.install({ root: home, stateDir: state }, fake({ platform: "linux" }).host)
    expect(await readFile(file, "utf8")).toBe(password)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const texts = await Promise.all(
      [plistPath("default"), plistPath("live"), unitPath("default"), unitPath("live")].map((item) =>
        readFile(item, "utf8"),
      ),
    )
    expect(texts.every((text) => !text.includes(password) && text.includes(file))).toBe(true)
    expect(run.out).toContain(`Server user: opencode, password in ${file}`)
    expect(run.out.some((line) => line.includes(password))).toBe(false)
  })
})

describe("U27 service files", () => {
  const folder = (): ClaudeAccounts.Folder => ({
    label: "live",
    found: path.join(home, ".claude-live"),
    dir: path.join(scratch, "accounts", "live"),
    email: "live@example.com",
    loggedIn: true,
  })
  const config = () =>
    JSON.stringify({
      providers: {
        "claude-agent": {
          settings: {
            configDir: path.join(scratch, "accounts", "live"),
            harness: "native",
            permissionMode: "bypassPermissions",
          },
        },
      },
    })

  test("the launchd plist with --binary", () => {
    const run = fake()
    const item = ClaudeAccounts.service({
      host: run.host,
      folder: folder(),
      port: 7431,
      passwordFile: "/state/password",
      claudePath: `${bin}/claude`,
      binary: "/opt/opencode/bin/opencode",
      permissionMode: "bypassPermissions",
    })
    expect(item.file).toBe(plistPath("live"))
    const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("'", "&apos;")
    expect(ClaudeAccounts.plist(item)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>app.opencode.claude.live</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xml('OPENCODE_PASSWORD="$(cat "$0")" || exit 1; export OPENCODE_PASSWORD; exec "$@"')}</string>
    <string>/state/password</string>
    <string>/opt/opencode/bin/opencode</string>
    <string>serve</string>
    <string>--print-logs</string>
    <string>--hostname</string>
    <string>0.0.0.0</string>
    <string>--port</string>
    <string>7431</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/bin:${bin}</string>
    <key>OPENCODE_CLAUDE_PATH</key>
    <string>${bin}/claude</string>
    <key>XDG_DATA_HOME</key>
    <string>${home}/.local/share/opencode-claude-live</string>
    <key>XDG_STATE_HOME</key>
    <string>${home}/.local/state/opencode-claude-live</string>
    <key>OPENCODE_CONFIG_CONTENT</key>
    <string>${xml(config())}</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${home}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${home}/.local/state/opencode-claude-live/serve.log</string>
  <key>StandardErrorPath</key>
  <string>${home}/.local/state/opencode-claude-live/serve.log</string>
</dict>
</plist>
`)
  })

  test("the systemd unit run from source uses selfCommand()'s runtime and entry point", () => {
    const run = fake({ platform: "linux" })
    const item = ClaudeAccounts.service({
      host: run.host,
      folder: folder(),
      port: 7431,
      passwordFile: "/state/password",
      claudePath: `${bin}/claude`,
      permissionMode: "bypassPermissions",
    })
    expect(item.file).toBe(unitPath("live"))
    expect(item.name).toBe("opencode-claude-live.service")
    const quoted = (text: string) => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`
    expect(ClaudeAccounts.unit(item)).toBe(`[Unit]
Description=OpenCode server for the Claude account live
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment="PATH=/usr/bin:${bin}"
Environment="OPENCODE_CLAUDE_PATH=${bin}/claude"
Environment="XDG_DATA_HOME=${home}/.local/share/opencode-claude-live"
Environment="XDG_STATE_HOME=${home}/.local/state/opencode-claude-live"
Environment=${quoted(`OPENCODE_CONFIG_CONTENT=${config()}`)}
WorkingDirectory="${cli}"
ExecStart="/bin/sh" "-c" "OPENCODE_PASSWORD=\\"$$(cat \\"$$0\\")\\" || exit 1; export OPENCODE_PASSWORD; exec \\"$$@\\"" "/state/password" "/opt/homebrew/bin/bun" "${cli}/src/index.ts" "serve" "--print-logs" "--hostname" "0.0.0.0" "--port" "7431"
Restart=on-failure
RestartSec=5
StandardOutput=append:${home}/.local/state/opencode-claude-live/serve.log
StandardError=append:${home}/.local/state/opencode-claude-live/serve.log

[Install]
WantedBy=default.target
`)
  })

  test("a literal % survives systemd's specifiers", () => {
    const item = ClaudeAccounts.service({
      host: { ...fake({ platform: "linux" }).host, path: "/a%b" },
      folder: folder(),
      port: 1,
      passwordFile: "/p",
      claudePath: "/c",
      binary: "/x",
      permissionMode: "plan",
    })
    expect(ClaudeAccounts.unit(item)).toContain('Environment="PATH=/a%%b"')
    expect(item.cwd).toBe(home)
  })

  test("install writes the plist, restarts the job through launchctl and prints each URL", async () => {
    const run = fake({ autoLogin: "tester" })
    const binary = path.join(bin, "opencode")
    await writeFile(binary, "#!/bin/sh\n")
    await chmod(binary, 0o755)
    await ClaudeAccounts.install({ root: home, stateDir: state, basePort: 7431, binary }, run.host)
    expect(run.calls).toEqual([
      ["launchctl", "bootout", "gui/501/app.opencode.claude.default"],
      ["launchctl", "enable", "gui/501/app.opencode.claude.default"],
      ["launchctl", "bootstrap", "gui/501", plistPath("default")],
      ["launchctl", "bootout", "gui/501/app.opencode.claude.live"],
      ["launchctl", "enable", "gui/501/app.opencode.claude.live"],
      ["launchctl", "bootstrap", "gui/501", plistPath("live")],
      ["defaults", "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"],
    ])
    expect(await exists(path.join(home, ".local", "share", "opencode-claude-live"))).toBe(true)
    expect(await exists(path.join(home, ".local", "state", "opencode-claude-live"))).toBe(true)
    expect(run.out).toContain(
      `installed live (live@example.com, ${path.join(scratch, "accounts", "live")}) on port 7432: http://192.168.1.20:7432`,
    )
  })

  test("relative --binary, --state-dir and --root reach the plist absolute, from the directory install ran in", async () => {
    const binary = path.join(bin, "opencode")
    await writeFile(binary, "#!/bin/sh\n")
    await chmod(binary, 0o755)
    const cwd = process.cwd()
    process.chdir(scratch)
    try {
      await ClaudeAccounts.install(
        { root: "home", stateDir: "state", binary: "bin/opencode", only: [path.join(home, ".claude")] },
        fake({ autoLogin: "tester" }).host,
      )
    } finally {
      process.chdir(cwd)
    }
    const plist = await readFile(plistPath("default"), "utf8")
    expect(plist).toContain(`<string>${binary}</string>`)
    expect(plist).toContain(`<string>${path.join(state, "password")}</string>`)
    // The default folder is named as found, under the root made absolute.
    expect(plist).toContain(path.join(home, ".claude"))
    expect(plist).not.toContain("<string>bin/opencode</string>")
    expect(plist).not.toContain("<string>state/password</string>")
    expect(await exists(path.join(state, "ports.json"))).toBe(true)
  })

  test("install refuses a --binary that is missing or not executable, before writing anything", async () => {
    const run = fake({ autoLogin: "tester" })
    await expect(
      ClaudeAccounts.install({ root: home, stateDir: state, binary: path.join(bin, "missing") }, run.host),
    ).rejects.toThrow(`--binary is not a file: ${path.join(bin, "missing")}`)
    await expect(ClaudeAccounts.install({ root: home, stateDir: state, binary: bin }, run.host)).rejects.toThrow(
      "--binary is not a file",
    )
    const plain = path.join(bin, "plain")
    await writeFile(plain, "")
    await expect(ClaudeAccounts.install({ root: home, stateDir: state, binary: plain }, run.host)).rejects.toThrow(
      `--binary is not executable: ${plain}`,
    )
    expect(run.calls).toEqual([])
    expect(await exists(state)).toBe(false)
  })

  test("bootstrap is retried while launchd finishes the bootout, then gives up", async () => {
    const failing = { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" }
    const run = fake({ autoLogin: "tester", responses: { "launchctl bootstrap": failing } })
    await expect(
      ClaudeAccounts.install({ root: home, stateDir: state, only: [path.join(home, ".claude")] }, run.host),
    ).rejects.toThrow("launchctl bootstrap failed: Bootstrap failed: 5: Input/output error")
    expect(run.calls.filter((call) => call[1] === "bootstrap")).toHaveLength(60)
  })

  test("bootstrap waits out a server that takes seconds to stop", async () => {
    const run = fake({ autoLogin: "tester" })
    const slept: number[] = []
    let failures = 20
    const host: ClaudeAccounts.Host = {
      ...run.host,
      sleep: async (ms) => {
        slept.push(ms)
      },
      run: async (command) =>
        command[1] === "bootstrap" && failures-- > 0
          ? (run.calls.push([...command]), { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" })
          : run.host.run(command),
    }
    await ClaudeAccounts.install({ root: home, stateDir: state, only: [path.join(home, ".claude")] }, host)
    expect(run.calls.filter((call) => call[1] === "bootstrap")).toHaveLength(21)
    expect(slept.reduce((sum, ms) => sum + ms, 0)).toBe(10_000)
  })

  test("install fails without claude on PATH, or with a failing step", async () => {
    await expect(
      ClaudeAccounts.install({ root: home, stateDir: state }, { ...fake().host, path: "/nowhere" }),
    ).rejects.toThrow("claude was not found on PATH")
    const run = fake({ responses: { "launchctl enable": { code: 1, stdout: "", stderr: "denied" } } })
    await expect(ClaudeAccounts.install({ root: home, stateDir: state }, run.host)).rejects.toThrow(
      "launchctl enable gui/501/app.opencode.claude.default failed: denied",
    )
  })

  test("refuses platforms without launchd or systemd", async () => {
    const run = fake({ platform: "win32" })
    await expect(ClaudeAccounts.install({ root: home }, run.host)).rejects.toThrow(
      "macOS (launchd) and Linux (systemd) only",
    )
    await expect(ClaudeAccounts.list({ root: home }, run.host)).rejects.toThrow("only")
    await expect(ClaudeAccounts.uninstall({ root: home }, run.host)).rejects.toThrow("only")
  })
})

describe("U28 config content", () => {
  test.each(["bypassPermissions", "default", "acceptEdits", "plan"] as const)(
    "parses as config with the canonical folder, native harness and %s",
    async (permissionMode) => {
      const run = fake({ platform: "linux" })
      const item = ClaudeAccounts.service({
        host: run.host,
        folder: (await ClaudeAccounts.discover(home, home))[1],
        port: 7431,
        passwordFile: "/p",
        claudePath: "/c",
        permissionMode,
      })
      const config = Schema.decodeUnknownSync(Config.Info)(JSON.parse(item.env.OPENCODE_CONFIG_CONTENT))
      expect(config.providers?.["claude-agent"]?.settings).toEqual({
        configDir: path.join(scratch, "accounts", "live"),
        harness: "native",
        permissionMode,
      })
    },
  )

  test("a symlinked default folder is named unresolved, so Claude Code runs it as the default", async () => {
    await rm(path.join(home, ".claude"), { recursive: true })
    await mkdir(path.join(scratch, "accounts", "main"), { recursive: true })
    await symlink(path.join(scratch, "accounts", "main"), path.join(home, ".claude"))
    const folder = (await ClaudeAccounts.discover(home, home))[0]!
    expect(folder.dir).toBe(path.join(scratch, "accounts", "main"))
    const item = ClaudeAccounts.service({
      host: fake().host,
      folder,
      port: 7421,
      passwordFile: "/p",
      claudePath: "/c",
      permissionMode: "default",
    })
    const config = Schema.decodeUnknownSync(Config.Info)(JSON.parse(item.env.OPENCODE_CONFIG_CONTENT))
    expect(config.providers?.["claude-agent"]?.settings?.configDir).toBe(path.join(home, ".claude"))
  })

  test("install passes --permission-mode through", async () => {
    await ClaudeAccounts.install(
      { root: home, stateDir: state, permissionMode: "default" },
      fake({ autoLogin: "t" }).host,
    )
    expect(await readFile(plistPath("live"), "utf8")).toContain("&quot;permissionMode&quot;:&quot;default&quot;")
  })
})

describe("U29 uninstall", () => {
  test("macOS: boots out and removes the LaunchAgents, keeps data and state", async () => {
    await ClaudeAccounts.install({ root: home, stateDir: state }, fake({ autoLogin: "tester" }).host)
    const run = fake()
    await ClaudeAccounts.uninstall({ root: home, stateDir: state }, run.host)
    expect(run.calls).toEqual([
      ["launchctl", "bootout", "gui/501/app.opencode.claude.default"],
      ["launchctl", "bootout", "gui/501/app.opencode.claude.live"],
    ])
    expect(await exists(plistPath("default"))).toBe(false)
    expect(await exists(plistPath("live"))).toBe(false)
    expect(await exists(path.join(home, ".local", "share", "opencode-claude-live"))).toBe(true)
    expect(await exists(path.join(home, ".local", "state", "opencode-claude-live"))).toBe(true)
    expect(await exists(path.join(state, "ports.json"))).toBe(true)
    expect(await exists(path.join(state, "password"))).toBe(true)
    expect(run.out.at(-1)).toBe(`Kept ${state}`)
    const again = fake()
    await ClaudeAccounts.uninstall({ root: home, stateDir: state }, again.host)
    expect(again.calls).toEqual([])
    expect(again.out).toEqual(["No installed Claude account server to remove", `Kept ${state}`])
  })

  test("Linux: disables and removes the units, reloads systemd, honours --only", async () => {
    await ClaudeAccounts.install({ root: home, stateDir: state }, fake({ platform: "linux" }).host)
    const run = fake({ platform: "linux" })
    await ClaudeAccounts.uninstall({ root: home, stateDir: state, only: [path.join(home, ".claude-live")] }, run.host)
    expect(run.calls).toEqual([
      ["systemctl", "--user", "disable", "--now", "opencode-claude-live.service"],
      ["systemctl", "--user", "daemon-reload"],
    ])
    expect(await exists(unitPath("live"))).toBe(false)
    expect(await exists(unitPath("default"))).toBe(true)
  })

  test("macOS: removes the LaunchAgent of a folder deleted or renamed since install, by its folder or for all", async () => {
    await mkdir(path.join(home, ".claude-work"))
    await writeFile(path.join(home, ".claude-work", ".claude.json"), login("work@example.com"))
    await ClaudeAccounts.install({ root: home, stateDir: state }, fake({ autoLogin: "tester" }).host)
    expect(await exists(plistPath("work"))).toBe(true)
    await rm(path.join(home, ".claude-work"), { recursive: true })
    // A deleted folder named with --only is found by its service, and only its service goes.
    const run = fake()
    await ClaudeAccounts.uninstall({ root: home, stateDir: state, only: [path.join(home, ".claude-work")] }, run.host)
    expect(run.calls).toEqual([["launchctl", "bootout", "gui/501/app.opencode.claude.work"]])
    expect(await exists(plistPath("work"))).toBe(false)
    expect(await exists(plistPath("live"))).toBe(true)
    expect(run.out[0]).toBe(
      `removed work (its folder ${path.join(home, ".claude-work")} is gone); kept its data in ${path.join(home, ".local", "share", "opencode-claude-work")} and ${path.join(home, ".local", "state", "opencode-claude-work")}`,
    )
    await expect(
      ClaudeAccounts.uninstall({ root: home, stateDir: state, only: [path.join(home, ".claude-never")] }, fake().host),
    ).rejects.toThrow(`Account folder not found: ${path.join(home, ".claude-never")}`)
    // The live folder's target is deleted (as a renamed folder leaves its symlink dangling): uninstall finds it anyway.
    await rm(path.join(scratch, "accounts", "live"), { recursive: true })
    const all = fake()
    await ClaudeAccounts.uninstall({ root: home, stateDir: state }, all.host)
    expect(all.calls).toEqual([
      ["launchctl", "bootout", "gui/501/app.opencode.claude.default"],
      ["launchctl", "bootout", "gui/501/app.opencode.claude.live"],
    ])
    expect(await exists(plistPath("live"))).toBe(false)
    expect(await exists(plistPath("default"))).toBe(false)
  })

  test("Linux: removes the unit of a deleted folder, and leaves files it did not write", async () => {
    await mkdir(path.join(home, ".claude-work"))
    await writeFile(path.join(home, ".claude-work", ".claude.json"), login("work@example.com"))
    await ClaudeAccounts.install(
      { root: home, stateDir: state, only: [path.join(home, ".claude-work")] },
      fake({ platform: "linux" }).host,
    )
    await rm(path.join(home, ".claude-work"), { recursive: true })
    // Another program's unit with a matching name but no account folder in it stays.
    await writeFile(unitPath("other"), "[Service]\nExecStart=/bin/true\n")
    const run = fake({ platform: "linux" })
    await ClaudeAccounts.uninstall({ root: home, stateDir: state }, run.host)
    expect(run.calls).toEqual([
      ["systemctl", "--user", "disable", "--now", "opencode-claude-work.service"],
      ["systemctl", "--user", "daemon-reload"],
    ])
    expect(await exists(unitPath("work"))).toBe(false)
    expect(await exists(unitPath("other"))).toBe(true)
  })

  test("reads the served folder back from a plist and a unit, escapes included", () => {
    const folder = { label: "odd", found: '/tmp/a&b "q" 100%', dir: '/tmp/a&b "q" 100%', loggedIn: true }
    const item = ClaudeAccounts.service({
      host: fake().host,
      folder,
      port: 1,
      passwordFile: "",
      claudePath: "",
      permissionMode: "default",
    })
    expect(ClaudeAccounts.servedFolder(ClaudeAccounts.plist(item), "darwin")).toBe(folder.dir)
    expect(ClaudeAccounts.servedFolder(ClaudeAccounts.unit(item), "linux")).toBe(folder.dir)
    expect(
      ClaudeAccounts.servedFolder("<key>OPENCODE_CONFIG_CONTENT</key><string>{</string>", "darwin"),
    ).toBeUndefined()
    expect(ClaudeAccounts.servedFolder('Environment="OPENCODE_CONFIG_CONTENT={}"', "linux")).toBeUndefined()
  })
})

describe("U39 running without a login session", () => {
  test("Linux install enables lingering once, then starts each unit", async () => {
    const run = fake({ platform: "linux" })
    await ClaudeAccounts.install({ root: home, stateDir: state }, run.host)
    expect(run.calls).toEqual([
      ["loginctl", "enable-linger", "tester"],
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "opencode-claude-default.service"],
      ["systemctl", "--user", "restart", "opencode-claude-default.service"],
      ["systemctl", "--user", "enable", "opencode-claude-live.service"],
      ["systemctl", "--user", "restart", "opencode-claude-live.service"],
    ])
    expect(run.err).toEqual([])
  })

  test("macOS install warns when autoLoginUser is unset", async () => {
    const run = fake()
    await ClaudeAccounts.install({ root: home, stateDir: state }, run.host)
    expect(run.err).toEqual([
      "Warning: automatic login is off, so after a reboot these servers start only once someone logs in to this Mac",
    ])
  })

  test("macOS install stays quiet when autoLoginUser is set", async () => {
    const run = fake({ autoLogin: "tester" })
    await ClaudeAccounts.install({ root: home, stateDir: state }, run.host)
    expect(run.err).toEqual([])
  })
})

describe("list", () => {
  test("macOS: label, email, folder, port, state and URL", async () => {
    await ClaudeAccounts.install(
      { root: home, stateDir: state, basePort: 7431, only: [path.join(home, ".claude-live")] },
      fake({ autoLogin: "t" }).host,
    )
    const run = fake({
      responses: {
        "launchctl print": {
          code: 0,
          stdout: "app.opencode.claude.live = {\n\tactive count = 1\n\tstate = running\n",
          stderr: "",
        },
      },
    })
    await ClaudeAccounts.list({ root: home, stateDir: state }, run.host)
    const live = path.join(scratch, "accounts", "live")
    const width = path.join(home, ".claude-out").length
    expect(run.out).toEqual([
      `LABEL    EMAIL                FOLDER${" ".repeat(width - 6)}  PORT  STATE                 URL`,
      `default  default@example.com  ${path.join(home, ".claude").padEnd(width)}  -     not installed         -`,
      `live     live@example.com     ${live.padEnd(width)}  7431  running               http://192.168.1.20:7431`,
      `out      logged out           ${path.join(home, ".claude-out")}  -     skipped (logged out)  -`,
    ])
    expect(run.calls).toEqual([["launchctl", "print", "gui/501/app.opencode.claude.live"]])
  })

  test("macOS: a written but unloaded job, and a loaded one without a state line", async () => {
    await ClaudeAccounts.install({ root: home, stateDir: state }, fake({ autoLogin: "t" }).host)
    const unloaded = fake({
      responses: { "launchctl print": { code: 113, stdout: "", stderr: "Could not find service" } },
    })
    await ClaudeAccounts.list({ root: home, stateDir: state }, unloaded.host)
    expect(unloaded.out[1]).toContain("not loaded")
    const loaded = fake()
    await ClaudeAccounts.list({ root: home, stateDir: state }, loaded.host)
    expect(loaded.out[1]).toContain("loaded")
  })

  test("Linux: the unit's active state", async () => {
    await ClaudeAccounts.install({ root: home, stateDir: state }, fake({ platform: "linux" }).host)
    const active = fake({
      platform: "linux",
      responses: { "systemctl --user": { code: 0, stdout: "active\n", stderr: "" } },
    })
    await ClaudeAccounts.list({ root: home, stateDir: state }, active.host)
    expect(active.out[2]).toContain(" active ")
    const silent = fake({ platform: "linux" })
    await ClaudeAccounts.list({ root: home, stateDir: state }, silent.host)
    expect(silent.out[2]).toContain(" unknown ")
  })

  test("an empty root", async () => {
    const empty = path.join(scratch, "empty")
    await mkdir(empty)
    const run = fake()
    await ClaudeAccounts.list({ root: empty }, run.host)
    expect(run.out).toEqual([`No .claude or .claude-* folder under ${empty}`])
  })
})

describe("helpers", () => {
  test("lanAddress prefers en0, then any external IPv4, then loopback", () => {
    const entry = (address: string, internal = false, family: "IPv4" | "IPv6" = "IPv4") =>
      ({ address, internal, family, netmask: "", mac: "", cidr: null }) as os.NetworkInterfaceInfo
    expect(
      ClaudeAccounts.lanAddress({
        lo0: [entry("127.0.0.1", true)],
        en1: [entry("10.0.0.2")],
        en0: [entry("fe80::1", false, "IPv6"), entry("10.0.0.1")],
      }),
    ).toBe("10.0.0.1")
    expect(ClaudeAccounts.lanAddress({ en0: [], en7: [entry("169.254.1.2")], en8: [entry("192.168.50.10")] })).toBe(
      "192.168.50.10",
    )
    expect(ClaudeAccounts.lanAddress({ lo: [entry("127.0.0.1", true)], eth0: [entry("10.0.0.3")] })).toBe("10.0.0.3")
    expect(ClaudeAccounts.lanAddress({ lo: [entry("127.0.0.1", true)] })).toBe("127.0.0.1")
    expect(typeof ClaudeAccounts.host().lanAddress()).toBe("string")
  })

  test("which finds an executable file on the path, not a directory or a plain file", async () => {
    await mkdir(path.join(scratch, "dir", "claude"), { recursive: true })
    await writeFile(path.join(scratch, "plain"), "")
    expect(await ClaudeAccounts.which("claude", `${path.join(scratch, "dir")}::${bin}`)).toBe(path.join(bin, "claude"))
    expect(await ClaudeAccounts.which("claude", path.join(scratch, "dir"))).toBeUndefined()
  })

  test("the default host runs commands and probes ports", async () => {
    const host = ClaudeAccounts.host()
    expect(await host.run(["/bin/sh", "-c", "echo out; echo err >&2; exit 3"])).toEqual({
      code: 3,
      stdout: "out\n",
      stderr: "err\n",
    })
    const server = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {} } })
    expect(await host.portFree(server.port)).toBe(false)
    server.stop(true)
    expect(await host.portFree(server.port)).toBe(true)
    await host.sleep(1)
    expect(host.path).toBe(process.env.PATH ?? "")
  })

  test("stateDir defaults under the login home's .config", () => {
    expect(ClaudeAccounts.stateDir({}, "/home/u")).toBe("/home/u/.config/opencode-claude-accounts")
    expect(ClaudeAccounts.stateDir({ stateDir: "/s" }, "/home/u")).toBe("/s")
  })
})

describe("handlers", () => {
  // A root whose only folder is logged out: the handlers run against this machine without installing anything.
  const root = async () => {
    const dir = path.join(scratch, "handler-root")
    await mkdir(path.join(dir, ".claude-u24handlerout"), { recursive: true })
    return dir
  }
  const capture = async (run: () => Promise<void>) => {
    const out: string[] = []
    const err: string[] = []
    const stdout = process.stdout.write
    const stderr = process.stderr.write
    process.stdout.write = ((chunk: string) => out.push(chunk) > 0) as typeof process.stdout.write
    process.stderr.write = ((chunk: string) => err.push(chunk) > 0) as typeof process.stderr.write
    const code = process.exitCode
    await run().finally(() => {
      process.stdout.write = stdout
      process.stderr.write = stderr
    })
    const failed = process.exitCode
    process.exitCode = code ?? 0
    return { out: out.join(""), err: err.join(""), failed }
  }

  test("install, list and uninstall run the commands with the parsed flags", async () => {
    const dir = await root()
    const handlerState = path.join(scratch, "handler-state")
    const installed = await capture(() =>
      Effect.runPromise(
        installHandler({
          root: Option.some(dir),
          stateDir: Option.some(handlerState),
          only: [],
          basePort: 7431,
          binary: Option.none(),
          permissionMode: "bypassPermissions",
        }),
      ),
    )
    expect(installed.out).toContain("skipped u24handlerout")
    expect(installed.out).toContain("No logged-in Claude account folder to install")
    const listed = await capture(() =>
      Effect.runPromise(listHandler({ root: Option.some(dir), stateDir: Option.some(handlerState) })),
    )
    expect(listed.out).toContain("skipped (logged out)")
    const removed = await capture(() =>
      Effect.runPromise(uninstallHandler({ root: Option.some(dir), stateDir: Option.some(handlerState), only: [] })),
    )
    expect(removed.out).toContain("No installed Claude account server to remove")
    expect(await exists(handlerState)).toBe(false)
  })

  test("a failure goes to stderr with exit code 1", async () => {
    const result = await capture(() =>
      Effect.runPromise(
        uninstallHandler({ root: Option.some(path.join(scratch, "no-such-root")), stateDir: Option.none(), only: [] }),
      ),
    )
    expect(result.err).toStartWith("Error: ENOENT")
    expect(result.failed).toBe(1)
  })
})
