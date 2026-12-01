// @vitest-environment jsdom
/**
 * 验证数据库服务面板的状态读取、控制动作和错误/禁用态。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabasePanel } from '../../src/renderer/components/DatabasePanel'

afterEach(cleanup)
describe('database service controls', () => {
  it('reads status and controls the selected instance independently from installation', async () => {
    const status = {
      tool: 'redis',
      dataDir: '/Users/demo/Redis',
      port: 6379,
      state: 'running',
      autoStart: true,
      connectionCommand: 'redis-cli -p 6379',
    }
    const getDatabaseStatus = vi.fn().mockResolvedValue(status)
    const controlDatabase = vi.fn().mockResolvedValue({ ...status, state: 'stopped' })
    Object.defineProperty(window, 'envSetup', {
      configurable: true,
      value: { getDatabaseStatus, controlDatabase },
    })
    render(<DatabasePanel tool="redis" dataDir={status.dataDir} locale="zh-CN" busy={false} />)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('运行中'))
    fireEvent.click(screen.getByText('连接与数据目录'))
    expect(screen.getByText('redis-cli -p 6379')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('已停止'))
    expect(controlDatabase).toHaveBeenCalledWith({
      tool: 'redis',
      dataDir: status.dataDir,
      action: 'stop',
    })
    expect(screen.getByRole('button', { name: '启动' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '关闭登录后自动启动' }))
    await waitFor(() =>
      expect(controlDatabase).toHaveBeenCalledWith({
        tool: 'redis',
        dataDir: status.dataDir,
        action: 'disable_autostart',
      }),
    )
    await act(async () => {})
  })
  it('displays operation errors and disables actions during installation', async () => {
    Object.defineProperty(window, 'envSetup', {
      configurable: true,
      value: {
        getDatabaseStatus: vi.fn().mockResolvedValue({
          tool: 'mysql',
          dataDir: '/data',
          state: 'stopped',
          autoStart: false,
        }),
        controlDatabase: vi.fn().mockRejectedValue(new Error('port occupied')),
      },
    })
    const view = render(<DatabasePanel tool="mysql" dataDir="/data" locale="en" busy={false} />)
    await screen.findByText('Stopped')
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('port occupied')
    view.rerender(<DatabasePanel tool="mysql" dataDir="/data" locale="en" busy={true} />)
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled()
  })
})
