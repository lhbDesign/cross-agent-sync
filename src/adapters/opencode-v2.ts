import path from 'node:path'
import { lit, type Db } from '../sqlite'
import type { ImagePart, ReadOptions, SessionMeta, Turn } from '../types'
import { cleanUserText, gitRoot, isInjected, plain, projectName } from '../util'
import { sessionTitle } from './title'
import { normalizeUsage } from './usage'

/** OpenCode 2.5: user text/files are stored on the message; assistant content
 * may be inline (migrated rows) or projected into session_part. */
const userText = "case when json_valid(m.data) then json_extract(m.data,'$.text') end"

type SessionRow = {
  id: string; directory: string; worktree: string | null; title: string | null; model: string | null
  time_created: number; time_updated: number; turns: number; bubbles: number; lasttxt: string | null
  tokens_input: number; tokens_output: number; tokens_reasoning: number
  tokens_cache_read: number; tokens_cache_write: number; cost: number
}

function parse(data: unknown): Record<string, any> {
  if (typeof data !== 'string') return {}
  try {
    const value = JSON.parse(data)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}

function visibleText(value: unknown): string {
  const text = typeof value === 'string' ? cleanUserText(value) : ''
  return isInjected(text) ? '' : text
}

export function listV2(d: Db, tables: Set<string>, source: string): SessionMeta[] {
  const project = tables.has('project')
  const rows = d.query<SessionRow>(
    `select s.id, s.directory, s.title, s.model, s.time_created, s.time_updated,
            s.tokens_input, s.tokens_output, s.tokens_reasoning, s.tokens_cache_read, s.tokens_cache_write, s.cost,
            ${project ? 'p.worktree' : 'null'} as worktree,
            (select count(*) from session_message m where m.session_id = s.id and m.type = 'user') as turns,
            (select count(*) from session_message m where m.session_id = s.id and m.type in ('user','assistant')) as bubbles,
            (select ${userText} from session_message m where m.session_id = s.id and m.type = 'user'
              order by m.seq desc limit 1) as lasttxt
       from session_v2 s ${project ? 'left join project p on p.id = s.project_id' : ''}
      where s.parent_id is null order by s.time_updated desc`,
  )
  const needsFallback = rows.filter((r) => r.turns > 1 && !visibleText(r.lasttxt))
  const fallback = new Map<string, string>()
  for (let i = 0; i < needsFallback.length; i += 200) {
    const ids = needsFallback.slice(i, i + 200).map(({ id }) => lit(id)).join(',')
    for (const r of d.query<{ session_id: string; text: string }>(
      `select m.session_id, ${userText} as text from session_message m
        where m.type = 'user' and m.session_id in (${ids}) order by m.session_id, m.seq desc`,
    )) {
      const text = visibleText(r.text)
      if (text && !fallback.has(r.session_id)) fallback.set(r.session_id, text)
    }
  }
  return rows.map((r) => {
    const cwd = r.directory || r.worktree || null
    const repo = cwd ? gitRoot(cwd) : null
    const tokens = {
      input: r.tokens_input, output: r.tokens_output, reasoning: r.tokens_reasoning,
      cacheRead: r.tokens_cache_read, cacheWrite: r.tokens_cache_write,
    }
    const total = Object.values(tokens).reduce((sum, value) => sum + (value || 0), 0)
    const model = parse(r.model)
    return {
      key: `opencode:${r.id}`, agent: 'opencode', agentLabel: 'OpenCode', id: r.id,
      title: sessionTitle(r.title) || '(空会话)', preview: plain(visibleText(r.lasttxt) || fallback.get(r.id) || '', 140),
      cwd, repo, project: projectName(repo || cwd), startedAt: r.time_created || null,
      updatedAt: r.time_updated || null, turns: Number(r.turns) || 0, bubbles: Number(r.bubbles) || 0,
      model: (model.modelID || model.id || (Object.keys(model).length === 0 ? r.model : null)) ?? null, branch: null,
      source, size: 0, extra: { openCodeSchema: 2 },
      usage: total || r.cost ? { ...tokens, total, cost: r.cost, unit: 'token' } : undefined,
    }
  })
}

type MessageRow = { id: string; type: 'user' | 'assistant'; t: number; data: string }

export function readV2(d: Db, tables: Set<string>, id: string, opts: ReadOptions): Turn[] {
  const select = `select id, type, time_created as t, data, seq from session_message
                   where session_id = ${lit(id)} and type in ('user','assistant')`
  const tail = Number.isFinite(opts.tail) ? Math.max(0, Math.trunc(opts.tail!)) : 0
  const rows = d.query<MessageRow>(tail
    ? `select * from (${select} order by seq desc limit ${tail}) order by seq`
    : `${select} order by seq`)
  const assistant = rows.filter((r) => r.type === 'assistant')
  const parts = new Map<string, Record<string, any>[]>()
  if (tables.has('session_part')) {
    for (let i = 0; i < assistant.length; i += 200) {
      const ids = assistant.slice(i, i + 200).map(({ id }) => lit(id)).join(',')
      for (const p of d.query<{ message_id: string; type: string; data: string }>(
        `select message_id, type, data from session_part where session_id = ${lit(id)}
          and message_id in (${ids}) order by message_id, ordinal`,
      )) {
        if (!parts.has(p.message_id)) parts.set(p.message_id, [])
        parts.get(p.message_id)!.push({ ...parse(p.data), type: p.type })
      }
    }
  }
  const result: Turn[] = []
  for (const row of rows) {
    const data = parse(row.data)
    if (row.type === 'user') {
      const images: ImagePart[] = []
      const files: NonNullable<Turn['files']> = []
      for (const file of Array.isArray(data.files) ? data.files : []) {
        if (!file || typeof file !== 'object') continue
        const mime = typeof file.mime === 'string' ? file.mime : ''
        if (mime.startsWith('image/')) {
          let base64 = typeof file.data === 'string' ? file.data : ''
          const hash = /^media:([0-9a-f]{64})$/.exec(typeof file.uri === 'string' ? file.uri : '')?.[1]
          if (!base64 && hash && tables.has('blob')) {
            const blob = d.query<{ bytes: string }>(`select hex(data) as bytes from blob where hash = ${lit(hash)}`)[0]
            if (blob?.bytes) base64 = Buffer.from(blob.bytes, 'hex').toString('base64')
          }
          if (base64) {
            images.push({ mediaType: mime, base64 })
            continue
          }
        }
        const uri = typeof file.source?.uri === 'string' ? file.source.uri : ''
        let filePath: string | undefined
        if (uri.startsWith('file:')) {
          try { filePath = decodeURIComponent(new URL(uri).pathname) } catch { /* invalid URI */ }
        } else if (uri && !/^[a-z][a-z0-9+.-]*:/i.test(uri)) filePath = uri
        if (file.name || filePath) files.push({ name: String(file.name || path.basename(filePath!)), path: filePath })
      }
      const text = images.length ? cleanUserText(typeof data.text === 'string' ? data.text : '') : visibleText(data.text)
      if (text || images.length || files.length) result.push({
        role: 'user', text, at: row.t || undefined,
        images: images.length ? images : undefined, files: files.length ? files : undefined,
      })
      continue
    }
    const content = parts.get(row.id) ?? (Array.isArray(data.content) ? data.content : [])
    const texts: string[] = []
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') texts.push(part.text)
      else if (part?.type === 'tool') {
        const input = part.state?.input || {}
        const v = input.filePath || input.path || input.pattern || input.command
        if (typeof v === 'string') texts.push(`▸ ${part.name || 'tool'}: ${plain(v, 100)}`)
      }
    }
    const text = cleanUserText(texts.join('\n'))
    if (text) result.push({ role: 'assistant', text, at: row.t || undefined, usage: normalizeUsage(data) })
  }
  return result
}
