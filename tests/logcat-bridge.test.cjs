// The Logcat stream as Electron runs it: the real router and worker behind
// electron/logcat.cjs, with a scripted adb.
const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {spawnSync} = require('node:child_process')
const {session} = require('./session.cjs')
const {fixture, long} = require('./logcat-fixture.cjs')
const {createLogcat} = require('../electron/logcat.cjs')

const delay = ms => new Promise(done => setTimeout(done, ms))
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

function setup(t, create = true) {
  const f = fixture(t)
  const s = session(t, !create)
  if (create) s.create()
  // Platform Tools installed by Studio take precedence over any other adb.
  fs.mkdirSync(path.join(s.env.BS_DATA, 'platform-tools'))
  fs.copyFileSync(f.env.BS_ADB, path.join(s.env.BS_DATA, 'platform-tools', 'adb'))
  const env = {...s.env, RECORD:f.env.RECORD, STATE:f.env.STATE}
  const router = path.join(env.BS_BIN, 'router')
  const logcat = createLogcat(router, s.env.BS_APP, env)
  t.after(() => logcat.stop())
  const key = s.call('info').key
  const send = async (id, command) => JSON.parse(await logcat.send(id, JSON.stringify(command)))
  return {f, s, env, router, logcat, key, send}
}

test('the router starts one stream for the open project and the selected device', async t => {
  const {f, logcat, key, send} = setup(t)
  const id = await logcat.start({key, serial:'phone'})
  const opened = await send(id, {op:'open', query:'package:mine'})
  assert.deepEqual([opened.state, opened.mine], ['live', 'com.example.orbit'])
  const feed = await f.feed()
  assert.deepEqual([feed.info.serial, feed.info.args], ['phone', ['logcat', '-v', 'long']])
  feed.write(Buffer.concat([
    long({time:1, pid:1, tag:'ActivityManager', text:'Start proc 77:com.example.orbit/u0a1 for activity'}),
    long({time:2, pid:77, tag:'Orbit', text:'hello'}), long({time:3, pid:78, tag:'Other', text:'not mine'})]))
  // A held poll resolves when the matching row arrives.
  const reply = await send(id, {op:'poll', seen:opened.v, wait:true, from:0, count:10})
  assert.deepEqual(reply.rows.map(r => r.at(-1)), ['hello'])
  // Commands are bounded and single-line.
  await assert.rejects(logcat.send(id, '{"op":"poll"}\n{"op":"clear"}'), /Invalid Logcat command/)
  await assert.rejects(logcat.send(id, {op:'poll'}), /Invalid Logcat command/)
  await assert.rejects(logcat.send(id + 1, '{"op":"wake"}'), /Logcat closed/)
  // Stopping ends the worker and adb, and rejects what was still waiting.
  const adb = f.events().filter(e => e.args[2] === 'logcat').map(e => e.pid)
  const held = send(id, {op:'poll', seen:reply.v, wait:true})
  await delay(50)
  await Promise.all([assert.rejects(held, /Logcat closed/), logcat.stop(id)])
  for (let i = 0; i < 100 && adb.some(alive); i++) await delay(10)
  assert.deepEqual(adb.filter(alive), [])
  await assert.rejects(logcat.send(id, '{"op":"wake"}'), /Logcat closed/)
})

test('a new stream replaces the previous one, per device', async t => {
  const {f, logcat, key, send} = setup(t)
  const first = await logcat.start({key, serial:'phone'})
  await send(first, {op:'open', query:''})
  const one = await f.feed()
  const closed = new Promise(done => one.once('close', done))
  const second = await logcat.start({key, serial:'other'})
  assert.notEqual(second, first)
  await closed
  await assert.rejects(logcat.send(first, '{"op":"wake"}'), /Logcat closed/)
  assert.equal((await send(second, {op:'open', query:''})).state, 'live')
  assert.equal((await f.feed(1)).info.serial, 'other')
})

test('requests without the project key or a valid serial start nothing', async t => {
  const {f, logcat, key, env, router} = setup(t)
  for (const bad of [{key, serial:'-s'}, {key, serial:'a b'}, {key:'x', serial:'phone'}, {serial:'phone'}, null]) {
    await assert.rejects(logcat.start(bad), /Invalid Logcat request/)
  }
  // The router checks again, and reports on stderr only.
  for (const [k, serial] of [['0'.repeat(32), 'phone'], [key, '-s'], [key, '']]) {
    const r = spawnSync(router, ['logcat'], {env:{...env, BS_LOGCAT_KEY:k, BS_LOGCAT_SERIAL:serial}, input:'', timeout:5000})
    assert.equal(r.status, 1)
    assert.equal(r.stdout.length, 0)
    assert.ok(r.stderr.length)
  }
  const id = await logcat.start({key:'0'.repeat(32), serial:'phone'})
  await assert.rejects(logcat.send(id, '{"op":"open"}'), /Project changed/)
  assert.deepEqual(f.events().filter(e => e.args[2] === 'logcat'), [])
})

test('saved filters go through the router', t => {
  const {s} = setup(t)
  assert.deepEqual(s.call('logcatFilters', {action:'list'}), {filters:[]})
  const filters = [{name:'Mine', query:'package:mine level:warn'}]
  assert.deepEqual(s.call('logcatFilters', {action:'save', filters}), {filters})
  assert.deepEqual(s.call('logcatFilters', {action:'list'}), {filters})
  assert.match(s.denied('logcatFilters', {action:'save', filters:[{name:'', query:'x'}]}), /up to 32 filters/)
})
