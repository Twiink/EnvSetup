import type { PluginExecutionInput, TaskProgressEvent } from './contracts'

export function createDownloadReporter(input: PluginExecutionInput, pluginId: string) {
  return (download: NonNullable<TaskProgressEvent['download']>) => {
    input.onProgress?.({
      taskId: '',
      pluginId,
      type: 'download_progress',
      phase: 'download',
      download,
      message: download.fileName,
      timestamp: new Date().toISOString(),
    })
  }
}
export function reportInstallationPhase(input: PluginExecutionInput, pluginId: string) {
  input.onProgress?.({
    taskId: '',
    pluginId,
    type: 'phase_start',
    phase: 'install',
    message: 'Downloads ready; preparing installation',
    timestamp: new Date().toISOString(),
  })
}
