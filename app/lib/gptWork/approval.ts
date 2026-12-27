import 'server-only'
import { createHash } from 'node:crypto'
import { posix as path } from 'node:path'
import { classifyBash, splitCommand } from '../cc/bashPolicy'
import { isDeniedPath } from '../ccDirs'
import { workApproval, type WorkEvent } from './protocol'

export type NativePending = {
  rpc_id: string | number
  message?: WorkEvent['message']
  expires_at: number
  item?: Record<string, unknown>
}
export type WorkGrant = { key: string; scope: 'session' | 'always'; label: string }
export type ApprovalStatus = { workspace_root?: string; grants?: WorkGrant[]; pending?: NativePending[] }
type Rule = Pick<WorkGrant, 'key' | 'label'>
type Verdict = { auto: boolean; reason: string; rule?: Rule }
const allow = { auto: true, reason: '' }
const ask = (reason: string): Verdict => ({ auto: false, reason })
const inside = (root: string, file: string) => file === root || file.startsWith(root + '/')
const sensitive = (file: string) => isDeniedPath(file) ||
  /(^|\/)(?:\.git|\.git-credentials|\.credentials\.json|auth\.json|\.netrc|\.codex|\.ssh|\.aws)(\/|$)/i.test(file)

function reusable(status: ApprovalStatus, identity: string[], label: string, reason: string): Verdict {
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  if (status.grants?.some(g => g.key === key && (g.scope === 'session' || g.scope === 'always'))) return allow
  return { ...ask(reason), rule: { key, label: label.slice(0, 96) } }
}

const routine = new Set(('git ls pwd cd cat head tail less wc rg grep egrep fgrep ag find fd sed sort uniq cut tr diff cmp ' +
  'echo printf test true false stat file du df date which uname whoami mkdir touch cp mv rm rmdir tee chmod ' +
  'npm npx pnpm yarn bun node deno python python3 pip pip3 uv pytest make go cargo rustc tsc eslint vitest ' +
  'nl realpath readlink dirname basename tree jq paste fold column strings od xxd md5sum sha256sum free nproc sleep').split(' '))

function patchVerdict(root: string, cwd: string, command: string): Verdict | undefined {
  const lines = command.trim().split('\n')
  const header = /^(\S+)\s+<<\s*'([A-Za-z_]\w*)'$/.exec(lines[0])
  if (!header || path.basename(header[1]) !== 'apply_patch') return
  const [, tool, marker] = header
  const prefix = `/native/${path.basename(root)}/tmp/arg0-linux/`
  const review = ask('需要核对补丁工具、修改范围或删除操作')
  if (tool !== 'apply_patch' && !(tool.startsWith(prefix) && /^codex-arg0[\w-]+\/apply_patch$/.test(tool.slice(prefix.length)))) return review
  if (/[\r\x00]/.test(command) || lines.indexOf(marker) !== lines.length - 1 || lines[1] !== '*** Begin Patch' || lines.at(-2) !== '*** End Patch') return review
  let files = 0
  for (const line of lines.slice(2, -2)) {
    if (!line.trimStart().startsWith('***') || line === '*** End of File') continue
    const file = /^\*\*\* (?:Add|Update) File: (.+)$/.exec(line)?.[1].trim()
    if (!file || file.includes('\\') || file.split('/').includes('..')) return review
    const target = path.resolve(cwd, file)
    if (!inside(root, target) || sensitive(target) || [root, root + '/haven', root + '/dashboard'].includes(target)) return review
    files++
  }
  return files ? allow : review
}

// CC 的词法护栏只检查裸命令。先拆开 Codex 常见的 /bin/bash -lc '…'，
// 其他嵌套执行、动态命令和提权请求只允许单次审批。
function commandVerdict(status: ApprovalStatus, root: string, cwd: string, original: string): Verdict {
  let command = original
  const outer = splitCommand(original)
  if (outer.length === 1 && !outer[0].redirects.length && outer[0].words.length === 3 &&
      /^(?:ba|z)?sh$/.test(path.basename(outer[0].words[0])) && /^-l?c$/.test(outer[0].words[1])) {
    command = outer[0].words[2]
  }
  const patch = patchVerdict(root, cwd, command)
  if (patch) return patch
  if (!command.trim() || /[\x00`]|\$(?!['"\s]|$)|(?:^|[\s;|&])\$['"]|<<|<\s*[^&]/.test(command)) return ask('需要核对动态命令或输入来源')
  const projects = ['dashboard', 'haven'].map(dir => path.join(root, dir))
  const result = classifyBash(command, { cwd, background: false, writeDirs: [root, ...projects],
    mainCheckouts: projects, worktreeRoot: root })
  if (result.level !== 'allow') return ask(result.reason)
  let unknown = ''
  let dir = cwd
  const segments = splitCommand(command)
  if (!segments.length) return ask('无法核对命令')
  for (const { words, redirects } of segments) {
    let start = 0
    while (/^(?:CI|NODE_ENV|NEXT_TELEMETRY_DISABLED|PYTHONDONTWRITEBYTECODE|PYTHONUNBUFFERED|NO_COLOR|TZ)=[\w./+-]+$/.test(words[start])) start++
    const [bin, ...args] = words.slice(start)
    const name = path.basename(bin || '')
    if (['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'make', 'npx'].includes(name) &&
        args.some(a => /^(?:publish|unpublish|deploy|release)(?::|$)/.test(a))) return ask('需要核对发布操作')
    if (name === 'rm' && args.some(a => /^-[a-z]*r/i.test(a) || a === '--recursive')) return ask('递归删除需要核对范围')
    if (name === 'git' && args.some(a => ['-c', '--config-env', 'send-pack', 'update-ref', 'filter-branch'].includes(a))) {
      return ask('需要核对 Git 配置或引用变更')
    }
    if (['curl', 'wget', 'http'].includes(name) && args.some(a => /^(?:-X|--request=|--method=)DELETE$/i.test(a))) return ask('发 DELETE 请求')
    if (!name || /^(?:sh|bash|zsh|dash|eval|exec|source|\.|sudo|env|xargs|command|time|timeout|nohup|setsid|ssh|scp|kill|docker|systemctl)$/.test(name)
        || /^[A-Za-z_]\w*=/.test(bin) || (name === 'find' && args.some(a => a.startsWith('-exec') || a === '-delete'))
        || (/^(?:python3?|node|bun|deno)$/.test(name) && args.some(a => /^-(?:c|e|p)|^--(?:eval|print)/.test(a)))) {
      return ask('需要核对脚本或系统操作')
    }
    for (const word of [...args, ...redirects]) {
      const arg = word.replace(/^--?[\w-]+=/, '')
      const target = path.resolve(dir, arg)
      if (sensitive(target)) return ask('涉及凭据或运行配置')
      if (arg.startsWith('~') || (!inside(root, target) && target !== '/dev/null')) return ask('涉及工作区外的路径')
      if (['rm', 'rmdir', 'mv'].includes(name) && (projects.includes(target) || target === root || /[*?\[]/.test(arg))) return ask('需要核对删除或移动范围')
    }
    if (name === 'cd') {
      if (args.length !== 1 || args[0].startsWith('-')) return ask('无法核对切换目录')
      dir = path.resolve(dir, args[0])
    }
    if (name === 'git' && args.includes('push')) {
      const push = args.slice(args.indexOf('push') + 1)
      const [remote, ...refs] = push.filter(a => !a.startsWith('-'))
      if (remote !== 'origin' || !refs.length || push.some(a => a.startsWith('-') && !['-u', '--set-upstream', '--dry-run'].includes(a))
          || refs.some(a => !/^[\w./-]+(?::[\w./-]+)?$/.test(a) || /^(?:refs\/heads\/)?(?:main|master|HEAD)$/.test(a.split(':').pop()!))) {
        return ask('需要核对推送目标和参数')
      }
    }
    if (!routine.has(name) || (bin.includes('/') && bin !== '/opt/codex/rg' && bin !== `/usr/bin/${name}` && bin !== `/bin/${name}`)) unknown = name
  }
  if (!unknown) return allow
  if (segments.length !== 1 || !/^[\w.-]+$/.test(unknown)) return ask('需要核对组合命令')
  const relative = path.relative(root, cwd) || '.'
  return reusable(status, ['command', relative, original], relative + ' · ' + unknown, '仅匹配同一相对目录下完全相同的命令')
}

export function nativeVerdict(status: ApprovalStatus, rpc: NativePending): Verdict {
  const root = status.workspace_root
  const message = rpc.message
  const p = message?.params || {}
  const item = rpc.item || {}
  if (p.protectedGit === true) return ask('即将推送到远端，请确认实际分支')
  if (!root || !/^\/workspaces\/[a-f0-9]{64}$/.test(root) || !message || message.id !== rpc.rpc_id) return ask('无法核对工作区或请求')
  if (p.additionalPermissions || p.networkApprovalContext || p.grantRoot) return ask('需要额外访问权限')
  if (message.method === 'item/commandExecution/requestApproval') {
    const cwd = p.cwd ?? item.cwd
    const command = p.command ?? item.command
    if (typeof command !== 'string' || typeof cwd !== 'string' || !path.isAbsolute(cwd) || !inside(root, path.resolve(cwd)) || sensitive(cwd)
        || (item.cwd && item.cwd !== cwd) || (item.command && item.command !== command)) return ask('无法核对命令或工作目录')
    return commandVerdict(status, root, path.resolve(cwd), command)
  }
  if (message.method !== 'item/fileChange/requestApproval' || !Array.isArray(item.changes) || !item.changes.length) return ask('无法核对文件变更')
  const deleted: string[] = []
  for (const change of item.changes) {
    const kind = change?.kind?.type ?? change?.kind
    if (typeof change?.path !== 'string' || !change.path || change.kind?.move_path || change.kind?.movePath || change.movePath || change.move_path ||
        !['add', 'update', 'delete'].includes(kind)) return ask('需要核对文件变更范围')
    const target = path.resolve(root, change.path)
    if (!inside(root, target) || sensitive(target) || [root, root + '/dashboard', root + '/haven'].includes(target)) return ask('涉及工作区外路径、项目根目录或敏感文件')
    if (kind === 'delete') deleted.push(path.relative(root, target))
  }
  if (!deleted.length) return allow
  if (item.changes.length !== 1) return ask('涉及多文件删除或混合变更')
  return reusable(status, ['delete', deleted[0]], '删除 · ' + deleted[0], '仅匹配删除同一相对路径的文件')
}

export function nativeCards(session: string, request: string, status: ApprovalStatus) {
  return (status.pending || []).flatMap(rpc => {
    const card = workApproval(session, request, rpc)
    if (!card) return []
    const verdict = nativeVerdict(status, rpc)
    if (verdict.auto) return []
    return [{ ...card, nativeRule: verdict.rule && verdict.rule.label + ' · ' + verdict.rule.key.slice(0, 8),
      description: [verdict.rule ? verdict.reason : '每次确认 · ' + verdict.reason, card.description].filter(Boolean).join('。') }]
  })
}
