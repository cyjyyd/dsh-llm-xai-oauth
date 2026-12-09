/**
 * Isolate every test file from the operator's real credential store.
 *
 * `loadStoredTokens` searches the home directory, so a test that forgot an
 * explicit temp home could otherwise read the real `~/.grok-bridge` grant and
 * print it in an assertion diff. Import this module first in each test file.
 */
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = join(tmpdir(), `dsh-xai-isolated-${process.pid}`)
mkdirSync(home, { recursive: true })
process.env.USERPROFILE = home
process.env.HOME = home
process.env.DSH_HOME = home
process.env.XDG_CONFIG_HOME = join(home, '.config')
