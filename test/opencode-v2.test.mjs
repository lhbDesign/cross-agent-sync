import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6ZkAAAAASUVORK5CYII='
const hash = 'a'.repeat(64)

function fixture(t, kind) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ass-opencode-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const data = path.join(home, 'xdg')
  const folder = path.join(data, 'opencode')
  fs.mkdirSync(folder, { recursive: true })
  const db = path.join(folder, 'opencode.db')
  const sql = [
    "create table project(id text primary key, worktree text);",
    "insert into project values ('p','/tmp');",
  ]
  if (kind === 'v1' || kind === 'mixed') sql.push(`
    create table session(id text primary key, project_id text, directory text, title text,
      time_created integer, time_updated integer, model text, parent_id text);
    create table message(id text primary key, session_id text, time_created integer, data text);
    create table part(id text primary key, message_id text, time_created integer, data text);
    insert into session values ('ses_legacy','p','/tmp','V1 control',1,10,null,null),
      ('ses_new','p','/tmp','stale duplicate',1,200,null,null);
    insert into message values ('old','ses_legacy',1,'{"role":"user"}'),
      ('duplicate','ses_new',1,'{"role":"user"}');
    insert into part values ('p1','old',1,'{"type":"text","text":"legacy prompt"}'),
      ('p2','duplicate',1,'{"type":"text","text":"stale prompt"}');
  `)
  if (kind === 'v2' || kind === 'mixed') sql.push(`
    -- Business fields follow OpenCode v2.5.1 schema.gen.ts and projector.ts.
    create table session_v2(id text primary key, project_id text, directory text, title text,
      time_created integer, time_updated integer, model text, parent_id text,
      tokens_input integer default 0, tokens_output integer default 0, tokens_reasoning integer default 0,
      tokens_cache_read integer default 0, tokens_cache_write integer default 0, cost real default 0);
    create table session_message(id text primary key, session_id text, type text, seq integer,
      time_created integer, data text);
    create table session_part(message_id text, session_id text, ordinal integer, type text, data text);
    create table blob(hash text primary key, data blob);
    insert into session_v2 values
      ('ses_new','p','/tmp','V2 control',1,100,'{"providerID":"p","modelID":"real-model"}',null,2,3,4,5,6,0.01),
      ('ses_child','p','/tmp','child',1,300,null,'ses_new',0,0,0,0,0,0);
    insert into session_message values
      ('u0','ses_new','user',1,90,'{"text":"first prompt"}'),
      ('a0','ses_new','assistant',2,90,'{"content":[{"type":"text","text":"inline older response"}]}'),
      ('u1','ses_new','user',3,2,'{"text":"the original\nsecond line","files":[{"name":"pixel.png","mime":"image/png","source":{"type":"inline"},"uri":"media:${hash}"}]}'),
      ('a1','ses_new','assistant',4,2,'{"content":[],"tokens":{"input":2,"output":3,"reasoning":4,"cache":{"read":5,"write":6}}}'),
      ('u2','ses_new','user',5,10,'{"text":"<system-reminder>injected</system-reminder>"}'),
      ('end','ses_new','idle',6,10,'{}'),
      ('child','ses_child','user',1,10,'{"text":"subagent"}');
    insert into session_part values
      ('a1','ses_new',1,'text','{"type":"text","text":"second block"}'),
      ('a1','ses_new',0,'text','{"type":"text","text":"first block"}'),
      ('a1','ses_new',2,'reasoning','{"type":"reasoning","text":"hidden reasoning"}');
    insert into blob values ('${hash}',x'${Buffer.from(png,'base64').toString('hex')}');
  `.replace('the original\nsecond line', 'the original\\nsecond line'))
  execFileSync('sqlite3', [db], { input: sql.join('\n') })
  const baseEnv = { ...process.env, ASS_HOME: home, ASS_DATA_DIR: path.join(home, 'data'),
    ASS_CONFIG_DIR: path.join(home, 'config'), XDG_DATA_HOME: data }
  delete baseEnv.ASS_OPENCODE_DB
  const before = fs.readFileSync(db)
  return {
    run: (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: home, env: baseEnv, encoding: 'utf8' }),
    unmodified: () => assert.deepEqual(fs.readFileSync(db), before),
  }
}

test('OpenCode V1 still lists and exports the original prompt', (t) => {
  const f = fixture(t, 'v1')
  assert.match(f.run('list', '--all', '--agent', 'opencode'), /legacy prompt/)
  assert.match(f.run('last', 'opencode:ses_legacy'), /legacy prompt/)
  f.unmodified()
})

for (const kind of ['v2', 'mixed']) test(`OpenCode ${kind}: list, show, last, order, images and deduplication`, (t) => {
  const f = fixture(t, kind)
  const sessions = JSON.parse(f.run('list', '--all', '--agent', 'opencode', '--json'))
  assert.deepEqual(sessions.map(s => s.id), kind === 'mixed' ? ['ses_new','ses_legacy'] : ['ses_new'])
  assert.equal(sessions[0].preview, 'the original second line')
  assert.equal(sessions[0].model, 'real-model')
  assert.equal(sessions[0].usage.total, 20)
  const { turns } = JSON.parse(f.run('show', 'opencode:ses_new', '--full', '--json'))
  assert.deepEqual(turns.map(t => t.text), ['first prompt','inline older response',
    'the original\nsecond line','first block\nsecond block'])
  assert.equal(turns[3].usage.cacheRead, 5)
  assert.match(f.run('last', 'opencode:ses_new'), /the original\nsecond line/)
  assert.equal(f.run('inputs', 'opencode:ses_new', '--round', '2', '--raw').trim(), 'the original\nsecond line')
  const exported = JSON.parse(f.run('last', 'opencode:ses_new', '--json'))
  assert.equal(exported.images.length, 1)
  assert.deepEqual(fs.readFileSync(exported.images[0]), Buffer.from(png,'base64'))
  f.unmodified()
})

test('OpenCode unrecognized schema is reported via agents', (t) => {
  const f = fixture(t, 'unknown')
  const status = JSON.parse(f.run('agents', '--fast', '--json')).find(s => s.id === 'opencode')
  assert.equal(status.available, false)
  assert.match(status.hint, /无法识别/)
  f.unmodified()
})
