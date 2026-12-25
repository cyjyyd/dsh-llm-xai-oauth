'use strict'
/**
 * CI offline network guard for strict-Host packed smokes.
 *
 * Rejects and records any non-loopback TCP/TLS/DNS request. Loopback
 * (127.0.0.0/8, ::1, localhost) and Unix-domain sockets stay available for
 * the packed Host, its loopback mock and the DSH profile IPC. No credential is
 * read or logged. The guard log path comes from CI_NET_GUARD_LOG.
 */
const fs = require('node:fs')
const net = require('node:net')
const tls = require('node:tls')
const dns = require('node:dns')

function log(entry) {
  const file = process.env.CI_NET_GUARD_LOG
  if (!file) return
  try { fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`) } catch { /* best effort */ }
}
function isLoopback(host) {
  if (host === undefined || host === null || host === '') return true
  const value = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (value === 'localhost' || value === '::1' || value === '0:0:0:0:0:0:0:1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(value)
}
function inspectArgs(args) {
  const first = args[0]
  if (first !== null && typeof first === 'object') return first
  const options = {}
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/u.test(first))) {
    options.port = Number(first)
    if (typeof args[1] === 'string') options.host = args[1]
  } else if (typeof first === 'string') options.path = first
  return options
}
function block(kind, options) {
  const host = options && typeof options === 'object' ? (options.host ?? options.servername) : undefined
  log({ kind, blocked: true, host: host === undefined ? null : String(host), port: options?.port ?? null, path: options?.path ?? null })
  const error = new Error(`CI_NET_GUARD_BLOCKED non-loopback network request to ${String(host)}`)
  error.code = 'CI_NET_GUARD_BLOCKED'
  return error
}
function guard(kind, args) {
  const options = inspectArgs(args)
  if (options.path !== undefined && options.host === undefined) return undefined
  if (isLoopback(options.host)) return undefined
  return block(kind, options)
}
const originalConnect = net.connect
net.connect = function patchedConnect(...args) { const error = guard('net.connect', args); if (error !== undefined) throw error; return originalConnect.apply(this, args) }
const originalCreateConnection = net.createConnection
net.createConnection = function patchedCreateConnection(...args) { const error = guard('net.createConnection', args); if (error !== undefined) throw error; return originalCreateConnection.apply(this, args) }
const originalTlsConnect = tls.connect
tls.connect = function patchedTlsConnect(...args) { const error = guard('tls.connect', args); if (error !== undefined) throw error; return originalTlsConnect.apply(this, args) }
const originalLookup = dns.lookup
dns.lookup = function patchedLookup(hostname, ...rest) {
  if (!isLoopback(hostname)) {
    const error = block('dns.lookup', { host: hostname })
    const cb = rest.find(value => typeof value === 'function')
    if (typeof cb === 'function') { process.nextTick(() => cb(error)); return undefined }
    throw error
  }
  return originalLookup.call(this, hostname, ...rest)
}
log({ kind: 'ci-network-guard-installed', pid: process.pid })
