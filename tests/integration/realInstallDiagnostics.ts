import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { sanitizeLog } from '../../src/main/core/logger'

/** 在临时安装目录清理前保留脱敏后的任务日志，供 Actions 上传。 */
export async function preserveRealInstallLogs(tasksDir: string, suite: string): Promise<void> {
  let files: string[]
  try {
    files = await readdir(tasksDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const logFiles = files.filter((file) => file.endsWith('.log'))
  if (logFiles.length === 0) return
  const destination = join(
    process.cwd(),
    'test-results',
    'real-install',
    suite,
    basename(dirname(tasksDir)),
  )
  await mkdir(destination, { recursive: true })
  for (const file of logFiles) {
    const content = await readFile(join(tasksDir, file), 'utf8')
    await writeFile(join(destination, file), content.split(/\r?\n/).map(sanitizeLog).join('\n'), {
      mode: 0o600,
    })
  }
}
