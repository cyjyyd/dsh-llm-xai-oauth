# Manual recovery from a locked token store

`dsh-llm-xai-oauth` keeps every write to the token store inside one
cross-process transaction guarded by a lock file next to the token file
(`~/.grok-bridge/refresh.lock` by default). The lock records its owner (pid and
a unique token).

When a process dies while holding the lock, or when the lock file is damaged,
the plugin **does not remove it automatically**. It reports the exact file:

```
xAI OAuth token store lock at /home/you/.grok-bridge/refresh.lock belongs to a
process that is no longer running (pid 12345). Remove that file only after
confirming no other dsh or CLI process is signing in, then retry.
```

or

```
xAI OAuth token store lock at /home/you/.grok-bridge/refresh.lock is unreadable;
remove it only after confirming no other process is signing in.
```

This is deliberate. On a plain filesystem there is no atomic
"remove only if it still belongs to that dead owner", so an automatic reaper
could detach a newer, live lock and let two transactions run at once. Automatic
crash recovery is deferred; manual recovery is the supported path.

## Steps

1. **Stop every participating writer.** Close the dsh Host (Desktop or Web),
   stop the `dsh-llm-xai-oauth daemon` service if it is installed, and make sure
   no `dsh-llm-xai-oauth login` / `refresh` command is running. Writers on other
   machines that share the same home directory count too.
2. **Confirm no transaction is in flight.** The reported owner pid must be gone
   (`ps -p <pid>` on Linux/macOS, Task Manager or `tasklist /FI "PID eq <pid>"`
   on Windows), and you must not know of another Host that is signing in.
3. **Remove only the reported lock file**, for example:

   ```sh
   rm ~/.grok-bridge/refresh.lock
   ```

   ```powershell
   Remove-Item "$HOME\.grok-bridge\refresh.lock"
   ```

   If the plugin reported a different path, use exactly that path.
4. **Retry the operation** (`dsh-llm-xai-oauth login`, `refresh`, or just start
   the Host again). If the same lock error returns, another writer is still
   active somewhere — find and stop it instead of deleting the lock again.

## What not to do

- Do not delete `auth.json` (the credential) to clear a lock. The lock and the
  credential are different files, and deleting the credential forces a new
  sign-in.
- Do not delete `rejected-tokens.json`. It records grants the authorization
  server permanently refused; removing it lets a dead grant be adopted again.
- Do not remove a lock while any writer is running, and do not script an
  age-based cleanup. A lock is never stale merely because it is old.
- Do not remove a lock you were not told about.

## Limits of the guarantee

- Protection is cooperative: another program that writes the token file without
  taking this lock cannot be serialized with the plugin.
- Filesystems without hard links cannot publish the lock atomically; the plugin
  fails with an explicit error instead of using an unsafe fallback. Move the
  store to a local filesystem that supports hard links.
- A waiter that finds the lock held by a process that is still alive keeps
  waiting until its own bounded timeout and then reports the live pid; it never
  steals the lock.
