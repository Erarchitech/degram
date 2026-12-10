import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { descriptorForDgTarget } from './dg-target-config'
import {
  claimLegacyPartitionOwnership,
  createFileStorageIo,
  type EnvironmentStorageDeps,
  legacyOriginForAdoption,
  markLegacyPartitionAdopted,
  partitionForTarget,
  persistDgTargetSettings,
  readLegacyPartitionOwnership,
  selectedTargetState
} from './environment-storage'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function temporaryStorage(initial?: Record<string, unknown>): { deps: EnvironmentStorageDeps; config: string; journal: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'degram-environment-storage-'))
  roots.push(root)
  const config = path.join(root, 'degram.json')
  const journal = path.join(root, 'environment-ownership.json')

  if (initial) {
    fs.writeFileSync(config, JSON.stringify(initial, null, 2), 'utf8')
  }

  return {
    config,
    journal,
    deps: {
      configFile: config,
      journalFile: journal,
      readFile: file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
      writeFile: (file, text) => fs.writeFileSync(file, text, 'utf8'),
      replaceFile: (temporary, destination) => fs.renameSync(temporary, destination),
      temporaryFileFor: destination => path.join(path.dirname(destination), `.${path.basename(destination)}.tmp`)
    }
  }
}

describe('environment target storage', () => {
  it('merges schema v2 settings without losing adapter or unknown keys', () => {
    const { deps, config } = temporaryStorage({
      sentinel: { preserve: true },
      revitPython: 'C:\\adapter\\python.exe',
      revitMcpDir: 'C:\\adapter',
      dgOrigin: 'http://localhost:8080'
    })

    const developer = descriptorForDgTarget('developer', 'http://localhost:8080')
    const demo = descriptorForDgTarget('demo', 'https://dg.173-249-46-99.nip.io')

    persistDgTargetSettings(deps, 'demo', { developer, demo })

    expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toMatchObject({
      sentinel: { preserve: true },
      revitPython: 'C:\\adapter\\python.exe',
      revitMcpDir: 'C:\\adapter',
      schemaVersion: 2,
      dgTargetsRevision: 2,
      activeDgTarget: 'demo',
      dgTargets: {
        developer: { origin: 'http://localhost:8080' },
        demo: { origin: 'https://dg.173-249-46-99.nip.io' }
      }
    })
  })

  it('does not overwrite malformed settings', () => {
    const { deps, config } = temporaryStorage()
    fs.writeFileSync(config, '{not JSON', 'utf8')
    const developer = descriptorForDgTarget('developer', 'http://localhost:8080')
    const demo = descriptorForDgTarget('demo', 'https://dg.173-249-46-99.nip.io')

    expect(() => persistDgTargetSettings(deps, 'developer', { developer, demo })).toThrow(/not valid JSON/)
    expect(fs.readFileSync(config, 'utf8')).toBe('{not JSON')
  })

  it('does not replace the source file when an atomic write fails', () => {
    const { deps, config } = temporaryStorage({ sentinel: 'original' })

    const failed: EnvironmentStorageDeps = {
      ...deps,
      writeFile: (): void => {
        throw new Error('disk full')
      }
    }

    const developer = descriptorForDgTarget('developer', 'http://localhost:8080')
    const demo = descriptorForDgTarget('demo', 'https://dg.173-249-46-99.nip.io')

    expect(() => persistDgTargetSettings(failed, 'developer', { developer, demo })).toThrow('disk full')
    expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toEqual({ sentinel: 'original' })
  })

  it('writes a durable legacy ownership claim before marking adoption and survives restart/repeat calls', () => {
    const { deps, journal } = temporaryStorage()

    expect(claimLegacyPartitionOwnership(deps, 'http://localhost:8080')).toMatchObject({
      origin: 'http://localhost:8080',
      partition: 'persist:degram-dg',
      stage: 'claimed'
    })
    expect(JSON.parse(fs.readFileSync(journal, 'utf8'))).toMatchObject({ stage: 'claimed' })
    expect(markLegacyPartitionAdopted(deps, 'http://localhost:8080')).toMatchObject({ stage: 'adopted' })
    expect(readLegacyPartitionOwnership(deps)).toMatchObject({ stage: 'adopted' })
    expect(markLegacyPartitionAdopted(deps, 'http://localhost:8080')).toMatchObject({ stage: 'adopted' })

    expect(() => claimLegacyPartitionOwnership(deps, 'http://127.0.0.1:8080')).toThrow(/cannot be reassigned/i)
  })

  it('rejects a malformed ownership journal without modifying it', () => {
    const { deps, journal } = temporaryStorage()
    fs.writeFileSync(journal, '{broken', 'utf8')

    expect(() => readLegacyPartitionOwnership(deps)).toThrow(/not valid JSON/)
    expect(fs.readFileSync(journal, 'utf8')).toBe('{broken')
  })

  it('only assigns the old partition to its proven Developer origin; Demo never receives it', () => {
    const { deps } = temporaryStorage()
    claimLegacyPartitionOwnership(deps, 'http://localhost:8080')
    const developer = descriptorForDgTarget('developer', 'http://localhost:8080')
    const demo = descriptorForDgTarget('demo', 'https://dg.173-249-46-99.nip.io')

    expect(partitionForTarget(deps, developer)).toBe('persist:degram-dg')
    expect(partitionForTarget(deps, demo)).toBe(demo.partition)
    expect(partitionForTarget(deps, demo)).not.toBe('persist:degram-dg')
  })

  it('adopts the legacy partition only for a loopback Developer origin and blocks conflicting explicit input', () => {
    expect(legacyOriginForAdoption('http://localhost:8080')).toBe('http://localhost:8080')
    expect(() => legacyOriginForAdoption('http://localhost:8080', 'http://127.0.0.1:8080')).toThrow(/conflicts/i)
    // The default Developer target is the remote Генпро stand: it never inherits the legacy partition.
    expect(legacyOriginForAdoption(undefined)).toBeNull()
    expect(legacyOriginForAdoption('https://10.0.5.4')).toBeNull()
    expect(() => legacyOriginForAdoption('http://dg.173-249-46-99.nip.io')).toThrow(/Developer target/i)
  })

  it('never records a remote origin as owner of the legacy partition', () => {
    const { deps, journal } = temporaryStorage()

    expect(() => claimLegacyPartitionOwnership(deps, 'https://10.0.5.4')).toThrow(/loopback/i)
    expect(fs.existsSync(journal)).toBe(false)
  })

  it('gives the remote Developer stand its own partition while localhost keeps the legacy one', () => {
    const { deps } = temporaryStorage()
    claimLegacyPartitionOwnership(deps, 'http://localhost:8080')
    const genpro = descriptorForDgTarget('developer', 'https://10.0.5.4')

    expect(partitionForTarget(deps, genpro)).toBe(genpro.partition)
    expect(partitionForTarget(deps, genpro)).not.toBe('persist:degram-dg')
  })

  it('keeps selected intent separate from a runtime that has not been created', () => {
    const selected = descriptorForDgTarget('demo', 'https://dg.173-249-46-99.nip.io')

    assert.deepEqual(selectedTargetState(selected), { selected, effectiveRuntime: null })
  })
})

describe('createFileStorageIo (first launch, antivirus locks)', () => {
  function firstLaunchHome(): { home: string; deps: EnvironmentStorageDeps } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'degram-file-io-'))
    roots.push(root)
    const home = path.join(root, 'DeGram', 'home')
    let counter = 0
    const io = createFileStorageIo(fs, { uuid: () => `t${(counter += 1)}` })

    return {
      home,
      deps: { configFile: path.join(home, 'degram.json'), journalFile: path.join(home, 'dg-environment-ownership.json'), ...io }
    }
  }

  it('persists the selected target when the DeGram home does not exist yet', () => {
    const { home, deps } = firstLaunchHome()

    const targets = {
      developer: descriptorForDgTarget('developer', 'https://10.0.5.4'),
      demo: descriptorForDgTarget('demo', 'https://dg.example.test')
    }

    expect(fs.existsSync(home)).toBe(false)
    persistDgTargetSettings(deps, 'developer', targets)

    const saved = JSON.parse(fs.readFileSync(deps.configFile, 'utf8'))
    expect(saved.activeDgTarget).toBe('developer')
    expect(saved.dgTargets.developer.origin).toBe('https://10.0.5.4')
    expect(fs.readdirSync(home)).toEqual(['degram.json'])
  })

  it('reads a missing file as absent', () => {
    const { deps } = firstLaunchHome()

    expect(deps.readFile(deps.configFile)).toBeNull()
  })

  it('retries a replace refused by a transient lock', () => {
    const sleeps: number[] = []
    let refusals = 2
    const renames: string[] = []

    const io = createFileStorageIo(
      {
        readFileSync: () => '{}',
        writeFileSync: () => undefined,
        mkdirSync: () => undefined,
        renameSync: (from, to) => {
          if (refusals > 0) {
            refusals -= 1
            throw Object.assign(new Error('locked'), { code: 'EPERM' })
          }

          renames.push(`${from}->${to}`)
        }
      },
      { uuid: () => 'u', sleep: ms => sleeps.push(ms), replaceRetryDelayMs: 7 }
    )

    io.replaceFile('a.tmp', 'a.json')

    expect(renames).toEqual(['a.tmp->a.json'])
    expect(sleeps).toEqual([7, 7])
  })

  it('gives up after the last attempt, removes the temporary file and keeps the cause', () => {
    const removed: string[] = []

    const io = createFileStorageIo(
      {
        readFileSync: () => '{}',
        writeFileSync: () => undefined,
        mkdirSync: () => undefined,
        renameSync: () => {
          throw Object.assign(new Error('locked'), { code: 'EBUSY' })
        },
        rmSync: file => {
          removed.push(file)
        }
      },
      { uuid: () => 'u', sleep: () => undefined, replaceAttempts: 3 }
    )

    expect(() => io.replaceFile('a.tmp', 'a.json')).toThrow(/locked/)
    expect(removed).toEqual(['a.tmp'])
  })

  it('does not retry a permanent failure', () => {
    let calls = 0

    const io = createFileStorageIo(
      {
        readFileSync: () => '{}',
        writeFileSync: () => undefined,
        mkdirSync: () => undefined,
        renameSync: () => {
          calls += 1
          throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        }
      },
      { uuid: () => 'u', sleep: () => undefined }
    )

    expect(() => io.replaceFile('a.tmp', 'a.json')).toThrow(/missing/)
    expect(calls).toBe(1)
  })
})
